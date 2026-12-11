import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveChannel } from "./channel.ts";
import { HandoffStore } from "./store.ts";
import { describeSideClient, isCoworkEnabled, resolveSideIdentity } from "./tools.ts";
import { readBranchBoard } from "./desktop-branch-board.ts";
import type { Side } from "./types.ts";
import { boardSideVersion, parseDesktopSideAction, runDesktopSideAction } from "./board-side-actions.ts";
import { listActiveAgySides, loadAgyConversationMeta } from "./agy/board-state.ts";
import { parseDesktopBranchAction, runDesktopBranchAction } from "./board-branch-actions.ts";
import { parseMemoryModelAction, runMemoryModelAction } from "./memory-model-ui.ts";
import { formatResumeMessage } from "./resume.ts";
import ssh from "./desktop-ssh-session.cjs";
export { parseDesktopBranchAction, parseDesktopSideAction, parseMemoryModelAction, runMemoryModelAction };

// Look up the binding created by resolveChannel during agent startup. A view
// refresh must not create a channel, adopt a legacy database or migrate it.
function boundChannel(cwd: string): string | undefined {
  const base = process.env.PI_COWORK_STATE_DIR || join(homedir(), ".pi", "agent", "state", "pi-handoff");
  const registryPath = join(base, "channels.sqlite");
  if (!existsSync(registryPath)) return;
  const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8", windowsHide: true }).trim();
  const registry = new DatabaseSync(registryPath, { readOnly: true });
  try {
    const row = registry.prepare("SELECT channel FROM project_bindings WHERE project=?").get(`git:${realpathSync(commonDir)}`);
    if (!row || !/^[a-f0-9]{20}$/.test(String(row.channel))) return;
    const channel = join(base, String(row.channel));
    return existsSync(join(channel, "pi-handoff", "handoff.sqlite")) ? channel : undefined;
  } finally { registry.close(); }
}

function projectSide(store: HandoffStore, side: Side, current: boolean, conversationMeta: ReturnType<typeof loadAgyConversationMeta>) {
  const { side: latest, bound, openTasks, totalTasks, workspaces, autoResume } = store.sideForHumanUi(side.id);
  side = latest;
  const client = describeSideClient(side);
  const clientKind = client.clientKind;
  const conversationTitle = clientKind === "antigravity" ? (conversationMeta[side.sessionId] ?? conversationMeta[client.sessionTag])?.title : undefined;
  let alive = false;
  if (current && Number.isInteger(side.pid) && side.pid > 0) {
    try { process.kill(side.pid, 0); alive = true; }
    catch (error) { alive = (error as NodeJS.ErrnoException).code === "EPERM"; }
  }
  return { id: side.id, name: side.name, branch: side.branch, worktree: side.worktree, status: side.availability,
    clientKind, clientLabel: client.clientLabel, ...(conversationTitle && { conversationTitle }),
    supportsAutoResume: client.supportsAutoResume,
    alive, current, archived: !!side.removedAt, openTasks, totalTasks, workspaces,
    ...(bound && current && side.sessionId.startsWith("desktop:ssh:") && { sshBinding: ssh.sshBoardBinding(side.sessionId) }),
    version: boardSideVersion(side, autoResume, bound),
    autoResumeEnabled: current && !!autoResume.enabled,
    transientCooldown: Boolean(autoResume.transientCooldown),
    ...(autoResume.retryAfter ? { retryAfter: String(autoResume.retryAfter) } : {}),
    routingPaused: current && !!autoResume.routingPaused, pendingEvents: Number(autoResume.pendingEvents),
    ...(typeof autoResume.pendingToken === "string" && { pendingToken: autoResume.pendingToken }),
    ...(autoResume.reason && { reason: String(autoResume.reason) }) };
}

