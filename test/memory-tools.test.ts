import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { HandoffStore } from "../store.ts";
import { MemoryStore } from "../memory-store.ts";
import { WorkspaceLedger } from "../workspaces.ts";
import { createCoworkTools, resolveSideIdentity } from "../tools.ts";
import { bindingMemory, memoryParameters } from "../memory-tools.ts";
import { resolveChannel } from "../channel.ts";
import piCowork from "../index.ts";
import piCoworkDesktop from "../desktop.ts";
import { CoworkMcpServer } from "../agy/mcp-server.ts";
import { handleAgyHook } from "../agy/hook-worker.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "cowork-memory-tools-"));
  const board = new HandoffStore(root);
  const a = resolveSideIdentity({ board, cwd: root, sessionId: "desktop:a", clientKind: "desktop" });
  const b = resolveSideIdentity({ board, cwd: root, sessionId: "desktop:b", clientKind: "desktop" });
  const ma = new MemoryStore(root, a.id), mb = new MemoryStore(root, b.id);
  const specs = new Map(createCoworkTools().map(s => [s.name, s]));
  const call = async (name: string, input: any = {}, actor = a) => (await specs.get(name)!.execute(input, {
    cwd: root, channel: { id: "fixture", rootDir: root, name: "fixture", source: "git" }, board: () => board,
    identity: () => board.sessionSide(actor.sessionId)!, sessionId: actor.sessionId,
  })).details as any;
  t.after(() => { ma.close(); mb.close(); board.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, board, a, b, ma, mb, call };
}
const episode = { role: "builder", goal: "retain evidence", summaryShort: "Previous implementation", summaryDetail: "Detailed approach" };

test("empty bind keeps receipt available; 100 ordinary calls and background updates never reinject", async t => {
  const f = fixture(t);
  assert.equal((await f.call("cowork_identity", { bind: true })).handoffMemory, undefined);
  assert.equal(f.ma.listInjections().total, 0);
  const old = f.ma.createEpisode(episode);
  assert.equal((await f.call("cowork_identity")).handoffMemory, undefined);
  const first = (await f.call("cowork_identity", { bind: true })).handoffMemory;
  assert(first.sections.episodes.some((e: any) => e.id === old.id));
  assert(JSON.stringify(first).length <= 10000);
  const receipt = f.ma.listInjections().items[0];
  f.ma.updateEpisode(old.id, { summaryShort: "Background new version" });
  for (let i = 0; i < 100; i++) {
    assert.equal((await f.call("cowork_identity", { bind: true })).handoffMemory, undefined);
    assert.equal((await f.call("cowork_list", { activeOnly: true })).handoffMemory, undefined);
    assert.equal((await f.call("cowork_memory", { action: "search" })).handoffMemory, undefined);
  }
  const brief = await f.call("cowork_memory", { action: "brief", budgetTokens: 1000 });
  assert(JSON.stringify(brief.handoffMemory).includes("Background new version"));
  assert(JSON.stringify(brief.handoffMemory).length <= 4000);
  assert.deepEqual(f.ma.listInjections().items, [receipt]);
  const reopened = new MemoryStore(f.root, f.a.id);
  try { assert.equal(reopened.listInjections().total, 1); } finally { reopened.close(); }
});

test("unavailable memory does not turn successful takeover into a failure or consume a receipt", async t => {
  const f = fixture(t);
  f.ma.close(); f.mb.close();
  const path = join(f.root, "pi-handoff", "memory.sqlite");
  rmSync(path); mkdirSync(path);
  const result = await f.call("cowork_takeover", { from: f.a.id, expectedSessionId: f.a.sessionId, reason: "authorized", force: true }, f.b);
  assert.equal(result.self.id, f.a.id); assert(result.handoffMemoryGap); assert.equal(result.handoffMemory, undefined);
  assert.equal(f.board.sessionSide(f.b.sessionId)?.id, f.a.id);
  rmSync(path, { recursive: true });
  const memory = new MemoryStore(f.root, f.a.id);
  try {
    assert.equal(memory.listInjections().total, 0);
    memory.createEpisode(episode);
    assert((await f.call("cowork_identity", { bind: true }, f.b)).handoffMemory);
    assert.equal(memory.listInjections().total, 1);
  } finally { memory.close(); }
});

