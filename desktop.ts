import { backgroundMemoryTick } from "./memory-worker.ts";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import sshSession from "./desktop-ssh-session.cjs";
import { resolveChannel, type ChannelInfo } from "./channel.ts";
import { HandoffStore } from "./store.ts";
import { IntegrationWorker, integrationRepository } from "./integration.ts";
import { buildCoworkRuntimeRules, hasInstalledCoworkRules, installCoworkRules } from "./instructions.ts";
import { createCoworkTools, isCoworkEnabled, resolveSideIdentity, runGit, runWorkspaceAudit, toolResult, type CoworkToolSpec } from "./tools.ts";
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

export const DESKTOP_RESUME_LIMITATION = "PI-Desktop 空闲时可用 /cowork resume 投递本侧待处理事件，或发送消息后用 cowork_list 检查任务。空闲自动唤醒暂不支持。";
const DESKTOP_SSH_RULES = buildCoworkRuntimeRules("desktop-ssh");

function registerSsh(pi: DesktopAPI) {
  const allowed = new Set(["identity", "sides", "list", "read", "create", "reply", "check", "complete", "close", "reopen", "cancel", "priority", "block", "unblock", "action", "reconcile", "takeover", "memory"]);
  const directory = join(process.env.PI_DESKTOP_DATA_DIR || join(homedir(), ".pi-desktop"), "plugins", "data", "pi.cowork");
  let binding: { cwd: string; sessionId: string } | undefined;
  pi.on("session_start", (_e, ctx) => { binding = { cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId() }; });
  pi.on("session_shutdown", () => { binding = undefined; });
  pi.on("before_agent_start", (event) => {
    if (!binding) return;
    return { systemPrompt: `${event.systemPrompt}\n\n${DESKTOP_SSH_RULES}` };
  });
  const prepare = (ctx: DesktopContext, name: string, input: unknown) => {
    if (!binding || binding.cwd !== ctx.cwd || binding.sessionId !== ctx.sessionManager.getSessionId()) throw new Error("CoWork SSH session changed");
    if (!allowed.has(name) || !input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid CoWork SSH operation");
    const side = sshSession.sessionKey(directory, ctx.cwd, binding.sessionId, true);
    if (!side) throw new Error("Desktop did not provide an SSH session and absolute project path");
    const ticket = sshSession.requestTicket(side, ctx.cwd, `cowork_${name}`, input);
    return { prepared: true, command: sshSession.remoteCommand(ticket), next: "Execute command verbatim with native Bash in this SSH workspace now. Only the remote ok:true reply confirms execution. Check task state before retrying an uncertain write." };
  };
  for (const spec of createCoworkTools()) {
    const name = spec.name.slice(7);
    if (!allowed.has(name)) continue;
    pi.registerTool({ name: spec.name, label: spec.label, parameters: spec.parameters,
      description: `SSH: returns a signed command. Run it via native Bash to get the result. ${spec.description}`,
      execute: async (_id: string, input: unknown, _signal: unknown, _update: unknown, ctx: DesktopContext) => {
        const prepared = prepare(ctx, name, input);
        return { content: [{ type: "text", text: JSON.stringify(prepared) }], details: prepared };
      } });
  }
  pi.registerCommand("cowork", { description: "SSH CoWork · /cowork [resume|status|name <名称>|read <编号>]。其他文字发送给当前 Agent。",
    async handler(args, ctx) {
      const command = args.trim();
      let action = "list", input: Record<string, unknown> = { activeOnly: command === "resume" };
      if (command === "status") { action = "identity"; input = {}; }
      else if (/^name .+/.test(command)) { action = "identity"; input = { name: command.slice(5).trim() }; }
      else if (/^read [1-9]\d*$/.test(command)) { action = "read"; input = { id: Number(command.slice(5)) }; }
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
  const board = () => {
    if (!store) throw new Error("CoWork is not enabled in this Desktop session");
    return store;
  };
  const identity = (ctx: DesktopContext): Side => {
    if (stopped || !cwd || resolve(ctx.cwd) !== cwd || `desktop:${ctx.sessionManager.getSessionId()}` !== sessionId) {
      throw new Error("CoWork Desktop session/workspace binding changed; reload the plugin");
    }
    if (!isCoworkEnabled(cwd)) throw new Error("CoWork is disabled in this repository; reload the plugin");
    self = resolveSideIdentity({ board: board(), cwd, sessionId: sessionId!, sessionName: pi.getSessionName(), defaultName: "PI-Desktop", clientKind: "desktop" });
    return self;
  };
  const startIntegration = () => {
    if (worker || stopped || !cwd) return;
    const { repo } = integrationRepository(cwd);
    worker = new IntegrationWorker(board(), repo);
    worker.start();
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
    identity(ctx);
    const result = await spec.execute(input, {
      cwd: cwd!, channel: channel!, board, identity: () => identity(ctx),
      mode: "desktop", sessionId,
      notify: (message, level) => ctx.ui.notify(message, level),
      onIntegrationStart: startIntegration,
      onResumeStart: side => { self = side; }, // Also tracks explicit takeovers for shutdown.
    });
    if (spec.name !== "cowork_auto") return result;
    const status = result.details.autoResume as Record<string, unknown>;
    return toolResult({ ...result.details, autoResume: { ...status, participationEnabled: status.enabled, enabled: false, supported: false, reason: DESKTOP_RESUME_LIMITATION } });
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
        ? `Read or change this side's participation status when the user asks. ${DESKTOP_RESUME_LIMITATION} autoResume.enabled is always false; participationEnabled records the configured availability.`
        : spec.description,
      parameters: spec.parameters,
      execute: (_id: string, input: any, _signal: AbortSignal | undefined, _update: unknown, ctx: DesktopContext) => execute(spec, input, ctx),
    });
  }
  pi.registerCommand("cowork", {
    description: "CoWork · /cowork [resume|status|name <名称>|read <编号>|auto [on|off]|init|audit]。其他文字发送给当前 Agent。",
    async handler(args, ctx) {
      const command = args.trim();
      if (command === "resume") { await resumePending(ctx, identity(ctx)); return; }
      if (command === "status") {
        const actor = identity(ctx);
        ctx.ui.notify(JSON.stringify({ ...board().status(actor.id), self: actor, channel, automaticResumeSupported: false, limitation: DESKTOP_RESUME_LIMITATION }, null, 2));
        return;
      }
      if (command === "init") {
        identity(ctx);
        const result = installCoworkRules(runGit(cwd!, ["rev-parse", "--show-toplevel"]));
        ctx.ui.notify(`${result.changed ? "已更新" : "已是最新"}：${result.path}`);
        return;
      }
      if (command === "audit") {
        const result = await execute(specs.get("cowork_reconcile")!, {}, ctx);
        ctx.ui.notify(result.content[0].text);
        return;
      }
      if (command.startsWith("name ") || command === "auto" || /^auto (on|off)$/.test(command)) {
        const name = command.startsWith("name ") ? "cowork_identity" : "cowork_auto";
        const input = name === "cowork_identity" ? { name: command.slice(5).trim() } : command === "auto" ? {} : { enabled: command.endsWith(" on") };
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
    if (store || stopped || !isCoworkEnabled(ctx.cwd)) return;
    const rawSessionId = ctx.sessionManager.getSessionId();
    if (!rawSessionId) throw new Error("PI-Desktop did not provide a session ID");
    cwd = resolve(ctx.cwd);
    sessionId = `desktop:${rawSessionId}`;
    channel = resolveChannel(cwd);
    store = new HandoffStore(channel.rootDir);
    identity(ctx);
    try { startIntegration(); } catch { /* No origin: task collaboration still works. */ }
    audit();
    repo = realpathSync(runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
    auditTimer = setInterval(pollCloseout, 60_000);
    auditTimer.unref();
  });
  pi.on("before_agent_start", (event, ctx) => {
    // Don't wait for a remote audit. Its final synchronous removal checks
    // this flag again before touching the checkout or branch.
    agentActive = true;
    if (!store || stopped || !isCoworkEnabled(ctx.cwd)) return;
    identity(ctx);
    const rules = buildCoworkRuntimeRules("desktop-local", { hasAgentsRules: hasInstalledCoworkRules(cwd!) });
    return { systemPrompt: `${event.systemPrompt}\n\n${rules}` };
  });
  pi.on("agent_settled", (_event, ctx) => {
    agentActive = false;
    if (!store || stopped || !isCoworkEnabled(ctx.cwd)) return;
    identity(ctx);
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
