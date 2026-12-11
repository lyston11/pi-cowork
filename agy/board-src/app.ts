import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

type TabKind = "tasks" | "sides" | "branches" | "memory";
type BranchSubTab = "active" | "archive" | "remote";
type SideScope = "current" | "history";
type HistoryFilter = "all" | "unarchived" | "archived";

interface MemoryDraft {
  enabled: boolean;
  primaryModel: string;
  fallbackModel: string;
  maxCallsPerDay: number;
  maxTokensPerDay: number;
  maxConcurrency: number;
  maxInputTokens: number;
  maxOutputTokens: number;
}

interface BoardState {
  tab: TabKind;
  scope: "own" | "project";
  sort: "pending" | "reviewed" | "id";
  sideScope: SideScope;
  historyFilter: HistoryFilter;
  sideQuery: string;
  branchTab: BranchSubTab;
  query: string;
  cwd: string;
  channelId: string;
  sideId: string;
  pinnedSide: boolean;
  renamingSideId: string | null;
  renameDraft: string;
  loading: boolean;
  error: string | null;
  toast: { text: string; kind: "info" | "danger" } | null;
  snapshot: any | null;
  branchData: any | null;
  memoryData: any | null;
  memoryDraft: MemoryDraft | null;
  memorySearch: string;
  memorySaving: boolean;
  selectedTaskId: number | null;
  selectedBranches: Set<string>;
  selectedSideIds: Set<string>;
  confirmArchiveSideId: string | null;
  confirmArchiveHistory: boolean;
  confirmArchiveSelected: boolean;
  confirmCleanup: boolean;
  autoPush: boolean;
  canSendMessage: boolean;
}

const state: BoardState = {
  tab: "tasks",
  scope: "project",
  sort: "pending",
  sideScope: "current",
  historyFilter: "all",
  sideQuery: "",
  branchTab: "active",
  query: "",
  cwd: "",
  channelId: "",
  sideId: "",
  pinnedSide: false,
  renamingSideId: null,
  renameDraft: "",
  loading: true,
  error: null,
  toast: null,
  snapshot: null,
  branchData: null,
  memoryData: null,
  memoryDraft: null,
  memorySearch: "",
  memorySaving: false,
  selectedTaskId: null,
  selectedBranches: new Set(),
  selectedSideIds: new Set(),
  confirmArchiveSideId: null,
  confirmArchiveHistory: false,
  confirmArchiveSelected: false,
  confirmCleanup: false,
  autoPush: false,
  canSendMessage: false,
};

const app = new App({ name: "Pi CoWork Board", version: "5.5.0" }, {});
let pollTimer: number | undefined;
let polling = false;

function getSidecarBridge(): any {
  const s = (window as any).sidecar;
  return s && typeof s === "object" ? s : null;
}

function getHostConversationId(): string {
  const s = getSidecarBridge();
  if (typeof s?.conversationId === "string" && s.conversationId.trim()) {
    return s.conversationId.trim();
  }
  const rawSearch = typeof (window as any).__ANTIGRAVITY_SIDECAR_SEARCH__ === "string"
    ? (window as any).__ANTIGRAVITY_SIDECAR_SEARCH__
    : window.location.search;
  return new URLSearchParams(rawSearch).get("conversationId")?.trim() || "";
}

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function priorityBadge(priority: string): string {
  const map: Record<string, [string, string]> = {
    urgent: ["P0 紧急", "pill-p0"],
    high: ["P1 高", "pill-p1"],
    normal: ["P2 普通", "pill-p2"],
    low: ["P3 低", "pill-p3"],
  };
  const [label, cls] = map[priority] ?? ["P2 普通", "pill-p2"];
  return `<span class="pill ${cls}">${label}</span>`;
}

function stateBadge(taskState: string): string {
  const map: Record<string, [string, string]> = {
    open: ["进行中", "pill-p2"],
    completed: ["待验收", "pill-warn"],
    closed: ["已关闭", "pill-ok"],
    cancelled: ["已取消", "pill-p3"],
  };
  const [label, cls] = map[taskState] ?? [taskState, ""];
  return `<span class="pill ${cls}">${esc(label)}</span>`;
}

function parseToolPayload(result: any): any {
  if (result?.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent;
  }
  const text = result?.content?.[0]?.text;
  if (typeof text === "string") {
    try { return JSON.parse(text); } catch { return { error: text }; }
  }
  return null;
}

async function callAppTool(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const sidecar = getSidecarBridge();
  let res: any;
  if (sidecar && typeof sidecar.fetch === "function") {
    const httpRes = await sidecar.fetch("/api/cowork/tool", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, arguments: args }),
    });
    if (!httpRes.ok) {
      const txt = await httpRes.text().catch(() => "");
      throw new Error(txt || `HTTP ${httpRes.status}`);
    }
    res = await httpRes.json();
  } else {
    res = await app.callServerTool({ name, arguments: args });
  }
  const data = parseToolPayload(res);
  if (res?.isError) {
    throw new Error(data?.error || res?.content?.[0]?.text || `Tool ${name} failed`);
  }
  return data;
}

async function refreshSnapshot(rememberChannel = false, forceFreshSide = false): Promise<void> {
  state.loading = true;
  state.error = null;
  render();
  const hostConvId = getHostConversationId();
  const effectiveSideId = forceFreshSide ? "" : (hostConvId && !state.pinnedSide ? "" : state.sideId);
  try {
    const data = await callAppTool("cowork_app_snapshot", {
      ...(state.cwd ? { cwd: state.cwd } : {}),
      ...(state.channelId ? { channelId: state.channelId } : {}),
      ...(effectiveSideId ? { sideId: effectiveSideId } : {}),
      ...(hostConvId ? { conversationId: hostConvId } : {}),
      ...(rememberChannel && !hostConvId ? { rememberChannel: true } : {}),
      scope: state.scope,
      sort: state.sort,
      sideScope: state.sideScope,
      historyFilter: state.historyFilter,
      ...(state.sideQuery.trim() ? { sideQuery: state.sideQuery.trim() } : {}),
    });
    state.snapshot = data;
    state.cwd = data?.cwd ?? "";
    if (data?.channel?.id) state.channelId = data.channel.id;
    state.sideId = data?.self?.id ?? "";
    if (!state.sideId && state.autoPush) toggleAutoPush(false);
  } catch (err) {
    state.error = err instanceof Error ? err.message : String(err);
  } finally {
    state.loading = false;
    render();
  }
}

async function refreshBranches(): Promise<void> {
  state.loading = true;
  state.error = null;
  render();
  const hostConvId = getHostConversationId();
  try {
    const data = await callAppTool("cowork_app_branches", {
      ...(state.cwd ? { cwd: state.cwd } : {}),
      ...(state.channelId ? { channelId: state.channelId } : {}),
      ...(state.sideId ? { sideId: state.sideId } : {}),
      ...(hostConvId ? { conversationId: hostConvId } : {}),
    });
    state.branchData = data;
    state.selectedBranches.clear();
    state.confirmCleanup = false;
  } catch (err) {
    state.error = err instanceof Error ? err.message : String(err);
  } finally {
    state.loading = false;
    render();
  }
}

function syncMemoryDraftFromData(data: any): void {
  state.memoryDraft = {
    enabled: Boolean(data?.enabled),
    primaryModel: typeof data?.primaryModel === "string" ? data.primaryModel : "",
    fallbackModel: typeof data?.fallbackModel === "string" ? data.fallbackModel : "",
    maxCallsPerDay: Number(data?.limits?.maxCallsPerDay ?? 80),
    maxTokensPerDay: Number(data?.limits?.maxTokensPerDay ?? 220000),
    maxConcurrency: Number(data?.limits?.maxConcurrency ?? 2),
    maxInputTokens: Number(data?.limits?.maxInputTokens ?? 12000),
    maxOutputTokens: Number(data?.limits?.maxOutputTokens ?? 1400),
  };
}

async function refreshMemoryConfig(): Promise<void> {
  state.loading = true;
  state.error = null;
  render();
  try {
    const data = await callAppTool("cowork_app_memory_config", { action: "read" });
    state.memoryData = data;
    syncMemoryDraftFromData(data);
  } catch (err) {
    state.error = err instanceof Error ? err.message : String(err);
  } finally {
    state.loading = false;
    render();
  }
}