test("takeover returns live task, history and real commit references once per generation", async t => {
  const f = fixture(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: f.root, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "real evidence node");
  const task = f.board.create({ subject: "Continue", body: "Live work", items: ["verify"], requiresIntegration: false }, f.a.id);
  const ledger = new WorkspaceLedger(f.board);
  try { await ledger.preserveMaterial(f.root, f.a.id, task.id, git("rev-parse", "HEAD")); } finally { ledger.close(); }
  f.ma.createEpisode({ ...episode, taskId: task.id, sourceRefs: [{ kind: "task", taskId: task.id }] });
  const result = await f.call("cowork_takeover", { from: f.a.id, expectedSessionId: f.a.sessionId, reason: "authorized", force: true }, f.b);
  const pack = result.handoffMemory;
  assert.equal(result.self.bindingGeneration, 2);
  assert.equal(pack.sections.liveTasks[0].state, "open");
  assert.equal(pack.sections.episodes.length, 1);
  assert.equal(pack.sections.commits[0].commitOid, git("rev-parse", "HEAD"));
  assert.equal((await f.call("cowork_identity", { bind: true }, f.b)).handoffMemory, undefined);
  assert.throws(() => bindingMemory(f.board, f.a), /replaced/);
  const c = resolveSideIdentity({ board: f.board, cwd: f.root, sessionId: "pi:c", clientKind: "pi" });
  const next = await f.call("cowork_takeover", { from: f.a.id, expectedSessionId: f.b.sessionId, reason: "next authorized host", force: true }, c);
  assert.equal(next.self.bindingGeneration, 3);
  assert(next.handoffMemory);
  assert.equal(f.ma.listInjections().total, 2);
});

test("memory operations are side-bound, validate inputs, preserve corrections and hide forgotten items", async t => {
  const f = fixture(t);
  const secret = f.mb.createNote({ kind: "decision", content: "Other private note" });
  const privateTask = f.board.create({ subject: "Private task", body: "other only", items: ["done"] }, f.b.id);
  const otherEpisode = f.mb.createEpisode(episode);
  for (const input of [
    { action: "search", sideId: f.b.id }, { action: "brief", sideId: f.b.id },
    { action: "expand", noteId: secret.id }, { action: "forget", noteId: secret.id },
    { action: "expand", episodeId: otherEpisode.id }, { action: "forget", episodeId: otherEpisode.id },
    { action: "search", taskId: privateTask.id }, { action: "expand", taskId: privateTask.id },
    { action: "note", kind: "role", content: "bad", scope: "x", supersedesNoteId: secret.id },
    { action: "note", kind: "role", content: "bad", scope: "x", taskId: privateTask.id },
    { action: "note", kind: "role", content: "missing scope" },
    { action: "forget" }, { action: "expand", episodeId: otherEpisode.id, noteId: secret.id },
  ]) await assert.rejects(f.call("cowork_memory", input));
  assert.equal((await f.call("cowork_memory", { action: "search" })).items.length, 0);
  const first = (await f.call("cowork_memory", { action: "note", kind: "procedure", content: "Old procedure", scope: "project" })).note;
  const next = (await f.call("cowork_memory", { action: "note", kind: "procedure", content: "Corrected procedure", scope: "project", supersedesNoteId: first.id })).note;
  assert.equal(f.ma.readNote(first.id, { includeInactive: true }).supersededBy, next.id);
  assert.equal((await f.call("cowork_memory", { action: "search", query: "Corrected", kind: "procedure" })).items.length, 1);
  assert.equal((await f.call("cowork_memory", { action: "expand", noteId: next.id })).note.content, "Corrected procedure");
  assert.equal((await f.call("cowork_memory", { action: "forget", noteId: next.id })).tombstoneRecorded, true);
  assert.equal((await f.call("cowork_memory", { action: "search" })).items.length, 0);
  assert.equal(f.mb.readNote(secret.id).content, "Other private note");
  assert(f.ma.isSourceForgotten({ kind: "note", id: next.id }));
  assert(f.ma.listSourceTombstones().total > 0);
  assert.throws(() => f.ma.createEpisode({ ...episode, sourceRefs: [{ kind: "note", id: next.id }] }), /forgotten/);
  const historical = f.ma.createEpisode({ ...episode, sourceRefs: [{ kind: "message", sessionId: f.a.sessionId, messageId: "source-message" }] });
  await f.call("cowork_memory", { action: "forget", episodeId: historical.id });
  assert.throws(() => f.ma.createEpisode({ ...episode, sourceRefs: [{ kind: "message", sessionId: f.a.sessionId, messageId: "source-message", logPath: "/moved.jsonl" }] }), /forgotten/);
});

