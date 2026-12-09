import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { loadMemoryConfig } from "./memory-config.ts";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { MemoryStore, type MemoryPage, type MemorySourceRef } from "./memory-store.ts";
import type { HandoffStore } from "./store.ts";
import type { Side, TaskSummary } from "./types.ts";

const kinds = ["role", "decision", "procedure", "pitfall", "checkpoint"] as const;
const stringId = Type.String({ minLength: 1, maxLength: 128 });
export const memoryParameters = Type.Object({
  action: Type.Union(["brief", "search", "expand", "note", "forget", "status"].map(v => Type.Literal(v))),
  budgetTokens: Type.Optional(Type.Integer({ minimum: 256, maximum: 100000 })),
  query: Type.Optional(Type.String({ maxLength: 2048 })),
  taskId: Type.Optional(Type.Integer({ minimum: 1 })),
  kind: Type.Optional(Type.Union([...kinds, "episode", "note", "commit"].map(v => Type.Literal(v)))),
  episodeId: Type.Optional(stringId), noteId: Type.Optional(stringId), supersedesNoteId: Type.Optional(stringId),
  content: Type.Optional(Type.String({ minLength: 1, maxLength: 32768 })),
  scope: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
}, { additionalProperties: false });

// These operations only accept an authenticated, currently bound side. Neither
// model arguments nor the serialized snapshot may select the memory capability.
function boundSide(board: HandoffStore, self: Side): Side {
  const current = board.sessionSide(self.sessionId);
  if (!current || current.id !== self.id || current.removedAt || board.isSideArchived(self.id)
      || (self.bindingGeneration !== undefined && current.bindingGeneration !== self.bindingGeneration)) {
    throw new Error("CoWork memory requires the current active side binding");
  }
  return current;
}
function all<T>(load: (offset: number) => MemoryPage<T>): T[] {
  const items: T[] = [];
  let offset = 0;
  for (;;) {
    const page = load(offset); items.push(...page.items);
    if (page.nextOffset === null) return items;
    offset = page.nextOffset;
  }
}
function tasksFor(board: HandoffStore, sideId: string): TaskSummary[] {
  const tasks: TaskSummary[] = [];
  let before: number | undefined;
  for (;;) {
    const page = board.list(sideId, { limit: 100, before }); tasks.push(...page.tasks);
    if (page.nextBefore === null) return tasks;
    before = page.nextBefore;
  }
}
function commitsFor(board: HandoffStore, sideId: string, taskId: number) {
  return board.taskCommits(taskId, sideId).filter(c => c.sideId === sideId);
}
function packFor(board: HandoffStore, memory: MemoryStore, budgetTokens?: number) {
  const tasks = tasksFor(board, memory.actorSideId);
  const commits = tasks.flatMap(t => commitsFor(board, memory.actorSideId, t.id));
  const summaries = [...new Map(commits.map(c => [`${c.taskId}:${c.commitOid}`,
    { taskId: c.taskId!, commitOid: c.commitOid, subject: c.subject }])).values()];
  return memory.buildHandoffPack(memory.actorSideId, tasks, { tokenBudget: budgetTokens, commitSummaries: summaries });
}

/** Called only by binding tool results and the existing AGY SessionStart channel.
 * Construct/serialize first; the INSERT winner alone returns the pack. New
 * summaries do not change the binding key. An empty side consumes no receipt. */
export function bindingMemory(board: HandoffStore, self: Side): Record<string, unknown> {
  const current = boundSide(board, self);
  let memory: MemoryStore | undefined;
  try {
    memory = new MemoryStore(dirname(board.rootDir), current.id);
    const key = { bindingGeneration: current.bindingGeneration!, sessionId: current.sessionId };
    if (memory.readInjection(key)) return {};
    if (!board.list(current.id, { limit: 1 }).tasks.length
        && !memory.listEpisodes({ limit: 1 }).total && !memory.listNotes({ limit: 1 }).total) return {};
    const handoffMemory = packFor(board, memory);
    const result = { handoffMemory };
    const snapshotHash = createHash("sha256").update(JSON.stringify(result)).digest("hex");
    return memory.recordInjection({ ...key, snapshotHash }) ? result : {};
  } catch (error) {
    // A successful takeover must remain a success even if its derived DB is
    // unavailable. No receipt is consumed, and explicit bind can retry later.
    return { handoffMemoryGap: error instanceof Error ? error.message : String(error) };
  } finally { memory?.close(); }
}
function page<T>(items: T[], input: any) {
  const offset = input.offset ?? 0, limit = input.limit ?? 30;
  return { items: items.slice(offset, offset + limit), total: items.length,
    nextOffset: offset + limit < items.length ? offset + limit : null };
}
function hasTask(refs: MemorySourceRef[], taskId: number) {
  return refs.some(r => (r.kind === "task" || r.kind === "commit") && r.taskId === taskId);
}