async function saveMemoryConfig(): Promise<void> {
  if (!state.memoryDraft || state.memorySaving) return;
  state.memorySaving = true;
  state.error = null;
  render();
  try {
    const d = state.memoryDraft;
    const res = await callAppTool("cowork_app_memory_config", {
      action: "save",
      enabled: d.enabled,
      primaryModel: d.primaryModel.trim() || null,
      fallbackModel: d.fallbackModel.trim() || null,
      maxCallsPerDay: Number(d.maxCallsPerDay),
      maxTokensPerDay: Number(d.maxTokensPerDay),
      maxConcurrency: Number(d.maxConcurrency),
      maxInputTokens: Number(d.maxInputTokens),
      maxOutputTokens: Number(d.maxOutputTokens),
    });
    if (res?.state) {
      state.memoryData = res.state;
      syncMemoryDraftFromData(res.state);
    }
    setToast(d.enabled
      ? `已保存记忆压缩模型配置（主模型：${d.primaryModel.trim()}），立即生效无需重启。`
      : "已暂停后台记忆压缩，现有记忆与队列已保留。");
  } catch (err) {
    setToast(err instanceof Error ? err.message : String(err), "danger");
  } finally {
    state.memorySaving = false;
    render();
  }
}

function setToast(text: string, kind: "info" | "danger" = "info"): void {
  state.toast = { text, kind };
  render();
}

function toggleAutoPush(next: boolean): void {
  state.autoPush = next;
  if (pollTimer !== undefined) {
    window.clearInterval(pollTimer);
    pollTimer = undefined;
  }
  if (state.autoPush && state.canSendMessage) {
    pollTimer = window.setInterval(async () => {
      if (polling || !state.cwd) return;
      polling = true;
      try {
        const hostConvId = getHostConversationId();
        const res = await callAppTool("cowork_app_poll_resume", {
          cwd: state.cwd,
          ...(state.channelId ? { channelId: state.channelId } : {}),
          ...(state.sideId ? { sideId: state.sideId } : {}),
          ...(hostConvId ? { conversationId: hostConvId } : {}),
        });
        if (res?.hasEvents && res.message) {
          const sidecar = getSidecarBridge();
          if (sidecar?.agent?.sendMessage && hostConvId) {
            await sidecar.agent.sendMessage(hostConvId, res.message, "CoWork 事件定向续跑");
          } else {
            await app.sendMessage({ role: "user", content: [{ type: "text", text: res.message }] });
          }
          setToast(`已向当前对话推送续跑事件（seq ${res.throughSeq ?? ""}）`);
          await refreshSnapshot();
        }
      } catch {
        /* Keep panel alive on transient poll errors. */
      } finally {
        polling = false;
      }
    }, 3000);
  }
  render();
}

function renderTaskDetail(task: any): string {
  const checkedCount = (task.items ?? []).filter((i: any) => i.checked).length;
  const blockHtml = task.block
    ? `<div class="banner ${task.block.userRequest ? "" : "banner-info"}">
        <strong>阻塞中</strong> · 等待方：${esc(task.block.waitingFor)}${task.block.needsReview ? " · <span class='pill pill-warn'>待复核</span>" : ""}
        <div>${esc(task.block.reason)}</div>
        ${task.block.userRequest ? `<div><strong>需要你配合：</strong>${esc(task.block.userRequest)}</div>` : ""}
        ${task.block.dependencies?.length ? `<div class="muted">依赖任务：${task.block.dependencies.map((d: number) => `#${d}`).join("、")}</div>` : ""}
      </div>`
    : "";
  const integrationHtml = task.integration
    ? `<div class="card">
        <div class="row"><strong>集成状态</strong><span class="pill ${task.integration.state === "pushed" ? "pill-ok" : task.integration.state === "blocked" ? "pill-err" : "pill-warn"}">${esc(task.integration.state)}</span></div>
        <div class="mono">交付提交：${esc(task.integration.commit)}</div>
        ${task.integration.mainCommit ? `<div class="mono">主线提交：${esc(task.integration.mainCommit)}</div>` : ""}
        <div class="muted">${esc(task.integration.note)}</div>
      </div>`
    : "";
  return `
    <div class="row">
      <button class="btn" data-action="back-list">← 返回列表</button>
      <div class="badges">${priorityBadge(task.priority)}${stateBadge(task.state)}<span class="pill">${task.kind === "local" ? "本侧" : "跨侧"}</span></div>
    </div>
    <div class="card">
      <div class="title-text">#${task.id} ${esc(task.subject)}</div>
      <div class="muted">${esc(task.creator?.name)} → ${esc(task.assignee?.name)} · 创建于 ${esc(task.createdAt?.slice(0, 19).replace("T", " "))}</div>
      ${task.commit ? `<div class="mono">commit: ${esc(task.commit)}</div>` : ""}
      ${task.refs?.length ? `<div class="muted">refs: ${task.refs.map(esc).join(", ")}</div>` : ""}
      <pre class="pre">${esc(task.body)}</pre>
    </div>
    ${blockHtml}
    ${integrationHtml}
    <div class="card">
      <strong>验收清单 (${checkedCount}/${(task.items ?? []).length})</strong>
      <ul class="checklist">
        ${(task.items ?? []).map((item: any, idx: number) => `<li>${item.checked ? "☑" : "☐"} ${idx + 1}. ${esc(item.text)}</li>`).join("")}
      </ul>
    </div>
    <div class="card">
      <strong>事件时间线 (${(task.events ?? []).length})</strong>
      <div class="timeline">
        ${(task.events ?? []).slice(-30).reverse().map((ev: any) => `
          <div class="event-item">
            <div><strong>#${ev.seq} ${esc(ev.kind)}</strong> · <span class="muted">${esc(ev.actor)} · ${esc(ev.at?.slice(0, 19).replace("T", " "))}</span></div>
            <div class="mono muted">${esc(JSON.stringify(ev.data).slice(0, 260))}</div>
          </div>
        `).join("") || '<div class="muted">暂无事件</div>'}
      </div>
    </div>
  `;
}

function renderTasksTab(): string {
  const snap = state.snapshot;
  if (!snap) return '<div class="empty">暂无项目数据，请先在已启用 pi-cowork 的仓库中操作。</div>';
  const tasks: any[] = snap.tasks ?? [];
  const actions: any[] = snap.actions ?? [];
  if (state.selectedTaskId !== null) {
    const found = tasks.find((t) => t.id === state.selectedTaskId);
    if (found) return renderTaskDetail(found);
    state.selectedTaskId = null;
  }

  const q = state.query.trim().toLowerCase();
  const filteredTasks = q
    ? tasks.filter((t) => `#${t.id}`.includes(q) || String(t.subject).toLowerCase().includes(q) || String(t.creator?.name).toLowerCase().includes(q) || String(t.assignee?.name).toLowerCase().includes(q))
    : tasks;

  const userReqs = tasks.filter((t) => t.state === "open" && t.block?.userRequest && !t.block?.userRequestNeedsReview);
  const banner = userReqs.length
    ? `<div class="banner"><strong>需要你配合（${userReqs.length} 项）</strong>：${userReqs.map((t) => `#${t.id} ${esc(t.subject)}`).join("；")}</div>`
    : "";

  const actionCards = actions.map((a) => `
    <div class="card">
      <div class="row">
        <div class="badges">${priorityBadge(a.priority)}<span class="pill pill-warn">前置动作 A${a.id}</span><span class="pill">关联 #${a.taskId}</span><span class="pill">${esc(a.status)}</span></div>
        <span class="muted">${esc(a.requester?.name)} → ${esc(a.owner?.name)} (${esc(a.ownerAvailability)})</span>
      </div>
      <div class="title-text">${esc(a.action)}</div>
      <div class="muted">期望结果：${esc(a.expectedResult)}</div>
      ${a.evidence ? `<div class="muted">最新回报 (rev ${a.revision})：${esc(a.evidence)}</div>` : ""}
    </div>
  `).join("");

  const taskCards = filteredTasks.map((t) => {
    const checked = (t.items ?? []).filter((i: any) => i.checked).length;
    const total = (t.items ?? []).length;
    return `
      <div class="card clickable ${t.state === "closed" || t.state === "cancelled" ? "closed" : ""}" data-task-id="${t.id}">
        <div class="row">
          <div class="badges">
            ${priorityBadge(t.priority)}
            ${stateBadge(t.state)}
            <span class="pill">${t.kind === "local" ? "本侧" : "跨侧"}</span>
            ${t.block ? `<span class="pill ${t.block.needsReview ? "pill-warn" : "pill-err"}">${t.block.userRequest ? "需用户配合" : t.block.needsReview ? "待复核" : "阻塞"}</span>` : ""}
            ${t.state === "open" && t.assignee?.availability === "paused" ? '<span class="pill pill-warn">承接侧已暂停</span>' : ""}
            ${t.state === "open" && t.assignee?.availability === "archived" ? '<span class="pill pill-err">承接侧已归档</span>' : ""}
            ${t.integration ? `<span class="pill ${t.integration.state === "pushed" ? "pill-ok" : t.integration.state === "blocked" ? "pill-err" : "pill-warn"}">集成:${esc(t.integration.state)}</span>` : ""}
          </div>
          <span class="muted">清单 ${checked}/${total}</span>
        </div>
        <div class="title-text">#${t.id} ${esc(t.subject)}</div>
        <div class="row muted">
          <span>${esc(t.creator?.name)} → ${esc(t.assignee?.name)}</span>
          <span>${t.commit ? `commit ${esc(t.commit.slice(0, 8))}` : ""}</span>
        </div>
        ${t.block ? `<div class="muted">阻塞(${esc(t.block.waitingFor)})：${esc(t.block.reason.slice(0, 120))}</div>` : ""}
      </div>
    `;
  }).join("");

  if (state.scope === "own" && !snap.self) {
    const bindBtn = snap.canBindSelf
      ? `<div style="margin-top:10px;"><button class="btn btn-primary" data-action="bind-self">绑定当前会话为 CoWork 侧</button></div>`
      : "";
    return `<div class="empty">
      <div><strong>当前 Antigravity 会话尚未在 ${esc(snap.channel?.name ?? "本项目")} 注册为协作侧</strong></div>
      <div class="muted" style="margin-top:6px;">新会话默认作为普通会话运行，不自动注册侧。点击下方按钮或在对话中明确要求绑定/注册侧后，才参与 CoWork 协作；也可切换「全项目总览」只读查看。</div>
      ${bindBtn}
    </div>`;
  }

  return `${banner}${actionCards}${taskCards || '<div class="empty">当前视图下暂无任务</div>'}`;
}

