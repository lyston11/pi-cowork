import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

type TabKind = "tasks" | "sides" | "branches";
type BranchSubTab = "active" | "archive" | "remote";

interface BoardState {
  tab: TabKind;
  scope: "own" | "project";
  sort: "pending" | "reviewed" | "id";
  branchTab: BranchSubTab;
  query: string;
  cwd: string;
  channelId: string;
  sideId: string;
  loading: boolean;
  error: string | null;
  toast: { text: string; kind: "info" | "danger" } | null;
  snapshot: any | null;
  branchData: any | null;
  selectedTaskId: number | null;
  selectedBranches: Set<string>;
  confirmArchiveSideId: string | null;
  confirmCleanup: boolean;
  autoPush: boolean;
  canSendMessage: boolean;
}

const state: BoardState = {
  tab: "tasks",
  scope: "project",
  sort: "pending",
  branchTab: "active",
  query: "",
  cwd: "",
  channelId: "",
  sideId: "",
  loading: true,
  error: null,
  toast: null,
  snapshot: null,
  branchData: null,
  selectedTaskId: null,
  selectedBranches: new Set(),
  confirmArchiveSideId: null,
  confirmCleanup: false,
  autoPush: false,
  canSendMessage: false,
};

const app = new App({ name: "Pi CoWork Board", version: "5.4.10" }, {});
let pollTimer: number | undefined;
let polling = false;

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
  const res = await app.callServerTool({ name, arguments: args });
  const data = parseToolPayload(res);
  if (res?.isError) {
    throw new Error(data?.error || res?.content?.[0]?.text || `Tool ${name} failed`);
  }
  return data;
}

