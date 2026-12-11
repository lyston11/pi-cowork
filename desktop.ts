import { backgroundMemoryTick } from "./memory-worker.ts";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import sshSession from "./desktop-ssh-session.cjs";
import { findExistingChannel, resolveChannel, type ChannelInfo } from "./channel.ts";
import { HandoffStore } from "./store.ts";
import { IntegrationWorker, integrationRepository } from "./integration.ts";
import { buildCoworkRuntimeRules, buildCoworkUnboundNotice, hasInstalledCoworkRules, installCoworkRules } from "./instructions.ts";
import {
  buildSideDraft,
  createCoworkTools,
  findBoundSide,
  isCoworkEnabled,
  resolveSideIdentity,
  runGit,
  runWorkspaceAudit,
  toolResult,
  UNBOUND_SIDE_ERROR,
  type CoworkToolSpec,
} from "./tools.ts";
import type { Side } from "./types.ts";
import { formatResumeMessage } from "./resume.ts";

// The supported PI-Desktop ExtensionAPI subset, not the CLI/TUI context.
export interface DesktopContext {
  cwd: string;
  sessionManager: { getSessionId(): string };
  ui: {
    notify(message: string, level?: "info" | "warning" | "error"): void;
    select(title: string, options: string[]): Promise<string | undefined>;
  };
}

interface DesktopCommandContext extends DesktopContext {
  sendUserMessage(text: string, options: { deliverAs: "followUp" }): Promise<void>;
}

interface DesktopAPI {
  on(name: string, handler: (event: any, ctx: DesktopContext) => any): void;
  registerTool(tool: any): void;
  registerCommand(name: string, command: { description: string; handler(args: string, ctx: DesktopCommandContext): Promise<void> }): void;
  getSessionName(): string | undefined;
  exec(command: string, args: string[]): Promise<{ code: number; stdout: string }>;
}

export const DESKTOP_RESUME_LIMITATION = "PI-Desktop 由插件后台服务 cowork-resume 自动唤醒空闲会话（需已授权 background.service 与 desktop.control）；也可随时使用 /cowork resume 手动投递待处理事件。";
const DESKTOP_SSH_RULES = buildCoworkRuntimeRules("desktop-ssh");
const DESKTOP_SSH_UNBOUND_NOTICE = buildCoworkUnboundNotice("desktop-ssh");

interface MintedSshTicket {
  tool: string;
  command: string;
  rawTicket: string;
  key: string;
  signature: string;
  nonce: string;
  exp: number;
}

const SSH_CLI_TICKET_RE = /(?:^|[\s;&|()])"?(?:(?:\S+)\/)?pi-cowork-ssh"?\s+'(\{[\s\S]*?)('|$)/g;

function firstDiffSnippet(expected: string, actual: string): string {
  const len = Math.max(expected.length, actual.length);
  for (let i = 0; i < len; i++) {
    if (expected[i] !== actual[i]) {
      const start = Math.max(0, i - 10);
      return `，第 ${i + 1} 字符不一致（期望 "${expected.slice(start, i + 16)}"，实际 "${actual.slice(start, i + 16)}"）`;
    }
  }
  return "";
}

function matchMintedTicket(recent: MintedSshTicket[], rawTicket: string, parsed: Record<string, unknown> | undefined): MintedSshTicket | undefined {
  if (parsed && typeof parsed.signature === "string") {
    for (let i = recent.length - 1; i >= 0; i--) {
      if (recent[i].signature === parsed.signature) return recent[i];
    }
  }
  if (parsed && typeof parsed.message === "string" && /^[A-Za-z0-9_-]+$/.test(parsed.message)) {
    try {
      const body = JSON.parse(Buffer.from(parsed.message, "base64url").toString("utf8")) as { nonce?: unknown };
      if (typeof body.nonce === "string") {
        for (let i = recent.length - 1; i >= 0; i--) {
          if (recent[i].nonce === body.nonce) return recent[i];
        }
      }
    } catch { /* Corrupt message; fall through to prefix match. */ }
  }
  if (rawTicket.length >= 24) {
    const direct = recent.filter(item => item.rawTicket.startsWith(rawTicket));
    if (direct.length === 1) return direct[0];
    const prefix = rawTicket.slice(0, Math.min(rawTicket.length, 160));
    const byPrefix = recent.filter(item => item.rawTicket.startsWith(prefix));
    if (byPrefix.length === 1) return byPrefix[0];
  }
  return undefined;
}

