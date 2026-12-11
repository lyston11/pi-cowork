import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { MemoryStore, type MemoryEvidence } from "../memory-store.ts";
import { HandoffStore } from "../store.ts";
import { collectTaskEvidence, collectHostLog, readLogBatch, visibleMessage, redactMemory, ingestDesktopBatch } from "../memory-ingest.ts";
import { estimateConservativeTokens, MemoryBudget, parseCompression, runMemoryWorker } from "../memory-worker.ts";
import { executeMemory } from "../memory-tools.ts";
import { hash } from "../memory-validation.ts";
import type { ClaimedCompression } from "../memory-types.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "memory-pipeline-")), state = join(root, "state"), channel = join(state, "channel");
  mkdirSync(state, { recursive: true });
  const previous = process.env.PI_COWORK_STATE_DIR; process.env.PI_COWORK_STATE_DIR = state;
  const board = new HandoffStore(channel);
  board.register({ id: "a", name: "A", sessionId: "session-a", pid: process.pid, worktree: root, branch: "main", clientKind: "pi" });
  board.register({ id: "b", name: "B", sessionId: "session-b", pid: process.pid, worktree: root, branch: "main", clientKind: "desktop" });
  const a = board.sessionSide("session-a")!, b = board.sessionSide("session-b")!;
  const memory = new MemoryStore(channel, a.id, { binding:{ sessionId:a.sessionId,bindingGeneration:a.bindingGeneration } });
  t.after(() => { memory.close(); board.close(); if (previous === undefined) delete process.env.PI_COWORK_STATE_DIR; else process.env.PI_COWORK_STATE_DIR = previous; rmSync(root, { recursive: true, force: true }); });
  const config = (baseUrl: string, extra = {}) => writeFileSync(join(state, "memory-config.json"), JSON.stringify({ profiles: { local: { runner: "http", baseUrl, model: "mock", timeoutMs: 1000 } }, defaultProfile: "local", debounceMs: 0, maxInputTokens: 20000, ...extra }));
  return { root, state, channel, board, a, b, memory, config };
}
const evidence = (key: string, milestone = true): MemoryEvidence => ({ key, content: `Visible evidence ${key}`, sourceRefs: [{ kind: "task", taskId: 1 }], milestone });
function output(source_refs: any[] = [{ kind: "task", taskId: 1 }]) {
  return { episode: { summary_short: "Historical result", summary_detail: "Verified from supplied evidence", goal: "Implement", approach: "Minimal", rationale: "Scope", scope: "task", next_step: "Review", failed_attempts: [], validation: [], source_refs }, notes: [{ kind: "decision", content: "Keep storage isolated", scope: "task", source_refs }] };
}
async function server(t: TestContext, handler: (body: any, res: any) => void | Promise<void>) {
  const app = createServer(async (req, res) => { let input = ""; for await (const chunk of req) input += chunk; await handler(JSON.parse(input), res); });
  app.listen(0, "127.0.0.1"); await once(app, "listening");
  t.after(async () => { app.closeAllConnections(); await new Promise<void>(resolve => app.close(() => resolve())); });
  return `http://127.0.0.1:${(app.address() as any).port}/v1`;
}
function successfulCall(f: ReturnType<typeof fixture>, claim: ClaimedCompression, now = Date.now(), dispatchOnly = false) {
  const budget = new MemoryBudget(f.state);
  try {
    const call = f.memory.jobs.planCall(claim,{ profileId:"local",runner:"http",model:"mock",configHash:hash("config"),requestHash:hash("prompt"),inputTokens:20,outputTokens:20,deadlineMs:now+500 },now);
    const reservation = budget.reserve(call,{ maxConcurrency:10,maxCallsPerDay:100,maxTokensPerDay:100000 },claim.owner,now);
    f.memory.jobs.confirmReservation(claim,reservation.receipt!,now);
    f.memory.jobs.markDispatching(claim,budget.dispatch(call.callId,claim.owner,now),now);
    if (!dispatchOnly) { f.memory.jobs.completeCall(call.callId,{ state:"succeeded" },now); f.memory.jobs.settleCall(budget,call.callId,now); }
    return call;
  } finally { budget.close(); }
}
function respond(res: any, result = output()) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] })); }