function renderSideStatusPills(entry: any): string {
  const archived = !!entry.side?.removedAt;
  if (archived) return '<span class="pill pill-p3">已归档</span>';
  if (!entry.current) return '<span class="pill pill-warn">历史未归档</span>';
  const routingPaused = Boolean(entry.routingPaused || entry.autoResume?.routingPaused);
  const autoEnabled = Boolean(entry.autoResume?.enabled);
  const alive = Boolean(entry.alive);
  if (routingPaused) {
    return `<span class="pill pill-warn">已暂停 · 不接新单</span>${alive ? '<span class="pill pill-ok">进程存活</span>' : '<span class="pill pill-p3">进程未运行</span>'}`;
  }
  if (alive && autoEnabled) {
    return '<span class="pill pill-ok">运行中 · 正常接单</span>';
  }
  if (alive && !autoEnabled) {
    return '<span class="pill pill-ok">进程运行中</span><span class="pill pill-warn">自动续跑已停</span>';
  }
  return '<span class="pill pill-err">进程已离线</span>';
}

function renderSidesTab(): string {
  const snap = state.snapshot;
  if (!snap) return '<div class="empty">暂无侧信息</div>';
  const sides: any[] = snap.sides ?? [];
  const boundSides: any[] = snap.boundSides ?? [];
  const counts = snap.sideCounts ?? {
    currentTotal: boundSides.length,
    liveCount: boundSides.filter((s) => s.alive).length,
    availableCount: boundSides.filter((s) => s.availability === "available").length,
    autoPausedCount: 0,
    routingPausedCount: 0,
    pausedCount: boundSides.filter((s) => s.availability === "paused").length,
    offlineCount: boundSides.filter((s) => s.availability === "offline").length,
    historyTotal: 0,
  };
  const currentId = snap.self?.id;

  const rosterHtml = boundSides.length
    ? `<div class="badges" style="margin-top:6px;">
        ${boundSides.map((b) => {
          const clientTag = b.clientShortTag || (b.clientKind === "antigravity" ? "AGY" : b.clientKind === "desktop" ? "Desktop" : "Pi");
          const tag = b.routingPaused
            ? "已暂停·停单"
            : b.alive && b.autoResumeEnabled
              ? "运行中"
              : b.alive
                ? "运行中·续跑停"
                : "离线";
          const cls = b.routingPaused
            ? "pill-warn"
            : b.alive && b.autoResumeEnabled
              ? "pill-ok"
              : b.alive
                ? "pill-p2"
                : "pill-err";
          const shortConv = b.conversationTitle
            ? (b.conversationTitle.length > 26 ? `${b.conversationTitle.slice(0, 26)}…` : b.conversationTitle)
            : "";
          const label = b.clientKind === "antigravity" && shortConv && b.name === "Antigravity"
            ? `${b.name} · ${shortConv}`
            : b.name;
          const titleAttr = b.conversationTitle ? ` title="Antigravity 会话：${esc(b.conversationTitle)}"` : "";
          return `<span class="pill ${cls}"${titleAttr}>[${clientTag}] ${esc(label)}${b.isSelf ? " · 本侧" : ""} (${tag})</span>`;
        }).join("")}
      </div>`
    : '<div class="muted" style="margin-top:4px;">当前没有已绑定的活动侧</div>';

  const selectableSides = sides.filter((entry) => !entry.side?.removedAt);
  const allVisibleSelected = selectableSides.length > 0 && selectableSides.every((entry) => state.selectedSideIds.has(entry.side.id));

  const cards = sides.map((entry) => {
    const s = entry.side;
    const isSelf = s.id === currentId;
    const archived = !!s.removedAt;
    const routingPaused = !archived && Boolean(entry.routingPaused || entry.autoResume?.routingPaused);
    const autoEnabled = !archived && Boolean(entry.autoResume?.enabled);
    const confirming = state.confirmArchiveSideId === s.id;
    const renaming = state.renamingSideId === s.id;
    const checked = !archived && state.selectedSideIds.has(s.id);
    const clientKind = entry.clientKind === "antigravity" ? "antigravity" : entry.clientKind === "desktop" ? "desktop" : "pi";
    const clientLabel = entry.clientLabel || (clientKind === "antigravity" ? "Antigravity" : clientKind === "desktop" ? "PI-Desktop" : "Pi CLI");
    const clientPill = clientKind === "antigravity"
      ? `<span class="pill pill-p2">${esc(clientLabel)}</span>`
      : clientKind === "desktop"
        ? `<span class="pill pill-desk">${esc(clientLabel)}</span>`
        : `<span class="pill">${esc(clientLabel)}</span>`;
    const sessionLabel = entry.sessionLabel || (clientKind === "antigravity" ? "AGY 会话" : clientKind === "desktop" ? "Desktop 会话" : "Pi 会话");
    const sessionTag = entry.sessionTag || (clientKind === "antigravity" ? `agy:${s.sessionId}` : clientKind === "desktop" ? s.sessionId : `pi:${s.sessionId}`);
    const isDefaultPidName = /^Pi \d+$/.test(String(s.name ?? ""));
    const hostConvId = getHostConversationId();
    const canJumpConv = Boolean(getSidecarBridge()?.ui?.toggleConversation && clientKind === "antigravity" && s.sessionId && s.sessionId !== hostConvId);
    let controlBtns = "";
    if (!archived) {
      if (entry.current) {
        if (canJumpConv) {
          controlBtns += `<button class="btn" data-action="jump-conv" data-conv-id="${esc(s.sessionId)}" title="切换到该 Antigravity 对话">跳转会话</button>`;
        }
        if (!isSelf) {
          controlBtns += `<button class="btn" data-action="select-side" data-side-id="${esc(s.id)}" data-side-name="${esc(s.name)}" title="将看板的「本侧」视角切换到该侧">设为本侧</button>`;
        }
        controlBtns += `<button class="btn" data-action="ask-rename" data-side-id="${esc(s.id)}" data-side-name="${esc(s.name)}">重命名</button>`;
        if (routingPaused) {
          controlBtns += `<button class="btn btn-primary" data-action="toggle-auto" data-side-id="${esc(s.id)}" data-side-name="${esc(s.name)}" data-enabled="1">继续执行</button>`;
        } else if (entry.alive && !autoEnabled) {
          controlBtns += `<button class="btn btn-primary" data-action="toggle-auto" data-side-id="${esc(s.id)}" data-side-name="${esc(s.name)}" data-enabled="1">恢复自动续跑</button>`;
          controlBtns += `<button class="btn" data-action="toggle-auto" data-side-id="${esc(s.id)}" data-side-name="${esc(s.name)}" data-enabled="0">暂停接单</button>`;
        } else if (entry.alive) {
          controlBtns += `<button class="btn" data-action="toggle-auto" data-side-id="${esc(s.id)}" data-side-name="${esc(s.name)}" data-enabled="0">暂停执行</button>`;
        } else {
          controlBtns += `<button class="btn" data-action="toggle-auto" data-side-id="${esc(s.id)}" data-side-name="${esc(s.name)}" data-enabled="0">暂停接单</button>`;
        }
      }
      controlBtns += confirming
        ? `<button class="btn btn-danger" data-action="confirm-archive" data-side-id="${esc(s.id)}" data-side-name="${esc(s.name)}" data-session-id="${esc(s.sessionId)}">确认归档</button><button class="btn" data-action="cancel-archive">取消</button>`
        : `<button class="btn" data-action="ask-archive" data-side-id="${esc(s.id)}">归档</button>`;
    } else {
      controlBtns += `<button class="btn btn-primary" data-action="restore-side" data-side-id="${esc(s.id)}" data-side-name="${esc(s.name)}">取消归档</button>`;
    }
    const convTitleHtml = entry.conversationTitle
      ? `<div class="conv-title">会话标题：${esc(entry.conversationTitle)}</div>`
      : "";
    const renameRowHtml = renaming
      ? `<div class="rename-row">
          <input class="input" id="rename-side-input" value="${esc(state.renameDraft)}" placeholder="输入新的角色/侧名…" maxlength="80" />
          <button class="btn btn-primary" data-action="confirm-rename" data-side-id="${esc(s.id)}">保存</button>
          <button class="btn" data-action="cancel-rename">取消</button>
        </div>`
      : "";
    return `
      <div class="card">
        <div class="row">
          <div class="badges">
            ${!archived ? `<input type="checkbox" data-side-check="${esc(s.id)}" ${checked ? "checked" : ""} />` : ""}
            <strong>${esc(s.name)}</strong>
            ${isDefaultPidName ? '<span class="muted">(未设置角色名·默认PID)</span>' : ""}
            ${clientPill}
            ${isSelf ? '<span class="pill pill-p2" title="当前看板「本侧」视角（切换左侧对话后可点另一侧的「设为本侧」或在目标对话发消息/调 cowork_board 自动对齐）">当前本侧</span>' : ""}
            ${renderSideStatusPills(entry)}
          </div>
          <div class="badges">${controlBtns}</div>
        </div>
        ${convTitleHtml}
        ${renameRowHtml}
        <div class="mono muted">侧 ID：${esc(s.id)} · ${esc(sessionLabel)}：${esc(sessionTag)}</div>
        <div class="mono muted">PID ${s.pid}${entry.current ? (entry.alive ? " (进程存活)" : " (进程未运行)") : " (已解绑历史)"} · 分支 ${esc(s.branch)}${archived && s.removedAt ? ` · 归档于 ${esc(String(s.removedAt).slice(0, 19).replace("T", " "))}` : ""}</div>
        <div class="muted">工作区：${esc(s.worktree)} · 未关任务 ${entry.openTasks} · 历史参与任务 ${entry.totalTasks ?? entry.openTasks} · 活动工作树 ${entry.workspaces} · 待消费事件 ${entry.autoResume?.pendingEvents ?? 0}</div>
        ${entry.autoResume?.reason && !entry.autoResume?.enabled ? `<div class="muted">续跑/暂停说明：${esc(entry.autoResume.reason)}</div>` : ""}
      </div>
    `;
  }).join("");

  const emptyMsg = state.sideScope === "current"
    ? (state.sideQuery.trim() ? "没有匹配的当前绑定侧" : "当前项目暂无绑定侧")
    : (state.sideQuery.trim() ? "没有匹配的历史侧" : "暂无历史登记侧");

  const historyNote = state.sideScope === "history" && snap.historyHasMore
    ? `<div class="muted" style="text-align:center;">历史侧共匹配 ${snap.historyMatched} 条（已优先排前展示有角色名与任务记录的侧），当前展示前 ${sides.length} 条；可搜索侧名 / 侧 ID / Session ID 精确定位。</div>`
    : "";

  const unarchivedHistoryCount = counts.historyUnarchivedCount ?? 0;
  const archivedHistoryCount = counts.historyArchivedCount ?? 0;
  const selectedCount = state.selectedSideIds.size;
  const batchSelectControls = selectableSides.length > 0
    ? `<button class="btn" data-action="toggle-select-all-sides">${allVisibleSelected ? "取消全选" : "全选本页"}</button>${
        selectedCount > 0
          ? (state.confirmArchiveSelected
            ? `<button class="btn btn-danger" data-action="confirm-archive-selected">确认批量归档 (${selectedCount})</button><button class="btn" data-action="cancel-archive-selected">取消</button>`
            : `<button class="btn btn-danger" data-action="ask-archive-selected">批量归档 (${selectedCount})</button>`)
          : ""
      }`
    : "";

  const historyToolbar = state.sideScope === "history"
    ? `<div class="row">
        <div class="badges">
          <button class="btn ${state.historyFilter === "all" ? "btn-active" : ""}" data-history-filter="all">全部 (${counts.historyTotal})</button>
          <button class="btn ${state.historyFilter === "unarchived" ? "btn-active" : ""}" data-history-filter="unarchived">未归档 (${unarchivedHistoryCount})</button>
          <button class="btn ${state.historyFilter === "archived" ? "btn-active" : ""}" data-history-filter="archived">已归档 (${archivedHistoryCount})</button>
        </div>
        <div class="badges">
          ${batchSelectControls}
          ${unarchivedHistoryCount > 0
            ? (state.confirmArchiveHistory
              ? `<button class="btn btn-danger" data-action="confirm-archive-history">确认归档 (${unarchivedHistoryCount})</button><button class="btn" data-action="cancel-archive-history">取消</button>`
              : `<button class="btn btn-danger" data-action="ask-archive-history">一键归档 (${unarchivedHistoryCount})</button>`)
            : '<span class="pill pill-ok">已全部归档</span>'}
        </div>
      </div>`
    : (batchSelectControls ? `<div class="row"><div class="badges">${batchSelectControls}</div></div>` : "");

  const staleServerBanner = !snap.sideCounts
    ? `<div class="banner banner-danger"><strong>检测到后端 MCP Server 仍是旧进程</strong>：请打开左侧 Customizations → Pi CoWork 重启/刷新 MCP Server，或重启窗口后再点击右上角「刷新」，即可显示正确的当前绑定侧。</div>`
    : "";

  const bindSelfBanner = !snap.self && snap.canBindSelf
    ? `<div class="banner banner-info">
        <div class="row">
          <span><strong>当前会话未绑定 CoWork 侧</strong>（普通会话默认不参与协作）</span>
          <button class="btn btn-primary" data-action="bind-self">绑定当前会话</button>
        </div>
      </div>`
    : "";

  return `
    ${staleServerBanner}
    ${bindSelfBanner}
    <div class="banner banner-info">
      <div><strong>当前共绑定 ${counts.currentTotal} 侧 · 进程运行中 ${counts.liveCount ?? counts.availableCount} 侧</strong>（正常接单 ${counts.availableCount} · 运行中但续跑停 ${counts.autoPausedCount ?? 0} · 手动停单 ${counts.routingPausedCount ?? 0} · 已离线 ${counts.offlineCount}）· 历史登记 ${counts.historyTotal} 侧（未归档 ${unarchivedHistoryCount}）</div>
      ${rosterHtml}
    </div>
    <div class="row">
      <div class="badges">
        <button class="btn ${state.sideScope === "current" ? "btn-active" : ""}" data-side-scope="current">当前绑定 (${counts.currentTotal})</button>
        <button class="btn ${state.sideScope === "history" ? "btn-active" : ""}" data-side-scope="history">历史登记 (${counts.historyTotal})</button>
      </div>
      <input class="input" id="side-search-input" placeholder="搜索侧名 / 客户端 / 会话标题 / 侧 ID / Session…" value="${esc(state.sideQuery)}" />
    </div>
    ${historyToolbar}
    ${cards || `<div class="empty">${emptyMsg}</div>`}
    ${historyNote}
  `;
}

