import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { MemoryStore, type EpisodeInput, type HandoffPack, type MemoryLiveTask, type MemorySourceRef } from "../memory-store.ts";
import { sourceFingerprint } from "../memory-validation.ts";
import { HandoffStore } from "../store.ts";
import type { Side } from "../types.ts";

const A: Side = { id: "a", name: "planner", sessionId: "sa", pid: 1, worktree: "/a", branch: "main" };
const B: Side = { ...A, id: "b", name: "builder", sessionId: "sb", pid: 2 };
const C: Side = { ...A, id: "c", name: "other", sessionId: "sc", pid: 3 };
const oid = "a".repeat(40);
const episodeInput: EpisodeInput = {
  taskId: 1, role: "builder", goal: "Implement safely", summaryShort: "Historical summary",
  summaryDetail: "Detailed historical evidence", approach: "Small isolated change", rationale: "Avoid regressions",
  failedAttempts: [{ approach: "First attempt", outcome: "Validation failed" }],
  validation: [{ check: "node --test", result: "passed", detail: "All checks passed" }],
  scope: "memory storage", nextStep: "Review", modelId: "profile/model",
  sourceRefs: [{ kind: "commit", commitOid: oid, taskId: 1 }, { kind: "message", sessionId: "sa", messageId: "message-1", logPath: "/logs/sa.jsonl" }],
};
const cursorKey = { sessionId: "shared-session", hostKind: "desktop", logPath: "/logs/session.jsonl" };
const sourceRange = [{ ...cursorKey, startByte: 0, endByte: 100, firstMessageId: "m1", lastMessageId: "m2" }];
function jobEvidence(memory: MemoryStore) {
  memory.ingestEvidence([{ key: "job-source", content: "Observed evidence", milestone: true, sourceRefs: [{kind: "message", sessionId: "shared-session", messageId: "job-message"}], range: sourceRange[0] }]);
}
const binding = { bindingGeneration: 2, sessionId: "sa" };
const receipt = { ...binding, snapshotHash: "f".repeat(64) };
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-memory-store-"));
  const stores: (MemoryStore | HandoffStore)[] = [];
  const memory = (sideId = A.id) => { const store = new MemoryStore(root, sideId); stores.push(store); return store; };
  const hot = () => {
    const store = new HandoffStore(root); stores.push(store);
    for (const side of [A, B, C]) store.register(side);
    return store;
  };
  t.after(() => { for (const store of stores.reverse()) store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, memory, hot };
}
function live(id: number, state: MemoryLiveTask["state"] = "open"): MemoryLiveTask {
  return { id, creator: A, assignee: B, subject: `Task ${id}`, state, priority: "normal", block: null,
    items: [{ text: "implement", checked: false }], commit: null, summary: null, integration: null };
}
function bounded(pack: HandoffPack): void {
  const serialized = JSON.stringify(pack);
  assert(serialized.length <= pack.budget.maxChars, `${serialized.length} > ${pack.budget.maxChars}`);
  assert.equal(pack.budget.serializedChars, serialized.length);
  assert.equal(pack.budget.maxChars, pack.budget.tokenBudget * 4);
  assert.equal(pack.budget.approximateTokens, Math.ceil(serialized.length / 4));
  assert.equal(Object.values(pack.omitted).reduce((a, b) => a + b, 0), pack.index.total);
  assert.equal(pack.index.remaining, pack.index.total - pack.index.offset - pack.index.entries.length);
  assert.equal(pack.index.nextOffset, pack.index.remaining ? pack.index.offset + pack.index.entries.length : null);
}

test("memory creates only its own WAL database and required tables", t => {
  const f = fixture(t), memory = f.memory();
  assert.equal(memory.dbPath, join(f.root, "pi-handoff", "memory.sqlite"));
  assert(!existsSync(join(f.root, "pi-handoff", "handoff.sqlite")));
  assert(existsSync(`${memory.dbPath}-wal`));
  const db = new DatabaseSync(memory.dbPath);
  try {
    assert.equal(db.prepare("PRAGMA journal_mode").get()!.journal_mode, "wal");
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name),
      ["db_meta", "evidence_snapshots", "legacy_record_ids", "memory_attempts", "memory_calls", "memory_injections", "memory_job_inputs", "memory_job_targets", "memory_jobs", "memory_provenance", "memory_publications", "memory_records", "memory_sources", "memory_tombstones", "memory_verifications", "memory_versions", "schema_migrations", "source_barrier_aliases", "source_streams"]);
    const columns = db.prepare("PRAGMA table_info(memory_versions)").all().map(row => row.name);
    for (const name of ["record_id", "version", "content", "details_json", "scope_hash", "content_hash", "origin_job_id"]) assert(columns.includes(name));
  } finally { db.close(); }
});