test("task and commit feeds are participant-scoped, incremental, deduplicated and debounced", t => {
  const f = fixture(t);
  f.board.create({ to: f.b.id, subject: "Task", body: "body", items: ["check"] }, f.a.id);
  assert.equal(collectTaskEvidence(f.board, f.memory), 1);
  assert.equal(collectTaskEvidence(f.board, f.memory), 0);
  assert.equal(f.memory.prepareCompression("local", 30000, 20000), null);
  f.board.reply(1, f.b.id, "Visible reply", "reply1");
  f.board.check(1, f.b.id, 1, true);
  f.board.complete(1, f.b.id, null, "Done", undefined, "evidence");
  collectTaskEvidence(f.board, f.memory);
  const batch = f.memory.prepareCompression("local", 0, 20000);
  assert(batch);
  assert.equal(f.memory.pipelineStatus().unbatched, 0);
  assert.equal(f.memory.prepareCompression("local", 0, 20000), null);
  const stranger = new MemoryStore(f.channel, "stranger");
  try { assert.equal(collectTaskEvidence(f.board, stranger), 0); } finally { stranger.close(); }
});

test("side lease excludes other connections; expired lease recovers and failure retains sources with backoff", t => {
  const f = fixture(t), other = new MemoryStore(f.channel, f.a.id, { binding:{ sessionId:f.a.sessionId,bindingGeneration:f.a.bindingGeneration } });
  t.after(() => other.close());
  f.memory.ingestEvidence([evidence("one"), evidence("two")]);
  const job = f.memory.prepareCompression("local", 0, 20000)!;
  const now = Date.now(), claim = f.memory.claimCompression("first", 3, 1000, now)!;
  assert(claim); assert.equal(other.claimCompression("second", 3, 1000, now), null);
  const renewed = other.claimCompression("second", 3, 1000, now + 1001)!;
  assert.equal(renewed.job.id, job.id); assert.equal(renewed.job.attempts, 0); assert.equal(renewed.fence, 2);
  const parsed = parseCompression(JSON.stringify(output()), "mock");
  assert.throws(() => f.memory.publishCompression(claim, "first", parsed.episode, []), /Stale/);
  other.failCompression(job.id, "second", "timeout", now + 1002);
  assert.equal(other.claimCompression("third", 3, 1000, now + 1003), null);
  assert.equal(other.pipelineStatus().jobs[0].next_attempt_at, now + 1002 + 30000);
  assert.equal(other.readCompressionJob(job.id).sourceRange.length, 0);
  assert.equal(other.claimCompression("third", 3, 1000, now + 62000)!.evidence.length, 2);
});

test("atomic publish permits unrelated note edits, rejects invented citations and retains full forget dependencies", t => {
  const f = fixture(t);
  f.memory.ingestEvidence([evidence("one")]); f.memory.prepareCompression("local",0,20000);
  const claim = f.memory.claimCompression("worker",3,60000)!;
  const parsed = parseCompression(JSON.stringify(output()),"mock");
  assert.throws(() => f.memory.publishCompression(claim,"worker",parsed.episode,[]),/persisted successful call/);
  successfulCall(f,claim);
  assert.throws(() => f.memory.publishCompression(claim,"worker",{ ...parsed.episode,sourceRefs:[{ kind:"task",taskId:999 }] },[]),/outside/);
  f.memory.createNote({ kind:"decision",content:"Unrelated correction",scope:"task" });
  const published = f.memory.publishCompression(claim,"worker",parsed.episode,parsed.notes);
  assert.equal(f.memory.listEpisodes().total,1);
  assert.equal(f.memory.publishCompression(claim,"worker",parsed.episode,parsed.notes).id,published.id);
  const forgotten = f.memory.createNote({ kind:"pitfall",content:"Forget me",sourceRefs:[{ kind:"task",taskId:1 }] });
  f.memory.forgetNote(forgotten.id);
  assert.equal(f.memory.listEpisodes().total,0);
  const before = f.memory.pipelineStatus().unbatched;
  f.memory.ingestEvidence([evidence("replay")]);
  assert.equal(f.memory.pipelineStatus().unbatched,before);
});