function renderBranchesTab(): string {
  const b = state.branchData;
  if (!b) return '<div class="empty">点击刷新加载本地/远端分支与工作区对账状态…</div>';
  const mainStatus = b.localMainStatus;
  const mainCard = mainStatus ? `
    <div class="card">
      <div class="row">
        <div><strong>本地 main 状态：</strong><span class="pill ${mainStatus.state === "current" ? "pill-ok" : mainStatus.state === "fast-forward-available" ? "pill-warn" : "pill-err"}">${esc(mainStatus.state)}</span></div>
        <button class="btn" data-action="sync-main">安全快进同步 main</button>
      </div>
      <div class="mono muted">remote main: ${esc(b.remote?.slice(0, 12) ?? "查询失败")} · ${esc(mainStatus.reason ?? "无阻塞")}</div>
    </div>
  ` : "";

  const subTabs = `
    <div class="row">
      <div class="badges">
        <button class="btn ${state.branchTab === "active" ? "btn-active" : ""}" data-branch-tab="active">活动 (${b.summary?.active ?? 0})</button>
        <button class="btn ${state.branchTab === "archive" ? "btn-active" : ""}" data-branch-tab="archive">归档 (${b.summary?.archived ?? 0})</button>
        <button class="btn ${state.branchTab === "remote" ? "btn-active" : ""}" data-branch-tab="remote">远端 (${b.summary?.remote ?? 0})</button>
      </div>
      ${state.branchTab === "active" && state.selectedBranches.size > 0
        ? (state.confirmCleanup
          ? `<div class="badges"><button class="btn btn-danger" data-action="apply-cleanup">确认清理所选 (${state.selectedBranches.size})</button><button class="btn" data-action="cancel-cleanup">取消</button></div>`
          : `<button class="btn btn-primary" data-action="ask-cleanup">清理所选 (${state.selectedBranches.size})</button>`)
        : ""}
    </div>
  `;

  let body = "";
  if (state.branchTab === "active") {
    body = (b.branches ?? []).map((item: any) => {
      const checked = state.selectedBranches.has(item.branch);
      return `
        <div class="card">
          <div class="row">
            <div class="badges">
              ${item.eligible ? `<input type="checkbox" data-branch-check="${esc(item.branch)}" ${checked ? "checked" : ""} />` : ""}
              <span class="mono"><strong>${esc(item.branch)}</strong></span>
              <span class="pill ${item.eligible ? "pill-ok" : "pill-warn"}">${item.eligible ? "待清理" : "保留"}</span>
              <span class="pill">${esc(item.state)}</span>
            </div>
            <span class="mono muted">${esc(item.tip?.slice(0, 10))}</span>
          </div>
          ${item.worktree ? `<div class="muted">检出工作树：${esc(item.worktree)}</div>` : ""}
          ${item.reasons?.length ? `<div class="muted">保留原因：${item.reasons.map(esc).join("；")}</div>` : '<div class="muted">满足全部安全收口条件，清理时保留永久归档 ref。</div>'}
        </div>
      `;
    }).join("") || '<div class="empty">除 main 外无活动本地分支</div>';
  } else if (state.branchTab === "archive") {
    body = (b.archives ?? []).map((item: any) => `
      <div class="card">
        <div class="row"><span class="mono">${esc(item.ref)}</span><span class="pill">${esc(item.kind)}</span></div>
        <div class="mono muted">tip ${esc(item.tip?.slice(0, 12))}${item.branch ? ` · 原分支 ${esc(item.branch)}` : ""}</div>
      </div>
    `).join("") || '<div class="empty">暂无归档引用</div>';
  } else {
    body = (b.remoteBranches ?? []).filter((r: any) => r.branch !== "refs/heads/main").map((item: any) => `
      <div class="card">
        <div class="row"><span class="mono">${esc(item.branch)}</span><span class="pill">远端保留</span></div>
        <div class="mono muted">tip ${esc(item.tip?.slice(0, 12))} · 未集成提交 ${item.unintegrated === null ? "未知" : item.unintegrated.length}</div>
      </div>
    `).join("") || '<div class="empty">无其他远端分支</div>';
  }

  return `${mainCard}${subTabs}${body}`;
}