async function refreshSnapshot(): Promise<void> {
  state.loading = true;
  state.error = null;
  render();
  try {
    const data = await callAppTool("cowork_app_snapshot", {
      ...(state.cwd ? { cwd: state.cwd } : {}),
      ...(state.channelId ? { channelId: state.channelId } : {}),
      ...(state.sideId ? { sideId: state.sideId } : {}),
      scope: state.scope,
      sort: state.sort,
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
  try {
    const data = await callAppTool("cowork_app_branches", {
      ...(state.cwd ? { cwd: state.cwd } : {}),
      ...(state.sideId ? { sideId: state.sideId } : {}),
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
        const res = await callAppTool("cowork_app_poll_resume", { cwd: state.cwd, ...(state.sideId ? { sideId: state.sideId } : {}) });
        if (res?.hasEvents && res.message) {
          await app.sendMessage({ role: "user", content: [{ type: "text", text: res.message }] });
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
    return `<div class="empty">
      <div><strong>当前 Antigravity 会话尚未在 ${esc(snap.channel?.name ?? "本项目")} 注册为协作侧</strong></div>
      <div class="muted" style="margin-top:6px;">因此暂无「本侧任务」。在该项目对话中发送任意消息或调用 <code>cowork_*</code> 工具后会自动注册；也可点击上方「全项目总览」查看全部 Pi 侧任务。</div>
    </div>`;
  }

  return `${banner}${actionCards}${taskCards || '<div class="empty">当前视图下暂无任务</div>'}`;
}

function renderSidesTab(): string {
  const snap = state.snapshot;
  if (!snap) return '<div class="empty">暂无侧信息</div>';
  const sides: any[] = snap.sides ?? [];
  const currentId = snap.self?.id;
  const liveCount = sides.filter((s) => s.alive && !s.side.removedAt).length;
  const activeCount = sides.filter((s) => s.current && !s.side.removedAt).length;

  const cards = sides.map((entry) => {
    const s = entry.side;
    const isSelf = s.id === currentId;
    const archived = !!s.removedAt;
    const statusPill = archived
      ? '<span class="pill pill-p3">已归档</span>'
      : entry.alive
        ? '<span class="pill pill-ok">进程存活</span>'
        : '<span class="pill pill-warn">已离线</span>';
    const confirming = state.confirmArchiveSideId === s.id;
    return `
      <div class="card">
        <div class="row">
          <div class="badges">
            <strong>${esc(s.name)}</strong>
            ${isSelf ? '<span class="pill pill-p2">当前会话</span>' : ""}
            ${statusPill}
            <span class="pill">续跑:${entry.autoResume?.enabled ? "开" : "停"}</span>
          </div>
          <div class="badges">
            ${!archived && isSelf ? `<button class="btn" data-action="toggle-auto" data-enabled="${entry.autoResume?.enabled ? "0" : "1"}">${entry.autoResume?.enabled ? "暂停续跑" : "恢复续跑"}</button>` : ""}
            ${!archived ? (confirming
              ? `<button class="btn btn-danger" data-action="confirm-archive" data-side-id="${esc(s.id)}" data-session-id="${esc(s.sessionId)}">确认归档</button><button class="btn" data-action="cancel-archive">取消</button>`
              : `<button class="btn" data-action="ask-archive" data-side-id="${esc(s.id)}">归档</button>`) : ""}
          </div>
        </div>
        <div class="mono muted">${esc(s.id)} · PID ${s.pid} · 分支 ${esc(s.branch)}</div>
        <div class="muted">工作区：${esc(s.worktree)} · 未关任务 ${entry.openTasks} · 活动工作树 ${entry.workspaces}</div>
      </div>
    `;
  }).join("");

  return `
    <div class="banner banner-info">当前绑定 ${activeCount} 侧 · 进程存活 ${liveCount} 侧 · 历史及总计 ${sides.length} 侧</div>
    ${cards || '<div class="empty">暂无已登记侧</div>'}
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

function render(): void {
  const root = document.getElementById("root");
  if (!root) return;
  const snap = state.snapshot;
  const channelName = snap?.channel?.name || "Pi CoWork";
  const selfName = snap?.self?.name ? `本侧: ${snap.self.name}` : "未注册本侧 · 只读总览";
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
        ${state.canSendMessage ? `<button class="btn ${state.autoPush ? "btn-active" : ""}" data-action="toggle-push" ${!state.sideId ? 'disabled title="当前会话尚未在该项目注册为协作侧"' : ""}>${state.autoPush ? "自动唤醒: 开" : "自动唤醒: 关"}</button>` : ""}
        <button class="btn" data-action="refresh" ${state.loading ? "disabled" : ""}>${state.loading ? "刷新中…" : "刷新"}</button>
      </div>
    </div>
    <div class="tabs">
      <button class="tab ${state.tab === "tasks" ? "active" : ""}" data-tab="tasks">任务看板</button>
      <button class="tab ${state.tab === "sides" ? "active" : ""}" data-tab="sides">项目侧</button>
      <button class="tab ${state.tab === "branches" ? "active" : ""}" data-tab="branches">分支收口</button>
    </div>
    ${subbar}
    <div class="content">
      ${state.error ? `<div class="banner banner-danger">${esc(state.error)}</div>` : ""}
      ${state.toast ? `<div class="banner ${state.toast.kind === "danger" ? "banner-danger" : "banner-info"}">${esc(state.toast.text)}</div>` : ""}
      ${state.tab === "tasks" ? renderTasksTab() : state.tab === "sides" ? renderSidesTab() : renderBranchesTab()}
    </div>
  `;

  bindEvents(root);
}

function bindEvents(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>("[data-tab]").forEach((el) => {
    el.onclick = () => {
      state.tab = el.dataset.tab as TabKind;
      state.selectedTaskId = null;
      if (state.tab === "branches" && !state.branchData) void refreshBranches();
      else render();
    };
  });
  root.querySelectorAll<HTMLElement>("[data-scope]").forEach((el) => {
    el.onclick = () => {
      state.scope = el.dataset.scope as "own" | "project";
      void refreshSnapshot();
    };
  });
  root.querySelectorAll<HTMLElement>("[data-branch-tab]").forEach((el) => {
    el.onclick = () => {
      state.branchTab = el.dataset.branchTab as BranchSubTab;
      render();
    };
  });
  root.querySelectorAll<HTMLElement>("[data-task-id]").forEach((el) => {
    el.onclick = () => {
      state.selectedTaskId = Number(el.dataset.taskId);
      render();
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
    state.scope = "project";
    state.selectedTaskId = null;
    state.branchData = null;
    void refreshSnapshot().then(() => {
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

  root.querySelectorAll<HTMLElement>("[data-action]").forEach((el) => {
    el.onclick = async () => {
      const action = el.dataset.action;
      if (action === "refresh") {
        if (state.tab === "branches") await refreshBranches();
        else await refreshSnapshot();
      } else if (action === "back-list") {
        state.selectedTaskId = null;
        render();
      } else if (action === "toggle-push") {
        toggleAutoPush(!state.autoPush);
      } else if (action === "toggle-auto") {
        try {
          const enabled = el.dataset.enabled === "1";
          await callAppTool("cowork_app_action", { cwd: state.cwd, ...(state.sideId ? { sideId: state.sideId } : {}), action: "toggle_auto", enabled });
          setToast(enabled ? "已恢复本侧自动续跑" : "已暂停本侧自动续跑");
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
          await callAppTool("cowork_app_action", {
            cwd: state.cwd,
            ...(state.sideId ? { sideId: state.sideId } : {}),
            action: "archive_side",
            targetId: el.dataset.sideId,
            expectedSessionId: el.dataset.sessionId,
            reason: "Archived from Antigravity Pi CoWork board",
          });
          state.confirmArchiveSideId = null;
          setToast("侧已归档，原任务与提交历史保留。");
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
}

// Register all handlers before connect() per MCP Apps SDK contract.
app.ontoolinput = ({ arguments: args }) => {
  const view = (args as any)?.view;
  if (view === "tasks" || view === "sides" || view === "branches") state.tab = view;
  render();
};

app.ontoolresult = (result) => {
  const payload = parseToolPayload(result);
  if (payload?.cwd) state.cwd = payload.cwd;
  if (payload?.channelId) state.channelId = payload.channelId;
  if (payload?.sideId) state.sideId = payload.sideId;
  if (payload?.view && ["tasks", "sides", "branches"].includes(payload.view)) state.tab = payload.view;
  void refreshSnapshot();
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot(): Promise<void> {
  try {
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