test("Pi, Desktop blocks and AGY steps expose visible text only", () => {
  assert.equal(visibleMessage({ type: "message", id: "p", message: { role: "assistant", content: [{ type: "thinking", thinking: "private" }, { type: "text", text: "visible" }] } }, "x")!.text, "visible");
  assert.equal(visibleMessage({ type: "message", id: "d", role: "assistant", blocks: [{ type: "thinking", text: "private" }, { type: "text", text: "desktop" }] }, "x")!.text, "desktop");
  assert.equal(visibleMessage({ type: "PLANNER_RESPONSE", step_index: 3, content: "agy", thinking: "private", tool_calls: [{ args: { api_key: "secret" } }] }, "x")!.messageId, "step:3");
  assert.equal(visibleMessage({ role: "assistant", content: JSON.stringify({ handoffMemory: { secret: "old memory" } }) }, "x"), null);
  assert.equal(visibleMessage({ role: "toolResult", toolName: "cowork_memory", content: "old memory" }, "x"), null);
  const clean = JSON.stringify(redactMemory({ thinking: "PRIVATE", reasoning_content: "PRIVATE", apiKey: "SECRET", authorization: "SECRET", nested: { cookie: "SECRET" }, text: "Authorization: Bearer SECRET\npassword=SECRET\n<Thinking>PRIVATE</Thinking>" }));
  assert(!clean.includes("SECRET")); assert(!clean.includes("PRIVATE"));
  for (const raw of ['{"api_key":"SECRET","nested":{"Cookie":"SECRET"}}', '```json\n{"password":"SECRET"}\n```', 'Cookie: first=SECRET; second=SECRET']) {
    assert(!String(redactMemory(raw)).includes("SECRET"));
  }
});

test("JSONL cursor commits with evidence; partial lines, restart, rotation and side isolation are explicit", t => {
  const f = fixture(t), path = join(f.root, "pi.jsonl");
  const first = JSON.stringify({ type: "session", id: "session-a" }) + "\n" + JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "visible" } }) + "\n";
  writeFileSync(path, first);
  assert(collectHostLog(f.board, f.memory, f.a, "pi", path));
  assert(collectHostLog(f.board, f.memory, f.a, "pi", path));
  assert.equal(f.memory.pipelineStatus().unbatched, 1);
  appendFileSync(path, '{"type":"message","id":"m2"');
  assert.equal(collectHostLog(f.board, f.memory, f.a, "pi", path), false);
  assert(f.memory.pipelineStatus().sources.some(s => /incomplete/.test(s.gap ?? "")));
  appendFileSync(path, ',"message":{"role":"assistant","content":"second"}}\n');
  const second = new MemoryStore(f.channel, f.a.id);
  try { assert(collectHostLog(f.board, second, f.a, "pi", path)); assert.equal(second.pipelineStatus().unbatched, 2); } finally { second.close(); }
  assert.equal(f.memory.listCursors().items[0].byteOffset, Buffer.byteLength(readFileSync(path)));
  renameSync(path, `${path}.old`); writeFileSync(path, first);
  assert.equal(collectHostLog(f.board, f.memory, f.a, "pi", path), false);
  assert(f.memory.pipelineStatus().sources.some(s => /truncated|identity/.test(s.gap ?? "")));
  assert.throws(() => collectHostLog(f.board, f.memory, { ...f.a, id: "foreign" }, "pi", path), /binding/);
});