function renderMemoryTab(): string {
  const data = state.memoryData;
  const draft = state.memoryDraft;
  if (!data || !draft) {
    return `<div class="empty">${state.loading ? "正在读取本机模型与记忆压缩配置…" : "点击「刷新」加载本机可用模型"}</div>`;
  }
  const budget = data.budget;
  const maxTokens = Math.max(1, Number(draft.maxTokensPerDay || 1));
  const tokenPct = budget ? Math.min(100, Math.round((budget.tokens / maxTokens) * 100)) : 0;
  const query = state.memorySearch.trim().toLowerCase();
  const allModels: any[] = Array.isArray(data.models) ? data.models : [];
  const filtered = query
    ? allModels.filter((m) =>
        String(m.ref).toLowerCase().includes(query)
        || String(m.name).toLowerCase().includes(query)
        || String(m.provider).toLowerCase().includes(query)
        || String(m.api).toLowerCase().includes(query))
    : allModels;

  const grouped = new Map<string, any[]>();
  for (const m of filtered) {
    const list = grouped.get(m.provider) ?? [];
    list.push(m);
    grouped.set(m.provider, list);
  }

  const customProfiles: any[] = Array.isArray(data.customProfiles) ? data.customProfiles : [];
  const customHtml = customProfiles.length ? `
    <div class="mem-card">
      <div class="mem-provider-title">已配置自定义 HTTP 档位</div>
      ${customProfiles.map((p) => {
        const ref = `profile:${p.key}`;
        const isPrimary = draft.primaryModel === ref;
        const isFallback = draft.fallbackModel === ref;
        return `
          <div class="mem-model-item ${isPrimary ? "selected-primary" : isFallback ? "selected-fallback" : ""}">
            <div class="mem-model-info">
              <span class="mem-model-ref">${esc(p.key)} (${esc(p.model)})</span>
              <span class="mem-model-sub">
                <span class="mem-pill">http/${esc(p.protocol)}</span>
                ${isPrimary ? '<span class="mem-pill primary">当前主模型</span>' : ""}
                ${isFallback ? '<span class="mem-pill fallback">当前备用</span>' : ""}
              </span>
            </div>
            <div class="toolbar">
              <button class="btn ${isPrimary ? "btn-active" : ""}" data-mem-primary="${esc(ref)}">设为主模型</button>
              <button class="btn ${isFallback ? "btn-active" : ""}" data-mem-fallback="${esc(ref)}">设为备用</button>
            </div>
          </div>`;
      }).join("")}
    </div>` : "";

  const providersHtml = grouped.size > 0
    ? [...grouped.entries()].map(([provider, list]) => `
        <div class="mem-card">
          <div class="mem-provider-title">${esc(provider)}（${list.length}）</div>
          ${list.map((m) => {
            const isPrimary = draft.primaryModel === m.ref;
            const isFallback = draft.fallbackModel === m.ref;
            return `
              <div class="mem-model-item ${isPrimary ? "selected-primary" : isFallback ? "selected-fallback" : ""} ${m.supported ? "" : "unsupported"}">
                <div class="mem-model-info">
                  <span class="mem-model-ref">${esc(m.ref)}</span>
                  <span class="mem-model-sub">
                    ${m.name && m.name !== m.id ? `<span>${esc(m.name)}</span>` : ""}
                    <span class="mem-pill">${esc(m.api)}</span>
                    ${m.isPiDefault ? '<span class="mem-pill default">Pi 默认</span>' : ""}
                    ${isPrimary ? '<span class="mem-pill primary">当前主模型</span>' : ""}
                    ${isFallback ? '<span class="mem-pill fallback">当前备用</span>' : ""}
                    ${!m.supported ? `<span class="mem-pill warn">${esc(m.unsupportedReason || "暂不支持")}</span>` : ""}
                  </span>
                </div>
                <div class="toolbar">
                  <button class="btn ${isPrimary ? "btn-active" : ""}" data-mem-primary="${esc(m.ref)}" ${m.supported ? "" : "disabled"}>设为主模型</button>
                  <button class="btn ${isFallback ? "btn-active" : ""}" data-mem-fallback="${esc(m.ref)}" ${m.supported ? "" : "disabled"}>设为备用</button>
                </div>
              </div>`;
          }).join("")}
        </div>`).join("")
    : `<div class="empty">${allModels.length ? "没有匹配筛选条件的本机模型" : "未在 ~/.pi/agent/models.json 发现本机模型，可在上方手动填写 provider/model。"}</div>`;

  return `
    <div class="mem-section">
      <div class="mem-card">
        <div class="mem-row">
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-weight:600">
            <input type="checkbox" id="mem-enabled" ${draft.enabled ? "checked" : ""} />
            启用后台记忆压缩（改完保存即刻热生效，无需重启）
          </label>
          <div class="toolbar">
            <button class="btn btn-primary" data-action="save-memory-config" ${state.memorySaving ? "disabled" : ""}>${state.memorySaving ? "保存中…" : "保存配置"}</button>
          </div>
        </div>
        ${data.gap ? `<div class="banner banner-danger">${esc(data.gap)}</div>` : ""}
        <div class="mem-form-grid">
          <label class="mem-field">
            <span>主模型 (provider/model)</span>
            <input id="mem-primary-input" value="${esc(draft.primaryModel)}" placeholder="例如 cpr/gpt-6.1-sol-fast" />
          </label>
          <label class="mem-field">
            <span>备用模型（可选，主模型失败时回退）</span>
            <div style="display:flex;gap:4px">
              <input id="mem-fallback-input" style="flex:1;min-width:0" value="${esc(draft.fallbackModel)}" placeholder="留空表示不启用备用" />
              ${draft.fallbackModel ? `<button class="btn" type="button" data-action="clear-memory-fallback" title="清空备用模型">清空</button>` : ""}
            </div>
          </label>
        </div>
        <div class="mem-form-grid">
          <label class="mem-field"><span>每日调用上限</span><input id="mem-max-calls" type="number" min="0" max="100000" value="${esc(draft.maxCallsPerDay)}" /></label>
          <label class="mem-field"><span>每日保守预算 (tokens)</span><input id="mem-max-tokens" type="number" min="0" max="100000000" step="10000" value="${esc(draft.maxTokensPerDay)}" /></label>
          <label class="mem-field"><span>并发上限</span><input id="mem-max-conc" type="number" min="1" max="16" value="${esc(draft.maxConcurrency)}" /></label>
          <label class="mem-field"><span>单次输入上限</span><input id="mem-max-in" type="number" min="1000" max="100000" step="1000" value="${esc(draft.maxInputTokens)}" /></label>
          <label class="mem-field"><span>单次输出上限</span><input id="mem-max-out" type="number" min="256" max="16000" step="100" value="${esc(draft.maxOutputTokens)}" /></label>
        </div>
        ${budget ? `
          <div style="display:flex;flex-direction:column;gap:4px">
            <div class="mem-row" style="font-size:11px;color:var(--color-text-secondary,#94a3b8)">
              <span>今日保守账本（${esc(budget.utcDay)} UTC）：${esc(budget.calls)} / ${esc(draft.maxCallsPerDay)} 次 · ${esc(budget.tokens.toLocaleString())} / ${esc(draft.maxTokensPerDay.toLocaleString())} tokens</span>
              <span>运行中 ${esc(budget.active)}</span>
            </div>
            <div class="mem-meter"><span style="width:${tokenPct}%"></span></div>
          </div>` : ""}
        <div class="mem-path">配置文件：${esc(data.configPath)}${data.modelsSourcePath ? ` · 本机模型来源：${esc(data.modelsSourcePath)}` : ""}</div>
      </div>

      <div class="mem-row">
        <span style="font-weight:600;font-size:12px">本机可用模型（共 ${allModels.length} 个）</span>
        <input class="input" id="mem-search-input" style="max-width:240px" placeholder="搜索模型 / 供应商 / 协议…" value="${esc(state.memorySearch)}" />
      </div>
      ${customHtml}
      ${providersHtml}
    </div>
  `;
}