// This projection belongs to the human's panel. Its project-wide queries are
// deliberately absent from the actor-scoped agent tool catalog.
export function readBoard(cwd: string, sessionId: string) {
  if (!isCoworkEnabled(cwd)) return { status: "disabled" };
  const channel = boundChannel(cwd);
  const refs = readBranchBoard(cwd);
  if (!channel) {
    if (!refs.branches.length) return { status: "waiting", ...(sessionId ? { canBind: true } : {}) };
    return { status: "ready", ...(sessionId ? { canBind: true } : {}), tasks: [], sides: [], historySides: [], ...refs,
      sideCounts: { currentTotal: 0, historyTotal: 0, historyArchivedCount: 0, historyUnarchivedCount: 0 } };
  }
  const store = new HandoffStore(channel, { readOnly: true });
  try {
    const page = store.listForHumanUi({ sort: "pending", limit: 100 });
    const directory = store.sidePage({ scope: "current", limit: 100 });
    const history = store.historyPageForHumanUi({ limit: 100 });
    let active: Side | undefined;
    let replaced = false;
    if (sessionId) {
      // A replaced session can still inspect the project board.
      try { active = store.sessionSide(`desktop:${sessionId}`); }
      catch (err) {
        if (err instanceof Error && err.message.includes("replaced by a CoWork takeover")) replaced = true;
        else throw err;
      }
    }
    const conversationMeta = loadAgyConversationMeta();
    const canBind = Boolean(sessionId && !active && !replaced);
    return {
      status: "ready", selfId: active && !active.removedAt ? active.id : undefined,
      ...(canBind ? { canBind: true } : {}),
      tasks: page.tasks.map(({ id, subject, body, state, priority, creator, assignee, items, block, kind, commit, artifactRef, integration }) => ({
        id, subject, body, state, priority, kind, items, commit,
        ...(artifactRef ? { artifactRef } : {}),
        creator: { id: creator.id, name: creator.name },
        assignee: { id: assignee.id, name: assignee.name, availability: assignee.availability },
        ...(integration && { integration: { state: integration.state } }),
        ...(block && { block: { reason: block.reason, waitingFor: block.waitingFor, needsReview: block.needsReview,
          userRequest: block.userRequest, userRequestNeedsReview: block.userRequestNeedsReview } }),
      })),
      sides: directory.sides.map(side => projectSide(store, side, true, conversationMeta)),
      historySides: history.sides.map(side => projectSide(store, side, false, conversationMeta)),
      sideCounts: { currentTotal: directory.total, historyTotal: history.archivedTotal + history.unarchivedTotal,
        historyArchivedCount: history.archivedTotal, historyUnarchivedCount: history.unarchivedTotal },
      ...refs, truncated: !!(page.nextAfter || directory.nextAfter || history.hasMore || refs.truncated),
    };
  } finally { store.close(); }
}

export function bindLocalSession(cwd: string, sessionId: string, name?: string) {
  if (!isCoworkEnabled(cwd)) throw new Error("当前项目未启用 CoWork");
  const trimmedSession = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!trimmedSession) throw new Error("缺少当前 Desktop 会话 ID");
  let trimmedName: string | undefined;
  if (name !== undefined) {
    trimmedName = String(name).trim();
    if (!trimmedName || trimmedName.length > 80 || /[\x00-\x1f\x7f]/.test(trimmedName)) {
      throw new Error("侧名无效（1-80 字符且不含控制字符）");
    }
  }
  const root = resolve(cwd);
  const channel = resolveChannel(root);
  const store = new HandoffStore(channel.rootDir);
  try {
    const desktopSessionId = `desktop:${trimmedSession}`;
    const existing = store.sessionSide(desktopSessionId) ?? store.historicalSessionSide(desktopSessionId);
    if (existing?.removedAt || (existing && store.isSideArchived(existing.id))) {
      throw new Error("当前会话关联侧已归档，如需恢复请在历史登记中点击「取消归档」");
    }
    const side = resolveSideIdentity({
      board: store,
      cwd: root,
      sessionId: desktopSessionId,
      defaultName: trimmedName || "PI-Desktop",
    });
    if (trimmedName && side.name !== trimmedName) {
      side.name = trimmedName;
      store.register(side);
    }
    return { ok: true as const, self: side };
  } finally { store.close(); }
}