test("Desktop internal batches are bounded, idempotent and re-sanitized under authenticated binding", t => {
  const f = fixture(t), path = join(f.root, "desktop.jsonl");
  writeFileSync(path, JSON.stringify({ type: "message", id: "d1", role: "user", blocks: [{ type: "text", text: "hello" }] }) + "\n");
  const batch = readLogBatch(path, 0);
  assert(ingestDesktopBatch(f.board, f.a, batch).accepted);
  assert.equal(ingestDesktopBatch(f.board, f.a, batch).duplicate, true);
  assert.equal(f.memory.pipelineStatus().unbatched, 1);
  assert.throws(() => ingestDesktopBatch(f.board, f.a, { ...batch, sideId: f.b.id }), /Invalid/);
  assert.throws(() => ingestDesktopBatch(f.board, f.a, { ...batch, endByte: batch.endByte + 1, startByte: 1 }), /cursor/);
  assert.throws(() => ingestDesktopBatch(f.board, f.a, { ...batch, messages: Array(25).fill(batch.messages[0]) }), /Invalid/);
  assert.throws(() => ingestDesktopBatch(f.board, { ...f.a, sessionId: f.b.sessionId }, batch), /binding/);
});

test("mock HTTP compression publishes atomically with no hot DB lock or resume wakeup", async t => {
  const f = fixture(t); let calls = 0;
  const url = await server(t, (body, res) => {
    calls++;
    assert(!JSON.stringify(body).includes("PRIVATE"));
    // If a model call held the memory write lock this independent connection would fail.
    const db = new DatabaseSync(f.memory.dbPath); db.exec("PRAGMA busy_timeout=10; BEGIN IMMEDIATE; COMMIT"); db.close();
    respond(res);
  });
  f.config(url); f.memory.ingestEvidence([evidence("one")]);
  const hot = new DatabaseSync(f.board.dbPath);
  try {
    const before = hot.prepare("SELECT count(*) AS n FROM handoff_resume_events").get()!.n;
    hot.exec("BEGIN IMMEDIATE");
    assert.equal((await runMemoryWorker(f.memory)).state, "done");
    hot.exec("ROLLBACK");
    assert.equal(hot.prepare("SELECT count(*) AS n FROM handoff_resume_events").get()!.n, before);
  } finally { hot.close(); }
  assert.equal(calls, 1); assert.equal(f.memory.listEpisodes().total, 1); assert.equal(f.memory.listNotes().total, 1);
  assert.equal(f.memory.pipelineStatus().counts.done, 1);
  const status = executeMemory({ action: "status" }, f.board, f.a) as any;
  assert.equal(status.compression.profile, "local"); assert.equal(status.counts.storedRecords.episode, 1); assert.equal(status.counts.totalExact,false);
  assert.equal(status.collection.hasGap, true);
});

test("unconfigured and malformed JSON retain evidence without immediate retry or main-Agent fallback", async t => {
  const f = fixture(t); f.memory.ingestEvidence([evidence("one")]);
  assert.equal((await runMemoryWorker(f.memory)).state, "waiting-configuration");
  let calls = 0;
  const url = await server(t, (_body, res) => { calls++; res.end(JSON.stringify({ choices: [{ message: { content: "not JSON" } }] })); });
  f.config(url);
  const failed = await runMemoryWorker(f.memory);
  assert.equal(failed.state, "failed"); assert.match(failed.gap!, /JSON/);
  const job = f.memory.readCompressionJob(failed.jobId!);
  assert.equal(job.attempts, 1); assert.equal(job.status, "pending"); assert.equal(job.state, "retry");
  assert.equal((await runMemoryWorker(f.memory)).state, "idle"); assert.equal(calls, 1);
  assert.equal(f.memory.listEpisodes().total, 0);
});