function render(resetScroll = false): void {
  const root = document.getElementById("root");
  if (!root) return;
  const prevContent = root.querySelector<HTMLElement>(".content");
  const savedScrollTop = resetScroll ? 0 : (prevContent?.scrollTop ?? 0);
  const snap = state.snapshot;
  const channelName = snap?.channel?.name || "Pi CoWork";
  const selfTitleHint = snap?.selfConversationTitle
    ? ` (${snap.selfConversationTitle.length > 28 ? `${snap.selfConversationTitle.slice(0, 28)}…` : snap.selfConversationTitle})`
    : "";
  const selfName = snap?.self?.name ? `本侧: ${snap.self.name}${selfTitleHint}` : "未注册本侧 · 只读总览";
  const channels: any[] = snap?.channels ?? [];

  const subbar = state.tab === "tasks" && state.selectedTaskId === null ? `
    <div class="subbar">
      <button class="btn ${state.scope === "own" ? "btn-active" : ""}" data-scope="own">本侧任务</button>
      <button class="btn ${state.scope === "project" ? "btn-active" : ""}" data-scope="project">全项目总览</button>
      <select class="select" id="sort-select">
        <option value="pending" ${state.sort === "pending" ? "selected" : ""}>待处理优先</option>
        <option value="reviewed" ${state.sort === "reviewed" ? "selected" : ""}>已验收优先</option>
        <option value="id" ${state.sort === "id" ? "selected" : ""}>编号升序</option>
      </select>
      <input class="input" id="search-input" placeholder="筛选编号/标题/侧名…" value="${esc(state.query)}" />
    </div>
  ` : "";

  root.innerHTML = `
    <div class="topbar">
      <div class="brand">
        <span class="brand-dot"></span>
        <span class="brand-title">${esc(channelName)}</span>
        <span class="brand-meta">${esc(selfName)}</span>
      </div>
      <div class="toolbar">
        ${channels.length > 1 ? `<select class="select" id="channel-select">${channels.map((c) => `<option value="${esc(c.id)}" ${c.id === state.channelId ? "selected" : ""}>${esc(c.name)}</option>`).join("")}</select>` : ""}
        ${snap?.canBindSelf && !snap?.self ? `<button class="btn btn-primary" data-action="bind-self">绑定本会话</button>` : ""}
        ${state.canSendMessage ? `<button class="btn ${state.autoPush ? "btn-active" : ""}" data-action="toggle-push" ${!state.sideId ? 'disabled title="当前会话尚未在该项目注册为协作侧"' : ""}>${state.autoPush ? "自动唤醒: 开" : "自动唤醒: 关"}</button>` : ""}
        <button class="btn" data-action="refresh" ${state.loading ? "disabled" : ""}>${state.loading ? "刷新中…" : "刷新"}</button>
      </div>
    </div>
    <div class="tabs">
      <button class="tab ${state.tab === "tasks" ? "active" : ""}" data-tab="tasks">任务看板</button>
      <button class="tab ${state.tab === "sides" ? "active" : ""}" data-tab="sides">项目侧${snap?.sideCounts ? ` (${snap.sideCounts.currentTotal})` : ""}</button>
      <button class="tab ${state.tab === "branches" ? "active" : ""}" data-tab="branches">分支收口</button>
      <button class="tab ${state.tab === "memory" ? "active" : ""}" data-tab="memory">记忆模型</button>
    </div>
    ${subbar}
    <div class="content">
      ${state.error ? `<div class="banner banner-danger">${esc(state.error)}</div>` : ""}
      ${state.toast ? `<div class="banner ${state.toast.kind === "danger" ? "banner-danger" : "banner-info"}">${esc(state.toast.text)}</div>` : ""}
      ${state.tab === "tasks" ? renderTasksTab() : state.tab === "sides" ? renderSidesTab() : state.tab === "branches" ? renderBranchesTab() : renderMemoryTab()}
    </div>
  `;

  const nextContent = root.querySelector<HTMLElement>(".content");
  if (nextContent && savedScrollTop > 0) {
    nextContent.scrollTop = savedScrollTop;
  }

  bindEvents(root);
}