test("search pages all own records, filters task/kind and expands only authorized bounded JSONL sources", async t => {
  const f = fixture(t);
  const task = f.board.create({ subject: "Visible", body: "task", items: ["done"] }, f.a.id);
  for (let i = 0; i < 105; i++) f.ma.createNote({ kind: "checkpoint", content: `checkpoint ${i}`, sourceRefs: [{ kind: "task", taskId: task.id }] });
  const result = await f.call("cowork_memory", { action: "search", taskId: task.id, kind: "checkpoint", limit: 100 });
  assert.equal(result.total, null); assert.equal(result.totalExact, false); assert.equal(result.items.length, 100); assert(result.nextCursor);
  assert.equal((await f.call("cowork_memory", { action: "search", taskId: task.id, kind: "checkpoint", cursor: result.nextCursor })).items.length, 5);
  await assert.rejects(f.call("cowork_memory", { action: "search", offset: 100 }), /cursor/);
  const path = join(f.root, "a.jsonl"), privatePath = join(f.root, "b.jsonl");
  writeFileSync(path, '{"id":"m1","role":"user","text":"visible evidence"}\n' + '{"id":"m2","text":"second"}\n');
  writeFileSync(privatePath, '{"id":"private","text":"PRIVATE"}\n');
  f.ma.putCursor({ sessionId: f.a.sessionId, hostKind: "desktop", logPath: path, byteOffset: 50 });
  f.mb.putCursor({ sessionId: f.b.sessionId, hostKind: "desktop", logPath: privatePath, byteOffset: 30 });
  const e = f.ma.createEpisode({ ...episode, taskId: task.id, sourceRefs: [
    { kind: "message", sessionId: f.a.sessionId, messageId: "m1", logPath: path },
    { kind: "file", path, startLine: 2, endLine: 2 },
    { kind: "message", sessionId: f.b.sessionId, messageId: "private", logPath: privatePath },
    { kind: "file", path: join(f.root, "missing.jsonl"), startLine: 1 },
  ] });
  const expanded = await f.call("cowork_memory", { action: "expand", episodeId: e.id });
  assert.match(expanded.sources[0].text, /visible evidence/);
  assert.equal(expanded.sources[1].startLine, 2); assert.match(expanded.sources[1].text, /second/);
  assert.equal(expanded.sources[2].available, false); assert.equal(expanded.sources[3].available, false);
  assert(!JSON.stringify(expanded).includes('"PRIVATE"'));
  const taskExpanded = await f.call("cowork_memory", { action: "expand", taskId: task.id });
  assert.equal(taskExpanded.episodes.items.length, 1); assert.equal(taskExpanded.notes.items.length, 30); assert.equal(taskExpanded.notes.total, null); assert(taskExpanded.notes.nextCursor);
  assert(taskExpanded.sources.items.some((source: any) => source.available && source.text?.includes("visible evidence")));
  writeFileSync(path, '{"id":"m1","text":"' + "x".repeat(30000) + '"}\n');
  const bounded = await f.call("cowork_memory", { action: "expand", episodeId: e.id });
  assert.equal(bounded.sources[0].text.length, 16384); assert.equal(bounded.sources[0].truncated, true);
  writeFileSync(path, JSON.stringify({id:"m1",text:"visible",thinking:"PRIVATE_REASONING",authorization:"Bearer secret-value",api_key:"secret"})+"\n");
  const redacted=await f.call("cowork_memory",{action:"expand",episodeId:e.id});
  assert.match(redacted.sources[0].text,/visible/);assert.doesNotMatch(redacted.sources[0].text,/PRIVATE_REASONING|secret-value|api_key/);
});

