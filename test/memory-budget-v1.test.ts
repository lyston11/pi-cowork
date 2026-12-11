import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { test, type TestContext } from "node:test";
import { MemoryBudget, type BudgetCall, type BudgetLimits, type BudgetSettlement } from "../memory-budget.ts";

const now = Date.parse("2026-12-10T12:00:00.000Z");
const utcDay = "2026-12-10";
const limits: BudgetLimits = { maxConcurrency: 10, maxCallsPerDay: 100, maxTokensPerDay: 10_000 };
const owner = "worker-one";
function call(callId = "call-one", changes: Partial<BudgetCall> = {}): BudgetCall {
  return { callId, channelId: "channel-one", sideId: "side-one", jobId: "job-one", attemptId: `attempt-${callId}`,
    ordinal: 1, profileId: "profile-one", runner: "http", model: "provider/model", configHash: "a".repeat(64),
    requestHash: "b".repeat(64), inputTokens: 100, outputTokens: 50, deadlineMs: now + 1000, ...changes };
}
function fixture(t: TestContext) {
  // Only synthetic SQLite files inside this checkout. Never use the user's actual state root.
  const root = mkdtempSync(join(fileURLToPath(new URL("../", import.meta.url)), ".budget-v1-test-"));
  const open: MemoryBudget[] = [];
  t.after(() => {
    for (const db of open.reverse()) db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, path: join(root, "memory-budget.sqlite"),
    budget(readOnly = false) { const db = new MemoryBudget(root, { readOnly }); open.push(db); return db; } };
}
function used(budget: MemoryBudget) {
  const { calls, tokens, active, unknown } = budget.usage(utcDay);
  return { calls, tokens, active, unknown };
}

test("budget v1: durable reservation retries compare every immutable field and original owner", t => {
  const f = fixture(t), a = f.budget(), b = f.budget(), original = call();
  const first = a.reserve(original, limits, owner, now);
  assert.equal(first.accepted, true);
  assert.equal(first.duplicate, false);
  assert.equal(first.receipt!.state, "reserved");
  assert.equal(first.receipt!.actualInputTokens, null);
  assert.equal(first.receipt!.actualOutputTokens, null);
  assert.deepEqual(b.reserve(original, { maxConcurrency: 0, maxCallsPerDay: 0, maxTokensPerDay: 0 }, owner, now + 1),
    { accepted: true, duplicate: true, receipt: first.receipt });
  const changes: Partial<BudgetCall>[] = [
    { channelId: "other" }, { sideId: "other" }, { jobId: "other" }, { attemptId: "other" }, { ordinal: 2 },
    { profileId: "other" }, { runner: "pi-cli" }, { model: "other" }, { configHash: "c".repeat(64) },
    { requestHash: "d".repeat(64) }, { inputTokens: 101 }, { outputTokens: 51 }, { deadlineMs: now + 1001 },
  ];
  for (const change of changes) assert.throws(() => b.reserve({ ...original, ...change }, limits, owner, now + 2), /RESERVATION_CONFLICT/);
  assert.throws(() => b.reserve(original, limits, "other-owner", now), /RESERVATION_CONFLICT/);
  assert.throws(() => a.reserve({ ...original, callId: "new-id-same-ordinal" }, limits, owner, now), /CALL_ORDINAL_CONFLICT/);
  assert.deepEqual(used(a), { calls: 1, tokens: 150, active: 1, unknown: 0 });
  a.dispatch(original.callId, owner, now + 10);
  const final = a.settle(original.callId, { state: "succeeded" }, now + 20);
  assert.equal(final.owner, owner);
  assert.equal(final.slotOwner, null);
  assert.deepEqual(b.reserve(original, limits, owner, now + 86_400_000).receipt, final);
  assert.throws(() => b.reserve(original, limits, "other-owner", now + 86_400_000), /RESERVATION_CONFLICT/);
  assert.throws(() => b.dispatch(original.callId, owner, now + 30), /DISPATCH_REJECTED/);
});

test("budget v1: two connections share cross-channel concurrency, daily calls and fallback charges", t => {
  const f = fixture(t), a = f.budget(), b = f.budget();
  const policy = { maxConcurrency: 1, maxCallsPerDay: 2, maxTokensPerDay: 1000 };
  const one = call(), two = call("call-two", { channelId: "channel-two" });
  assert.equal(a.reserve(one, policy, owner, now).accepted, true);
  assert.deepEqual(b.reserve(two, policy, "worker-two", now), { accepted: false, duplicate: false, gap: "MAX_CONCURRENCY" });
  assert.equal(b.read(two.callId), null);
  a.dispatch(one.callId, owner, now + 1);
  a.settle(one.callId, { state: "failed", errorCode: "NETWORK_UNKNOWN" }, now + 2);
  // A fallback in the same attempt has a distinct ID/ordinal and consumes another call.
  const fallback = { ...one, callId: "fallback", ordinal: 2 };
  b.reserve(fallback, policy, owner, now + 3);
  b.dispatch(fallback.callId, owner, now + 4);
  b.settle(fallback.callId, { state: "unknown" }, now + 5);
  assert.deepEqual(a.reserve(two, policy, "worker-two", now + 6), { accepted: false, duplicate: false, gap: "MAX_CALLS_PER_DAY" });
  assert.deepEqual(used(a), { calls: 2, tokens: 300, active: 0, unknown: 1 });
  assert.equal(b.reserve(two, { ...policy, maxCallsPerDay: 10, maxTokensPerDay: 449 }, "worker-two", now + 6).gap, "MAX_TOKENS_PER_DAY");
  assert.equal(b.reserve(two, { ...policy, maxCallsPerDay: 10, maxTokensPerDay: 450 }, "worker-two", now + 6).accepted, true);
});

test("budget v1: concurrent SQLite writers cannot both consume the last daily admission", async t => {
  const f = fixture(t);
  f.budget().close();
  const signal = new SharedArrayBuffer(4), gate = new Int32Array(signal);
  const workers: Worker[] = [];
  const ready: Promise<void>[] = [], results: Promise<any>[] = [];
  for (let i = 0; i < 2; i++) {
    const worker = new Worker(`
      const { parentPort, workerData: d } = require('node:worker_threads');
      import(d.module).then(({ MemoryBudget }) => {
        const db = new MemoryBudget(d.root);
        try {
          parentPort.postMessage({ ready: true });
          Atomics.wait(new Int32Array(d.signal), 0, 0);
          parentPort.postMessage({ result: db.reserve(d.call, d.limits, d.owner, d.now) });
        } finally { db.close(); }
      }).catch(error => { throw error; });`, {
      eval: true, workerData: { module: new URL("../memory-budget.ts", import.meta.url).href,
        root: f.root, signal, call: call(`racer-${i}`, { channelId: `channel-${i}` }),
        limits: { ...limits, maxCallsPerDay: 1 }, owner: `worker-${i}`, now },
    });
    workers.push(worker);
    ready.push(new Promise((resolve, reject) => {
      worker.on("message", message => { if (message.ready) resolve(); });
      worker.on("error", reject);
    }));
    results.push(new Promise((resolve, reject) => {
      worker.on("message", message => { if (message.result) resolve(message.result); });
      worker.on("error", reject);
    }));
  }
  t.after(async () => { for (const worker of workers) await worker.terminate(); });
  await Promise.all(ready);
  Atomics.store(gate, 0, 1); Atomics.notify(gate, 0, 2);
  const admitted = await Promise.all(results);
  assert.equal(admitted.filter(result => result.accepted).length, 1);
  assert.equal(admitted.find(result => !result.accepted).gap, "MAX_CALLS_PER_DAY");
  assert.equal(f.budget().usage(utcDay).calls, 1);
});

test("budget v1: cancellation is only pre-dispatch, with no refunds for attempts or unknown outcomes", t => {
  const f = fixture(t), db = f.budget();
  db.reserve(call(), limits, owner, now);
  const cancelled = db.settle("call-one", { state: "cancelled", errorCode: "DISABLED" }, now + 1);
  assert.equal(cancelled.chargedCalls, 0);
  assert.equal(cancelled.chargedTokens, 0);
  assert.deepEqual(db.settle("call-one", { state: "cancelled", errorCode: "DISABLED" }, now + 2), cancelled);
  assert.throws(() => db.settle("call-one", { state: "unknown" }, now + 2), /INVALID_TRANSITION/);
  assert.equal(db.reserve(call(), limits, owner, now + 2).receipt!.state, "cancelled");
  const sent = call("sent");
  db.reserve(sent, limits, owner, now);
  db.dispatch(sent.callId, owner, now + 1);
  assert.throws(() => db.settle(sent.callId, { state: "cancelled" }, now + 2), /INVALID_TRANSITION/);
  const unknown = db.settle(sent.callId, { state: "unknown", errorCode: "CONNECTION_LOST" }, now + 2);
  assert.equal(unknown.chargedTokens, 150);
  assert.equal(unknown.actualInputTokens, null);
  assert.throws(() => db.settle(sent.callId, { state: "cancelled" }, now + 3), /INVALID_TRANSITION/);
  assert.deepEqual(used(db), { calls: 1, tokens: 150, active: 0, unknown: 1 });
});

test("budget v1: lost dispatch/settlement acknowledgements are never permissions to resend", t => {
  const f = fixture(t), a = f.budget(), input = call();
  a.reserve(input, limits, owner, now);
  a.dispatch(input.callId, owner, now + 1);
  a.close();
  const b = f.budget();
  assert.equal(b.reserve(input, limits, owner, now + 2).receipt!.state, "dispatching");
  assert.throws(() => b.dispatch(input.callId, owner, now + 2), /DISPATCH_REJECTED/);
  const outcome: BudgetSettlement = { state: "succeeded", inputTokens: 80, outputTokens: 10, usageSource: "provider", errorCode: null };
  const final = b.settle(input.callId, outcome, now + 3);
  b.close();
  const c = f.budget();
  assert.deepEqual(c.settle(input.callId, outcome, now + 99), final);
  for (const change of [{ inputTokens: 81 }, { outputTokens: null }, { usageSource: "cli" }, { errorCode: "OTHER" }]) {
    assert.throws(() => c.settle(input.callId, { ...outcome, ...change } as BudgetSettlement, now + 100), /SETTLEMENT_CONFLICT/);
  }
  assert.throws(() => c.settle(input.callId, { ...outcome, state: "failed" }, now + 100), /INVALID_TRANSITION/);
  assert.deepEqual(used(c), { calls: 1, tokens: 150, active: 0, unknown: 0 });
});

test("budget v1: overrun remains charged and unknown can settle to known without double count", t => {
  const f = fixture(t), db = f.budget();
  db.reserve(call(), limits, owner, now);
  db.dispatch("call-one", owner, now + 1);
  db.settle("call-one", { state: "unknown" }, now + 2);
  const overrun = db.settle("call-one", { state: "succeeded", inputTokens: 180, outputTokens: 70, usageSource: "provider" }, now + 2000);
  assert.equal(overrun.chargedTokens, 250);
  assert.equal(overrun.overrunTokens, 100);
  assert.equal(overrun.actualInputTokens, 180);
  assert.deepEqual(used(db), { calls: 1, tokens: 250, active: 0, unknown: 0 });
  assert.equal(db.usage(utcDay).overrunTokens, 100);
  assert.equal(db.reserve(call("other"), { ...limits, maxTokensPerDay: 399 }, owner, now + 3).gap, "MAX_TOKENS_PER_DAY");
  db.reserve(call("partial"), limits, owner, now + 3);
  db.dispatch("partial", owner, now + 4);
  const partial = db.settle("partial", { state: "unknown", inputTokens: 200, usageSource: "provider" }, now + 5);
  assert.equal(partial.actualOutputTokens, null);
  assert.equal(partial.chargedTokens, 250);
  assert.throws(() => db.settle("partial", { state: "failed" }, now + 6), /USAGE_REGRESSION/);
  assert.throws(() => db.settle("partial", { state: "failed", inputTokens: 199, usageSource: "provider" }, now + 6), /USAGE_REGRESSION/);
  const known = db.settle("partial", { state: "failed", inputTokens: 200, outputTokens: 20, usageSource: "provider" }, now + 6);
  assert.equal(known.chargedTokens, 220);
  assert.equal(db.usage(utcDay).calls, 2);
});

test("budget v1: leases expire to unknown with retained charges, including before dispatch", t => {
  const f = fixture(t), a = f.budget(), b = f.budget();
  const one = call(), two = call("sent");
  a.reserve(one, limits, owner, now);
  a.reserve(two, limits, owner, now);
  a.dispatch(two.callId, owner, now + 1);
  assert.equal(b.expire(now + 999), 0);
  assert.throws(() => b.dispatch(one.callId, owner, now + 1000), /DISPATCH_REJECTED/);
  assert.throws(() => b.settle(one.callId, { state: "cancelled" }, now + 1000), /INVALID_TRANSITION/);
  assert.equal(b.expire(now + 1000), 2);
  assert.equal(a.expire(now + 1001), 0);
  assert.equal(a.read(one.callId)!.errorCode, "SLOT_EXPIRED");
  assert.deepEqual(used(a), { calls: 2, tokens: 300, active: 0, unknown: 2 });
  assert.throws(() => b.settle(one.callId, { state: "succeeded" }, now + 1002), /INVALID_TRANSITION/);
  assert.throws(() => b.settle(one.callId, { state: "cancelled" }, now + 1002), /INVALID_TRANSITION/);
  assert.equal(b.settle(two.callId, { state: "succeeded" }, now + 1002).chargedTokens, 150);
  assert.equal(b.reserve(one, limits, owner, now + 1002).receipt!.state, "unknown");
  const three = call("auto-expire", { deadlineMs: now + 3000 });
  a.reserve(three, { ...limits, maxConcurrency: 1 }, owner, now + 2000);
  // Admission reaps expired slots in the same transaction, even if the new call is rejected on quota.
  assert.equal(b.reserve(call("four", { deadlineMs: now + 4000 }), { ...limits, maxCallsPerDay: 3 }, owner, now + 3000).gap, "MAX_CALLS_PER_DAY");
  assert.equal(a.read(three.callId)!.state, "unknown");
  assert.equal(a.usage(utcDay).active, 0);
});

test("budget v1: UTC admission day is stable across midnight and active slots are global", t => {
  const f = fixture(t), db = f.budget(), midnight = Date.parse("2026-12-11T00:00:00.000Z");
  const input = call("midnight", { deadlineMs: midnight + 1000 });
  const policy = { maxConcurrency: 1, maxCallsPerDay: 1, maxTokensPerDay: 150 };
  db.reserve(input, policy, owner, midnight - 10);
  const next = call("next-day", { channelId: "channel-two", deadlineMs: midnight + 1000 });
  assert.equal(db.reserve(next, policy, owner, midnight).gap, "MAX_CONCURRENCY");
  db.dispatch(input.callId, owner, midnight + 1);
  db.settle(input.callId, { state: "succeeded", inputTokens: 170, usageSource: "provider" }, midnight + 2);
  assert.equal(db.usage("2026-12-10").tokens, 220);
  assert.equal(db.usage("2026-12-11").calls, 0);
  assert.equal(db.reserve(input, policy, owner, midnight + 3).receipt!.utcDay, "2026-12-10");
  assert.equal(db.reserve(next, policy, owner, midnight + 3).accepted, true);
  assert.equal(db.usage("2026-12-11").calls, 1);
});

test("budget v1: read-only diagnostics do not initialize or write; handles close explicitly", t => {
  const f = fixture(t), writer = f.budget();
  writer.reserve(call(), limits, owner, now);
  writer.close(); writer.close();
  const before = readFileSync(f.path), reader = f.budget(true);
  assert.equal(reader.read("call-one")!.state, "reserved");
  assert.equal(reader.usage(utcDay).calls, 1);
  assert.equal(reader.listPending().length, 1);
  assert.throws(() => reader.reserve(call("other"), limits, owner, now), /READ_ONLY/);
  assert.throws(() => reader.dispatch("call-one", owner, now), /READ_ONLY/);
  assert.throws(() => reader.settle("call-one", { state: "cancelled" }, now), /READ_ONLY/);
  assert.throws(() => reader.expire(now + 2000), /READ_ONLY/);
  reader.close(); reader.close();
  assert.deepEqual(readFileSync(f.path), before);
  assert.throws(() => reader.read("call-one"), /CLOSED/);
  const absent = join(f.root, "absent");
  assert.throws(() => new MemoryBudget(absent, { readOnly: true }));
  assert.equal(existsSync(absent), false);
});

test("budget v1: legacy/unversioned and future databases require maintenance, not silent upgrades", t => {
  const f = fixture(t);
  const legacy = new DatabaseSync(f.path);
  legacy.exec("CREATE TABLE daily(day TEXT PRIMARY KEY,calls INTEGER NOT NULL,tokens INTEGER NOT NULL); CREATE TABLE leases(owner TEXT PRIMARY KEY,until_ms INTEGER NOT NULL); INSERT INTO daily VALUES('2026-12-10',7,999)");
  legacy.close();
  const before = readFileSync(f.path);
  assert.throws(() => f.budget());
  assert.throws(() => f.budget(true));
  assert.deepEqual(readFileSync(f.path), before);
  const g = fixture(t); g.budget().close();
  const future = new DatabaseSync(g.path);
  future.exec("PRAGMA user_version=99"); future.close();
  const futureBefore = readFileSync(g.path);
  assert.throws(() => g.budget()); assert.throws(() => g.budget(true));
  assert.deepEqual(readFileSync(g.path), futureBefore);
});

test("budget v1: existing legacy opening totals remain authoritative without fabricated calls", t => {
  const f = fixture(t), db = f.budget(), maintenance = new DatabaseSync(f.path);
  try { maintenance.prepare("INSERT INTO legacy_budget_balances VALUES(?,?,?,?,?)").run(utcDay, 7, 999, "synthetic-import", now); }
  finally { maintenance.close(); }
  assert.equal(db.usage(utcDay).calls, 7);
  assert.equal(db.usage(utcDay).legacyTokens, 999);
  assert.deepEqual(db.listPending(), []);
  assert.equal(db.reserve(call(), { ...limits, maxCallsPerDay: 7 }, owner, now).gap, "MAX_CALLS_PER_DAY");
  db.reserve(call(), limits, owner, now);
  assert.equal(db.usage(utcDay).calls, 8);
  assert.equal(db.usage(utcDay).tokens, 1149);
});

test("budget v1: dispatch ownership, transitions and timestamp order are strict", t => {
  const f = fixture(t), db = f.budget();
  assert.equal(db.read("missing"), null);
  assert.throws(() => db.dispatch("missing", owner, now), /DISPATCH_REJECTED/);
  assert.throws(() => db.settle("missing", { state: "failed" }, now), /CALL_NOT_FOUND/);
  db.reserve(call(), limits, owner, now);
  for (const state of ["succeeded", "failed"] as const) assert.throws(() => db.settle("call-one", { state }, now + 1), /INVALID_TRANSITION/);
  assert.throws(() => db.dispatch("call-one", "other-owner", now + 1), /DISPATCH_REJECTED/);
  assert.throws(() => db.dispatch("call-one", owner, now - 1), /DISPATCH_REJECTED/);
  db.dispatch("call-one", owner, now + 10);
  assert.throws(() => db.dispatch("call-one", owner, now + 11), /DISPATCH_REJECTED/);
  assert.throws(() => db.settle("call-one", { state: "succeeded" }, now + 9), /TIME_BEFORE_RECEIPT/);
  db.settle("call-one", { state: "unknown" }, now + 20);
  assert.throws(() => db.settle("call-one", { state: "succeeded" }, now + 19), /TIME_BEFORE_RECEIPT/);
  assert.equal(db.settle("call-one", { state: "failed" }, now + 21).chargedTokens, 150);
});

test("budget v1: malformed/unknown fields and numeric bounds fail before charging or leaking input", t => {
  const f = fixture(t), db = f.budget();
  const secret = "SECRET-MUST-NOT-APPEAR";
  const badCalls: unknown[] = [null, [], {}, { ...call(), extra: secret }, { ...call(), [Symbol("extra")]: secret },
    ...["", "has space", "x\0y", "x".repeat(129), "\ud800"].map(callId => ({ ...call(), callId })),
    ...[-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, "1", 1n].map(inputTokens => ({ ...call(), inputTokens })),
    { ...call(), outputTokens: 0 }, { ...call(), ordinal: 0 }, { ...call(), runner: "shell" },
    { ...call(), configHash: "A".repeat(64) }, { ...call(), requestHash: "b".repeat(63) },
    { ...call(), configHash: "a".repeat(64) + "\n" },
    { ...call(), inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 },
    ...[now, now - 1, now + 86_400_001, Number.MAX_SAFE_INTEGER, Infinity].map(deadlineMs => ({ ...call(), deadlineMs })),
    Object.assign(Object.create({ inherited: true }), call()),
  ];
  const accessor = { ...call() };
  Object.defineProperty(accessor, "model", { get() { throw new Error(secret); } });
  badCalls.push(accessor);
  for (const input of badCalls) {
    assert.throws(() => db.reserve(input as BudgetCall, limits, owner, now), error => error instanceof Error && !error.message.includes(secret));
  }
  for (const key of Object.keys(limits)) {
    for (const value of [-1, 0.1, Number.MAX_SAFE_INTEGER + 1, null, undefined]) {
      assert.throws(() => db.reserve(call(), { ...limits, [key]: value } as BudgetLimits, owner, now));
    }
  }
  assert.throws(() => db.reserve(call(), { ...limits, extra: secret } as BudgetLimits, owner, now));
  assert.throws(() => db.reserve(call(), limits, "", now));
  for (const at of [-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER, 253402300800000]) {
    assert.throws(() => db.reserve(call(), limits, owner, at));
    assert.throws(() => db.expire(at));
  }
  for (const value of ["2026-02-29", "2026-13-01", "2026-12-32", "2026-1-01", "2026-12-10T00:00:00Z", "2026-12-10\n", "10000-01-01", "", null]) {
    assert.throws(() => db.usage(value as string), /INVALID_UTC_DAY/);
  }
  assert.equal(db.usage("2024-02-29").calls, 0);
  assert.deepEqual(used(db), { calls: 0, tokens: 0, active: 0, unknown: 0 });
  for (const key of Object.keys(limits)) assert.equal(db.reserve(call(), { ...limits, [key]: 0 }, owner, now).accepted, false);
  assert.equal(db.reserve(call(), limits, owner, now).accepted, true);
  db.dispatch("call-one", owner, now);
  for (const outcome of [null, {}, { state: "running" }, { state: "succeeded", extra: secret },
    { state: "succeeded", inputTokens: undefined }, { state: "succeeded", inputTokens: -1, usageSource: "provider" },
    { state: "succeeded", inputTokens: 1 }, { state: "succeeded", usageSource: "provider" },
    { state: "succeeded", usageSource: undefined }, { state: "succeeded", errorCode: "secret error text" },
    { state: "succeeded", errorCode: undefined },
    { state: "succeeded", errorCode: "TIMEOUT\n" },
    { state: "succeeded", inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1, usageSource: "provider" },
  ]) assert.throws(() => db.settle("call-one", outcome as BudgetSettlement, now + 1));
  assert.equal(db.read("call-one")!.state, "dispatching");
  assert.equal(db.settle("call-one", { state: "succeeded", inputTokens: 0, outputTokens: 0, usageSource: "provider" }, now + 1).chargedTokens, 150);
  for (const root of ["", ".", "relative", "file:/tmp/state", "\0bad"]) assert.throws(() => new MemoryBudget(root), /TRUSTED_ABSOLUTE_STATE_BASE_REQUIRED/);
  assert.throws(() => new MemoryBudget(f.root, { other: true } as any), /INVALID_FIELDS/);
});

test("budget v1: safe integer totals are exact; accumulated overruns fail closed, not rounded", t => {
  const f = fixture(t), db = f.budget(), max = Number.MAX_SAFE_INTEGER;
  const huge = call("huge", { inputTokens: max - 1, outputTokens: 1 });
  assert.equal(db.reserve(huge, { ...limits, maxTokensPerDay: max }, owner, now).receipt!.reservedTokens, max);
  assert.equal(db.usage(utcDay).tokens, max);
  assert.equal(db.reserve(call("blocked"), { ...limits, maxTokensPerDay: max }, owner, now).gap, "MAX_TOKENS_PER_DAY");
  db.settle(huge.callId, { state: "cancelled" }, now);
  for (const id of ["one", "two"]) { db.reserve(call(id), limits, owner, now); db.dispatch(id, owner, now); }
  assert.throws(() => db.settle("one", { state: "succeeded", inputTokens: max, usageSource: "provider" }, now), /TOKEN_TOTAL_OUT_OF_RANGE/);
  assert.equal(db.read("one")!.state,"dispatching");
  db.settle("one", { state: "succeeded", inputTokens: max, outputTokens: 0, usageSource: "provider" }, now);
  // The second receipt still persists, even though the aggregate no longer fits a JS safe integer.
  assert.equal(db.settle("two", { state: "failed", inputTokens: 1, usageSource: "provider" }, now).actualInputTokens, 1);
  assert.throws(() => db.usage(utcDay), /USAGE_TOTAL_OUT_OF_RANGE/);
  assert.throws(() => db.reserve(call("three"), { ...limits, maxTokensPerDay: max }, owner, now), /USAGE_TOTAL_OUT_OF_RANGE/);
  assert.equal(db.read("three"), null);
});

test("budget v1: pending reconciliation is bounded, ordered, and read-only", t => {
  const f = fixture(t), db = f.budget();
  for (const id of ["c", "a", "b", "done"]) db.reserve(call(id), limits, owner, now);
  db.settle("done", { state: "cancelled" }, now);
  db.settle("b", { state: "unknown" }, now);
  const first = db.listPending({ limit: 2 });
  assert.deepEqual(first.map(r => r.callId), ["a", "b"]);
  const last = first.at(-1)!;
  assert.deepEqual(db.listPending({ limit: 2, after: { reservedAtMs: last.reservedAtMs, callId: last.callId } }).map(r => r.callId), ["c"]);
  for (const options of [{ limit: 0 }, { limit: 1001 }, { limit: 1.1 }, { extra: true }, { after: {} }, { after: { reservedAtMs: now, callId: "b", extra: true } }]) {
    assert.throws(() => db.listPending(options as any));
  }
  assert.deepEqual(used(db), { calls: 3, tokens: 450, active: 2, unknown: 1 });
});

test("budget v1: SQL guards preserve identity, usage, deadlines, and audit rows", t => {
  const f = fixture(t), db = f.budget();
  db.reserve(call(), limits, owner, now);
  const raw = new DatabaseSync(f.path);
  try {
    for (const sql of [
      "UPDATE model_call_ledger SET reservation_owner='other',state='dispatching',revision=revision+1,dispatch_at_ms=reserved_at_ms",
      "UPDATE model_call_ledger SET state='dispatching',revision=revision+1,dispatch_at_ms=request_deadline_ms",
      "UPDATE model_call_ledger SET state='dispatching',revision=revision+1,dispatch_at_ms=reserved_at_ms,slot_until_ms=request_deadline_ms+1",
      "UPDATE model_call_ledger SET state='succeeded',revision=revision+1,slot_owner=NULL,slot_until_ms=NULL,completed_at_ms=reserved_at_ms",
      "UPDATE model_call_ledger SET state='unknown',revision=revision+1,dispatch_at_ms=reserved_at_ms,slot_owner=NULL,slot_until_ms=NULL,completed_at_ms=reserved_at_ms",
      "DELETE FROM model_call_ledger",
    ]) assert.throws(() => raw.exec(sql));
    assert.equal(raw.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.deepEqual(raw.prepare("PRAGMA foreign_key_check").all(), []);
  } finally { raw.close(); }
  assert.equal(db.read("call-one")!.state, "reserved");
});


test("budget v1: live mode changes fence writers, while read_only mode permits diagnostics", t => {
  const f = fixture(t), writer = f.budget(), raw = new DatabaseSync(f.path);
  writer.reserve(call(), limits, owner, now);
  try {
    raw.exec("UPDATE db_meta SET mode='read_only'");
    assert.throws(() => writer.dispatch("call-one", owner, now + 1), /maintenance/i);
    assert.throws(() => writer.reserve(call("two"), limits, owner, now), /maintenance/i);
    assert.throws(() => f.budget(), /maintenance/i);
    const reader = f.budget(true);
    assert.equal(reader.usage(utcDay).calls, 1);
    raw.exec("UPDATE db_meta SET mode='migrating'");
    assert.throws(() => reader.read("call-one"), /maintenance/i);
    assert.throws(() => writer.expire(now + 2000), /maintenance/i);
    assert.throws(() => f.budget(true), /maintenance/i);
    raw.exec("UPDATE db_meta SET mode='ready'");
    assert.equal(writer.read("call-one")!.state, "reserved");
    assert.equal(writer.dispatch("call-one", owner, now + 2).state, "dispatching");
  } finally { raw.close(); }
});

test("budget v1: valid epoch, year-9999 and 24-hour deadline boundaries stay exact", t => {
  const f = fixture(t), db = f.budget();
  const epoch = call("epoch", { inputTokens: 0, outputTokens: 1, deadlineMs: 86_400_000, ordinal: Number.MAX_SAFE_INTEGER });
  assert.equal(db.reserve(epoch, limits, owner, 0).receipt!.utcDay, "1970-01-01");
  assert.equal(db.expire(86_400_000), 1);
  assert.equal(db.usage("1970-01-01").tokens, 1);
  const last = 253402300799999;
  const boundary = call("last", { inputTokens: 0, outputTokens: 1, deadlineMs: last });
  assert.equal(db.reserve(boundary, limits, owner, last - 1).receipt!.utcDay, "9999-12-31");
  assert.equal(db.dispatch(boundary.callId, owner, last - 1).dispatchAtMs, last - 1);
  assert.equal(db.settle(boundary.callId, { state: "succeeded" }, last).completedAtMs, last);
  assert.equal(db.usage("9999-12-31").tokens, 1);
});

test("budget v1: partial overrun preserves each missing component and cannot admit excess daily usage",t=>{
  for(const usage of [{inputTokens:200},{outputTokens:200}]){
    const f=fixture(t),db=f.budget(),policy={...limits,maxTokensPerDay:350};
    assert.equal(db.reserve(call(),policy,owner,now).accepted,true);db.dispatch("call-one",owner,now+1);
    const receipt=db.settle("call-one",{state:"succeeded",usageSource:"provider",...usage},now+2);
    assert.equal(receipt.chargedTokens,"inputTokens" in usage?250:300);
    assert.equal(db.reserve(call("next"),policy,owner,now+3).gap,"MAX_TOKENS_PER_DAY");
    assert.equal(db.read("next"),null);
  }
});