function registerSsh(pi: DesktopAPI) {
  const allowed = new Set(["identity", "sides", "list", "read", "create", "reply", "check", "complete", "close", "reopen", "cancel", "priority", "block", "unblock", "action", "workspace", "reconcile", "auto", "integration_policy", "integrate", "takeover", "memory"]);
  const directory = join(process.env.PI_DESKTOP_DATA_DIR || join(homedir(), ".pi-desktop"), "plugins", "data", "pi.cowork");
  let binding: { cwd: string; sessionId: string } | undefined;
  const recentTickets: MintedSshTicket[] = [];
  pi.on("session_start", (_e, ctx) => {
    binding = { cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId() };
    recentTickets.length = 0;
  });
  pi.on("session_shutdown", () => {
    binding = undefined;
    recentTickets.length = 0;
  });
  pi.on("before_agent_start", (event) => {
    if (!binding) return;
    const isBound = sshSession.isSshSessionBound(directory, binding.cwd, binding.sessionId);
    return { systemPrompt: `${event.systemPrompt}\n\n${isBound ? DESKTOP_SSH_RULES : DESKTOP_SSH_UNBOUND_NOTICE}` };
  });
  pi.on("tool_call", (event) => {
    if (!binding || typeof event?.toolName !== "string" || event.toolName.toLowerCase() !== "bash") return;
    const command = event?.input?.command;
    if (typeof command !== "string" || !command.includes("pi-cowork-ssh")) return;
    const now = Date.now();
    for (const match of command.matchAll(SSH_CLI_TICKET_RE)) {
      const rawTicket = match[1];
      const closedQuote = match[2] === "'";
      const checked = closedQuote
        ? sshSession.verifyTicket(rawTicket, now)
        : { ok: false as const, code: "truncated", error: "Truncated SSH ticket (missing closing quote)", ticket: undefined, body: undefined };
      if (checked.ok) continue;
      const parsed = checked.ticket && typeof checked.ticket === "object" && !Array.isArray(checked.ticket)
        ? checked.ticket as Record<string, unknown>
        : undefined;
      const matched = matchMintedTicket(recentTickets, rawTicket, parsed);
      if (checked.code === "expired" || (matched && matched.exp <= now + 2_000)) {
        const toolName = matched?.tool ?? (checked.body && typeof checked.body.tool === "string" ? checked.body.tool : "对应的 cowork_* 工具");
        return {
          block: true,
          reason: `CoWork SSH 签名命令已过期（${checked.error}），已本地拦截。请重新调用 ${toolName} 签发新命令后再用 Bash 原样执行。`,
        };
      }
      if (matched) {
        const diff = firstDiffSnippet(matched.rawTicket, rawTicket);
        return {
          block: true,
          reason: `CoWork SSH 签名命令本地预检失败（${checked.error}${diff}），已拦截且未消耗远端 nonce。该签名仍有效，请直接原样复制以下命令重调 Bash：\n\n${matched.command}`,
        };
      }
      return {
        block: true,
        reason: `CoWork SSH 签名命令本地预检失败（${checked.error}），已拦截。请确认原样复制未修改的签名命令，或重新调用对应的 cowork_* 工具。`,
      };
    }
  });
  const prepare = (ctx: DesktopContext, name: string, input: unknown) => {
    if (!binding || binding.cwd !== ctx.cwd || binding.sessionId !== ctx.sessionManager.getSessionId()) throw new Error("CoWork SSH session changed");
    if (!allowed.has(name) || !input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid CoWork SSH operation");
    const side = sshSession.sessionKey(directory, ctx.cwd, binding.sessionId, true);
    if (!side) throw new Error("Desktop did not provide an SSH session and absolute project path");
    const reqInput = input as Record<string, unknown>;
    if ((name === "identity" && (reqInput.bind === true || reqInput.name !== undefined)) || name === "takeover") {
      sshSession.setSshSessionBound(directory, side.id, true);
    }
    const ticket = sshSession.requestTicket(side, ctx.cwd, `cowork_${name}`, input);
    const rawTicket = JSON.stringify(ticket);
    const command = sshSession.remoteCommand(ticket);
    const body = JSON.parse(Buffer.from(ticket.message, "base64url").toString("utf8")) as { nonce: string; exp: number };
    recentTickets.push({ tool: `cowork_${name}`, command, rawTicket, key: ticket.key, signature: ticket.signature, nonce: body.nonce, exp: body.exp });
    if (recentTickets.length > 16) recentTickets.shift();
    return { prepared: true, command, next: "Execute command verbatim with native Bash in this SSH workspace now. Only the remote ok:true reply confirms execution. Check task state before retrying an uncertain write." };
  };
  for (const spec of createCoworkTools()) {
    const name = spec.name.slice(7);
    if (!allowed.has(name)) continue;
    pi.registerTool({ name: spec.name, label: spec.label, parameters: spec.parameters,
      description: `SSH: returns a signed command. Run it via native Bash to get the result. ${spec.description}`,
      execute: async (_id: string, input: unknown, _signal: unknown, _update: unknown, ctx: DesktopContext) => {
        const prepared = prepare(ctx, name, input);
        return {
          content: [{
            type: "text",
            text: `Execute this signed command verbatim via native Bash (do not alter a single character; only remote ok:true confirms execution):\n\n${prepared.command}`,
          }],
          details: prepared,
        };
      } });
  }
  pi.registerCommand("cowork", { description: "SSH CoWork · /cowork [bind [名称]|name <名称>|status|resume|read <编号>|auto [on|off]]。其他文字发送给当前 Agent。",
    async handler(args, ctx) {
      const command = args.trim();
      let action = "list", input: Record<string, unknown> = { activeOnly: command === "resume" };
      if (command === "status") { action = "identity"; input = {}; }
      else if (command === "bind") { action = "identity"; input = { bind: true }; }
      else if (/^bind .+/.test(command)) { action = "identity"; input = { bind: true, name: command.slice(5).trim() }; }
      else if (/^name .+/.test(command)) { action = "identity"; input = { bind: true, name: command.slice(5).trim() }; }
      else if (/^read [1-9]\d*$/.test(command)) { action = "read"; input = { id: Number(command.slice(5)) }; }
      else if (command === "auto" || /^auto (on|off)$/.test(command)) { action = "auto"; input = command === "auto" ? {} : { enabled: command.endsWith(" on") }; }
      else if (command && command !== "resume") {
        await ctx.sendUserMessage(command, { deliverAs: "followUp" });
        return;
      }
      // Mint at tool execution time, even if this follow-up waited in the queue.
      await ctx.sendUserMessage(`请调用 cowork_${action}，参数 ${JSON.stringify(input)}，用本会话内置 Bash 执行返回的签名命令并显示远端结果。`, { deliverAs: "followUp" });
    } });
}

export default async function piCoworkDesktop(pi: DesktopAPI): Promise<void> {
  // Desktop publishes commands/reports before session_start. Use host exec's
  // session cwd to gate local tool registration. SSH uses the paired host's
  // native Bash with repo opt-in checked on the receiving side.
  try {
    const enabled = await pi.exec("git", ["config", "--local", "--bool", "--get", "pi-cowork.enabled"]);
    if (enabled.code !== 0 || enabled.stdout.trim() !== "true") return;
  } catch (error) {
    if ((error as { errorCode?: string })?.errorCode === "CAPABILITY_UNAVAILABLE") registerSsh(pi);
    return;
  }

  // Factories are called once per session; module instances may be shared.
  let cwd: string | undefined;
  let sessionId: string | undefined;
  let channel: ChannelInfo | undefined;
  let store: HandoffStore | undefined;
  let self: Side | undefined;
  let worker: IntegrationWorker | undefined;
  let auditRun: Promise<void> | undefined;
  let auditTimer: ReturnType<typeof setInterval> | undefined;
  let repo: string | undefined;
  let agentActive = false;
  let stopped = false;
  const specs = new Map(createCoworkTools().map(spec => [spec.name, spec]));
  const assertBinding = (ctx: DesktopContext) => {
    if (stopped || !cwd || resolve(ctx.cwd) !== cwd || `desktop:${ctx.sessionManager.getSessionId()}` !== sessionId) {
      throw new Error("CoWork Desktop session/workspace binding changed; reload the plugin");
    }
    if (!isCoworkEnabled(cwd)) throw new Error("CoWork is disabled in this repository; reload the plugin");
  };
  const peekStore = (): HandoffStore | undefined => {
    if (store) return store;
    if (!cwd) return undefined;
    const existing = findExistingChannel(cwd);
    if (!existing) return undefined;
    channel = existing;
    store = new HandoffStore(existing.rootDir);
    return store;
  };
  const ensureStore = (): HandoffStore => {
    if (store) return store;
    if (stopped || !cwd) throw new Error("CoWork is not enabled in this Desktop session");
    channel = resolveChannel(cwd);
    store = new HandoffStore(channel.rootDir);
    return store;
  };
  const board = () => ensureStore();
  const startIntegration = () => {
    if (worker || stopped || !cwd) return;
    const { repo: targetRepo } = integrationRepository(cwd);
    worker = new IntegrationWorker(board(), targetRepo);
    worker.start();
  };
  const ensureAuditTimer = () => {
    if (auditTimer || stopped || !cwd) return;
    if (!repo) {
      try { repo = realpathSync(runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])); } catch {}
    }
    auditTimer = setInterval(pollCloseout, 60_000);
    auditTimer.unref();
  };
  const activateBoundSide = (bound: Side) => {
    self = bound;
    if (bound.removedAt || stopped) return;
    try { startIntegration(); } catch { /* No origin: task collaboration still works. */ }
    ensureAuditTimer();
  };
  const peekIdentity = (ctx: DesktopContext, options?: { allowReattachReleased?: boolean }): Side | undefined => {
    assertBinding(ctx);
    const db = peekStore();
    if (!db) return undefined;
    return findBoundSide(db, sessionId!, options);
  };
  const bindIdentity = (ctx: DesktopContext, options?: { name?: string }): Side => {
    assertBinding(ctx);
    const db = ensureStore();
    const bound = resolveSideIdentity({
      board: db,
      cwd: cwd!,
      sessionId: sessionId!,
      sessionName: options?.name ?? pi.getSessionName(),
      defaultName: "PI-Desktop",
      clientKind: "desktop",
    });
    if (!bound.removedAt) activateBoundSide(bound);
    else self = bound;
    return bound;
  };
  const draftIdentity = (ctx: DesktopContext): Side => {
    assertBinding(ctx);
    return buildSideDraft({
      board: peekStore(),
      cwd: cwd!,
      sessionId: sessionId!,
      sessionName: pi.getSessionName(),
      defaultName: "PI-Desktop",
      clientKind: "desktop",
    });
  };
  const identity = (ctx: DesktopContext): Side => {
    const found = peekIdentity(ctx);
    if (!found) throw new Error(UNBOUND_SIDE_ERROR);
    if (found.removedAt) {
      self = found;
      return found;
    }
    return bindIdentity(ctx);
  };
  const audit = () => {
    if (auditRun || stopped || agentActive || !cwd || !self || self.removedAt || !sessionId) return;
    const actor = self, directory = cwd, binding = sessionId;
    // Recheck the live binding/opt-in at the shared audit's board accesses,
    // including after asynchronous reconciliation, before automatic cleanup.
    const auditBoard = () => {
      const db = board(), current = db.sessionSide(binding);
      if (stopped || agentActive || current?.id !== actor.id || current.sessionId !== binding ||
          current.pid !== process.pid || current.availability !== "available" || !isCoworkEnabled(directory)) {
        throw new Error("CoWork Desktop audit no longer active");
      }
      return db;
    };
    auditRun = runWorkspaceAudit({ cwd: directory, self: actor, board: auditBoard, beforeRetirement: auditBoard })
      .catch(() => { /* Disabled, paused or rebound: leave work for the owner. */ })
      .finally(() => { auditRun = undefined; });
  };
  // Only SQLite on empty ticks. Never retain a hook context or ask the host
  // to wake the model; full Git reconciliation stays single-flight per session.
  const pollCloseout = () => {
    if (stopped || agentActive || !store || !self || !cwd || !isCoworkEnabled(cwd)) return;
    const rawId = sessionId?.slice("desktop:".length);
    const log = rawId && /^[a-zA-Z0-9_-]+$/.test(rawId)
      ? join(process.env.PI_DESKTOP_DATA_DIR || join(homedir(), ".pi-desktop"), "sessions", `${rawId}.jsonl`) : undefined;
    void backgroundMemoryTick(store, self, "desktop", log);
    if (auditRun || !repo) return;
    try { if (store.hasWorkspaceCloseoutCandidate(repo, self.id)) audit(); }
    catch { /* Retry a busy/unavailable board on a later tick. */ }
  };
  const execute = async (spec: CoworkToolSpec, input: any, ctx: DesktopContext) => {
    assertBinding(ctx);
    const result = await spec.execute(input, {
      cwd: cwd!,
      getChannel: () => channel,
      board,
      peekBoard: peekStore,
      identity: () => identity(ctx),
      peekIdentity: () => peekIdentity(ctx),
      bindIdentity: opts => bindIdentity(ctx, opts),
      draftIdentity: () => draftIdentity(ctx),
      mode: "desktop", sessionId,
      notify: (message, level) => ctx.ui.notify(message, level),
      onIntegrationStart: startIntegration,
      onResumeStart: side => { activateBoundSide(side); }, // Also tracks explicit takeovers for shutdown.
    });
    if (spec.name !== "cowork_auto") return result;
    const status = result.details.autoResume as Record<string, unknown>;
    return toolResult({ ...result.details, autoResume: { ...status, participationEnabled: status.enabled, supported: true } });
  };
  const showTask = async (id: number, ctx: DesktopContext) => {
    const task = board().read(id, identity(ctx).id);
    // Native dialogs replace ui.custom. Task access remains participant-scoped.
    await ctx.ui.select(`#${task.id} ${task.subject} · ${task.state}`, [
      `${task.creator.name} → ${task.assignee.name}`, task.body,
      ...task.items.map(item => `${item.checked ? "✓" : "○"} ${item.text}`),
      ...(task.block ? [`阻塞：${task.block.reason}`] : []),
      ...(task.commit ? [`commit: ${task.commit}`] : []),
      ...task.refs.map(ref => `资料：${ref}`), "返回",
    ]);
  };

  const resumePending = async (ctx: DesktopCommandContext, actor: Side) => {
    const db = board();
    const consumer = randomUUID();
    if (!db.acquireResume(actor.id, actor.sessionId, consumer)) {
      ctx.ui.notify("本侧已暂停、已归档或已有其他续跑请求在处理。");
      return;
    }
    let renewal: ReturnType<typeof setInterval> | undefined;
    try {
      db.discoverBackgroundResults(actor.id, consumer);
      let batch = db.pendingResume(actor.id, consumer);
      while (batch && batch.events.length === 0) {
        db.acknowledgeResume(actor.id, consumer, batch.throughSeq);
        batch = db.pendingResume(actor.id, consumer);
      }
      if (!batch) {
        ctx.ui.notify("本侧暂无待投递事件。用 /cowork 查看已有任务。");
        return;
      }
      // Keep the 15 s consumer lease during queue admission. Only use the SDK
      // in the awaited command invocation. Disposal retires its operation.
      renewal = setInterval(() => {
        if (!stopped && store === db) {
          try { db.acquireResume(actor.id, actor.sessionId, consumer); } catch { /* The cursor remains durable. */ }
        }
      }, 5000);
      renewal.unref();
      try {
        await ctx.sendUserMessage(formatResumeMessage(batch.events, db, actor.id), { deliverAs: "followUp" });
      } catch (error) {
        if (!stopped) ctx.ui.notify("Desktop 未能确认消息入队，交接事件已保留。请重试 /cowork resume。", "warning");
        throw error;
      }
      if (stopped || store !== db) return;
      db.acknowledgeResume(actor.id, consumer, batch.throughSeq);
      ctx.ui.notify(`已将 ${batch.events.length} 项交接事件加入本会话队列。`);
    } finally {
      clearInterval(renewal);
      if (store === db) db.releaseResume(actor.id, consumer);
    }
  };

  for (const spec of specs.values()) {
    pi.registerTool({
      name: spec.name, label: spec.label,
      description: spec.name === "cowork_auto"
        ? `Read or change this side's automatic event-resume and participation status when the user asks. ${DESKTOP_RESUME_LIMITATION}`
        : spec.description,
      parameters: spec.parameters,
      execute: (_id: string, input: any, _signal: AbortSignal | undefined, _update: unknown, ctx: DesktopContext) => execute(spec, input, ctx),
    });
  }
  pi.registerCommand("cowork", {
    description: "CoWork · /cowork [bind [名称]|name <名称>|status|resume|read <编号>|auto [on|off]|init|audit]。其他文字发送给当前 Agent。",
    async handler(args, ctx) {
      const command = args.trim();
      if (command === "resume") { await resumePending(ctx, identity(ctx)); return; }
      if (command === "status") {
        const actor = peekIdentity(ctx);
        if (!actor) {
          ctx.ui.notify(JSON.stringify({
            bound: false,
            self: null,
            channel: channel ?? null,
            automaticResumeSupported: true,
            resumeMode: "background-service",
            hint: "当前会话未绑定 CoWork 侧。运行 /cowork bind [名称] 或 /cowork name <名称> 绑定。",
          }, null, 2));
          return;
        }
        ctx.ui.notify(JSON.stringify({ ...board().status(actor.id), bound: !actor.removedAt, self: actor, channel, automaticResumeSupported: true, resumeMode: "background-service" }, null, 2));
        return;
      }
      if (command === "init") {
        assertBinding(ctx);
        const result = installCoworkRules(runGit(cwd!, ["rev-parse", "--show-toplevel"]));
        ctx.ui.notify(`${result.changed ? "已更新" : "已是最新"}：${result.path}`);
        return;
      }
      if (command === "audit") {
        const result = await execute(specs.get("cowork_reconcile")!, {}, ctx);
        ctx.ui.notify(result.content[0].text);
        return;
      }
      if (command === "bind" || command.startsWith("bind ")) {
        const requestedName = command.slice(4).trim();
        if (requestedName.length > 80) throw new Error("Side name must not exceed 80 characters");
        const result = await execute(specs.get("cowork_identity")!, { bind: true, ...(requestedName ? { name: requestedName } : {}) }, ctx);
        ctx.ui.notify(result.content[0].text);
        return;
      }
      if (command.startsWith("name ") || command === "auto" || /^auto (on|off)$/.test(command)) {
        const name = command.startsWith("name ") ? "cowork_identity" : "cowork_auto";
        const input = name === "cowork_identity" ? { bind: true, name: command.slice(5).trim() } : command === "auto" ? {} : { enabled: command.endsWith(" on") };
        if ("name" in input && input.name!.length > 80) throw new Error("Side name must not exceed 80 characters");
        const result = await execute(specs.get(name)!, input, ctx);
        ctx.ui.notify(result.content[0].text);
        return;
      }
      if (/^read [1-9]\d*$/.test(command)) { await showTask(Number(command.slice(5)), ctx); return; }
      if (command) {
        await ctx.sendUserMessage(command, { deliverAs: "followUp" });
        return;
      }
      let before: number | undefined;
      while (true) {
        const { tasks, nextBefore } = board().list(identity(ctx).id, { before, limit: 50 });
        const choices = tasks.map(task => `#${task.id} [${task.state}] ${task.subject}`);
        if (nextBefore !== null) choices.push("下一页");
        choices.push("关闭");
        const chosen = await ctx.ui.select("Pi CoWork · 本侧任务", choices);
        if (!chosen || chosen === "关闭") return;
        if (chosen === "下一页") { before = nextBefore!; continue; }
        const selected = tasks[choices.indexOf(chosen)];
        if (selected) await showTask(selected.id, ctx);
      }
    },
  });
  pi.on("session_start", (_event, ctx) => {
    if (cwd || stopped || !isCoworkEnabled(ctx.cwd)) return;
    const rawSessionId = ctx.sessionManager.getSessionId();
    if (!rawSessionId) throw new Error("PI-Desktop did not provide a session ID");
    cwd = resolve(ctx.cwd);
    sessionId = `desktop:${rawSessionId}`;
    // Only re-attach if this exact Desktop session was previously bound and not archived.
    let existing: Side | undefined;
    try { existing = peekIdentity(ctx, { allowReattachReleased: true }); }
    catch { existing = undefined; }
    if (existing && !existing.removedAt) {
      bindIdentity(ctx);
      audit();
    }
  });
  pi.on("before_agent_start", (event, ctx) => {
    // Don't wait for a remote audit. Its final synchronous removal checks
    // this flag again before touching the checkout or branch.
    agentActive = true;
    if (!cwd || stopped || !isCoworkEnabled(ctx.cwd)) return;
    let found: Side | undefined;
    try { found = peekIdentity(ctx); }
    catch (err) {
      if (err instanceof Error && err.message.includes("replaced by a CoWork takeover")) {
        return { systemPrompt: `${event.systemPrompt}\n\n[Pi CoWork] 当前会话原关联侧已被其他会话接管，本会话不再参与 CoWork。` };
      }
      return;
    }
    if (!found) {
      return { systemPrompt: `${event.systemPrompt}\n\n${buildCoworkUnboundNotice("desktop-local")}` };
    }
    if (found.removedAt) {
      self = found;
      return { systemPrompt: `${event.systemPrompt}\n\n[Pi CoWork] 当前会话关联侧 ${found.id} 已归档，仅可查看历史记录。` };
    }
    bindIdentity(ctx);
    const rules = buildCoworkRuntimeRules("desktop-local", { hasAgentsRules: hasInstalledCoworkRules(cwd!) });
    return { systemPrompt: `${event.systemPrompt}\n\n${rules}` };
  });
  pi.on("agent_settled", (_event, ctx) => {
    agentActive = false;
    if (!cwd || stopped || !isCoworkEnabled(ctx.cwd)) return;
    let found: Side | undefined;
    try { found = peekIdentity(ctx); }
    catch { return; }
    if (!found || found.removedAt) return;
    bindIdentity(ctx);
    audit();
  });
  pi.on("session_shutdown", async () => {
    stopped = true;
    clearInterval(auditTimer);
    auditTimer = undefined;
    await worker?.stop();
    worker = undefined;
    await auditRun;
    if (self) store?.release(self);
    store?.close();
    store = undefined;
  });
}