test("Pi, Desktop and AGY share memory schema and calls; AGY SessionStart consumes the same one-shot receipt", async () => {
  const root = mkdtempSync(join(tmpdir(), "cowork-memory-hosts-"));
  const repo = join(root, "repo"), oldState = process.env.PI_COWORK_STATE_DIR, oldCwd = process.cwd();
  process.env.PI_COWORK_STATE_DIR = join(root, "state");
  execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" });
  execFileSync("git", ["config", "--local", "pi-cowork.enabled", "true"], { cwd: repo });
  const dt = new Map<string, any>(), dh = new Map<string, any>(), pt = new Map<string, any>(), ph = new Map<string, any>();
  const ctx = { cwd: repo, sessionManager: { getSessionId: () => "memory-desktop" }, ui: { notify() {}, async select() {} } };
  const server = new CoworkMcpServer();
  let memory: MemoryStore | undefined;
  try {
    await piCoworkDesktop({ exec: async () => ({ code: 0, stdout: "true" }), getSessionName: () => "Desktop", registerTool: (s: any) => dt.set(s.name, s), registerCommand() {}, on: (n: string, f: any) => dh.set(n, f) } as any);
    await dh.get("session_start")({}, ctx);
    process.chdir(repo);
    piCowork({ registerTool: (s: any) => pt.set(s.name, s), registerCommand() {}, on: (n: string, f: any) => ph.set(n, f) } as any);
    assert.deepEqual(dt.get("cowork_memory").parameters, memoryParameters);
    assert.deepEqual(pt.get("cowork_memory").parameters, memoryParameters);
    assert(server.listTools().find(t => t.name === "cowork_memory"));
    const dc = async (name: string, input: any = {}) => (await dt.get(name).execute("call", input, undefined, undefined, ctx)).details;
    const pc = async (name: string, input: any = {}) => (await pt.get(name).execute("call", input, undefined, undefined, { ...ctx, sessionManager: { getSessionId: () => "memory-pi", getSessionName: () => "Pi" } })).details;
    const ac = async (name: string, input: any = {}) => {
      const result = await server.callTool(name, { ...input, __agySession: { conversationId: "memory-agy", cwd: repo } });
      assert(!result.isError, result.content[0].text); return JSON.parse(result.content[0].text);
    };
    for (const [call, label] of [[dc, "Desktop Host"], [pc, "Pi Host"], [ac, "AGY Host"]] as const) {
      await call("cowork_identity", { name: label });
      const note = (await call("cowork_memory", { action: "note", kind: "role", content: "host role", scope: "side" })).note;
      assert.equal((await call("cowork_memory", { action: "search", query: "host role" })).items[0].note.id, note.id);
    }
    assert((await dc("cowork_identity", { bind: true })).handoffMemory);
    assert((await pc("cowork_identity", { bind: true })).handoffMemory);
    const agy = (await ac("cowork_identity")).self;
    const payload = { conversationId: "memory-agy", cwd: repo };
    assert(JSON.stringify(await handleAgyHook({ ...payload, hookEventName: "SessionStart" })).includes('handoffMemory'));
    assert(!JSON.stringify(await handleAgyHook({ ...payload, hookEventName: "SessionStart" })).includes('handoffMemory'));
    assert.equal((await ac("cowork_identity", { bind: true })).handoffMemory, undefined);
    memory = new MemoryStore(resolveChannel(repo).rootDir, agy.id);
    memory.createEpisode({ ...episode, summaryShort: "new background summary" });
    for (let i = 0; i < 100; i++) {
      assert(!JSON.stringify(await handleAgyHook({ ...payload, hookEventName: "PreInvocation" })).includes('handoffMemory'));
      assert.equal((await dc("cowork_identity", { bind: true })).handoffMemory, undefined);
      assert.equal((await pc("cowork_identity", { bind: true })).handoffMemory, undefined);
      assert.equal((await ac("cowork_identity", { bind: true })).handoffMemory, undefined);
    }
    assert.equal(memory.listInjections().total, 1);
    const noteId = (await dc("cowork_memory", { action: "search" })).items[0].note.id;
    await assert.rejects(pc("cowork_memory", { action: "expand", noteId }));
    const bad = await server.callTool("cowork_memory", { action: "search", sideId: agy.id, __agySession: payload });
    assert.equal(bad.isError, true);
  } finally {
    memory?.close(); await dh.get("session_shutdown")?.(); await ph.get("session_shutdown")?.(); await server.shutdown();
    process.chdir(oldCwd);
    if (oldState === undefined) delete process.env.PI_COWORK_STATE_DIR; else process.env.PI_COWORK_STATE_DIR = oldState;
    rmSync(root, { recursive: true, force: true });
  }
});
