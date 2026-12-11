import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { HandoffStore, initializeHandoffSchema } from "../store.ts";
import { EventResume } from "../resume.ts";

const manualAction = { kind: 'manual' as const, limitation: 'Only the user can operate the physical Windows test device; no remote interface exists' };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pi-cowork-resume-"));
  const store = new HandoffStore(root);
  const peer = new HandoffStore(root);
  const side = (id: string) => {
    const side = { id, sessionId: `session-${id}`, pid: process.pid, worktree: root, branch: "main", name: id };
    store.register(side);
    return side;
  };
  const a = side("a"), b = side("b"), c = side("c");
  const create = (from = a.id, to = b.id) => peer.create({ to, subject: "deliver", body: "Authorized project work", items: ["finish"], refs: [] }, from);
  const complete = (id: number, assignee = b.id) => { peer.check(id, assignee, 1, true); peer.complete(id, assignee, "a".repeat(40), "done"); };
  return { root, store, peer, a, b, c, create, complete, cleanup() { peer.close(); store.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("peer writes durably route lifecycle events; stale events, checks and unrelated sides do not wake", () => {
  const f = fixture();
  try {
    const { store, a, b, c } = f;
    const first = f.create();
    assert(store.acquireResume(b.id, b.sessionId, "b"));
    assert(store.acquireResume(a.id, a.sessionId, "a"));
    assert(store.acquireResume(c.id, c.sessionId, "c"));
    let batch = store.pendingResume(b.id, "b")!;
    assert.deepEqual(batch.events.map(e => [e.taskId, e.kind]), [[first.id, "created"]]);
    assert.equal(store.pendingResume(c.id, "c"), null);
    store.acknowledgeResume(b.id, "b", batch.throughSeq);
    f.complete(first.id);
    batch = store.pendingResume(a.id, "a")!;
    assert.deepEqual(batch.events.map(e => e.kind), ["complete"]);
    store.acknowledgeResume(a.id, "a", batch.throughSeq);
    f.peer.reopen(first.id, a.id, "needs more");
    assert.deepEqual(store.pendingResume(b.id, "b")!.events.map(e => e.kind), ["reopen"]);
    f.complete(first.id);
    f.peer.closeTask(first.id, a.id, "a".repeat(40), "accepted");
    assert.deepEqual(store.pendingResume(b.id, "b")!.events, []);
    store.acknowledgeResume(b.id, "b", store.pendingResume(b.id, "b")!.throughSeq);
    assert.deepEqual(store.pendingResume(a.id, "a")!.events, []);
    const waiting = f.create();
    const dep = f.create(b.id, a.id);
    f.complete(dep.id, a.id);
    f.peer.closeTask(dep.id, b.id, "a".repeat(40), "accepted");
    assert.deepEqual(store.pendingResume(b.id, "b")!.events.map(e => [e.taskId, e.kind]), [[waiting.id, "created"]]);
    // B is the assignee of a closed task, and still has other work; acceptance
    // from A is a relevant dependency change.
    const secondDep = f.create(); f.complete(secondDep.id);
    f.peer.closeTask(secondDep.id, a.id, "a".repeat(40), "accepted");
    assert(store.pendingResume(b.id, "b")!.events.some(e => e.taskId === secondDep.id && e.kind === "close"));
  } finally { f.cleanup(); }
});

test("assignee closure routes to the creator, skips self and keeps history after creator archival", () => {
  const f = fixture();
  try {
    const { store, peer, a, b, c } = f;
    const active = f.create();
    f.create(b.id, a.id); // Keep the creator eligible for a close event.
    f.create(); // Keep the assignee eligible too, to detect any self-event.
    assert(store.acquireResume(a.id, a.sessionId, "creator"));
    assert(store.acquireResume(b.id, b.sessionId, "assignee"));
    f.complete(active.id);
    const closed = peer.closeTask(active.id, b.id, "a".repeat(40), "Verified delivery");
    assert(store.pendingResume(a.id, "creator")!.events.some(e => e.taskId === active.id && e.kind === "close"));
    assert(!store.pendingResume(b.id, "assignee")!.events.some(e => e.taskId === active.id && e.kind === "close"));
    assert.equal(peer.closeTask(active.id, b.id, "a".repeat(40), "Retry").events.length, closed.events.length);

    const orphaned = f.create();
    f.complete(orphaned.id);
    peer.removeSide(c, a.id, a.sessionId, "Archive the creator");
    const archived = peer.closeTask(orphaned.id, b.id, "a".repeat(40), "Verified evidence after creator archival");
    assert.equal(archived.state, "closed");
    assert.equal(archived.creator.id, a.id);
    assert.equal(archived.assignee.id, b.id);
    assert.equal(archived.events.at(-1)!.data.reviewMode, "self");
    assert(!peer.list(b.id, { activeOnly: true }).tasks.some(task => task.id === orphaned.id));
    assert(peer.list(b.id).tasks.some(task => task.id === orphaned.id));
  } finally { f.cleanup(); }
});

test("long historical backlogs skip superseded events even across delivery pages", () => {
  const f = fixture();
  try {
    const task = f.create();
    for (let i = 0; i < 101; i++) {
      f.complete(task.id);
      f.peer.reopen(task.id, f.a.id, `revision ${i}`);
    }
    assert(f.store.acquireResume(f.b.id, f.b.sessionId, "backlog"));
    const first = f.store.pendingResume(f.b.id, "backlog")!;
    assert.deepEqual(first.events, []);
    f.store.acknowledgeResume(f.b.id, "backlog", first.throughSeq);
    const last = f.store.pendingResume(f.b.id, "backlog")!;
    assert.deepEqual(last.events.map(e => [e.taskId, e.kind]), [[task.id, "reopen"]]);
    f.store.acknowledgeResume(f.b.id, "backlog", last.throughSeq);
    assert.equal(f.store.pendingResume(f.b.id, "backlog"), null);
  } finally { f.cleanup(); }
});

test("resume consumer lease prevents duplicate processes and rejects retired sessions", () => {
  const f = fixture();
  try {
    const { store, peer, b } = f;
    assert(store.acquireResume(b.id, b.sessionId, "first", 1000));
    assert(!peer.acquireResume(b.id, b.sessionId, "second", 1001));
    assert(peer.acquireResume(b.id, b.sessionId, "second", 16001));
    assert(!store.acquireResume(b.id, "wrong-session", "third", 40000));
    store.releaseResume(b.id, "first");
    assert(!store.acquireResume(b.id, b.sessionId, "first", 16002));
    store.setResumeEnabled(b.id, false, "stopped");
    assert(!store.acquireResume(b.id, b.sessionId, "second", 17000));
  } finally { f.cleanup(); }
});

test("first upgrade backfills actionable old records and triggers catch old writer SQL", () => {
  const f = fixture();
  try {
    const task = f.create();
    const sql = new DatabaseSync(f.store.dbPath);
    sql.exec("DROP TRIGGER handoff_resume_created; DROP TRIGGER handoff_resume_changed; DROP TRIGGER handoff_resume_dependency; DROP TRIGGER handoff_resume_integration; DROP TRIGGER handoff_resume_blocked; DROP TRIGGER handoff_resume_reply; DROP TRIGGER handoff_resume_priority; DROP TABLE handoff_resume_events; DROP TABLE handoff_resume_state;");
    sql.exec("BEGIN IMMEDIATE"); initializeHandoffSchema(sql); sql.exec("COMMIT"); // Explicit fixture backfill.
    const upgraded = new HandoffStore(f.root);
    try {
      assert(upgraded.acquireResume(f.b.id, f.b.sessionId, "upgraded"));
      assert.equal(upgraded.pendingResume(f.b.id, "upgraded")!.events[0].taskId, task.id);
      // Raw legacy SQL, without calling any new extension method.
      sql.prepare("INSERT INTO handoff_task_events(task_id,actor,kind,data_json,at) VALUES(?,?,'reopen',?,?)")
        .run(task.id, f.a.id, JSON.stringify({ note: "legacy peer" }), new Date().toISOString());
      assert.equal(upgraded.pendingResume(f.b.id, "upgraded")!.events.at(-1)!.kind, "reopen");
    } finally { upgraded.close(); sql.close(); }
  } finally { f.cleanup(); }
});

function dispatcher(f: ReturnType<typeof fixture>, entries: unknown[] = [], self = f.b) {
  let idle = true, pendingMessages = false, editor = "";
  const sent: any[] = [], notices: string[] = [];
  const ctx: any = { mode: "rpc", isIdle: () => idle, hasPendingMessages: () => pendingMessages,
    ui: { notify: (text: string) => notices.push(text), getEditorText: () => editor }, sessionManager: { getEntries: () => entries } };
  const resume = new EventResume({ sendMessage: (message: any, options: any) => { sent.push({ ...message, options }); } } as any, f.store, self, ctx);
  resume.start();
  return { resume, sent, ctx, notices, idle: (v: boolean) => idle = v,
    persist: (message: any) => {
      entries.push({ type: "custom_message", customType: message.customType, details: message.details });
      resume.observeMessage({ role: "custom", ...message });
    },
    queued: (v: boolean) => pendingMessages = v, editor: (v: string) => editor = v };
}

test("idle dispatch batches events without task text; busy/UI/editor states defer, durable message deduplicates reload", () => {
  const f = fixture();
  const d = dispatcher(f);
  try {
    f.create(); f.create();
    d.idle(false); d.resume.tick(); assert.equal(d.sent.length, 0);
    d.idle(true); d.queued(true); d.resume.tick(); assert.equal(d.sent.length, 0);
    d.queued(false); d.resume.uiWaiting(true); d.resume.tick(); assert.equal(d.sent.length, 0);
    d.resume.uiWaiting(false); d.ctx.mode = "tui"; d.editor("draft"); d.resume.tick(); assert.equal(d.sent.length, 0);
    d.editor(""); d.resume.tick();
    assert.equal(d.sent.length, 1);
    assert.equal(d.sent[0].customType, "pi-cowork-resume");
    assert.match(d.sent[0].content, /#1、#2 created：承接方读取任务/);
    assert.equal(d.sent[0].details.scope, 'targeted');
    assert.deepEqual(d.sent[0].details.events, [{ taskId: 1, kind: 'created' }, { taskId: 2, kind: 'created' }]);
    assert.doesNotMatch(d.sent[0].content, /Authorized project work|deliver/);
    assert(d.sent[0].content.length < 300, 'ordinary events group targets instead of repeating policy per task');
    assert.doesNotMatch(d.sent[0].content, /blocked：|checkpoint：/);
    assert.deepEqual(d.sent[0].options, { triggerTurn: true, deliverAs: "followUp" });
    d.resume.tick(); assert.equal(d.sent.length, 1);
    const delivered = d.sent[0];
    // Simulate a crash after the custom message persisted and both tasks were
    // completed, before our observer acknowledged the cursor. Recovery must not
    // replay delivered work that is now waiting for the creator.
    f.complete(1); f.complete(2);
    d.resume.stop();
    const restored = dispatcher(f, [{ type: "custom_message", customType: delivered.customType, details: delivered.details }]);
    try {
      restored.resume.tick(); assert.equal(restored.sent.length, 0);
      assert.equal(f.store.resumeStatus(f.b.id).pendingEvents, 0);
      f.create(); restored.resume.tick(); assert.equal(restored.sent.length, 1);
      restored.resume.observeMessage({ role: "custom", ...restored.sent[0] });
      restored.resume.tick();
      assert.equal(f.store.resumeStatus(f.b.id).pendingEvents, 1, "message_end alone precedes durable persistence");
      restored.persist(restored.sent[0]);
      restored.resume.tick(); assert.equal(restored.sent.length, 1);
      assert.equal(f.store.resumeStatus(f.b.id).pendingEvents, 0);
    } finally { restored.resume.stop(); }
  } finally { d.resume.stop(); f.cleanup(); }
});

for (const customType of ["pi-handoff-resume", "pi-cowork-resume"]) {
  test(`reload recovers persisted ${customType} cursors without replaying delivered events`, () => {
    const f = fixture();
    let d: ReturnType<typeof dispatcher> | undefined;
    try {
      f.create();
      assert(f.store.acquireResume(f.b.id, f.b.sessionId, "before-reload"));
      f.store.reconcileResume(f.b.id, "before-reload");
      const batch = f.store.pendingResume(f.b.id, "before-reload")!;
      f.store.releaseResume(f.b.id, "before-reload");
      d = dispatcher(f, [{ type: "custom_message", customType, details: {
        sideId: f.b.id, dbPath: f.store.dbPath, throughSeq: batch.throughSeq,
      } }]);
      d.resume.tick();
      assert.equal(d.sent.length, 0);
      assert.equal(f.store.resumeStatus(f.b.id).pendingEvents, 0);
      f.create();
      d.resume.tick();
      assert.equal(d.sent.length, 1);
      assert.equal(d.sent[0].customType, "pi-cowork-resume");
    } finally { d?.resume.stop(); f.cleanup(); }
  });
}

test("user test blockers notify the creator with the actionable request", () => {
  const f = fixture();
  const d = dispatcher(f, [], f.a);
  try {
    const task = f.create();
    f.peer.block(task.id, f.b.id, "Need real manual verification", "user", [], "Run the installer on Windows and report the exact error text", manualAction);
    d.resume.tick();
    assert.equal(d.notices.length, 1);
    assert.match(d.notices[0], /需要你配合/);
    assert.match(d.notices[0], /Run the installer on Windows/);
    d.resume.tick();
    assert.equal(d.notices.length, 1, "a persisted blocked event is notified once");
    assert.equal(d.sent.length, 1);
  } finally { d.resume.stop(); f.cleanup(); }
});

test("user requests notify once even when resume is paused and are backfilled for existing blockers", () => {
  const f = fixture();
  const task = f.create();
  const request = "Open the saved build on Windows and report the exact startup error";
  f.peer.block(task.id, f.b.id, "Need a real user test", "user", [], request, manualAction);
  (f.store as any).db.exec("DROP TABLE handoff_user_request_notifications");
  const maintenance=(f.store as any).db as DatabaseSync; maintenance.exec("BEGIN IMMEDIATE"); initializeHandoffSchema(maintenance); maintenance.exec("COMMIT");
  const upgraded = new HandoffStore(f.root);
  try {
    assert.deepEqual(upgraded.pendingUserRequestNotifications(f.a.id), [{ taskId: task.id, blockSeq: f.store.read(task.id, f.a.id).events.findLast((event) => event.kind === "block")!.seq }]);
    upgraded.close();
    f.store.setResumeEnabled(f.a.id, false, "user paused this side");
    const d = dispatcher(f, [], f.a);
    try {
      d.resume.tick();
      assert.equal(d.notices.length, 1);
      assert.match(d.notices[0], /report the exact startup error/);
      assert.equal(d.sent.length, 0, "notification does not resume a paused model");
      assert.equal(f.store.resumeStatus(f.a.id).enabled, false);
      d.resume.tick();
      assert.equal(d.notices.length, 1, "persisted notification is not duplicated");
    } finally { d.resume.stop(); }
  } finally { f.cleanup(); }
});

test('blocked and dependency signals retain their specific safety reminders', () => {
  const f = fixture(), d = dispatcher(f);
  try {
    const dependency = f.create(f.b.id, f.a.id);
    f.peer.block(dependency.id, f.a.id, 'needs physical device result', 'user', [], 'Run the device test and report the result', manualAction);
    d.resume.tick();
    assert.match(d.sent[0].content, /blocked：发起方复核/);
    assert.match(d.sent[0].content, /其余只读新增、变化或仍可执行项/);
    assert.match(d.sent[0].content, /未变等待项不重读全文/);
    assert.doesNotMatch(d.sent[0].content, /checkpoint：/);
    d.persist(d.sent[0]); d.resume.tick();
    const own = f.create();
    f.peer.block(own.id, f.b.id, 'needs input', f.a.name, [dependency.id]);
    f.peer.unblock(dependency.id, f.a.id, 'device result verified');
    f.complete(dependency.id, f.a.id);
    d.resume.tick();
    assert.match(d.sent.at(-1).content, /依赖变化先验证材料和授权/);
  } finally { d.resume.stop(); f.cleanup(); }
});

test('all event types have distinct routes and mixed batches retain every target', () => {
  const f = fixture(), d = dispatcher(f);
  try {
    const kinds = ['created', 'reopen', 'blocked', 'dependency', 'complete', 'integration', 'close', 'checkpoint', 'reply'] as const;
    const events = kinds.map((kind, i) => ({ seq: i + 1, taskId: i + 10, kind }));
    f.store.pendingResume = () => ({ throughSeq: 9, events });
    d.resume.tick();
    assert.equal(d.sent.length, 1);
    assert.deepEqual(d.sent[0].details.events, events.map(({ taskId, kind }) => ({ taskId, kind })));
    for (const event of events) assert(d.sent[0].content.includes(`#${event.taskId} ${event.kind}：`));
    assert.match(d.sent[0].content, /重读退回意见/);
    assert.match(d.sent[0].content, /对侧新增材料或澄清/);
    assert.match(d.sent[0].content, /不能代他侧解除阻塞/);
    assert.match(d.sent[0].content, /依赖变化先验证材料和授权/);
    assert.match(d.sent[0].content, /精确提交及完整范围/);
    assert.match(d.sent[0].content, /排队或运行中等待事件/);
    assert.match(d.sent[0].content, /不重做已关闭交付/);
    assert.match(d.sent[0].content, /必须重读指定未收口任务，即使摘要未变/);
  } finally { d.resume.stop(); f.cleanup(); }
});

test('blocked report targets only that report, not stable blocked or waiting tasks', () => {
  const f = fixture(), d = dispatcher(f);
  try {
    const stable = f.create();
    f.peer.block(stable.id, f.b.id, 'device result still missing', 'user', [], 'Run the device test and report the result', manualAction);
    const waiting = f.create(); f.complete(waiting.id);
    f.create(f.b.id, f.a.id); // Sent work is not this side's implementation duty.
    const target = f.create(f.b.id, f.a.id);
    f.peer.block(target.id, f.a.id, 'missing external input', 'user', [], 'Run the local hardware test and report the result', manualAction);
    d.resume.tick();
    assert.deepEqual(d.sent[0].details.events, [{ taskId: target.id, kind: 'blocked' }]);
    assert.doesNotMatch(d.sent[0].content, new RegExp(`#${stable.id}(?:[^0-9]|$)`));
    assert.doesNotMatch(d.sent[0].content, new RegExp(`#${waiting.id}(?:[^0-9]|$)`));
    d.persist(d.sent[0]); d.resume.tick();
    d.resume.settled(false);
    assert.equal(d.sent.length, 1, 'unchanged waiting work cannot trigger a global reread loop');
  } finally { d.resume.stop(); f.cleanup(); }
});

test('dependency plan names the affected blocked task and keeps unrelated blockers quiet', () => {
  const f = fixture();
  let d: ReturnType<typeof dispatcher> | undefined;
  try {
    const dependency = f.create(f.b.id, f.a.id); f.complete(dependency.id, f.a.id);
    assert(f.store.acquireResume(f.b.id, f.b.sessionId, 'baseline'));
    f.store.acknowledgeResume(f.b.id, 'baseline', f.store.pendingResume(f.b.id, 'baseline')!.throughSeq);
    f.store.releaseResume(f.b.id, 'baseline');
    const target = f.create(); f.peer.block(target.id, f.b.id, 'reviewed input, waiting acceptance', 'a', [dependency.id]);
    const stable = f.create(); f.peer.block(stable.id, f.b.id, 'external condition unchanged', 'user', [], 'Run the local hardware test and report the result', manualAction);
    f.peer.closeTask(dependency.id, f.b.id, 'a'.repeat(40), 'input verified');
    d = dispatcher(f); d.resume.tick();
    assert.deepEqual(d.sent[0].details.events, [{ taskId: target.id, kind: 'dependency' }]);
    assert.match(d.sent[0].content, /必要依赖/);
    assert.match(d.sent[0].content, /不能自动放行/);
    assert.doesNotMatch(d.sent[0].content, new RegExp(`#${stable.id}(?:[^0-9]|$)`));
    assert.equal(f.store.read(target.id, f.b.id).block?.needsReview, true);
  } finally { d?.resume.stop(); f.cleanup(); }
});

test('grouped plans keep large batches bounded and new arrivals are not lost while busy', () => {
  const f = fixture(), d = dispatcher(f);
  try {
    for (let i = 0; i < 101; i++) f.create();
    d.resume.tick();
    assert.equal(d.sent[0].details.events.length, 100);
    assert(d.sent[0].content.length < 1200);
    assert.equal(d.sent[0].content.split('承接方读取任务').length - 1, 1);
    d.persist(d.sent[0]); d.idle(false); d.resume.tick();
    const newTask = f.create();
    assert.equal(d.sent.length, 1);
    d.idle(true); d.resume.settled(false);
    assert.deepEqual(d.sent[1].details.events.map((event: any) => event.taskId), [101, newTask.id]);
  } finally { d.resume.stop(); f.cleanup(); }
});

test("abort and model failure persistently pause event runs without discarding pending work", () => {
  const f = fixture();
  const d = dispatcher(f);
  try {
    d.resume.settled(true);
    f.create(); d.resume.tick(); assert.equal(d.sent.length, 0);
    assert.equal(f.store.resumeStatus(f.b.id).enabled, false);
    f.store.setResumeEnabled(f.b.id, true);
    d.resume.tick(); assert.equal(d.sent.length, 1);
    d.persist(d.sent[0]);
    d.resume.tick();
    d.resume.runStarted();
    d.resume.observeMessage({ role: "assistant", stopReason: "error", errorMessage: "provider 502" });
    d.resume.settled(false);
    assert.equal(f.store.resumeStatus(f.b.id).enabled, false);
    f.create(); d.resume.tick(); assert.equal(d.sent.length, 1);
    assert.equal(f.store.resumeStatus(f.b.id).pendingEvents, 1);
    assert.equal(d.notices.length, 2);
    f.store.setResumeEnabled(f.b.id, true);
    d.resume.tick(); assert.equal(d.sent.length, 2);
    // Recovery rechecks both the failed, already-delivered task and the task
    // that arrived while paused. Repeated enabling cannot manufacture a loop.
    assert.deepEqual(d.sent[1].details.events.map((event: any) => event.taskId).sort((a: number, b: number) => a - b), [1, 2]);
    d.persist(d.sent[1]);
    d.resume.tick();
    f.store.setResumeEnabled(f.b.id, true);
    d.resume.tick(); assert.equal(d.sent.length, 2);
  } finally { d.resume.stop(); f.cleanup(); }
});

test("explicit recovery while already enabled rechecks current work once, not stale blockers", () => {
  const f = fixture();
  const d = dispatcher(f);
  try {
    const task = f.create();
    const blocked = f.create();
    f.store.block(blocked.id, f.b.id, "Missing required input", "peer");
    const self = f.create(f.b.id, f.b.id);
    f.complete(self.id);
    d.resume.tick(); d.persist(d.sent[0]); d.resume.tick();
    assert.equal(f.store.resumeStatus(f.b.id).pendingEvents, 0);
    f.store.setResumeEnabled(f.b.id, true, null, true);
    const pending = f.store.resumeStatus(f.b.id).pendingEvents;
    f.store.setResumeEnabled(f.b.id, true, null, true);
    assert.equal(f.store.resumeStatus(f.b.id).pendingEvents, pending);
    d.resume.tick();
    assert.deepEqual(d.sent[1].details.events, [{ taskId: task.id, kind: "created" }, { taskId: self.id, kind: "complete" }]);
  } finally { d.resume.stop(); f.cleanup(); }
});

test("background result survives reload and pause and wakes only its assignee once, even for a failed result", () => {
  const f = fixture();
  const task = f.create(f.b.id, f.b.id);
  const output = join(f.root, "result.json");
  const entries: unknown[] = [];
  const d = dispatcher(f, entries);
  try {
    assert.throws(() => f.store.watchBackgroundResult(task.id, f.c.id, output, 30), /not visible/);
    assert.throws(() => f.store.watchBackgroundResult(task.id, f.b.id, "relative", 30), /absolute/);
    const waiting = f.store.watchBackgroundResult(task.id, f.b.id, output, 30);
    assert.deepEqual(f.peer.watchBackgroundResult(task.id, f.b.id, output, 40), waiting);
    assert.throws(() => f.store.watchBackgroundResult(task.id, f.b.id, output + ".other", 30), /already watching/);
    assert.equal(f.peer.list(f.b.id).tasks[0].backgroundResult?.state, "waiting");
    d.resume.tick(); assert.equal(d.sent.length, 0, "no checkpoint while the registered job is pending");
    d.resume.stop();
    f.store.setResumeEnabled(f.b.id, false);
    writeFileSync(output + ".tmp", '{"status":"failed"}');
    renameSync(output + ".tmp", output);
    const restored = dispatcher(f, entries);
    const unrelated = dispatcher(f, [], f.a);
    try {
      restored.resume.tick(); unrelated.resume.tick();
      assert.equal(restored.sent.length, 0);
      assert.equal(unrelated.sent.length, 0);
      assert.equal(f.store.read(task.id, f.b.id).backgroundResult?.state, "waiting");
      f.store.setResumeEnabled(f.b.id, true, null, true);
      restored.idle(false); restored.resume.tick(); assert.equal(restored.sent.length, 0);
      restored.idle(true); restored.resume.tick();
      assert.equal(restored.sent.length, 1);
      assert.match(restored.sent[0].content, /background：.*不代表通过/);
      assert.doesNotMatch(restored.sent[0].content, /failed|result\.json/);
      const after = f.peer.read(task.id, f.b.id);
      assert.deepEqual(after.backgroundResult, { ...waiting, state: "ready" });
      assert.equal(after.state, "open");
      assert.equal(after.block, null);
      restored.persist(restored.sent[0]); restored.resume.tick(); restored.resume.settled(false); restored.resume.tick();
      assert.equal(restored.sent.length, 1, "an unchanged result must not generate a second turn");
      assert.match(restored.notices.at(-1)!, /仍未收口/);
    } finally { unrelated.resume.stop(); restored.resume.stop(); }
  } finally { d.resume.stop(); f.cleanup(); }
});

test("background timeout is durable and cancelled or reopened work cannot receive a stale result", () => {
  const f = fixture();
  try {
    const task = f.create();
    assert.throws(() => f.store.watchBackgroundResult(task.id, f.a.id, join(f.root, "wrong"), 1), /Only the assignee/);
    assert(f.store.acquireResume(f.b.id, f.b.sessionId, "consumer"));
    f.store.acknowledgeResume(f.b.id, "consumer", f.store.pendingResume(f.b.id, "consumer")!.throughSeq);
    const file = join(f.root, "late.json"), cancelledFile = join(f.root, "cancelled.json");
    const watch = f.store.watchBackgroundResult(task.id, f.b.id, file, 1);
    const cancelled = f.create();
    f.store.watchBackgroundResult(cancelled.id, f.b.id, cancelledFile, 1);
    f.store.cancel(cancelled.id, f.a.id, "no longer required");
    writeFileSync(cancelledFile, "obsolete");
    f.store.discoverBackgroundResults(f.b.id, "wrong-consumer", Date.parse(watch.deadline));
    assert.equal(f.peer.read(task.id, f.b.id).backgroundResult?.state, "waiting");
    f.store.discoverBackgroundResults(f.b.id, "consumer", Date.parse(watch.deadline));
    const beforeReturn = f.store.pendingResume(f.b.id, "consumer")!;
    assert.deepEqual(beforeReturn.events.filter(e => e.kind === 'background').map(e => e.taskId), [task.id]);
    assert.equal(f.peer.read(task.id, f.b.id).backgroundResult?.state, "timedOut");
    assert.equal(f.peer.read(task.id, f.a.id).backgroundResult, undefined);
    f.complete(task.id);
    f.store.reopen(task.id, f.a.id, "revision");
    assert.throws(() => f.store.watchBackgroundResult(task.id, f.b.id, file, 1), /fresh result path/);
    assert.equal(f.store.pendingResume(f.b.id, "consumer")!.events.some(e => e.kind === 'background'), false);
  } finally { f.cleanup(); }
});

test("checkpoints persist once per task revision and only target this side's work", () => {
  const f = fixture();
  try {
    const task = f.create();
    assert(f.store.acquireResume(f.b.id, f.b.sessionId, "b"));
    let batch = f.store.pendingResume(f.b.id, "b")!;
    f.store.acknowledgeResume(f.b.id, "b", batch.throughSeq);
    assert.deepEqual(f.store.reconcileResume(f.b.id, "b"), { queued: [task.id], stalled: [] });
    batch = f.store.pendingResume(f.b.id, "b")!;
    assert.deepEqual(batch.events.map(e => [e.taskId, e.kind]), [[task.id, "checkpoint"]]);
    f.store.acknowledgeResume(f.b.id, "b", batch.throughSeq);
    f.peer.check(task.id, f.b.id, 1, false); // A no-op is not a new revision.
    assert.deepEqual(f.peer.reconcileResume(f.b.id, "b"), { queued: [], stalled: [task.id] });
    f.peer.check(task.id, f.b.id, 1, true);
    assert.deepEqual(f.store.reconcileResume(f.b.id, "b"), { queued: [task.id], stalled: [] });
    f.complete(task.id);
    assert.deepEqual(f.store.pendingResume(f.b.id, "b")!.events, [], "completed work supersedes its checkpoint");
    assert.deepEqual(f.store.reconcileResume(f.b.id, "b"), { queued: [], stalled: [] });
    assert(f.store.acquireResume(f.a.id, f.a.sessionId, "a"));
    assert.deepEqual(f.store.reconcileResume(f.a.id, "a"), { queued: [task.id], stalled: [] }, "creator still needs to review");
    assert(f.store.acquireResume(f.c.id, f.c.sessionId, "c"));
    assert.deepEqual(f.store.reconcileResume(f.c.id, "c"), { queued: [], stalled: [] });
    f.store.setResumeEnabled(f.a.id, false);
    assert.deepEqual(f.store.reconcileResume(f.a.id, "a"), { queued: [], stalled: [] }, "pause blocks reconciliation");
    assert.deepEqual(f.store.reconcileResume(f.b.id, "wrong-consumer"), { queued: [], stalled: [] });
  } finally { f.cleanup(); }
});

test("checkpoints leave recorded blockers alone and recheck changed dependencies", () => {
  const f = fixture();
  try {
    const task = f.create();
    const dependency = f.create(f.b.id, f.a.id);
    assert(f.store.acquireResume(f.b.id, f.b.sessionId, "b"));
    f.store.block(task.id, f.b.id, "Need the real input", "a", [dependency.id]);
    assert.deepEqual(f.store.reconcileResume(f.b.id, "b"), { queued: [], stalled: [] });
    f.complete(dependency.id, f.a.id);
    assert(f.store.reconcileResume(f.b.id, "b").queued.includes(task.id));
    f.store.block(task.id, f.b.id, "Delivered input still lacks device result", "user", [], 'Run the device test and report the result', manualAction);
    assert(!f.store.pendingResume(f.b.id, "b")!.events.some(e => e.taskId === task.id));
    assert(!f.store.reconcileResume(f.b.id, "b").stalled.includes(task.id));
  } finally { f.cleanup(); }
});

test("startup and settled checkpoints resume once, warn without looping, and survive reload", () => {
  const f = fixture();
  const task = f.create();
  assert(f.store.acquireResume(f.b.id, f.b.sessionId, "previous"));
  f.store.acknowledgeResume(f.b.id, "previous", f.store.pendingResume(f.b.id, "previous")!.throughSeq);
  f.store.releaseResume(f.b.id, "previous");
  const entries: unknown[] = [];
  const d = dispatcher(f, entries);
  try {
    d.resume.tick();
    assert.equal(d.sent.length, 1, "reload discovers unclosed work even when old events were consumed");
    assert.match(d.sent[0].content, /#1 checkpoint/);
    assert.match(d.sent[0].content, /必须重读/);
    d.persist(d.sent[0]); d.resume.tick();
    d.resume.runStarted(); d.resume.settled(false);
    assert.equal(d.sent.length, 1, "the unchanged task cannot loop");
    assert.match(d.notices.at(-1)!, /仍未收口.*#1/);
    d.resume.stop();
    const restored = dispatcher(f, entries);
    try {
      restored.resume.tick(); assert.equal(restored.sent.length, 0, "checkpoint deduplication is durable");
      f.peer.check(task.id, f.b.id, 1, true);
      restored.resume.runStarted(); restored.resume.settled(false);
      assert.equal(restored.sent.length, 1, "real progress permits a new completion checkpoint");
      restored.persist(restored.sent[0]); restored.resume.tick();
      f.peer.block(task.id, f.b.id, "Need physical device result", "user", [], 'Run the device test and report the result', manualAction);
      restored.resume.runStarted(); restored.resume.settled(false);
      assert.equal(restored.sent.length, 1, "a genuine recorded blocker stops cleanly");
    } finally { restored.resume.stop(); }
  } finally { d.resume.stop(); f.cleanup(); }
});

test("settled checks all active pages and never retries sent work", () => {
  const f = fixture();
  try {
    for (let i = 0; i < 102; i++) f.create();
    f.create(f.b.id, f.a.id); // This side waits for the assignee.
    assert(f.store.acquireResume(f.b.id, f.b.sessionId, "b"));
    const result = f.store.reconcileResume(f.b.id, "b");
    assert.equal(result.queued.length, 102);
    assert.equal(new Set(result.queued).size, 102);
    assert.deepEqual(result.stalled, []);
  } finally { f.cleanup(); }
});

test("storage failure stops the scheduler locally without repeated timer errors", () => {
  const f = fixture();
  const d = dispatcher(f);
  try {
    f.store.acquireResume = () => { throw new Error("database unavailable"); };
    f.store.setResumeEnabled = () => { throw new Error("database unavailable"); };
    assert.doesNotThrow(() => d.resume.tick());
    assert.match(d.notices[0], /执行 \/reload/);
    d.resume.tick();
    assert.equal(d.notices.length, 1);
    assert.equal(d.sent.length, 0);
  } finally { d.resume.stop(); f.cleanup(); }
});

test("stable pending snapshot token survives reads and changes only with pending events",()=>{
  const f=fixture();try{
    assert.equal(f.store.resumeStatus(f.b.id).pendingToken,undefined);
    const first=f.create();const token=f.store.resumeStatus(f.b.id).pendingToken;
    assert.match(String(token),/^[a-f0-9]{16}$/);assert.equal(f.store.resumeStatus(f.b.id).pendingToken,token);
    f.store.check(first.id,f.b.id,1,true);assert.equal(f.store.resumeStatus(f.b.id).pendingToken,token);
    f.create();assert.notEqual(f.store.resumeStatus(f.b.id).pendingToken,token);
    assert(f.store.acquireResume(f.b.id,f.b.sessionId,"reader"));const batch=f.store.pendingResume(f.b.id,"reader")!;
    f.store.acknowledgeResume(f.b.id,"reader",batch.throughSeq);assert.equal(f.store.resumeStatus(f.b.id).pendingToken,undefined);
  }finally{f.cleanup();}
});
