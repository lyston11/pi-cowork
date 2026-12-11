"use strict";

const snapshotFile = ".pi-cowork-board.json";
const maxBytes = 400 * 1024;

async function readRemoteBoard(api, workspace) {
  if (!workspace?.path?.startsWith("remote-project:") || typeof api.fs?.readPreview !== "function") {
    return { status: "remote" };
  }
  let preview;
  try {
    preview = await api.fs.readPreview(snapshotFile, { workspacePath: workspace.path });
  } catch (error) {
    const reason = `${error?.code || ""} ${error?.message || ""}`;
    if (/NOT_FOUND|ENOENT|No such file|os error 2|找不到文件/i.test(reason)) return { status: "remote-missing" };
    if (/HOST_VERSION_MISMATCH|unsupported|not supported/i.test(reason)) return { status: "remote" };
    throw error;
  }
  if (preview?.kind !== "text" || typeof preview.content !== "string" || preview.size > maxBytes || Buffer.byteLength(preview.content) > maxBytes) {
    throw new Error("Invalid remote CoWork board preview");
  }
  const { schema, generatedAt, board } = JSON.parse(preview.content);
  const time = Date.parse(generatedAt);
  if (schema !== 1 || !Number.isFinite(time)) throw new Error("Unknown CoWork board format");
  const age = Date.now() - time;
  if (age > 120_000 || age < -120_000) return { status: "remote-stale" };
  if (board?.status === "waiting" || board?.status === "disabled") return { status: board.status };
  const page = value => Array.isArray(value) && value.length <= 100 && value.every(row => row && typeof row === "object" && !Array.isArray(row));
  const counts = (value, keys) => keys.every(key => Number.isSafeInteger(value?.[key]) && value[key] >= 0);
  const { closeout, sideCounts, historySides } = board || {};
  const validCloseout = value => typeof value?.main?.state === "string" &&
    counts(value.totals, ["active", "archive", "remote"]) && [value.active, value.archive, value.remote].every(page);
  const branchPreviews = Array.isArray(board?.branchPreviews) ? board.branchPreviews.slice(0, 4).filter(entry =>
    /^pi_[a-f0-9]{24}$/.test(entry?.binding) && typeof entry.sideId === "string" &&
    validCloseout(entry.closeout) && Number.isSafeInteger(entry.closeout.observedAt) &&
    entry.closeout.observedAt <= Date.now() + 120_000 && Date.now() - entry.closeout.observedAt < 300_000) : [];
  if (board?.status !== "ready" || ![board.tasks, board.sides, board.branches].every(page) ||
      (historySides !== undefined && !page(historySides)) ||
      (sideCounts !== undefined && !counts(sideCounts, ["currentTotal", "historyTotal", "historyArchivedCount", "historyUnarchivedCount"])) ||
      (closeout !== undefined && !validCloseout(closeout))) {
    throw new Error("Invalid remote CoWork board data");
  }
  const remoteMode = board.interactive !== true ? "read-only"
    : board.manageSides === true ? "interactive" : "legacy";
  const rpc = remoteMode === "interactive" && board.rpc && typeof board.rpc === "object"
    && Number.isSafeInteger(board.rpc.port) && board.rpc.port >= 1 && board.rpc.port <= 65535
    && typeof board.rpc.id === "string" && /^[a-f0-9]{32}$/.test(board.rpc.id)
    ? { port: board.rpc.port, id: board.rpc.id }
    : undefined;
  return { status: "ready", generatedAt, remoteMode, tasks: board.tasks, sides: board.sides, branches: board.branches,
    ...(remoteMode === "interactive" && { interactive: true, manageSides: true,
      manageBranches: board.manageBranches === true, branchPreviews, ...(rpc && { rpc }) }),
    historySides, sideCounts, closeout, truncated: board.truncated === true };
}

module.exports = { readRemoteBoard };