test("user-level daily and concurrency budgets are shared across connections and survive reopen", t => {
  const f = fixture(t), one = new MemoryBudget(f.state), two = new MemoryBudget(f.state);
  const limits = { maxConcurrency:1,maxCallsPerDay:2,maxTokensPerDay:100 };
  const call = (id: string, ordinal: number, now = 1000) => ({ callId:id,channelId:"channel",sideId:"side",jobId:"job",attemptId:"attempt",ordinal,
    profileId:"local",runner:"http" as const,model:"mock",configHash:hash("config"),requestHash:hash("request"),inputTokens:25,outputTokens:25,deadlineMs:now+1000 });
  try {
    assert(one.reserve(call("a",1),limits,"owner",1000).accepted);
    assert.equal(two.reserve(call("b",2),limits,"owner",1000).accepted,false);
    one.dispatch("a","owner",1000); one.settle("a",{ state:"succeeded" },1001);
    assert(two.reserve(call("b",2),limits,"owner",1001).accepted);
    two.dispatch("b","owner",1001); two.settle("b",{ state:"succeeded" },1002);
    assert.equal(one.reserve(call("c",3),limits,"owner",1002).accepted,false);
  } finally { one.close(); two.close(); }
  const reopened = new MemoryBudget(f.state);
  try { assert.equal(reopened.usage("1970-01-01").calls,2); assert.equal(reopened.usage("1970-01-01").tokens,100); } finally { reopened.close(); }
});


test("changes and forgetting during an actual model request discard stale results and never call fallback", async t => {
  const f = fixture(t); let started!: () => void, finish!: () => void;
  const received = new Promise<void>(resolve => started = resolve), gate = new Promise<void>(resolve => finish = resolve);
  let calls = 0;
  const url = await server(t, async (_body, res) => { calls++; started(); await gate; respond(res); });
  f.config(url, { profiles: { local: { runner: "http", baseUrl: url, model: "mock", timeoutMs: 3000 }, fallback: { runner: "http", baseUrl: url, model: "other", timeoutMs: 3000 } }, fallbackProfiles: ["fallback"] });
  const note = f.memory.createNote({ kind: "decision", content: "Old decision", sourceRefs: [{ kind: "task", taskId: 1 }] });
  f.memory.ingestEvidence([evidence("one")]);
  const running = runMemoryWorker(f.memory); await received;
  const concurrent = new MemoryStore(f.channel, f.a.id);
  try { concurrent.updateNote(note.id, { content: "Corrected decision" }); concurrent.forgetNote(note.id); } finally { concurrent.close(); }
  finish();
  assert.equal((await running).state, "failed"); assert.equal(calls, 1);
  assert.equal(f.memory.listEpisodes().total, 0);
  assert.equal(f.memory.pipelineStatus().counts.pending, 1);
});

test("timeout retries only explicitly configured fallback and each request is budgeted", async t => {
  const f = fixture(t); let stalled = 0, successful = 0;
  const slow = await server(t, (_body, _res) => { stalled++; });
  const fast = await server(t, (_body, res) => { successful++; respond(res); });
  f.config(fast, { profiles: { slow: { runner: "http", baseUrl: slow, model: "slow", timeoutMs: 30 }, local: { runner: "http", baseUrl: fast, model: "fast", timeoutMs: 1000 } }, defaultProfile: "slow", fallbackProfiles: ["local"] });
  f.memory.ingestEvidence([evidence("one")]);
  assert.equal((await runMemoryWorker(f.memory)).state, "done");
  assert.equal(stalled, 1); assert.equal(successful, 1);
  const budget = new DatabaseSync(join(f.state, "memory-budget.sqlite"));
  try { assert.equal(budget.prepare("SELECT calls FROM daily_budget_usage").get()!.calls, 2); } finally { budget.close(); }
});

test("last crashed lease becomes failed after max attempts instead of running forever", t => {
  const f = fixture(t); f.memory.ingestEvidence([evidence("one")]); f.memory.prepareCompression("local", 0, 20000);
  const now = Date.now(), claim = f.memory.claimCompression("dead", 1, 1000, now)!;
  successfulCall(f,claim,now,true);
  assert.equal(f.memory.claimCompression("new", 1, 1000, now + 1001), null);
  assert.equal(f.memory.readCompressionJob(claim.job.id).status, "failed");
  assert.match(f.memory.readCompressionJob(claim.job.id).lastError!, /LEASE_EXPIRED/);
});