function bindEvents(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>("[data-tab]").forEach((el) => {
    el.onclick = () => {
      state.tab = el.dataset.tab as TabKind;
      state.selectedTaskId = null;
      if (state.tab === "branches" && !state.branchData) void refreshBranches();
      else if (state.tab === "memory" && !state.memoryData) void refreshMemoryConfig();
      else render(true);
    };
  });
  root.querySelectorAll<HTMLElement>("[data-scope]").forEach((el) => {
    el.onclick = () => {
      state.scope = el.dataset.scope as "own" | "project";
      render(true);
      void refreshSnapshot();
    };
  });
  root.querySelectorAll<HTMLElement>("[data-side-scope]").forEach((el) => {
    el.onclick = () => {
      state.sideScope = el.dataset.sideScope as SideScope;
      state.confirmArchiveSideId = null;
      state.confirmArchiveHistory = false;
      state.confirmArchiveSelected = false;
      state.selectedSideIds.clear();
      render(true);
      void refreshSnapshot();
    };
  });
  root.querySelectorAll<HTMLElement>("[data-history-filter]").forEach((el) => {
    el.onclick = () => {
      state.historyFilter = el.dataset.historyFilter as HistoryFilter;
      state.confirmArchiveHistory = false;
      state.confirmArchiveSelected = false;
      state.selectedSideIds.clear();
      render(true);
      void refreshSnapshot();
    };
  });
  root.querySelectorAll<HTMLInputElement>("[data-side-check]").forEach((el) => {
    el.onchange = () => {
      const id = el.dataset.sideCheck!;
      if (el.checked) state.selectedSideIds.add(id);
      else state.selectedSideIds.delete(id);
      state.confirmArchiveSelected = false;
      render();
    };
  });
  root.querySelectorAll<HTMLElement>("[data-branch-tab]").forEach((el) => {
    el.onclick = () => {
      state.branchTab = el.dataset.branchTab as BranchSubTab;
      render(true);
    };
  });
  root.querySelectorAll<HTMLElement>("[data-task-id]").forEach((el) => {
    el.onclick = () => {
      state.selectedTaskId = Number(el.dataset.taskId);
      render(true);
    };
  });
  root.querySelectorAll<HTMLInputElement>("[data-branch-check]").forEach((el) => {
    el.onchange = () => {
      const name = el.dataset.branchCheck!;
      if (el.checked) state.selectedBranches.add(name);
      else state.selectedBranches.delete(name);
      state.confirmCleanup = false;
      render();
    };
  });

  const sortSelect = root.querySelector<HTMLSelectElement>("#sort-select");
  if (sortSelect) sortSelect.onchange = () => { state.sort = sortSelect.value as any; void refreshSnapshot(); };

  const channelSelect = root.querySelector<HTMLSelectElement>("#channel-select");
  if (channelSelect) channelSelect.onchange = () => {
    state.channelId = channelSelect.value;
    state.cwd = "";
    state.sideId = "";
    state.pinnedSide = false;
    state.renamingSideId = null;
    state.renameDraft = "";
    state.scope = "project";
    state.sideScope = "current";
    state.sideQuery = "";
    state.selectedSideIds.clear();
    state.confirmArchiveSideId = null;
    state.confirmArchiveHistory = false;
    state.confirmArchiveSelected = false;
    state.selectedTaskId = null;
    state.branchData = null;
    render(true);
    void refreshSnapshot(true).then(() => {
      if (state.tab === "branches") void refreshBranches();
    });
  };

  const searchInput = root.querySelector<HTMLInputElement>("#search-input");
  if (searchInput) searchInput.oninput = () => {
    state.query = searchInput.value;
    render();
    const nextInput = document.getElementById("search-input") as HTMLInputElement | null;
    if (nextInput) { nextInput.focus(); nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length); }
  };

  const sideSearchInput = root.querySelector<HTMLInputElement>("#side-search-input");
  if (sideSearchInput) {
    sideSearchInput.onkeydown = (ev) => {
      if (ev.key === "Enter") {
        state.sideQuery = sideSearchInput.value;
        void refreshSnapshot();
      }
    };
    sideSearchInput.oninput = () => {
      state.sideQuery = sideSearchInput.value;
      if (state.sideScope === "current") {
        void refreshSnapshot().then(() => {
          const nextInput = document.getElementById("side-search-input") as HTMLInputElement | null;
          if (nextInput) { nextInput.focus(); nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length); }
        });
      }
    };
  }

  const renameInput = root.querySelector<HTMLInputElement>("#rename-side-input");
  if (renameInput) {
    renameInput.oninput = () => { state.renameDraft = renameInput.value; };
    renameInput.onkeydown = (ev) => {
      if (ev.key === "Enter") {
        const saveBtn = root.querySelector<HTMLElement>('[data-action="confirm-rename"]');
        saveBtn?.click();
      } else if (ev.key === "Escape") {
        state.renamingSideId = null;
        state.renameDraft = "";
        render();
      }
    };
  }

  root.querySelectorAll<HTMLElement>("[data-action]").forEach((el) => {
    el.onclick = async () => {
      const action = el.dataset.action;
      if (action === "refresh") {
        if (state.tab === "branches") await refreshBranches();
        else if (state.tab === "memory") await refreshMemoryConfig();
        else await refreshSnapshot(false, !state.pinnedSide);
      } else if (action === "save-memory-config") {
        await saveMemoryConfig();
      } else if (action === "clear-memory-fallback") {
        if (state.memoryDraft) {
          state.memoryDraft.fallbackModel = "";
          render();
        }
      } else if (action === "bind-self") {
        try {
          const hostConvId = getHostConversationId();
          const res = await callAppTool("cowork_app_action", {
            ...(state.cwd ? { cwd: state.cwd } : {}),
            ...(state.channelId ? { channelId: state.channelId } : {}),
            ...(hostConvId ? { conversationId: hostConvId } : {}),
            action: "bind_self",
          });
          state.pinnedSide = false;
          if (res?.self?.id) state.sideId = res.self.id;
          if (res?.channel?.id) state.channelId = res.channel.id;
          setToast(`已将当前会话绑定为 CoWork 侧「${res?.self?.name || res?.self?.id || "Antigravity"}」`);
          await refreshSnapshot(false, true);
        } catch (err) { setToast(String(err), "danger"); }
      } else if (action === "jump-conv") {
        const convId = el.dataset.convId || "";
        if (convId) getSidecarBridge()?.ui?.toggleConversation?.(convId);
      } else if (action === "select-side") {
        const targetId = el.dataset.sideId || "";
        const targetName = el.dataset.sideName || targetId;
        if (targetId) {
          state.sideId = targetId;
          state.pinnedSide = true;
          setToast(`已切换本侧视角为「${targetName}」`);
          await refreshSnapshot(false);
        }
      } else if (action === "ask-rename") {
        state.renamingSideId = el.dataset.sideId ?? null;
        state.renameDraft = el.dataset.sideName ?? "";
        render();
        const input = document.getElementById("rename-side-input") as HTMLInputElement | null;
        if (input) { input.focus(); input.select(); }
      } else if (action === "cancel-rename") {
        state.renamingSideId = null;
        state.renameDraft = "";
        render();
      } else if (action === "confirm-rename") {
        try {
          const targetId = el.dataset.sideId || state.renamingSideId || "";
          const nextName = state.renameDraft.trim();
          if (!nextName) { setToast("请输入有效的侧名", "danger"); return; }
          await callAppTool("cowork_app_action", {
            cwd: state.cwd,
            ...(state.channelId ? { channelId: state.channelId } : {}),
            ...(state.sideId ? { sideId: state.sideId } : {}),
            action: "rename_side",
            targetId,
            name: nextName,
          });
          state.renamingSideId = null;
          state.renameDraft = "";
          setToast(`已重命名为「${nextName}」`);
          await refreshSnapshot();
        } catch (err) { setToast(String(err), "danger"); }
      } else if (action === "back-list") {
        state.selectedTaskId = null;
        render();
      } else if (action === "toggle-push") {
        toggleAutoPush(!state.autoPush);
      } else if (action === "toggle-auto") {
        try {
          const enabled = el.dataset.enabled === "1";
          const targetId = el.dataset.sideId || state.sideId;
          const targetName = el.dataset.sideName || targetId;
          await callAppTool("cowork_app_action", {
            cwd: state.cwd,
            ...(state.channelId ? { channelId: state.channelId } : {}),
            ...(state.sideId ? { sideId: state.sideId } : {}),
            action: "toggle_auto",
            targetId,
            enabled,
          });
          setToast(enabled ? `已恢复「${targetName}」继续执行并允许接单` : `已暂停「${targetName}」执行：停止接收新转交并已通知相关等待侧`);
          await refreshSnapshot();
        } catch (err) { setToast(String(err), "danger"); }
      } else if (action === "ask-archive") {
        state.confirmArchiveSideId = el.dataset.sideId ?? null;
        render();
      } else if (action === "cancel-archive") {
        state.confirmArchiveSideId = null;
        render();
      } else if (action === "confirm-archive") {
        try {
          const targetName = el.dataset.sideName || el.dataset.sideId || "";
          await callAppTool("cowork_app_action", {
            cwd: state.cwd,
            ...(state.channelId ? { channelId: state.channelId } : {}),
            ...(state.sideId ? { sideId: state.sideId } : {}),
            action: "archive_side",
            targetId: el.dataset.sideId,
            expectedSessionId: el.dataset.sessionId,
            reason: "Archived from Antigravity Pi CoWork board",
          });
          state.confirmArchiveSideId = null;
          setToast(`已归档「${targetName}」：停止接单并已通知相关等待侧，原任务与提交历史保留。`);
          await refreshSnapshot();
        } catch (err) { setToast(String(err), "danger"); }
      } else if (action === "restore-side") {
        try {
          const targetId = el.dataset.sideId;
          const targetName = el.dataset.sideName || targetId || "";
          await callAppTool("cowork_app_action", {
            cwd: state.cwd,
            ...(state.channelId ? { channelId: state.channelId } : {}),
            ...(state.sideId ? { sideId: state.sideId } : {}),
            action: "restore_side",
            targetId,
            reason: "Restored from Antigravity Pi CoWork board",
          });
          setToast(`已取消归档「${targetName}」，可恢复原会话或通过 cowork_takeover 接管继续使用。`);
          await refreshSnapshot();
        } catch (err) { setToast(String(err), "danger"); }
      } else if (action === "toggle-select-all-sides") {
        const selectable = (state.snapshot?.sides ?? []).filter((e: any) => !e.side?.removedAt);
        const allSelected = selectable.length > 0 && selectable.every((e: any) => state.selectedSideIds.has(e.side.id));
        if (allSelected) {
          for (const e of selectable) state.selectedSideIds.delete(e.side.id);
        } else {
          for (const e of selectable) state.selectedSideIds.add(e.side.id);
        }
        state.confirmArchiveSelected = false;
        render();
      } else if (action === "ask-archive-selected") {
        state.confirmArchiveSelected = true;
        render();
      } else if (action === "cancel-archive-selected") {
        state.confirmArchiveSelected = false;
        render();
      } else if (action === "confirm-archive-selected") {
        try {
          const sideIds = [...state.selectedSideIds];
          const res = await callAppTool("cowork_app_action", {
            cwd: state.cwd,
            ...(state.channelId ? { channelId: state.channelId } : {}),
            ...(state.sideId ? { sideId: state.sideId } : {}),
            action: "archive_sides_batch",
            sideIds,
            reason: "Batch archived selected sides from Antigravity Pi CoWork board",
          });
          state.selectedSideIds.clear();
          state.confirmArchiveSelected = false;
          setToast(`已批量归档 ${res?.archivedCount ?? 0} 个选中侧，原任务与提交历史完整保留。`);
          await refreshSnapshot();
        } catch (err) { setToast(String(err), "danger"); }
      } else if (action === "ask-archive-history") {
        state.confirmArchiveHistory = true;
        render();
      } else if (action === "cancel-archive-history") {
        state.confirmArchiveHistory = false;
        render();
      } else if (action === "confirm-archive-history") {
        try {
          const res = await callAppTool("cowork_app_action", {
            cwd: state.cwd,
            ...(state.channelId ? { channelId: state.channelId } : {}),
            ...(state.sideId ? { sideId: state.sideId } : {}),
            action: "archive_history_batch",
            ...(state.sideQuery.trim() ? { query: state.sideQuery.trim() } : {}),
            reason: "Batch archived inactive historical sides from Antigravity Pi CoWork board",
          });
          state.confirmArchiveHistory = false;
          setToast(`已一键归档 ${res?.archivedCount ?? 0} 个历史侧${res?.skippedAliveCount ? `（跳过 ${res.skippedAliveCount} 个仍存活/活跃侧）` : ""}，所有任务与提交历史完整保留。`);
          await refreshSnapshot();
        } catch (err) { setToast(String(err), "danger"); }
      } else if (action === "sync-main") {
        try {
          const res = await callAppTool("cowork_app_action", { cwd: state.cwd, action: "sync_main" });
          setToast(`本地 main 同步结果：${res?.localMain?.state ?? "done"}${res?.localMain?.reason ? `（${res.localMain.reason}）` : ""}`);
          await refreshBranches();
        } catch (err) { setToast(String(err), "danger"); }
      } else if (action === "ask-cleanup") {
        state.confirmCleanup = true;
        render();
      } else if (action === "cancel-cleanup") {
        state.confirmCleanup = false;
        render();
      } else if (action === "apply-cleanup") {
        try {
          const targets = (state.branchData?.branches ?? [])
            .filter((item: any) => state.selectedBranches.has(item.branch))
            .map((item: any) => ({ branch: item.branch, expectedTip: item.tip }));
          const res = await callAppTool("cowork_app_action", {
            cwd: state.cwd,
            ...(state.sideId ? { sideId: state.sideId } : {}),
            action: "cleanup_branches",
            targets,
            note: "Confirmed closeout in Antigravity Pi CoWork branch panel",
          });
          setToast(`已清理 ${res?.cleanup?.retired ?? 0} 个分支，保留 ${res?.cleanup?.retained ?? 0} 个分支。`);
          await refreshBranches();
        } catch (err) { setToast(String(err), "danger"); }
      }
    };
  });
  const memEnabled = root.querySelector<HTMLInputElement>("#mem-enabled");
  if (memEnabled && state.memoryDraft) {
    memEnabled.onchange = () => { state.memoryDraft!.enabled = memEnabled.checked; render(); };
  }
  const memPrimary = root.querySelector<HTMLInputElement>("#mem-primary-input");
  if (memPrimary && state.memoryDraft) {
    memPrimary.oninput = () => { state.memoryDraft!.primaryModel = memPrimary.value; };
  }
  const memFallback = root.querySelector<HTMLInputElement>("#mem-fallback-input");
  if (memFallback && state.memoryDraft) {
    memFallback.oninput = () => { state.memoryDraft!.fallbackModel = memFallback.value; };
  }
  const bindNum = (id: string, key: keyof MemoryDraft) => {
    const input = root.querySelector<HTMLInputElement>(id);
    if (input && state.memoryDraft) {
      input.oninput = () => { (state.memoryDraft as any)[key] = Number(input.value); };
    }
  };
  bindNum("#mem-max-calls", "maxCallsPerDay");
  bindNum("#mem-max-tokens", "maxTokensPerDay");
  bindNum("#mem-max-conc", "maxConcurrency");
  bindNum("#mem-max-in", "maxInputTokens");
  bindNum("#mem-max-out", "maxOutputTokens");

  const memSearch = root.querySelector<HTMLInputElement>("#mem-search-input");
  if (memSearch) {
    memSearch.oninput = () => {
      state.memorySearch = memSearch.value;
      render();
      const next = document.getElementById("mem-search-input") as HTMLInputElement | null;
      if (next) { next.focus(); next.setSelectionRange(next.value.length, next.value.length); }
    };
  }
  root.querySelectorAll<HTMLElement>("[data-mem-primary]").forEach((el) => {
    el.onclick = () => {
      if (!state.memoryDraft) return;
      const ref = el.dataset.memPrimary || "";
      state.memoryDraft.primaryModel = ref;
      if (state.memoryDraft.fallbackModel === ref) state.memoryDraft.fallbackModel = "";
      state.memoryDraft.enabled = true;
      render();
    };
  });
  root.querySelectorAll<HTMLElement>("[data-mem-fallback]").forEach((el) => {
    el.onclick = () => {
      if (!state.memoryDraft) return;
      const ref = el.dataset.memFallback || "";
      if (state.memoryDraft.primaryModel === ref) {
        setToast("该模型已是主模型，不能同时设为备用模型", "danger");
        return;
      }
      state.memoryDraft.fallbackModel = state.memoryDraft.fallbackModel === ref ? "" : ref;
      render();
    };
  });
}