test("a held hot database write lock cannot block memory initialization or writes; hot bytes stay untouched", t => {
  const f = fixture(t), hot = f.hot();
  const task = hot.create({ to: B.id, subject: "Live task", body: "Live body", items: ["implement"] }, A.id);
  const locked = new DatabaseSync(hot.dbPath);
  locked.exec("PRAGMA busy_timeout=100; BEGIN IMMEDIATE");
  try {
    const before = readFileSync(hot.dbPath), walBefore = readFileSync(`${hot.dbPath}-wal`);
    const start = performance.now(), memory = f.memory();
    const episode = memory.createEpisode(episodeInput);
    memory.createNote({ kind: "decision", content: "Keep storage isolated" });
    memory.putCursor({ ...cursorKey, byteOffset: 100 });
    jobEvidence(memory); memory.createCompressionJob({ sourceRange, modelProfile: "local-profile" });
    assert(performance.now() - start < 3000, "memory must not wait on the hot DB lock");
    assert.notEqual(memory.dbPath, hot.dbPath);
    assert.notEqual(statSync(memory.dbPath).ino, statSync(hot.dbPath).ino);
    assert.deepEqual(readFileSync(hot.dbPath), before);
    assert.deepEqual(readFileSync(`${hot.dbPath}-wal`), walBefore);
    assert.equal(locked.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'side_memory_%'").get()!.n, 0);
    assert.equal(memory.readEpisode(episode.id).summaryShort, episodeInput.summaryShort);
    assert.deepEqual(hot.read(task.id, A.id), task);
  } finally { locked.exec("ROLLBACK"); locked.close(); }
});

test("side-bound capability rejects cross-side CRUD, supersession, option spoofing and SQL injection IDs", t => {
  const f = fixture(t), a = f.memory(), b = f.memory(B.id);
  const ea = a.createEpisode(episodeInput), eb = b.createEpisode(episodeInput);
  const na = a.createNote({ kind: "role", content: "A role" }), nb = b.createNote({ kind: "role", content: "B private role" });
  for (const call of [
    () => a.readEpisode(eb.id), () => a.readEpisode(eb.id, { includeInactive: true }),
    () => a.updateEpisode(eb.id, { summaryShort: "stolen" }), () => a.forgetEpisode(eb.id),
    () => a.supersedeEpisode(ea.id, eb.id), () => a.supersedeEpisode(eb.id, ea.id),
    () => a.readNote(nb.id), () => a.readNote(nb.id, { includeInactive: true }),
    () => a.updateNote(nb.id, { content: "stolen" }), () => a.forgetNote(nb.id),
    () => a.supersedeNote(na.id, nb.id), () => a.supersedeNote(nb.id, na.id),
    () => a.readEpisode("' OR 1=1 --"), () => a.readNote("' OR 1=1 --"),
  ]) assert.throws(call, /not found or not visible/);
  assert.throws(() => a.createEpisode({ ...episodeInput, sideId: B.id } as never), /fields/);
  assert.throws(() => a.updateEpisode(ea.id, { sideId: B.id } as never), /fields/);
  assert.throws(() => a.createNote({ kind: "role", content: "bad", sideId: B.id } as never), /fields/);
  assert.throws(() => a.updateNote(na.id, { status: "active", sideId: B.id } as never), /fields/);
  assert.throws(() => a.listEpisodes({ sideId: B.id } as never), /fields/);
  assert.throws(() => a.listNotes({ sideId: B.id } as never), /fields/);
  assert.throws(() => a.readEpisode(ea.id, { sideId: B.id } as never), /fields/);
  assert.throws(() => a.buildHandoffPack(B.id, []), /bound actor/);
  assert.equal(Reflect.set(a, "actorSideId", B.id), false);
  assert.equal(a.actorSideId, A.id);
  assert.deepEqual(a.listEpisodes().items.map(e => e.id), [ea.id]);
  assert.deepEqual(a.listNotes().items.map(n => n.id), [na.id]);
  assert.deepEqual(b.readEpisode(eb.id), eb);
  assert.deepEqual(b.readNote(nb.id), nb);
});

test("memory references are side-checked and composite foreign keys prevent cross-side supersession", t => {
  const f = fixture(t), a = f.memory(), b = f.memory(B.id);
  const ea = a.createEpisode(episodeInput), eb = b.createEpisode(episodeInput);
  const na = a.createNote({ kind: "decision", content: "A decision" }), nb = b.createNote({ kind: "decision", content: "B decision" });
  for (const ref of [{ kind: "episode", id: eb.id }, { kind: "note", id: nb.id }] as MemorySourceRef[]) {
    assert.throws(() => a.createEpisode({ ...episodeInput, sourceRefs: [ref] }), /not found or not visible/);
    assert.throws(() => a.updateEpisode(ea.id, { sourceRefs: [ref] }), /not found or not visible/);
    assert.throws(() => a.createNote({ kind: "procedure", content: "bad", sourceRefs: [ref] }), /not found or not visible/);
    assert.throws(() => a.updateNote(na.id, { sourceRefs: [ref] }), /not found or not visible/);
  }
  assert.equal(a.listEpisodes({ includeInactive: true }).total, 1, "failed updates must not leave orphan versions");
  assert.equal(a.listNotes({ includeInactive: true }).total, 1);
  const ownRefs: MemorySourceRef[] = [{ kind: "episode", id: ea.id }, { kind: "note", id: na.id }];
  assert.deepEqual(a.createNote({ kind: "checkpoint", content: "own sources", sourceRefs: ownRefs }).sourceRefs, ownRefs);
  const db = new DatabaseSync(a.dbPath);
  try {
    db.exec("PRAGMA foreign_keys=ON");
    assert.throws(() => db.prepare("UPDATE memory_records SET lifecycle='superseded',superseded_by=?,revision=revision+1 WHERE side_id=? AND record_id=?").run(eb.recordId, A.id, ea.recordId), /FOREIGN KEY/);
    assert.throws(() => db.prepare("UPDATE memory_records SET lifecycle='superseded',superseded_by=?,revision=revision+1 WHERE side_id=? AND record_id=?").run(nb.recordId, A.id, na.recordId), /FOREIGN KEY/);
    assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
  } finally { db.close(); }
});

test("episode updates retain previous versions and sources; forgotten/superseded versions are hidden by default", t => {
  const f = fixture(t), a = f.memory();
  const old = a.createEpisode(episodeInput);
  const fileRef: MemorySourceRef = { kind: "file", path: "memory-store.ts", startLine: 1, endLine: 20 };
  const next = a.updateEpisode(old.id, { summaryShort: "Corrected summary", sourceRefs: [fileRef] });
  assert.notEqual(next.id, old.id); assert.equal(next.generation, 2);
  assert.deepEqual(next.sourceRefs, [...old.sourceRefs, fileRef]);
  assert.throws(() => a.readEpisode(old.id), /not found or not visible/);
  const historical = a.readEpisode(old.id, { includeInactive: true });
  assert.equal(historical.summaryShort, old.summaryShort); assert.equal(historical.supersededBy, next.id);
  assert.deepEqual(historical.sourceRefs, old.sourceRefs);
  assert.throws(() => a.updateEpisode(old.id, { summaryShort: "revived" }), /not found or not visible/);
  const third = a.updateEpisode(next.id, { sourceRefs: [] });
  assert.equal(third.generation, 3); assert.deepEqual(third.sourceRefs, next.sourceRefs);
  assert.deepEqual(a.listEpisodes().items.map(e => e.id), [third.id]);
  assert.equal(a.listEpisodes({ includeInactive: true }).total, 3);
  assert.throws(() => a.supersedeEpisode(third.id, third.id), /itself/);
  const forgotten = a.forgetEpisode(third.id);
  assert(forgotten.forgottenAt); assert.equal(a.listEpisodes().total, 0);
  assert.throws(() => a.readEpisode(third.id), /not found or not visible/);
  assert.throws(() => a.updateEpisode(third.id, {}), /not found or not visible/);
  assert.equal(a.forgetEpisode(third.id).forgottenAt, forgotten.forgottenAt);
  assert.equal(a.forgetEpisode(old.id).supersededBy, next.id);
  assert.deepEqual(a.buildHandoffPack(A.id, []).sections.episodes, []);
});

test("note updates/soft-forget retain evidence and version links, and explicit supersession rechecks both records", t => {
  const f = fixture(t), a = f.memory();
  const old = a.createNote({ kind: "role", content: "Old role", verifiedBy: "review:test", sourceRefs: episodeInput.sourceRefs });
  const next = a.updateNote(old.id, { content: "Current role", sourceRefs: [] });
  assert.notEqual(next.id, old.id); assert.deepEqual(next.sourceRefs, old.sourceRefs);
  assert.equal(next.verifiedBy, "review:test");
  assert.throws(() => a.readNote(old.id), /not found or not visible/);
  assert.equal(a.readNote(old.id, { includeInactive: true }).supersededBy, next.id);
  assert.equal(a.readNote(old.id, { includeInactive: true }).status, "superseded");
  const replacement = a.createNote({ kind: "role", content: "Latest role" });
  assert.equal(a.supersedeNote(next.id, replacement.id).supersededBy, replacement.id);
  assert.throws(() => a.supersedeNote(replacement.id, next.id), /not found or not visible/);
  assert.throws(() => a.supersedeNote(replacement.id, replacement.id), /itself/);
  assert.deepEqual(a.listNotes().items.map(n => n.id), [replacement.id]);
  assert.equal(a.forgetNote(old.id).status, "forgotten");
  assert.equal(a.readNote(old.id, { includeInactive: true }).supersededBy, next.id);
  assert.throws(() => a.updateNote(old.id, { content: "revived" }), /not found or not visible/);
  a.forgetNote(replacement.id);
  assert.equal(a.listNotes().total, 0); assert.equal(a.listNotes({ includeInactive: true }).total, 3);
  assert.deepEqual(a.buildHandoffPack(A.id, []).sections.roleNotes, []);
  const e1 = a.createEpisode({ ...episodeInput, sourceRefs: [] }), e2 = a.createEpisode({ ...episodeInput, summaryShort: "replacement", sourceRefs: [] });
  assert.equal(a.supersedeEpisode(e1.id, e2.id).supersededBy, e2.id);
  assert.throws(() => a.supersedeEpisode(e2.id, e1.id), /not found or not visible/);
});

test("structured source evidence, arrays, enum values and bounds are validated without losing existing rows", t => {
  const f = fixture(t), a = f.memory();
  const e = a.createEpisode(episodeInput);
  const invalidSources = [
    "raw text", null, [{ kind: "unknown", value: "bad" }], [{ kind: "task", taskId: -1 }],
    [{ kind: "task", taskId: 1, sideId: B.id }], [{ kind: "commit", commitOid: "short" }],
    [{ kind: "message", sessionId: "s", messageId: "" }], [{ kind: "file", path: "p", startLine: 4, endLine: 2 }],
    [{ kind: "file", path: "p", endLine: 2 }], Array(1), Array.from({ length: 65 }, () => ({ kind: "task", taskId: 1 })),
    Array.from({ length: 9 }, () => ({ kind: "file", path: "x".repeat(4096) })),
  ];
  for (const sourceRefs of invalidSources) assert.throws(() => a.updateEpisode(e.id, { sourceRefs } as never));
  for (const input of [
    { ...episodeInput, role: " " }, { ...episodeInput, taskId: 1.5 }, { ...episodeInput, summaryShort: "x".repeat(2049) },
    { ...episodeInput, validation: [{ check: "test", result: "maybe" }] }, { ...episodeInput, failedAttempts: ["not structured"] },
    { ...episodeInput, sourceRefs: [{ kind: "file", path: "nul\0path" }] },
  ]) assert.throws(() => a.createEpisode(input as never));
  assert.throws(() => a.createNote({ kind: "other", content: "text" } as never), /note kind/);
  assert.throws(() => a.createNote({ kind: "pitfall", content: "x".repeat(32769) }), /content/);
  assert.throws(() => a.listEpisodes({ limit: 101 }), /limit/);
  assert.throws(() => a.listNotes({ offset: -1 }), /offset/);
  assert.throws(() => a.listNotes({ includeInactive: "yes" } as never), /includeInactive/);
  assert.equal(a.listEpisodes({ includeInactive: true }).total, 1);
  assert.deepEqual(a.readEpisode(e.id), e);
  assert.throws(() => a.createNote({ content: "x", kind: "role", sourceRefs: [{ kind: "note", id: "nonexistent" }] }), /not found or not visible/);
});

test("lists paginate deterministically without exposing the other side", t => {
  const f = fixture(t), a = f.memory(), b = f.memory(B.id);
  const ids = Array.from({ length: 7 }, (_, i) => a.createNote({ kind: "checkpoint", content: `checkpoint ${i}` }).id);
  b.createNote({ kind: "checkpoint", content: "private" });
  const all: string[] = [];
  let offset: number | null = 0;
  do {
    const page = a.listNotes({ limit: 2, offset });
    assert.equal(page.total, ids.length); assert(page.items.length <= 2);
    all.push(...page.items.map(n => n.id)); offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(new Set(all).size, ids.length);
  assert.deepEqual([...all].sort(), [...ids].sort());
  assert.deepEqual(a.listNotes({ limit: 100 }).items.map(n => n.id), all);
  assert.deepEqual(a.listNotes({ offset: 100 }).items, []);
});

test("cursors, jobs and injection receipts are side scoped, bounded and persistent across reopen", t => {
  const f = fixture(t), a = f.memory(), b = f.memory(B.id);
  const e = a.createEpisode(episodeInput), n = a.createNote({ kind: "procedure", content: "Repeat safely", sourceRefs: [{ kind: "episode", id: e.id }] });
  a.putCursor({ ...cursorKey, byteOffset: 100, lastMessageId: "m2" });
  assert.throws(() => b.readCursor(cursorKey), /not found or not visible/);
  assert.throws(() => b.deleteCursor(cursorKey), /not found or not visible/);
  b.putCursor({ ...cursorKey, byteOffset: 5 });
  a.putCursor({ ...cursorKey, byteOffset: 200, lastMessageId: "m3" });
  assert.equal(a.listCursors().total, 1); assert.equal(b.readCursor(cursorKey).byteOffset, 5);
  jobEvidence(a); const j = a.createCompressionJob({ sourceRange, modelProfile: "memory-profile" });
  for (const call of [() => b.readCompressionJob(j.id), () => b.updateCompressionJob(j.id, { status: "done" }), () => b.deleteCompressionJob(j.id)]) assert.throws(call, /not found or not visible/);
  assert.equal(b.listCompressionJobs().total, 0);
  assert.throws(() => a.updateCompressionJob(j.id, {status:"done"}), /Immutable/);
  const updatedJob = a.readCompressionJob(j.id); assert.equal(updatedJob.status, "pending");
  assert.equal(a.recordInjection(receipt), true);
  const initialReceipt = a.readInjection(binding);
  assert.equal(a.recordInjection(receipt), false); assert.deepEqual(a.readInjection(binding), initialReceipt);
  assert.equal(b.readInjection(binding), null); assert.equal(b.listInjections().total, 0);
  assert.equal(b.recordInjection(receipt), true);
  assert.equal(a.recordInjection({ ...receipt, bindingGeneration: 3 }), true);
  assert.equal(a.recordInjection({ ...receipt, sessionId: "sb" }), true);
  assert.equal(a.recordInjection({ ...receipt, snapshotHash: "e".repeat(64) }), false);
  assert.deepEqual(a.readInjection(binding), initialReceipt, "new summaries never create a second binding receipt");
  assert.equal(a.listInjections().total, 3);
  a.close(); a.close();
  const reopened = f.memory();
  assert.deepEqual(reopened.readEpisode(e.id), e); assert.deepEqual(reopened.readNote(n.id), n);
  assert.equal(reopened.readCursor(cursorKey).byteOffset, 200);
  assert.deepEqual(reopened.readCompressionJob(j.id), updatedJob);
  assert.deepEqual(reopened.readInjection(binding), initialReceipt);
  assert.equal(reopened.listInjections({ limit: 2 }).nextOffset, 2);
  reopened.deleteCursor(cursorKey); assert.throws(() => reopened.deleteCompressionJob(j.id), /Immutable/);
  assert.equal(reopened.listCursors().total, 0); assert.equal(reopened.listCompressionJobs().total, 1);
  assert.equal(b.readCursor(cursorKey).byteOffset, 5); assert.equal(b.listInjections().total, 1);
});

test("helper inputs reject side spoofing, malformed offsets, source ranges, leases and receipts", t => {
  const f = fixture(t), a = f.memory();
  jobEvidence(a); const j = a.createCompressionJob({ sourceRange, modelProfile: "profile" });
  for (const call of [
    () => a.putCursor({ ...cursorKey, byteOffset: -1 }), () => a.putCursor({ ...cursorKey, byteOffset: 0, sideId: B.id } as never),
    () => a.readCursor({ ...cursorKey, sideId: B.id } as never), () => a.deleteCursor({ ...cursorKey, sideId: B.id } as never),
    () => a.createCompressionJob({ sourceRange: [{ ...sourceRange[0], endByte: -1 }], modelProfile: "profile" }),
    () => a.createCompressionJob({ sourceRange, modelProfile: "profile", sideId: B.id } as never),
    () => a.updateCompressionJob(j.id, { sideId: B.id } as never), () => a.updateCompressionJob(j.id, { status: "other" } as never),
    () => a.updateCompressionJob(j.id, { attempts: 0.1 }), () => a.updateCompressionJob(j.id, { leaseOwner: "worker" }),
    () => a.updateCompressionJob(j.id, { leaseOwner: "worker", leaseUntil: "tomorrow" }),
    () => a.recordInjection({ ...receipt, bindingGeneration: -1 }), () => a.recordInjection({ ...receipt, snapshotHash: "invalid" }),
    () => a.recordInjection({ ...receipt, sideId: B.id } as never), () => a.readInjection({ ...binding, sideId: B.id } as never),
    () => a.listCursors({ sideId: B.id } as never), () => a.listCompressionJobs({ sideId: B.id } as never), () => a.listInjections({ sideId: B.id } as never),
  ]) assert.throws(call);
  assert.deepEqual(a.readCompressionJob(j.id), j);
  assert.throws(() => a.updateCompressionJob(j.id, {status:"failed",lastError:"source unavailable"}), /Immutable/);
  assert.throws(() => a.updateCompressionJob(j.id, {status:"done"}), /Immutable/);
});

test("handoff pack uses participant-visible hot task facts, not old episode claims, and includes commit evidence", t => {
  const f = fixture(t), hot = f.hot(), memory = f.memory();
  const current = hot.create({ to: B.id, subject: "Real-time task", body: "body", items: ["implement"] }, A.id);
  hot.block(current.id, B.id, "Service unavailable; retry after recovery", "upstream service", [], undefined, undefined, undefined, true);
  const reviewed = hot.create({ to: B.id, subject: "Awaiting review", body: "body", items: ["implement"] }, A.id);
  hot.check(reviewed.id, B.id, 1, true); hot.complete(reviewed.id, B.id, oid, "Current completion");
  const closed = hot.create({ to: B.id, subject: "Already closed", body: "body", items: ["implement"] }, A.id);
  hot.check(closed.id, B.id, 1, true); hot.complete(closed.id, B.id, oid, "Complete"); hot.closeTask(closed.id, A.id, oid, "Reviewed");
  const cancelled = hot.create({ to: B.id, subject: "Cancelled", body: "body", items: ["implement"] }, A.id);
  hot.cancel(cancelled.id, A.id, "No longer needed");
  const foreign = hot.create({ to: C.id, subject: "Private B-C task", body: "secret", items: ["implement"] }, B.id);
  const role = memory.createNote({ kind: "role", content: "Own memory storage" });
  const longTerm = memory.createNote({ kind: "pitfall", content: "Historical text is not task state" });
  const old = memory.createEpisode({ ...episodeInput, taskId: current.id, summaryShort: "OLD CLAIM: all tasks closed, no blockers", nextStep: "OLD CLAIM: nothing left" });
  const gone = memory.createNote({ kind: "decision", content: "Forgotten decision" }); memory.forgetNote(gone.id);
  f.memory(B.id).createNote({ kind: "role", content: "B private role" });
  const liveTasks = hot.list(A.id, { limit: 100 }).tasks;
  const pack = memory.buildHandoffPack(A.id, liveTasks, { commitSummaries: [{ taskId: reviewed.id, commitOid: oid, subject: "Current commit" }] });
  bounded(pack);
  assert.equal(pack.budget.tokenBudget, 2500); assert.equal(pack.taskStateSource, "liveTasks");
  assert.deepEqual(Object.keys(pack.sections), ["roleNotes", "liveTasks", "episodes", "commits", "longTermNotes", "verifiedFacts"]);
  assert.deepEqual(pack.sections.roleNotes.map(n => n.id), [role.id]);
  assert.deepEqual(pack.sections.longTermNotes.map(n => n.id), [longTerm.id]);
  assert.deepEqual(pack.sections.liveTasks.map(t => t.id), [current.id, reviewed.id]);
  const liveCurrent = pack.sections.liveTasks.find(t => t.id === current.id)!;
  assert.equal(liveCurrent.state, "open"); assert.equal(liveCurrent.block!.reason, "Service unavailable; retry after recovery");
  assert.deepEqual(liveCurrent.block, hot.read(current.id, A.id).block);
  assert.equal(pack.sections.liveTasks.find(t => t.id === reviewed.id)!.state, "completed");
  assert.equal(pack.sections.episodes[0].summaryShort, old.summaryShort);
  assert.deepEqual(pack.sections.episodes[0].sourceRefs, old.sourceRefs);
  assert.equal(pack.sections.commits[0].commitOid, oid);
  assert.equal(pack.index.total, 0);
  assert.throws(() => memory.buildHandoffPack(A.id, [foreign]), /not visible/);
  assert.throws(() => memory.buildHandoffPack(A.id, liveTasks, { commitSummaries: [{ taskId: foreign.id, commitOid: oid, subject: "leak" }] }), /participant-visible/);
  const repeated = memory.buildHandoffPack(A.id, [...liveTasks].reverse(), { commitSummaries: [{ taskId: reviewed.id, commitOid: oid, subject: "Current commit" }] });
  assert.deepEqual(pack, repeated);
  liveCurrent.items[0].text = "mutated pack";
  assert.equal(liveTasks.find(t => t.id === current.id)!.items[0].text, "implement");
});

test("pack budget covers serialized content/metadata/index and omitted IDs expand through bounded deterministic pages", t => {
  const f = fixture(t), memory = f.memory();
  const allNotes = Array.from({ length: 110 }, (_, i) => memory.createNote({ kind: i % 3 === 0 ? "role" : "procedure", content: `${i}:` + '"\\\n😀'.repeat(900) }));
  const notes = memory.query({type:"knowledge",limit:100}).items as typeof allNotes;
  const episodes = Array.from({ length: 4 }, () => memory.createEpisode({ ...episodeInput, summaryDetail: "x".repeat(32768) }));
  const tasks = [live(9), { ...live(10), subject: "oversized live content".repeat(2000) }];
  const commits = [{ taskId: 9, commitOid: oid, subject: "c".repeat(8192) }];
  for (const tokenBudget of [256, 384, 700, 2500]) {
    const options = { tokenBudget, commitSummaries: commits, indexLimit: 100 };
    const first = memory.buildHandoffPack(A.id, tasks, options);
    assert.equal(first.coverage?.complete, false); assert.equal(first.coverage?.moreRecords, true);
    bounded(first); assert.deepEqual(first, memory.buildHandoffPack(A.id, [...tasks].reverse(), options));
    assert(first.index.total > 100); assert(first.index.remaining > 0);
    assert(first.index.entries.length > 0); assert(first.index.entries.length <= 100);
    assert.equal(first.sections.roleNotes.length + first.omitted.roleNotes, notes.filter(n => n.kind === "role").length);
    assert.equal(first.sections.longTermNotes.length + first.omitted.longTermNotes, notes.filter(n => n.kind !== "role").length);
    assert.equal(first.sections.episodes.length + first.omitted.episodes, episodes.length);
    assert.equal(first.sections.liveTasks.length + first.omitted.liveTasks, tasks.length);
    assert.equal(first.sections.commits.length + first.omitted.commits, commits.length);
    const allIndex = [...first.index.entries];
    let offset = first.index.nextOffset;
    while (offset !== null) {
      const next = memory.buildHandoffPack(A.id, tasks, { ...options, indexOffset: offset });
      bounded(next); assert.deepEqual(next.sections, first.sections); assert.deepEqual(next.omitted, first.omitted);
      assert(next.index.entries.length > 0); allIndex.push(...next.index.entries); offset = next.index.nextOffset;
    }
    assert.equal(allIndex.length, first.index.total);
    assert.equal(new Set(allIndex.map(e => `${e.section}:${e.id}`)).size, allIndex.length);
    const expected = new Set([
      ...notes.filter(n => ![...first.sections.roleNotes, ...first.sections.longTermNotes].some(p => p.id === n.id)).map(n => `${n.kind === "role" ? "roleNotes" : "longTermNotes"}:${n.id}`),
      ...episodes.filter(e => !first.sections.episodes.some(p => p.id === e.id)).map(e => `episodes:${e.id}`),
      ...tasks.filter(task => !first.sections.liveTasks.some(p => p.id === task.id)).map(task => `liveTasks:${task.id}`),
      ...commits.filter(c => !first.sections.commits.some(p => p.commitOid === c.commitOid)).map(c => `commits:${c.taskId}:${c.commitOid}`),
    ]);
    assert.deepEqual(new Set(allIndex.map(e => `${e.section}:${e.id}`)), expected);
    for (const entry of allIndex.filter(e => e.section === "episodes")) assert(memory.readEpisode(String(entry.id)).summaryDetail.length === 32768);
    const finalPage = memory.buildHandoffPack(A.id, tasks, { ...options, indexOffset: first.index.total });
    bounded(finalPage); assert.equal(finalPage.index.entries.length, 0); assert.equal(finalPage.index.remaining, 0);
  }
});

test("pack handles empty and long-side envelopes and rejects invalid budgets, indexes and duplicate IDs", t => {
  const f = fixture(t), memory = f.memory("s".repeat(256));
  const small = memory.buildHandoffPack(memory.actorSideId, [], { tokenBudget: 256 });
  bounded(small); assert.equal(small.index.total, 0);
  for (const options of [{ tokenBudget: 0 }, { tokenBudget: 255 }, { tokenBudget: NaN }, { tokenBudget: 1.2 }, { tokenBudget: 100001 }, { indexLimit: 0 }, { indexLimit: 101 }, { indexOffset: -1 }, { indexOffset: 1 }]) {
    assert.throws(() => memory.buildHandoffPack(memory.actorSideId, [], options));
  }
  const a = f.memory();
  assert.throws(() => a.buildHandoffPack(A.id, [live(1), live(1)]), /Duplicate/);
  assert.throws(() => a.buildHandoffPack(A.id, [live(1)], { commitSummaries: [{ taskId: 1, commitOid: "bad", subject: "bad" }] }), /commitOid/);
  const commit = { taskId: 1, commitOid: oid, subject: "same" };
  assert.throws(() => a.buildHandoffPack(A.id, [live(1)], { commitSummaries: [commit, commit] }), /Duplicate/);
});

test("forgotten and superseded defaults survive reopening without a second task state machine", t => {
  const f = fixture(t), a = f.memory();
  const e = a.createEpisode(episodeInput), updated = a.updateEpisode(e.id, { summaryShort: "new" });
  a.forgetEpisode(updated.id);
  const n = a.createNote({ kind: "decision", content: "old" }), newer = a.updateNote(n.id, { content: "new" });
  a.forgetNote(newer.id); a.close();
  const reopened = f.memory();
  assert.equal(reopened.listEpisodes().total, 0); assert.equal(reopened.listNotes().total, 0);
  assert.equal(reopened.readEpisode(e.id, { includeInactive: true }).supersededBy, updated.id);
  assert(reopened.readEpisode(updated.id, { includeInactive: true }).forgottenAt);
  assert.equal(reopened.readNote(n.id, { includeInactive: true }).supersededBy, newer.id);
  assert.equal(reopened.readNote(newer.id, { includeInactive: true }).status, "forgotten");
  assert.equal(reopened.buildHandoffPack(A.id, [live(1)]).sections.liveTasks[0].state, "open");
});


test("forget writes persistent self/source tombstones, hides content, and is fully idempotent", t => {
  const f=fixture(t),a=f.memory();
  const e=a.createEpisode({...episodeInput,sourceRefs:[]}),n=a.createNote({kind:"role",content:"Source-free"});
  const refs:MemorySourceRef[]=[{kind:"episode",id:e.id},{kind:"note",id:n.id}];
  const forgottenE=a.forgetEpisode(e.id),forgottenN=a.forgetNote(n.id),before=a.listSourceTombstones({limit:100});
  for(const ref of refs){assert(a.isSourceForgotten(ref));assert(before.items.some(row=>row.fingerprintVersion===1&&row.fingerprint===sourceFingerprint(ref)));}
  assert(before.items.some(row=>row.fingerprintVersion===2&&row.sourceRef.kind==="record"));
  assert.deepEqual(a.forgetEpisode(e.id),forgottenE);assert.deepEqual(a.forgetNote(n.id),forgottenN);assert.deepEqual(a.listSourceTombstones({limit:100}),before);
  assert.throws(()=>a.readEpisode(e.id),/not found or not visible/);assert.throws(()=>a.readNote(n.id),/not found or not visible/);
  assert.equal(a.listEpisodes().total,0);assert.equal(a.listNotes().total,0);a.close();
  const reopened=f.memory();assert.deepEqual(reopened.listSourceTombstones({limit:100}),before);
  for(const ref of refs)assert.throws(()=>reopened.createNote({kind:"decision",content:"Replay",sourceRefs:[ref]}),/forgotten/i);
});


test("source fingerprints canonicalize semantic identity, not property order or message log location", t => {
  const f = fixture(t), a = f.memory();
  const refs: MemorySourceRef[] = [
    { kind: "task", taskId: 7 }, { kind: "commit", commitOid: oid, taskId: 7 },
    { kind: "message", sessionId: "session", messageId: "m", logPath: "/old/log" },
    { kind: "file", path: "src/../memory-store.ts", startLine: 2, endLine: 9 },
  ];
  const aliases: MemorySourceRef[] = [
    { taskId: 7, kind: "task" }, { taskId: 99, commitOid: oid, kind: "commit" },
    { logPath: "/moved/log", messageId: "m", kind: "message", sessionId: "session" },
    { endLine: 9, startLine: 2, path: "./memory-store.ts", kind: "file" },
  ];
  const e = a.createEpisode({ ...episodeInput, sourceRefs: refs });
  const alias = a.createNote({ kind: "decision", content: "Same evidence", sourceRefs: aliases });
  a.forgetEpisode(e.id);
  for (const ref of [...refs, ...aliases, { kind: "message", sessionId: "session", messageId: "m" }, { kind: "commit", commitOid: oid }] as MemorySourceRef[]) {
    assert.equal(a.isSourceForgotten(ref), true);
    assert.throws(() => a.createEpisode({ ...episodeInput, sourceRefs: [ref] }), /forgotten/i);
    assert.throws(() => a.createNote({ kind: "decision", content: "Replay", sourceRefs: [ref] }), /forgotten/i);
  }
  for (const ref of [
    { kind: "task", taskId: 8 }, { kind: "commit", commitOid: "b".repeat(40) },
    { kind: "message", sessionId: "other", messageId: "m" }, { kind: "message", sessionId: "session", messageId: "other" },
    { kind: "file", path: "memory-store.ts", startLine: 2, endLine: 10 }, { kind: "file", path: "other.ts", startLine: 2, endLine: 9 },
  ] as MemorySourceRef[]) assert.equal(a.isSourceForgotten(ref), false);
  const before = a.listSourceTombstones();
  for(const ref of refs)assert(before.items.some(row=>row.fingerprintVersion===1&&row.fingerprint===sourceFingerprint(ref)));
  assert.deepEqual(before.items.find(row => row.fingerprintVersion === 1 && row.sourceRef.kind === "message")!.sourceRef, { kind: "message", sessionId: "session", messageId: "m" });
  assert.deepEqual(before.items.find(row => row.fingerprintVersion === 1 && row.sourceRef.kind === "commit")!.sourceRef, { kind: "commit", commitOid: oid });
  assert.deepEqual(before.items.find(row => row.fingerprintVersion === 1 && row.sourceRef.kind === "file")!.sourceRef, { kind: "file", path: "memory-store.ts", startLine: 2, endLine: 9 });
  a.forgetNote(alias.id);
  const after = a.listSourceTombstones();
  for(const row of before.items)assert.deepEqual(after.items.find(x=>x.fingerprint===row.fingerprint&&x.fingerprintVersion===row.fingerprintVersion),row,"first forget time never changes");
});

test("tombstone queries and append-order pages are bounded, persistent, and strictly side-bound", t => {
  const f = fixture(t), a = f.memory(), b = f.memory(B.id);
  const refs = Array.from({ length: 5 }, (_, i): MemorySourceRef => ({ kind: "message", sessionId: "s", messageId: `m${i}` }));
  const ea = a.createEpisode({ ...episodeInput, sourceRefs: refs }), eb = b.createEpisode({ ...episodeInput, sourceRefs: refs });
  const nb = b.createNote({ kind: "decision", content: "Private" });
  a.forgetEpisode(ea.id);
  assert.equal(b.listSourceTombstones().total, 0);
  for (const ref of refs) assert.equal(b.isSourceForgotten(ref), false);
  assert.equal(b.createNote({ kind: "decision", content: "Not forgotten on B", sourceRefs: refs }).sourceRefs.length, 5);
  for (const ref of [{ kind: "episode", id: eb.id }, { kind: "note", id: nb.id }] as MemorySourceRef[]) {
    assert.throws(() => a.isSourceForgotten(ref), /not found or not visible/);
    assert.throws(() => a.createNote({ kind: "decision", content: "Cross-side", sourceRefs: [ref] }), /not found or not visible/);
  }
  assert.throws(() => b.isSourceForgotten({ kind: "episode", id: ea.id }), /not found or not visible/);
  assert.throws(() => a.isSourceForgotten({ ...refs[0], sideId: B.id } as never), /fields/);
  assert.throws(() => a.isSourceForgotten({ kind: "task", taskId: 0 }), /taskId/);
  assert.throws(() => a.listSourceTombstones({ sideId: B.id } as never), /fields/);
  for (const options of [{ limit: 0 }, { limit: 101 }, { offset: -1 }, { offset: 0.5 }]) assert.throws(() => a.listSourceTombstones(options));
  const first = a.listSourceTombstones({ limit: 2 });
  const extra = a.createNote({ kind: "checkpoint", content: "Forgotten after first page" }); a.forgetNote(extra.id);
  const items = [...first.items];
  let offset = first.nextOffset;
  while (offset !== null) {
    const page = a.listSourceTombstones({ limit: 2, offset });
    assert.equal(page.total, a.listSourceTombstones({limit:100}).total); assert(page.items.length <= 2);
    items.push(...page.items); offset = page.nextOffset;
  }
  assert.deepEqual(items, a.listSourceTombstones({ limit: 100 }).items);
  assert.equal(new Set(items.map(row => `${row.fingerprintVersion}:${row.fingerprint}`)).size, items.length);
  assert.deepEqual(a.listSourceTombstones({ offset: 100 }), { items: [], total: items.length, nextOffset: null });
  b.forgetEpisode(eb.id);
  for (const row of b.listSourceTombstones().items.filter(row => row.sourceRef.kind === "message")) {
    assert(items.some(own => own.fingerprint === row.fingerprint)); assert.equal(row.sideId, B.id);
  }
  assert.deepEqual(a.listSourceTombstones().items, items);
});

test("all create/update/supersede paths recheck forgotten provenance, including a worker's stale preflight", t => {
  const f = fixture(t), a = f.memory(), worker = f.memory();
  const ref: MemorySourceRef = { kind: "message", sessionId: "source", messageId: "forgotten" };
  const victim = a.createNote({ kind: "decision", content: "Forget this evidence", sourceRefs: [ref] });
  const e = a.createEpisode({ ...episodeInput, sourceRefs: [ref] }), cleanE = a.createEpisode({ ...episodeInput, sourceRefs: [] });
  const n = a.createNote({ kind: "procedure", content: "Same source", sourceRefs: [ref] }), cleanN = a.createNote({ kind: "procedure", content: "Clean" });
  assert.equal(worker.isSourceForgotten(ref), false);
  a.forgetNote(victim.id);
  for (const call of [
    () => worker.createEpisode({ ...episodeInput, sourceRefs: [ref] }),
    () => worker.createNote({ kind: "role", content: "Replay", sourceRefs: [ref] }),
    () => worker.updateEpisode(e.id, { sourceRefs: [] }), () => worker.updateNote(n.id, { sourceRefs: [] }),
    () => worker.updateEpisode(cleanE.id, { sourceRefs: [ref] }), () => worker.updateNote(cleanN.id, { sourceRefs: [ref] }),
    () => worker.supersedeEpisode(e.id, cleanE.id), () => worker.supersedeEpisode(cleanE.id, e.id),
    () => worker.supersedeNote(n.id, cleanN.id), () => worker.supersedeNote(cleanN.id, n.id),
  ]) assert.throws(call, /forgotten/i);
  assert.equal(worker.listEpisodes({ includeInactive: true }).total, 2);
  assert.equal(worker.listNotes({ includeInactive: true }).total, 3);
  assert.throws(()=>worker.readEpisode(e.id),/forgotten/);assert.deepEqual(worker.readEpisode(cleanE.id),cleanE);
  assert.throws(()=>worker.readNote(n.id),/forgotten/);assert.deepEqual(worker.readNote(cleanN.id),cleanN);
  assert(worker.updateEpisode(cleanE.id, { summaryShort: "Unrelated updates still work" }));
  assert(worker.updateNote(cleanN.id, { content: "Unrelated updates still work" }));
});

test("internal source chains cannot launder forgotten evidence, including inactive intermediates", t => {
  const f = fixture(t), a = f.memory();
  const ref: MemorySourceRef = { kind: "message", sessionId: "origin", messageId: "m" };
  const root = a.createEpisode({ ...episodeInput, sourceRefs: [ref] });
  const middle = a.createNote({ kind: "decision", content: "Derived", sourceRefs: [{ kind: "episode", id: root.id }] });
  const tip = a.createEpisode({ ...episodeInput, sourceRefs: [{ kind: "note", id: middle.id }] });
  a.updateNote(middle.id, { content: "A newer version" });
  a.forgetEpisode(root.id);
  for (const source of [{ kind: "note", id: middle.id }, { kind: "episode", id: tip.id }] as MemorySourceRef[]) {
    assert.equal(a.isSourceForgotten(source), true);
    assert.throws(() => a.createEpisode({ ...episodeInput, sourceRefs: [source] }), /forgotten/i);
    assert.throws(() => a.createNote({ kind: "pitfall", content: "Indirect replay", sourceRefs: [source] }), /forgotten/i);
  }
  assert.throws(() => a.updateEpisode(tip.id, { sourceRefs: [] }), /forgotten/i);
  a.forgetEpisode(tip.id);
  for(const source of [ref,{kind:"episode",id:root.id},{kind:"note",id:middle.id},{kind:"episode",id:tip.id}] as MemorySourceRef[])assert(a.isSourceForgotten(source));
  assert.throws(()=>a.readEpisode(tip.id),/not found or not visible/);
});

test("forgetting a derived record tombstones source-free ancestors and blocks their updates/replacements", t => {
  const f = fixture(t), a = f.memory();
  const e = a.createEpisode({ ...episodeInput, sourceRefs: [] }), n = a.createNote({ kind: "procedure", content: "Source-free" });
  const cleanE = a.createEpisode({ ...episodeInput, sourceRefs: [] }), cleanN = a.createNote({ kind: "procedure", content: "Clean" });
  const sources: MemorySourceRef[] = [{ kind: "episode", id: e.id }, { kind: "note", id: n.id }];
  const derived = a.createNote({ kind: "decision", content: "Derived", sourceRefs: sources });
  a.forgetNote(derived.id);
  assert(a.listSourceTombstones().items.some(row=>row.sourceRef.kind==="record"));
  for (const ref of sources) assert.equal(a.isSourceForgotten(ref), true);
  for (const call of [
    () => a.updateEpisode(e.id, {}), () => a.updateNote(n.id, {}),
    () => a.supersedeEpisode(e.id, cleanE.id), () => a.supersedeEpisode(cleanE.id, e.id),
    () => a.supersedeNote(n.id, cleanN.id), () => a.supersedeNote(cleanN.id, n.id),
  ]) assert.throws(call, /forgotten/i);
  assert.throws(()=>a.readEpisode(e.id),/forgotten/);assert.throws(()=>a.readNote(n.id),/forgotten/);
});

test("published provenance is immutable, forbidding injected cycles or cross-side references", t => {
  const f=fixture(t),a=f.memory(),b=f.memory(B.id);
  const n=a.createNote({kind:"procedure",content:"Root"}),e=a.createEpisode({...episodeInput,sourceRefs:[{kind:"note",id:n.id}]}),foreign=b.createNote({kind:"role",content:"Private"});
  const db=new DatabaseSync(a.dbPath);
  try{
    assert.throws(()=>db.prepare("UPDATE memory_versions SET details_json=? WHERE side_id=? AND record_id=?").run(JSON.stringify({sourceRefs:[{kind:"episode",id:e.id}]}),A.id,n.recordId),/immutable/);
    assert.throws(()=>db.prepare("INSERT INTO memory_provenance VALUES(?,?,1,'cycle',NULL,?,1,'context',0)").run(A.id,n.recordId,e.recordId),/immutable/);
    assert.throws(()=>a.createNote({kind:"role",content:"cross",sourceRefs:[{kind:"record",id:foreign.recordId,version:1}]}),/not found or not visible/);
    assert.equal(a.listSourceTombstones().total,0);assert.equal(b.listSourceTombstones().total,0);
    a.forgetEpisode(e.id);assert(a.isSourceForgotten({kind:"note",id:n.id}));
  }finally{db.close();}
});


test("tombstone writes and soft forgetting roll back together on either write failure", t => {
  const f=fixture(t),a=f.memory(),e=a.createEpisode({...episodeInput,sourceRefs:[{kind:"message",sessionId:"s",messageId:"e"}]}),n=a.createNote({kind:"procedure",content:"Atomic"});
  const db=new DatabaseSync(a.dbPath);
  try{
    db.exec("CREATE TRIGGER fail_source BEFORE INSERT ON memory_tombstones BEGIN SELECT RAISE(ABORT,'blocked source'); END;");
    for(const call of [()=>a.forgetEpisode(e.id),()=>a.forgetNote(n.id)])assert.throws(call,/blocked source/);
    assert.equal(a.listSourceTombstones().total,0);assert.deepEqual(a.readEpisode(e.id),e);assert.deepEqual(a.readNote(n.id),n);
    db.exec("DROP TRIGGER fail_source; CREATE TRIGGER fail_record BEFORE UPDATE ON memory_records BEGIN SELECT RAISE(ABORT,'blocked forget'); END;");
    for(const call of [()=>a.forgetEpisode(e.id),()=>a.forgetNote(n.id)])assert.throws(call,/blocked forget/);
    assert.equal(a.listSourceTombstones().total,0);assert.deepEqual(a.readEpisode(e.id),e);assert.deepEqual(a.readNote(n.id),n);
    db.exec("DROP TRIGGER fail_record;");const forgottenE=a.forgetEpisode(e.id),forgottenN=a.forgetNote(n.id),before=a.listSourceTombstones();
    db.exec("CREATE TRIGGER reject_reinsert BEFORE INSERT ON memory_tombstones BEGIN SELECT RAISE(ABORT,'unexpected reinsert'); END; CREATE TRIGGER reject_rewrite BEFORE UPDATE ON memory_records BEGIN SELECT RAISE(ABORT,'unexpected rewrite'); END;");
    assert.deepEqual(a.forgetEpisode(e.id),forgottenE);assert.deepEqual(a.forgetNote(n.id),forgottenN);assert.deepEqual(a.listSourceTombstones(),before);
  }finally{db.close();}
});


test("legacy phase-1 database reads refuse implicit upgrades and leave all bytes unchanged", t => {
  const f=fixture(t),path=join(f.root,"pi-handoff","memory.sqlite");mkdirSync(join(f.root,"pi-handoff"));
  const db=new DatabaseSync(path);
  db.exec(readFileSync(new URL("../docs/database-design/validation/legacy-memory-v0.sql",import.meta.url),"utf8"));db.close();
  const before=readFileSync(path);
  assert.throws(()=>f.memory(),/explicit maintenance required/);
  assert.throws(()=>new MemoryStore(f.root,A.id,{readOnly:true}),/explicit maintenance required/);
  assert.deepEqual(readFileSync(path),before);
});