export function manageSide(cwd: string, sessionId: string, input: unknown) {
  const operation = parseDesktopSideAction(input);
  if (!isCoworkEnabled(cwd)) throw new Error("当前项目未启用 CoWork");
  const channel = boundChannel(cwd);
  if (!channel) throw new Error("当前项目尚未建立 CoWork 绑定");
  const store = new HandoffStore(channel);
  try {
    const actor = store.sessionSide(`desktop:${sessionId}`);
    if (!actor || actor.removedAt) throw new Error("请先绑定当前 Desktop 会话");
    return runDesktopSideAction(store, operation, actor, () => listActiveAgySides()
      .filter(side => side.channelId === basename(channel)).map(side => side.sideId));
  } finally { store.close(); }
}

export async function manageBranch(cwd: string, sessionId: string, input: unknown, stillSelected: () => Promise<boolean>) {
  const operation = parseDesktopBranchAction(input);
  const root = realpathSync(cwd);
  const channel = boundChannel(root);
  if (!channel) throw new Error("当前项目尚未建立 CoWork 绑定");
  const validate = () => {
    if (realpathSync(cwd) !== root || !isCoworkEnabled(root) || boundChannel(root) !== channel) {
      throw new Error("当前工作区的 CoWork 绑定已变化");
    }
  };
  validate();
  const store = new HandoffStore(channel);
  try {
    const actor = store.sessionSide(`desktop:${sessionId}`);
    if (!actor || actor.removedAt || realpathSync(actor.worktree) !== root) throw new Error("请先绑定当前 Desktop 会话");
    return await runDesktopBranchAction(store, root, actor, operation, validate, stillSelected);
  } finally { store.close(); }
}

export function claimLocalResume(cwd: string, sessionId: string): { sideId: string; consumer: string; throughSeq: number; prompt: string; eventCount: number } | null {
  if (!cwd || !sessionId || !existsSync(cwd) || !isCoworkEnabled(cwd)) return null;
  const channel = boundChannel(cwd);
  if (!channel) return null;
  const store = new HandoffStore(channel);
  try {
    let actor: Side | undefined;
    try { actor = store.sessionSide(`desktop:${sessionId}`); }
    catch { return null; }
    if (!actor || actor.removedAt) return null;
    const consumer = randomUUID();
    if (!store.acquireResume(actor.id, actor.sessionId, consumer)) return null;
    try {
      store.discoverBackgroundResults(actor.id, consumer);
      let batch = store.pendingResume(actor.id, consumer);
      while (batch && batch.events.length === 0) {
        store.acknowledgeResume(actor.id, consumer, batch.throughSeq);
        batch = store.pendingResume(actor.id, consumer);
      }
      if (!batch) {
        store.releaseResume(actor.id, consumer);
        return null;
      }
      return {
        sideId: actor.id,
        consumer,
        throughSeq: batch.throughSeq,
        prompt: formatResumeMessage(batch.events, store, actor.id),
        eventCount: batch.events.length,
      };
    } catch (error) {
      store.releaseResume(actor.id, consumer);
      throw error;
    }
  } finally { store.close(); }
}

export function ackLocalResume(cwd: string, sessionId: string, consumer: string, throughSeq: number): void {
  const channel = boundChannel(cwd);
  if (!channel) return;
  const store = new HandoffStore(channel);
  try {
    const actor = store.sessionSide(`desktop:${sessionId}`);
    if (!actor) return;
    try { store.acknowledgeResume(actor.id, consumer, throughSeq); }
    finally { store.releaseResume(actor.id, consumer); }
  } finally { store.close(); }
}

export function releaseLocalResume(cwd: string, sessionId: string, consumer: string): void {
  const channel = boundChannel(cwd);
  if (!channel) return;
  const store = new HandoffStore(channel);
  try {
    const actor = store.sessionSide(`desktop:${sessionId}`);
    if (!actor) return;
    store.releaseResume(actor.id, consumer);
  } finally { store.close(); }
}