// Register all handlers before connect() per MCP Apps SDK contract.
app.ontoolinput = ({ arguments: args }) => {
  const view = (args as any)?.view;
  if (view === "tasks" || view === "sides" || view === "branches" || view === "memory") state.tab = view;
  render();
};

app.ontoolresult = (result) => {
  const payload = parseToolPayload(result);
  if (payload?.cwd) state.cwd = payload.cwd;
  if (payload?.channelId) state.channelId = payload.channelId;
  if (payload?.sideId) {
    state.sideId = payload.sideId;
    state.pinnedSide = false;
  }
  if (payload?.view && ["tasks", "sides", "branches", "memory"].includes(payload.view)) state.tab = payload.view;
  if (state.tab === "memory") void refreshMemoryConfig();
  void refreshSnapshot();
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot(): Promise<void> {
  try {
    const sidecar = getSidecarBridge();
    if (sidecar) {
      const hostConvId = getHostConversationId();
      state.canSendMessage = Boolean(hostConvId && sidecar.agent?.sendMessage);
      try {
        const uris = typeof sidecar.getWorkspaceUris === "function"
          ? await Promise.race([
              sidecar.getWorkspaceUris(),
              new Promise((r) => window.setTimeout(() => r([]), 250)),
            ])
          : [];
        if (Array.isArray(uris) && typeof uris[0] === "string" && uris[0].trim()) {
          state.cwd = uris[0].trim();
        }
      } catch {}
      await refreshSnapshot();
      return;
    }
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    state.canSendMessage = Boolean((app.getHostCapabilities() as any)?.message);
    await refreshSnapshot();
  } catch (err) {
    state.loading = false;
    state.error = `连接宿主失败：${err instanceof Error ? err.message : String(err)}`;
    render();
  }
}

void boot();