test("a bad note rolls back episode insertion and done state in the same publication transaction", t => {
  const f = fixture(t); f.memory.ingestEvidence([evidence("one")]); f.memory.prepareCompression("local", 0, 20000);
  const claim = f.memory.claimCompression("worker", 3, 60000)!, parsed = parseCompression(JSON.stringify(output()), "mock");
  successfulCall(f,claim);
  const revision = f.memory.memoryRevision();
  assert.throws(() => f.memory.publishCompression(claim, "worker", parsed.episode, [{ ...parsed.notes[0], content: "" }]));
  assert.equal(f.memory.listEpisodes().total, 0); assert.equal(f.memory.memoryRevision(), revision);
  assert.equal(f.memory.readCompressionJob(claim.job.id).status, "running");
});


test("all native formats resume using byte cursors without leaking hidden blocks or double ingestion", t => {
  const f = fixture(t);
  const cases = [
    { host: "pi", row: { type: "message", id: "pi-1", message: { role: "assistant", content: [{ type: "thinking", thinking: "PRIVATE" }, { type: "text", text: "pi result" }] } } },
    { host: "desktop", row: { type: "message", id: "desktop-1", role: "assistant", blocks: [{ type: "thinking", text: "PRIVATE" }, { type: "tool_call", name: "test", status: "complete", result: { output: "PASS", apiKey: "SECRET" } }] } },
    { host: "antigravity", row: { type: "PLANNER_RESPONSE", step_index: 1, content: "agy result", thinking: "PRIVATE" } },
  ];
  for (const { host, row } of cases) {
    const path = join(f.root, `${host}.jsonl`);
    writeFileSync(path, JSON.stringify(row) + "\n");
    assert(collectHostLog(f.board, f.memory, f.a, host, path));
    const reopened = new MemoryStore(f.channel, f.a.id);
    try { assert(collectHostLog(f.board, reopened, f.a, host, path)); } finally { reopened.close(); }
  }
  assert.equal(f.memory.pipelineStatus().unbatched, 3);
  const raw = new DatabaseSync(f.memory.dbPath);
  try { const payloads = JSON.stringify(raw.prepare("SELECT payload_json FROM evidence_snapshots").all()); assert(!/PRIVATE|SECRET/.test(payloads)); assert(payloads.includes("PASS")); } finally { raw.close(); }
});

test("default input budget forms small runnable batches without silently losing source records", async t => {
  const f = fixture(t); let calls = 0;
  const url = await server(t, (_body, res) => { calls++; respond(res); });
  f.config(url, { maxInputTokens: 6000 });
  f.memory.ingestEvidence(Array.from({ length: 12 }, (_, i) => ({ ...evidence(`large-${i}`), content: "visible ".repeat(175) })));
  const before = f.memory.pipelineStatus().unbatched;
  assert.equal((await runMemoryWorker(f.memory)).state, "done");
  const after = f.memory.pipelineStatus().unbatched;
  assert(after > 0 && after < before);
  assert.equal(calls, 1); assert.equal(f.memory.pipelineStatus().counts.done, 1);
});


test("AGY step and byte-only source IDs expand through registered same-session JSONL", t => {
  const f = fixture(t), path = join(f.root, "agy.jsonl");
  const first = JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 11, content: "first visible" }) + "\n";
  writeFileSync(path, first + JSON.stringify({ role: "assistant", content: "without id" }) + "\n");
  assert(collectHostLog(f.board, f.memory, f.a, "antigravity", path));
  const note = f.memory.createNote({ kind: "procedure", content: "Source test", sourceRefs: [
    { kind: "message", sessionId: f.a.sessionId, messageId: "step:11", logPath: path },
    { kind: "message", sessionId: f.a.sessionId, messageId: `byte:${Buffer.byteLength(first)}`, logPath: path },
  ] });
  const result = executeMemory({ action: "expand", noteId: note.id }, f.board, f.a) as any;
  assert(result.sources.every((source: any) => source.available));
  assert(result.sources[0].text.includes("first visible")); assert(result.sources[1].text.includes("without id"));
});