// Raw logs are local evidence, never a model-controlled arbitrary-file reader.
// Only registered same-side/session JSONL cursors authorize reads. Cap both I/O
// and output; unavailable/oversized sources stay explicit gaps, not invented text.
function logSource(board: HandoffStore, memory: MemoryStore, ref: Extract<MemorySourceRef, { kind: "file" | "message" }>) {
  const path = ref.kind === "file" ? ref.path : ref.logPath;
  const gap = (reason: string) => ({ ref, available: false, gap: reason });
  if (!path || !path.endsWith(".jsonl")) return gap("No readable host JSONL pointer");
  let fd: number | undefined;
  try {
    const canonical = realpathSync(path);
    const cursors = all(offset => memory.listCursors({ offset, limit: 100 }));
    const registered = cursors.some(c => {
      if (ref.kind === "message" && c.sessionId !== ref.sessionId) return false;
      if (board.historicalSessionSide(c.sessionId)?.id !== memory.actorSideId) return false;
      try { return realpathSync(c.logPath) === canonical; } catch { return false; }
    });
    if (!registered) return gap("Source is not registered to this side/session");
    fd = openSync(canonical, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile()) return gap("Source is not a regular file");
    const buffer = Buffer.alloc(Math.min(stat.size, 1024 * 1024));
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    const truncated = bytes < stat.size;
    const lines = buffer.subarray(0, bytes).toString("utf8").split("\n");
    if (truncated) lines.pop();
    let start: number, end: number;
    if (ref.kind === "message") {
      let byteOffset = 0;
      start = lines.findIndex(line => {
        const position = byteOffset; byteOffset += Buffer.byteLength(line) + 1;
        try {
          const v = JSON.parse(line);
          return v.id === ref.messageId || v.messageId === ref.messageId || v.message?.id === ref.messageId ||
            (Number.isSafeInteger(v.step_index) && `step:${v.step_index}` === ref.messageId) || `byte:${position}` === ref.messageId;
        } catch { return false; }
      });
      if (start < 0) return gap(truncated ? "Message not found within 1 MiB scan bound" : "Message no longer present in source");
      end = start + 1;
    } else {
      start = (ref.startLine ?? 1) - 1;
      end = Math.min(ref.endLine ?? start + 40, start + 200, lines.length);
      if (start >= lines.length) return gap(truncated ? "Line outside 1 MiB scan bound" : "Source line no longer present");
    }
    const text = lines.slice(start, end).join("\n");
    return { ref, available: true, startLine: start + 1, endLine: end, text: text.slice(0, 16384),
      truncated: text.length > 16384 || (ref.kind === "file" && (ref.endLine ?? end) > end) };
  } catch { return gap("Source unavailable on this host"); }
  finally { if (fd !== undefined) closeSync(fd); }
}
function sources(board: HandoffStore, memory: MemoryStore, refs: MemorySourceRef[]) {
  return refs.map(ref => {
    try {
      if (ref.kind === "file" || ref.kind === "message") return logSource(board, memory, ref);
      if (ref.kind === "note") return { ref, available: true, note: memory.readNote(ref.id) };
      if (ref.kind === "episode") return { ref, available: true, episode: memory.readEpisode(ref.id) };
      if (ref.kind === "task") {
        const task = board.read(ref.taskId, memory.actorSideId);
        return { ref, available: true, task: { id: task.id, subject: task.subject, state: task.state } };
      }
      const tasks = ref.taskId ? [board.read(ref.taskId, memory.actorSideId)] : tasksFor(board, memory.actorSideId);
      const commits = tasks.flatMap(t => commitsFor(board, memory.actorSideId, t.id)).filter(c => c.commitOid === ref.commitOid);
      return commits.length ? { ref, available: true, commits } : { ref, available: false, gap: "Commit not recorded for this side" };
    } catch { return { ref, available: false, gap: "Source not found or not visible" }; }
  });
}

