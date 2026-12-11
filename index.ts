import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { backgroundMemoryTick } from "./memory-worker.ts";
import { resolve } from "node:path";
import { Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { HandoffStore, type HumanTaskSnapshot } from "./store.ts";
import { actionLines, loadWithStatus, taskLines } from "./ui.ts";
import { showSides } from "./side-panel.ts";
import { showBranches } from "./branch-panel.ts";
import { showMemoryModels } from "./memory-panel.ts";
import { buildCoworkRuntimeRules, buildCoworkUnboundNotice, hasInstalledCoworkRules, installCoworkRules } from "./instructions.ts";
import type { BlockerAction, HandoffTask, Side } from "./types.ts";
import { findExistingChannel, resolveChannel, type ChannelInfo } from "./channel.ts";
import { WorkspaceLedger } from "./workspaces.ts";
import { IntegrationWorker, integrationRepository } from "./integration.ts";
import { EventResume } from "./resume.ts";
import {
  buildSideDraft,
  COWORK_WARNING as warning,
  createCoworkTools,
  findBoundSide,
  isCoworkEnabled,
  requireActiveSide as assertActiveSide,
  resolveSideIdentity,
  runGit,
  runWorkspaceAudit,
  UNBOUND_SIDE_ERROR,
} from "./tools.ts";
export { resolveChannel } from "./channel.ts";

export default function piCowork(pi: ExtensionAPI): void {
  const cwd = resolve(process.cwd());
  // Installation is global; collaboration requires an explicit repository opt-in.
  // Check before resolving a channel, registering tools or starting resources.
  if (!isCoworkEnabled(cwd)) return;
  let channel: ChannelInfo | undefined;
  let store: HandoffStore | undefined;
  let resume: EventResume | undefined;
  let activeSide: Side | undefined;
  let integrationWorker: IntegrationWorker | undefined;
  let auditRun: Promise<void> | undefined;
  let auditTimer: ReturnType<typeof setInterval> | undefined;
  const existingChannel = () => channel ?? (channel = findExistingChannel(cwd));
  const ensureChannel = () => channel ??= resolveChannel(cwd);
  const peekBoard = (): HandoffStore | undefined => {
    if (store) return store;
    const existing = existingChannel();
    if (!existing) return undefined;
    store = new HandoffStore(existing.rootDir);
    return store;
  };
  const board = () => store ??= new HandoffStore(ensureChannel().rootDir);
  const startIntegration = () => {
    if (integrationWorker) return integrationWorker;
    const { repo } = integrationRepository(cwd);
    integrationWorker = new IntegrationWorker(board(), repo);
    integrationWorker.start();
    return integrationWorker;
  };

  const peekIdentity = (ctx: ExtensionContext, options?: { allowReattachReleased?: boolean }): Side | undefined => {
    const db = peekBoard();
    if (!db) return undefined;
    const found = findBoundSide(db, ctx.sessionManager.getSessionId(), options);
    if (found && !found.removedAt) activeSide = found;
    return found;
  };

  const draftIdentity = (ctx: ExtensionContext): Side => buildSideDraft({
    board: peekBoard(),
    cwd,
    sessionId: ctx.sessionManager.getSessionId(),
    clientKind: "pi",
    sessionName: ctx.sessionManager.getSessionName(),
  });

  const requireActiveSide = (self: Side): Side => assertActiveSide(board(), self);

  const audit = (ctx: ExtensionContext, self?: Side) => {
    if (auditRun || (ctx.mode !== 'tui' && ctx.mode !== 'rpc')) return;
    let target = self;
    if (!target) {
      try { target = peekIdentity(ctx); } catch { return; }
    }
    if (!target || target.removedAt) return;
    auditRun = runWorkspaceAudit({
      cwd,
      self: target,
      board,
      notify: (msg, level) => ctx.ui.notify(msg, level),
    }).finally(() => { auditRun = undefined; });
  };

  const ensureAuditTimer = (ctx: ExtensionContext) => {
    if (auditTimer || (ctx.mode !== 'tui' && ctx.mode !== 'rpc') || typeof ctx.isIdle !== 'function') return;
    // Closing a task on another side or releasing a worktree must not require
    // a new model turn. Reuse the serialized audit; never wake a paused Agent.
    auditTimer = setInterval(() => {
      if (!ctx.isIdle() || !activeSide || activeSide.removedAt || !isCoworkEnabled(cwd)) return;
      void backgroundMemoryTick(board(), activeSide, "pi", ctx.sessionManager.getSessionFile?.());
      if (board().resumeStatus(activeSide.id).enabled) {
        audit(ctx, activeSide);
      }
    }, 60_000);
    auditTimer.unref();
  };

  const startResume = (ctx: ExtensionContext, self: Side) => {
    activeSide = self;
    if (self.removedAt) { resume?.stop(); resume = undefined; return; }
    if (resume?.self.id === self.id && resume.self.sessionId === self.sessionId) return;
    resume?.stop();
    resume = undefined;
    if ((ctx.mode === "tui" || ctx.mode === "rpc") && typeof ctx.sessionManager?.getEntries === "function") {
      resume = new EventResume(pi, board(), self, ctx);
      resume.start();
    }
  };

  const activateBoundSide = (ctx: ExtensionContext, self: Side) => {
    activeSide = self;
    if (self.removedAt) return;
    if (ctx.mode === "tui" || ctx.mode === "rpc") {
      startResume(ctx, self);
      try { startIntegration(); } catch { /* No origin: handoffs still work without integration. */ }
      ensureAuditTimer(ctx);
    }
  };

  const bindIdentity = (ctx: ExtensionContext, options?: { name?: string }): Side => {
    const side = resolveSideIdentity({
      board: board(),
      cwd,
      sessionId: ctx.sessionManager.getSessionId(),
      clientKind: "pi",
      sessionName: options?.name ?? ctx.sessionManager.getSessionName(),
    });
    if (!side.removedAt) activateBoundSide(ctx, side);
    else activeSide = side;
    return side;
  };

  const identity = (ctx: ExtensionContext): Side => {
    const found = peekIdentity(ctx);
    if (!found) throw new Error(UNBOUND_SIDE_ERROR);
    if (found.removedAt) {
      activeSide = found;
      return found;
    }
    return bindIdentity(ctx);
  };

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui" && ctx.mode !== "rpc") return;
    // Only re-attach if this exact Pi session was previously bound and not archived.
    let existing: Side | undefined;
    try { existing = peekIdentity(ctx, { allowReattachReleased: true }); }
    catch { existing = undefined; }
    if (existing && !existing.removedAt) {
      const bound = bindIdentity(ctx);
      audit(ctx, bound);
    }
  });
  pi.on("session_shutdown", async () => { if (auditTimer) clearInterval(auditTimer); auditTimer = undefined; const self = activeSide; resume?.stop(); resume = undefined; if (self) store?.release(self); activeSide = undefined; await integrationWorker?.stop(); integrationWorker = undefined; await auditRun; store?.close(); store = undefined; });
  pi.on("agent_start", () => { resume?.runStarted(); });
  pi.on("message_end", (event) => { resume?.observeMessage(event.message); });
  pi.on("agent_settled", (event, ctx) => {
    resume?.settled(event.aborted);
    let found: Side | undefined;
    try { found = peekIdentity(ctx); } catch { found = undefined; }
    if (found && !found.removedAt) audit(ctx, found);
  });
  pi.on("ui_prompt_start", () => { resume?.uiWaiting(true); });
  pi.on("ui_prompt_end", () => { resume?.uiWaiting(false); });
  pi.on("before_agent_start", (event, ctx) => {
    let found: Side | undefined;
    if (ctx?.sessionManager) {
      try { found = peekIdentity(ctx); }
      catch (error) {
        if (error instanceof Error && error.message.includes("replaced by a CoWork takeover")) {
          event.systemPromptOptions.sections.pi_cowork = "[Pi CoWork] 当前会话原关联侧已被其他会话接管，本会话不再参与 CoWork。";
          return;
        }
        found = undefined;
      }
    } else {
      found = activeSide;
    }
    if (!found) {
      event.systemPromptOptions.sections.pi_cowork = buildCoworkUnboundNotice("pi");
      return;
    }
    if (found.removedAt) {
      event.systemPromptOptions.sections.pi_cowork = `[Pi CoWork] 当前会话关联侧 ${found.id} 已归档，仅可查看历史记录。`;
      return;
    }
    event.systemPromptOptions.sections.pi_cowork = buildCoworkRuntimeRules("pi", {
      hasAgentsRules: hasInstalledCoworkRules(cwd),
    });
  });

  const renderResult = (result: any, options: { expanded: boolean }, theme: any) => ({
    render(width: number): string[] {
      const tasks = result.details?.task ? [result.details.task] : result.details?.tasks;
      const actions = result.details?.action ? [result.details.action] : result.details?.actions;
      if (!tasks && !actions) return String(result.content?.[0]?.text ?? "").split("\n").map((line) => truncateToWidth(line, width));
      return [...(actions ?? []).flatMap((action: BlockerAction) => actionLines(action, options.expanded, theme, width)),
        ...(tasks ?? []).flatMap((task: HandoffTask) => taskLines(task, options.expanded || task.state === "open", theme, width))];
    },
    invalidate() {},
  });

  for (const spec of createCoworkTools()) {
    pi.registerTool({
      name: spec.name,
      label: spec.label,
      description: spec.description,
      parameters: spec.parameters,
      async execute(_id, input, _signal, _update, ctx) {
        return spec.execute(input, {
          cwd,
          getChannel: () => existingChannel(),
          board,
          peekBoard,
          identity: () => identity(ctx),
          peekIdentity: () => peekIdentity(ctx),
          bindIdentity: (opts) => bindIdentity(ctx, opts),
          draftIdentity: () => draftIdentity(ctx),
          mode: ctx.mode,
          sessionId: ctx.sessionManager.getSessionId(),
          notify: (msg, level) => ctx.ui.notify(msg, level),
          onResumeStart: (self) => activateBoundSide(ctx, self),
          onResumeStop: () => { resume?.stop(); resume = undefined; },
          onIntegrationStart: () => { startIntegration(); },
        });
      },
      ...(spec.rendersTasks ? { renderResult } : {}),
    });
  }

  pi.registerCommand("cowork", {
    description: "Open the task board; m manages sides, b opens branch cleanup, k configures memory models. /cowork [bind [name]|name <name>|sides|branches|memory|audit|init|status|auto [on|off]|read <id>|cancel <id> <reason>|remove [side-id]|takeover <side-id>]",
    handler: async (args, ctx) => {
      const command = args.trim();
      if (command === "memory" || command === "model") {
        await showMemoryModels(ctx);
        return;
      }
      const manageSides = async (query = '') => {
        const db = peekBoard();
        if (!db) {
          ctx.ui.notify('当前项目暂无已登记侧。运行 /cowork bind [名称] 可将当前会话绑定为 CoWork 侧。', 'info');
          return false;
        }
        const currentSelf = peekIdentity(ctx);
        const removed = await showSides(ctx, db, currentSelf, query);
        if (removed) {
          resume?.stop(); resume = undefined;
          ctx.ui.notify('已归档当前侧。原任务、交付和会话已保留。', 'info');
        }
        return removed;
      };
      if (command === "bind" || command.startsWith("bind ")) {
        const name = command.slice(4).trim();
        if (name && (name.length > 80 || /[\x00-\x1f\x7f]/.test(name))) throw new Error("Invalid side name");
        const bound = bindIdentity(ctx, name ? { name } : undefined);
        requireActiveSide(bound);
        if (name && bound.name !== name) {
          bound.name = name;
          board().register(bound);
        }
        ctx.ui.notify(`已绑定当前会话为 CoWork 侧：${bound.name} (${bound.id})`, "info");
        return;
      }
      if (command === "cancel" || command.startsWith("cancel ")) {
        const self = identity(ctx);
        const match = /^cancel\s+(\d+)\s+([\s\S]+)$/.exec(command);
        if (!match) throw new Error("Usage: /cowork cancel <id> <reason>");
        const task = board().cancel(Number(match[1]), self.id, match[2]);
        ctx.ui.notify(`已取消 #${task.id}：${task.cancellation!.reason}。历史和代码保留，相关依赖需复核。`, "info");
        return;
      }
      const manageBranches = async () => {
        const self = identity(ctx);
        requireActiveSide(self);
        const ledger = new WorkspaceLedger(board());
        try { await showBranches(ctx, ledger, cwd, self.id); } finally { ledger.close(); }
      };
      if (command === 'branches') { await manageBranches(); return; }
      if (command === 'sides' || command.startsWith('sides ')) { await manageSides(command.slice(5).trim()); return; }
      if (command === 'audit') {
        const db = peekBoard();
        if (!db) {
          ctx.ui.notify('当前项目尚未建立 CoWork 频道。运行 /cowork bind [名称] 可绑定当前会话。', 'info');
          return;
        }
        const ledger = new WorkspaceLedger(db);
        let report;
        try { report = await loadWithStatus(ctx, 'CoWork：正在加载对账，核对远端与本地…', () => ledger.reconcile(cwd)); } finally { ledger.close(); }
        const lines = [
          `远端 main: ${report.remote ?? '查询失败，结果不完整'}`,
          `本地 main 差异 [本地独有, 远端独有]: ${JSON.stringify(report.mainDifference)}`,
          `本地 main: ${report.localMainStatus.state} · ${report.localMainStatus.reason ?? '无保全阻塞'}`,
          `项目检查策略: ${report.policy?.revision ?? '尚未配置；先审查基线与项目检查'}`,
          ...report.outsideQueue.map(c => `队列外 main 更新：${c}`),
          ...report.workspaces.flatMap(w => 'error' in w ? [`工作区 ${w.workspace.path}: ${w.error}`] : [
            `工作区 ${w.workspace.path} · owner ${w.workspace.owner} · ${w.eligibleForRetirement ? '代码与任务已覆盖，仍须检查占用' : '未收口'}`,
            `  ${w.workspace.branch} · HEAD ${w.tip}`,
            `  未交付: ${w.undelivered?.join(', ') ?? '远端不完整，不能判断'}`,
            `  待集成交付: ${w.pendingDeliveries?.join(', ')}`,
            ...w.status!.map(s => `  文件 ${s}`), ...w.ignored!.map(s => `  待保全 ignored: ${s}`),
            `  阻塞: ${w.blockers!.join(', ')}`,
          ]),
          ...report.jobs.map(j => `目标队列 ${j.jobId} · #${j.taskId} · ${j.state} · ${j.commit} · ${j.note}`),
          ...report.actualWorktrees.filter(w => !w.registered).flatMap(w => [
            `未登记工作区 ${w.path}`,
            ...('error' in w ? [`  不完整: ${w.error}`] : [...(w.status ?? []).map(s => `  文件 ${s}`), ...(w.ignored ?? []).map(s => `  待保全 ignored: ${s}`)]),
          ]),
          ...report.branches.map(b => `本地分支 ${b.branch} · ${{ merged: '已入主线', 'patches-present': '补丁已在主线出现（原提交保留）', 'materials-preserved': '材料已保全（未合入主线）', unaccounted: '仍有未交付或未保全内容', unknown: '证据不完整' }[b.state]} · HEAD ${b.tip} · ${b.worktree ? `检出中 ${b.worktree}` : '无检出工作树'} · 未覆盖 ${b.unaccountedCommits ?? '未知'}`),
          ...report.archivedBranches.map(b => `已退休分支 ${b.branch} · ${b.tip} · 保全 ${b.ref}`),
          ...report.unregistered.map(b => `未登记分支 ${b.branch} ${b.tip} · 未集成 ${b.unintegrated?.join(', ') ?? '未知'}`),
          ...report.detached.map(w => `detached 工作区 ${w.path} ${w.head} · 未集成 ${w.unintegrated?.join(', ') ?? '未知'}`),
          ...report.remoteBranches.map(b => `远端分支 ${b.branch} ${b.tip} · 未集成 ${b.unintegrated?.join(', ') ?? '未知'}`),
          ...report.errors.map(error => `结果不完整: ${error}`),
        ].map(s => s.replace(/[\x00-\x1f\x7f]/g, ' '));
        if (!ctx.hasUI) { ctx.ui.notify(lines.join('\n'), 'info'); return; }
        await ctx.ui.custom<void>((tui, theme, _keys, done) => {
          let offset = 0, height = 1;
          return {
            render(width: number) {
              height = Math.max(1, Math.floor(tui.terminal.rows * 0.6) - 6);
              const inner = Math.max(1, width - 4), body = lines.flatMap(line => wrapTextWithAnsi(line, inner));
              offset = Math.min(offset, Math.max(0, body.length - height));
              const row = (s: string) => { const text = truncateToWidth(s, inner); return theme.fg('border', '│ ') + text + ' '.repeat(inner - visibleWidth(text)) + theme.fg('border', ' │'); };
              if (width < 12 || tui.terminal.rows < 12) return [truncateToWidth('窗口过小；Esc退出', width)];
              const rule = (a: string, b: string) => theme.fg('border', a + '─'.repeat(width - 2) + b);
              return [rule('╭','╮'),row('项目集成与遗漏对账'),rule('├','┤'),...Array.from({length:height},(_,i)=>row(body[offset+i] ?? '')),rule('├','┤'),row(`${offset+1}/${body.length} · ↑↓滚动 PgUp/PgDn翻页 Home/End首尾 Esc退出`),rule('╰','╯')];
            },
            handleInput(data: string) {
              if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter)) { done(); return; }
              if (matchesKey(data, Key.down)) offset++;
              else if (matchesKey(data, Key.up)) offset = Math.max(0, offset - 1);
              else if (matchesKey(data, Key.pageDown)) offset += height;
              else if (matchesKey(data, Key.pageUp)) offset = Math.max(0, offset - height);
              else if (matchesKey(data, Key.home)) offset = 0;
              else if (matchesKey(data, Key.end)) offset = Number.MAX_SAFE_INTEGER;
              else return;
              tui.requestRender();
            }, invalidate() {},
          };
        }, { overlay: true, overlayOptions: { width: '100%', anchor: 'bottom-center', margin: { top:1,right:0,bottom:2,left:0 } } });
        return;
      }
      if (command === "init") {
        let root = cwd;
        try { root = runGit(cwd, ["rev-parse", "--show-toplevel"]); } catch {}
        const result = installCoworkRules(root);
        ctx.ui.notify(`${result.changed ? "Installed" : "Already current"}: ${result.path}. Rules are also supplied to every model run by the extension.`, "info");
        return;
      }
      if (command === "status") {
        const self = peekIdentity(ctx);
        if (!self) {
          ctx.ui.notify(JSON.stringify({
            bound: false,
            self: null,
            channel: existingChannel() ?? null,
            hint: "当前会话尚未绑定 CoWork 侧。运行 /cowork bind [名称] 或 /cowork name <名称> 绑定。",
          }, null, 2), "info");
          return;
        }
        ctx.ui.notify(JSON.stringify({ ...board().status(self.id), bound: !self.removedAt, self, channel: existingChannel() }, null, 2), "info"); return;
      }
      if (command === 'remove' || command.startsWith('remove ')) {
        const self = identity(ctx);
        const targetId = command.slice(6).trim() || self.id;
        const target = board().sideForHumanUi(targetId).side;
        const removed = board().removeSide(self, target.id, target.sessionId, 'User invoked /cowork remove');
        if (target.id === self.id) { resume?.stop(); resume = undefined; }
        ctx.ui.notify(`已归档 ${removed.name} (${removed.id})。原任务、交付和会话已保留。`, 'info');
        return;
      }
      if (command === "auto" || command.startsWith("auto ")) {
        const self = identity(ctx);
        const arg = command.slice(4).trim();
        if (arg && arg !== "on" && arg !== "off") throw new Error("Usage: /cowork auto [on|off]");
        if (arg) {
          board().setResumeEnabled(self.id, arg === "on", arg === "on" ? null : "用户暂停自动续跑", true);
          if (arg === 'on') activateBoundSide(ctx, self);
          else { resume?.stop(); resume = undefined; }
        }
        ctx.ui.notify(JSON.stringify(board().resumeStatus(self.id), null, 2), "info");
        return;
      }
      if (command.startsWith("takeover ")) {
        const targetId = command.slice(9).trim();
        const db = peekBoard();
        const target = db?.sides().find((side) => side.id === targetId);
        if (!db || !target) throw new Error("Target side not found; use an exact id from cowork_sides");
        const existing = peekIdentity(ctx);
        const actor = existing ?? draftIdentity(ctx);
        const inherited = db.takeover(actor, target.id, target.sessionId, "User invoked /cowork takeover", {
          autoRegisterTempActor: !existing,
        });
        activateBoundSide(ctx, inherited);
        ctx.ui.notify(`已接管 ${inherited.name} (${inherited.id})。旧任务与历史已保留，旧会话不能再操作该侧。`, "info");
        return;
      }
      if (command.startsWith("name ")) {
        const name = command.slice(5).trim();
        if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) throw new Error("Invalid side name");
        const self = bindIdentity(ctx, { name });
        requireActiveSide(self);
        if (self.name !== name) {
          self.name = name;
          board().register(self);
        }
        ctx.ui.notify(`CoWork side: ${name}`, "info"); return;
      }
      if (command.startsWith("read ")) {
        const self = identity(ctx);
        const task = board().read(Number(command.slice(5)), self.id);
        ctx.ui.notify(JSON.stringify({ warning, task }, null, 2), "info"); return;
      }
      if (command && command !== "list") throw new Error("Usage: /cowork [bind [name]|sides [query]|branches|memory|audit|init|status|auto [on|off]|name <name>|read <id>|cancel <id> <reason>|remove [side-id]|takeover <side-id>]");
      const self = peekIdentity(ctx);
      if (ctx.mode !== "tui") {
        if (!self) {
          ctx.ui.notify(JSON.stringify({ bound: false, self: null, hint: UNBOUND_SIDE_ERROR }, null, 2), "info");
          return;
        }
        ctx.ui.notify(JSON.stringify({ warning, actions: board().blockerActions(self.id), ...board().list(self.id) }, null, 2), "info"); return;
      }
      const db = peekBoard();
      if (!db) {
        ctx.ui.notify("当前项目暂无 CoWork 记录，且当前会话未绑定侧。运行 /cowork bind [名称] 可绑定当前会话。", "info");
        return;
      }
      await ctx.ui.custom<void>((tui, theme, _keys, done) => {
        let tasks: HandoffTask[] = [];
        let sideCount = db.sidePage({ limit: 1 }).total, managingSides = false;
        let nextAfter: number | null = null;
        let snapshot: HumanTaskSnapshot | undefined;
        let selected = 0;
        let selectedLine = 0;
        let scroll = 0;
        let viewportHeight = 1;
        let entryWidth = 1;
        let ranges: { start: number; end: number }[] = [];
        const selectVisible = () => {
          if (!ranges.length) return;
          scroll = Math.min(scroll, Math.max(0, (ranges.at(-1)?.end ?? 1) - viewportHeight));
          const current = ranges[selected];
          if (current && (current.end <= scroll || current.start >= scroll + viewportHeight)) {
            selected = ranges.findIndex((entry) => entry.end > scroll && entry.start < scroll + viewportHeight);
          }
          selectedLine = ranges[selected]?.start ?? 0;
        };
        let actions: BlockerAction[] = [];
        let detailTask: HandoffTask | BlockerAction | undefined;
        let entries: (HandoffTask | BlockerAction)[] = [];
        const entryLines = (entry: HandoffTask | BlockerAction, expanded: boolean, width: number) =>
          'taskId' in entry ? actionLines(entry, expanded, theme, width) : taskLines(entry, expanded, theme, width);
        let detailScroll = 0;
        let projectView = !self;
        const sorts = ["pending", "reviewed", "id"] as const;
        const sortLabels = ["待处理优先", "已验收优先", "编号升序"];
        let sortIndex = 0;
        let followSelection = true;
        const load = (more = false) => {
          const effectiveActor = projectView || !self ? undefined : self.id;
          const page = db.listForHumanUi({ actor: effectiveActor, after: more ? nextAfter ?? undefined : undefined, sort: sorts[sortIndex], snapshot: more ? snapshot : undefined });
          tasks = more ? [...tasks, ...page.tasks] : page.tasks;
          nextAfter = page.nextAfter;
          snapshot = page.snapshot;
          if (!more) actions = db.blockerActions(effectiveActor);
          const firstRegular = tasks.findIndex(task => !task.block?.userRequest || task.block.userRequestNeedsReview);
          const split = firstRegular < 0 ? tasks.length : firstRegular;
          entries = [...tasks.slice(0, split), ...actions, ...tasks.slice(split)];
          if (more && ranges.length) {
            let start = ranges.at(-1)!.end;
            for (const task of page.tasks) {
              const end = start + taskLines(task, false, theme, entryWidth).length;
              ranges.push({ start, end }); start = end;
            }
          }
          if (!more) { ranges = []; selected = 0; scroll = 0; }
          followSelection = !more;
        };
        load();
        return {
          render(width: number): string[] {
            const frameHeight = Math.max(1, Math.min(tui.terminal.rows - 2, Math.floor(tui.terminal.rows * 0.6)));
            if (width < 12 || frameHeight < 7) return [truncateToWidth(detailTask ? "窗口过小，请放大终端；Enter/Esc 返回" : "窗口过小，请放大终端；Esc 退出", width)];
            const innerWidth = width - 4;
            entryWidth = Math.max(1, innerWidth - 2);
            viewportHeight = frameHeight - 6;
            const row = (text: string) => {
              const content = truncateToWidth(text, innerWidth);
              return theme.fg("border", "│ ") + content + " ".repeat(innerWidth - visibleWidth(content)) + theme.fg("border", " │");
            };
            const rule = (left: string, right: string) => theme.fg("border", left + "─".repeat(width - 2) + right);
            let lines: string[];
            if (detailTask) {
              lines = entryLines(detailTask, true, innerWidth);
              detailScroll = Math.min(detailScroll, Math.max(0, lines.length - viewportHeight));
            } else {
              let lineCount = 0;
              const rendered = entries.map(entry => {
                const lines = entryLines(entry, false, entryWidth);
                const start = lineCount;
                lineCount += lines.length;
                return { lines, start, end: lineCount };
              });
              selectedLine = rendered[selected]?.start ?? 0;
              if (followSelection) {
                if (selectedLine < scroll) scroll = selectedLine;
                if (selectedLine >= scroll + viewportHeight) scroll = selectedLine - viewportHeight + 1;
                followSelection = false;
              }
              ranges = rendered;
              selectVisible();
              lines = rendered.flatMap((entry, index) => entry.lines.map((line, n) =>
                `${index === selected && (n === 0 || entry.start + n === scroll) ? "> " : "  "}${line}`));
              if (!lines.length) lines.push(projectView ? "本项目暂无交接任务" : "暂无与你相关的任务");
            }
            const offset = detailTask ? detailScroll : scroll;
            const visible = lines.slice(offset, offset + viewportHeight);
            const position = `行 ${offset + 1}–${offset + visible.length}/${lines.length}${!detailTask && nextAfter !== null ? "+" : ""}${detailTask ? "" : ` · ${(snapshot?.ids.length ?? tasks.length) + actions.length}项`}`;
            const keys = detailTask ? [
              "Enter/Esc返回 ↑↓滚动 PgUp/PgDn翻页 Home/End首尾",
              "Enter/Esc返回 ↑↓滚动",
              "Enter/Esc返回",
            ] : [
              "Esc退出 m侧管理 b分支 k模型 s排序 ↑↓选任务 Enter详情 Tab本侧/全项目 PgUp/PgDn滚动 Home/End首尾 r刷新",
              "Esc退出 m侧管理 b分支 k模型 s排序 ↑↓选择 Enter详情 Tab切换 PgUp/PgDn滚动",
              "Esc退出 m侧管理 b分支 k模型 s排序 ↑↓ Enter Tab PgUp/PgDn",
              "Esc退出 m侧管理 b分支 k模型 s排序 Enter详情",
            ];
            const footer = keys.map((keys) => `${position} │ ${keys}`).find((text) => visibleWidth(text) <= innerWidth) ?? (detailTask ? "Esc返回" : "Esc退出");
            const userRequests = snapshot?.userRequestCount ?? 0;
            const title = detailTask ? 'taskId' in detailTask ? `前置动作 · A${detailTask.id} · #${detailTask.taskId}` : `任务详情 · #${detailTask.id} · ${detailTask.subject}`
              : `交接任务 · ${projectView ? "全项目" : "本侧"} · ${sortLabels[sortIndex]} · ${userRequests ? `需要你配合 ${userRequests} 项 · ` : ""}${actions.length ? `前置 ${actions.length} 项 · ` : ''}${sideCount}侧 · ${self ? self.name : "未绑定本侧 (/cowork bind)"}`;
            return [
              rule("╭", "╮"),
              row(theme.fg("accent", title.replace(/[\x00-\x1f\x7f]/g, " "))),
              rule("├", "┤"),
              ...Array.from({ length: viewportHeight }, (_, index) => row(visible[index] ?? "")),
              rule("├", "┤"),
              row(theme.fg("dim", footer)),
              rule("╰", "╯"),
            ];
          },
          handleInput(data: string): void {
            if (detailTask) {
              if (matchesKey(data, Key.enter) || matchesKey(data, Key.escape)) { detailTask = undefined; detailScroll = 0; followSelection = true; }
              else if (matchesKey(data, Key.up)) detailScroll = Math.max(0, detailScroll - 1);
              else if (matchesKey(data, Key.down)) detailScroll++;
              else if (matchesKey(data, Key.pageUp)) detailScroll = Math.max(0, detailScroll - viewportHeight);
              else if (matchesKey(data, Key.pageDown)) detailScroll += viewportHeight;
              else if (matchesKey(data, Key.home)) detailScroll = 0;
              else if (matchesKey(data, Key.end)) detailScroll = Number.MAX_SAFE_INTEGER;
              else return;
              tui.requestRender();
              return;
            }
            if (matchesKey(data, Key.escape)) { done(); return; }
            if (data === 'b') {
              if (managingSides) return;
              managingSides = true;
              void manageBranches().catch(error => ctx.ui.notify(String(error), 'error')).finally(() => { managingSides = false; tui.requestRender(); });
              return;
            }
            if (data === 'k') {
              if (managingSides) return;
              managingSides = true;
              void showMemoryModels(ctx).catch(error => ctx.ui.notify(String(error), 'error')).finally(() => { managingSides = false; tui.requestRender(); });
              return;
            }
            if (data === 'm') {
              if (managingSides) return;
              managingSides = true;
              void manageSides().then(removed => {
                if (removed) done();
                else { sideCount = board().sidePage({ limit: 1 }).total; tui.requestRender(); }
              }).catch(error => ctx.ui.notify(String(error), 'error')).finally(() => { managingSides = false; });
              return;
            }
            if (matchesKey(data, Key.tab)) {
              if (!self) { ctx.ui.notify("当前会话尚未绑定侧，请运行 /cowork bind [名称] 后查看本侧任务。", "info"); return; }
              projectView = !projectView; load();
            }
            else if (matchesKey(data, Key.up)) { selected = Math.max(0, selected - 1); followSelection = true; }
            else if (matchesKey(data, Key.down)) {
              if (nextAfter !== null && selected + 1 >= entries.length) load(true);
              selected = Math.min(Math.max(0, entries.length - 1), selected + 1); followSelection = true;
            }
            else if (matchesKey(data, Key.enter) && entries[selected]) {
              detailTask = entries[selected]; detailScroll = 0;
            } else if (data === "s") { sortIndex = (sortIndex + 1) % sorts.length; load(); }
            else if (data === "r") { sideCount = board().sidePage({ limit: 1 }).total; load(); }
            else if (matchesKey(data, Key.pageDown)) {
              if (nextAfter !== null && scroll + 2 * viewportHeight >= (ranges.at(-1)?.end ?? 0)) load(true);
              scroll += viewportHeight; followSelection = false; selectVisible();
            }
            else if (matchesKey(data, Key.pageUp)) { scroll = Math.max(0, scroll - viewportHeight); followSelection = false; selectVisible(); }
            else if (matchesKey(data, Key.home)) { scroll = 0; selected = 0; followSelection = false; selectVisible(); }
            else if (matchesKey(data, Key.end)) {
              while (nextAfter !== null) load(true);
              scroll = Number.MAX_SAFE_INTEGER; selected = Math.max(0, entries.length - 1); followSelection = false; selectVisible();
            }
            else return;
            tui.requestRender();
          },
          invalidate() {},
        };
      }, { overlay: true, overlayOptions: { width: "100%", anchor: "bottom-center", margin: { top: 1, right: 0, bottom: 2, left: 0 } } });
    },
  });
}