test("budget denial defers without spending model attempts; formerly unconfigured jobs record selected profile", async t => {
  const f = fixture(t); f.memory.ingestEvidence([evidence("one")]);
  f.memory.prepareCompression("unconfigured", 0, 20000);
  f.config("http://127.0.0.1:1/v1", { maxCallsPerDay: 0 });
  const result = await runMemoryWorker(f.memory);
  assert.equal(result.state, "waiting-budget");
  const job = f.memory.readCompressionJob(result.jobId!);
  assert.equal(job.attempts, 0); assert.equal(job.status, "pending"); assert.equal(job.modelProfile, "local");
  assert.equal((await runMemoryWorker(f.memory)).state, "idle");
});


test("late worker response persists real usage after lease recovery without restoring publication authority", async t => {
  const f=fixture(t); let requests=0;
  f.config("http://127.0.0.1:1/v1"); f.memory.ingestEvidence([evidence("late")]);
  t.mock.method(globalThis,"fetch",async () => {
    requests++;
    const job=f.memory.listCompressionJobs().items[0], expired=Date.parse(job.leaseUntil!)+1;
    t.mock.method(Date,"now",() => expired);
    f.memory.jobs.recoverExpired(expired,3);
    return Response.json({ choices:[{ message:{ content:JSON.stringify(output()) } }],usage:{ prompt_tokens:123,completion_tokens:45 } });
  });
  const result=await runMemoryWorker(f.memory);
  assert.equal(result.state,"failed"); assert.equal(requests,1); assert.equal(f.memory.listEpisodes().total,0);
  const db=new DatabaseSync(f.memory.dbPath);
  try {
    const call=db.prepare("SELECT * FROM memory_calls").get()!;
    assert.equal(call.state,"succeeded"); assert.equal(call.actual_input_tokens,123); assert.equal(call.actual_output_tokens,45);
    const budget=new MemoryBudget(f.state);
    try { assert.equal(budget.read(String(call.call_id))!.actualInputTokens,123); } finally { budget.close(); }
  } finally { db.close(); }
});

test("parseCompression accepts cleanly fenced JSON while rejecting malformed or trailing prose", () => {
  const payload = JSON.stringify(output());
  const fenced = parseCompression("```json\n" + payload + "\n```", "mock");
  assert.equal(fenced.episode.summaryShort, "Historical result");
  assert.equal(fenced.notes.length, 1);
  assert.throws(() => parseCompression("Here is JSON:\n```json\n" + payload + "\n```", "mock"), /invalid JSON/i);
});

test("visibleMessage skips Antigravity GENERIC tool noise and worker backpressures job creation when backlog exists", async t => {
  assert.equal(visibleMessage({ type: "GENERIC", step_index: 9, content: "Created At: 2026-12-11\nOK" }, "x"), null);
  assert.equal(visibleMessage({ type: "USER_INPUT", step_index: 10, content: "real user prompt" }, "x")?.role, "user");
  const sampleChinese = JSON.stringify({ subject: "侧级记忆后台压缩稳定性排查与分片优化", items: ["验证保守 token 估算"] });
  assert(estimateConservativeTokens(sampleChinese) >= Math.ceil(Buffer.byteLength(sampleChinese) / 2) + 256);
  assert(estimateConservativeTokens(sampleChinese) < Buffer.byteLength(sampleChinese) + 256);

  const f = fixture(t);
  f.config("http://127.0.0.1:1/v1", { maxCallsPerDay: 0, debounceMs: 0 });
  for (let i = 0; i < 6; i++) {
    f.memory.ingestEvidence([{ ...evidence(`bp-${i}`), milestone: true }]);
    await runMemoryWorker(f.memory);
  }
  // Backlog caps at 4 pending jobs during waiting-budget instead of slicing infinitely every tick.
  assert.equal(f.memory.pipelineStatus().counts.pending, 4);
  assert.equal(f.memory.pipelineStatus().unbatched, 2);
});