export function executeMemory(input: any, board: HandoffStore, self: Side): Record<string, unknown> {
  if (!Value.Check(memoryParameters, input)) throw new Error("Invalid cowork_memory parameters");
  const current = boundSide(board, self);
  const memory = new MemoryStore(dirname(board.rootDir), current.id);
  try {
    if (input.taskId !== undefined) board.read(input.taskId, current.id);
    if (input.action === "status") {
      const loaded = loadMemoryConfig(), config = loaded.config, pipeline = memory.pipelineStatus();
      const cursors = page(all(offset => memory.listCursors({ offset, limit: 100 })), input);
      const host = current.sessionId.startsWith("desktop:ssh:") ? "desktop-ssh" : current.clientKind ?? "unknown";
      const gap = pipeline.sources.some(s => s.gap) || !pipeline.sources.some(s => s.key.startsWith("host:"));
      return { sideId: current.id, counts: { episodes: memory.listEpisodes({ limit: 1 }).total, notes: memory.listNotes({ limit: 1 }).total },
        compression: { enabled: config?.enabled ?? false, profile: config?.defaultProfile || null,
          fallbackProfiles: config?.fallbackProfiles ?? [], configurationGap: loaded.gap ?? (!config?.enabled ? "Compression disabled or awaiting configuration" : null),
          ...pipeline }, cursors, collection: { host, hasGap: gap,
          ...(!pipeline.sources.some(s => s.key.startsWith("host:")) ? { gap: "Host collector has not observed a readable source; task/commit sources remain available" } : {}) } };
    }
    if (input.action === "brief") return { handoffMemory: packFor(board, memory, input.budgetTokens) };
    if (input.action === "note") {
      if (!kinds.includes(input.kind) || !input.content?.trim() || !input.scope?.trim()) throw new Error("note requires kind, content and scope");
      const note = { kind: input.kind, content: input.content, scope: input.scope, verifiedBy: current.sessionId,
        sourceRefs: input.taskId === undefined ? [] : [{ kind: "task" as const, taskId: input.taskId }] };
      return { note: input.supersedesNoteId ? memory.updateNote(input.supersedesNoteId, note) : memory.createNote(note) };
    }
    if (input.action === "forget") {
      if (Number(!!input.episodeId) + Number(!!input.noteId) !== 1) throw new Error("forget requires exactly one episodeId or noteId");
      const item = input.episodeId ? memory.forgetEpisode(input.episodeId) : memory.forgetNote(input.noteId);
      return { forgotten: true, id: item.id, tombstoneRecorded: true };
    }
    const episodes = () => all(offset => memory.listEpisodes({ offset, limit: 100 }));
    const notes = () => all(offset => memory.listNotes({ offset, limit: 100 }));
    if (input.action === "expand") {
      if (Number(!!input.episodeId) + Number(!!input.noteId) + Number(!!input.taskId) !== 1) throw new Error("expand requires exactly one episodeId, noteId or taskId");
      if (input.taskId) {
        const taskEpisodes = episodes().filter(e => e.taskId === input.taskId || hasTask(e.sourceRefs, input.taskId));
        const taskNotes = notes().filter(n => hasTask(n.sourceRefs, input.taskId));
        const refs = [...new Map([...taskEpisodes, ...taskNotes].flatMap(item => item.sourceRefs)
          .map(ref => [JSON.stringify(ref), ref])).values()];
        const sourcePage = page(refs, input);
        return { task: board.read(input.taskId, current.id), episodes: page(taskEpisodes, input), notes: page(taskNotes, input),
          commits: page(commitsFor(board, current.id, input.taskId), input),
          sources: { ...sourcePage, items: sources(board, memory, sourcePage.items) } };
      }
      const item = input.episodeId ? memory.readEpisode(input.episodeId) : memory.readNote(input.noteId);
      const taskIds = new Set<number>(item.sourceRefs.flatMap(r => (r.kind === "task" || r.kind === "commit") && r.taskId ? [r.taskId] : []));
      if ("taskId" in item && item.taskId) taskIds.add(item.taskId);
      const commits = [...taskIds].flatMap(id => {
        try { return commitsFor(board, current.id, id); } catch { return []; }
      });
      return { [input.episodeId ? "episode" : "note"]: item, commits: page(commits, input), sources: sources(board, memory, item.sourceRefs) };
    }
    const query = (input.query ?? "").toLocaleLowerCase();
    const matches = (value: unknown) => !query || JSON.stringify(value).toLocaleLowerCase().includes(query);
    const results: unknown[] = [];
    if (!input.kind || input.kind === "episode") for (const e of episodes()) {
      if ((input.taskId === undefined || e.taskId === input.taskId || hasTask(e.sourceRefs, input.taskId)) && matches(e)) results.push({ kind: "episode", episode: e });
    }
    if (!input.kind || input.kind === "note" || kinds.includes(input.kind)) for (const n of notes()) {
      if ((!input.kind || input.kind === "note" || n.kind === input.kind) && (input.taskId === undefined || hasTask(n.sourceRefs, input.taskId)) && matches(n)) results.push({ kind: "note", note: n });
    }
    if (!input.kind || input.kind === "commit") {
      const tasks = input.taskId ? [board.read(input.taskId, current.id)] : tasksFor(board, current.id);
      for (const t of tasks) for (const c of commitsFor(board, current.id, t.id)) if (matches(c)) results.push({ kind: "commit", commit: c });
    }
    return { sideId: current.id, ...page(results, input) };
  } finally { memory.close(); }
}
