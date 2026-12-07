import { createHash } from "node:crypto";
import type { HandoffStore } from "./store.ts";
import type { Side } from "./types.ts";

export function runBoardSideAction(store: HandoffStore, input: Record<string, unknown>, self?: Side, activeHistoryExclusions: () => string[] = () => []) {
  const action = input.action;
  const targetId = typeof input.targetId === "string" && input.targetId.trim() ? input.targetId.trim() : self?.id;
  const reason = (fallback: string) => typeof input.reason === "string" && input.reason.trim() ? input.reason.trim() : fallback;
  if (action === "toggle_auto") {
    if (!targetId) throw new Error("未指定要暂停或继续的协作侧。");
    const target = store.sideForHumanUi(targetId).side;
    const enabled = Boolean(input.enabled);
    store.setResumeEnabled(target.id, enabled, enabled ? null : reason("用户在看板暂停该侧执行"), true);
    return { ok: true, targetId: target.id, targetName: target.name, autoResume: store.resumeStatus(target.id) };
  }
  if (action === "rename_side") {
    if (!targetId) throw new Error("未指定要重命名的协作侧。");
    const name = String(input.name ?? "").trim();
    store.renameSideForHumanUi(targetId, name);
    return { ok: true, targetId, name };
  }
  const actor = self ?? store.sidePage({ scope: "current", limit: 1 }).sides[0];
  if (!actor) throw new Error("没有可用的当前绑定操作侧");
  if (action === "archive_side") {
    const removed = store.removeSide(actor, String(input.targetId ?? ""), String(input.expectedSessionId ?? ""),
      reason("User archived side from Pi CoWork board"));
    return { ok: true, removed };
  }
  if (action === "restore_side") {
    const restored = store.restoreSide(actor, String(input.targetId ?? ""), reason("User restored archived side from Pi CoWork board"));
    return { ok: true, restored };
  }
  if (action === "archive_sides_batch") {
    const sideIds = Array.isArray(input.sideIds) ? input.sideIds.map(String) : [];
    const result = store.archiveSidesByIds(actor, sideIds, reason("User batch-archived selected sides from Pi CoWork board"));
    return { ok: true, ...result };
  }
  if (action === "archive_history_batch") {
    const query = typeof input.query === "string" ? input.query.trim() : "";
    const result = store.archiveHistoryBatch(actor, { query, excludeIds: activeHistoryExclusions(),
      reason: reason("User batch-archived inactive historical sides from Pi CoWork board") });
    return { ok: true, ...result };
  }
  throw new Error(`Unsupported board side action: ${String(action)}`);
}

// Opaque snapshot precondition. SSH snapshots never publish raw session IDs.
export function boardSideVersion(side: Side, resume: Record<string, unknown>, bound: boolean) {
  return createHash("sha256").update(JSON.stringify([side.id, side.sessionId, side.name, side.pid,
    side.worktree, side.removedAt, bound, resume.enabled, resume.routingPaused, resume.reason])).digest("hex");
}

type Target = { id: string; version: string };
type DesktopSideAction =
  | { action: "rename_side"; target: Target; name: string }
  | { action: "toggle_auto"; target: Target; enabled: boolean }
  | { action: "archive_side" | "restore_side"; target: Target }
  | { action: "archive_sides_batch"; targets: Target[] }
  | { action: "archive_history_batch" };

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const isTarget = (value: unknown): value is Target => object(value) && exact(value, ["id", "version"]) &&
  typeof value.id === "string" && /^[^\x00-\x1f\x7f]{1,256}$/.test(value.id) &&
  typeof value.version === "string" && /^[a-f0-9]{64}$/.test(value.version);

export function parseDesktopSideAction(value: unknown): DesktopSideAction {
  if (!object(value)) throw new Error("无效的项目侧操作");
  const { action, target } = value;
  if (action === "archive_history_batch" && exact(value, ["action"])) return { action };
  if (action === "archive_sides_batch" && exact(value, ["action", "targets"]) &&
      Array.isArray(value.targets) && value.targets.length > 0 && value.targets.length <= 100 && value.targets.every(isTarget)) {
    return { action, targets: value.targets };
  }
  if (isTarget(target)) {
    if ((action === "archive_side" || action === "restore_side") && exact(value, ["action", "target"])) return { action, target };
    if (action === "toggle_auto" && typeof value.enabled === "boolean" && exact(value, ["action", "target", "enabled"])) {
      return { action, target, enabled: value.enabled };
    }
    if (action === "rename_side" && typeof value.name === "string" && value.name.length <= 80 && exact(value, ["action", "target", "name"])) {
      return { action, target, name: value.name };
    }
  }
  throw new Error("无效的项目侧操作");
}

export function runDesktopSideAction(store: HandoffStore, operation: DesktopSideAction, actor: Side, activeHistoryExclusions: () => string[]) {
  const { action } = operation;
  const exclusions = action === "archive_history_batch" ? activeHistoryExclusions() : [];
  return store.withBoardSideWrite(() => {
    const currentActor = store.sessionSide(actor.sessionId);
    if (currentActor?.id !== actor.id || currentActor.removedAt) throw new Error("当前侧已变化，请刷新看板后重试");
    const resolve = (target: Target) => {
      const { side, autoResume, bound } = store.sideForHumanUi(target.id);
      if (boardSideVersion(side, autoResume, bound) !== target.version) throw new Error("项目侧已变化，请刷新看板后重试");
      return side;
    };
    if (action === "archive_history_batch") return runBoardSideAction(store, { action }, currentActor, () => exclusions);
    if (action === "archive_sides_batch") {
      const sideIds = operation.targets.map(target => resolve(target).id);
      if (sideIds.includes(currentActor.id)) throw new Error("批量归档不能包含当前操作侧");
      return runBoardSideAction(store, { action, sideIds }, currentActor);
    }
    const side = resolve(operation.target);
    const result = runBoardSideAction(store, { ...operation, targetId: side.id, expectedSessionId: side.sessionId }, currentActor);
    // Desktop responses omit raw side rows, including session IDs and paths.
    return { ok: result.ok };
  });
}
