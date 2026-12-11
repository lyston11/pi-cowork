import { migrateLegacyHandoff, MigrationRequiredError } from "../database.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { HandoffStore } from "../store.ts";
import { describeSideClient, inferSideClientKind, resolveSideIdentity } from "../tools.ts";
import { resolveChannel } from "../channel.ts";
import piCowork from "../index.ts";
import piCoworkDesktop from "../desktop.ts";
import { CoworkMcpServer } from "../agy/mcp-server.ts";
import type { Side } from "../types.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cowork-identity-"));
  const board = new HandoffStore(root);
  const old: Side = { id: "desk_old", sessionId: "desktop:old", name: "long-lived side", pid: process.pid, worktree: root, branch: "main", clientKind: "desktop" };
  const fresh: Side = { ...old, id: "agy_fresh", sessionId: "7ee2c907-2c13-4f5d-b65d-a0e13ac21ae1", name: "claimant", clientKind: "antigravity" };
  board.register(old); board.register(fresh);
  return { root, board, old, fresh, close() { board.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("live sessions without a lease cannot be stolen; force revokes session and consumer and increments generation once", () => {
  const f = fixture();
  try {
    const { board, old, fresh } = f;
    assert.equal(board.sessionSide(old.sessionId)?.bindingGeneration, 1);
    assert.throws(() => board.takeover(fresh, old.id, old.sessionId, "authorized takeover"), /still running/);
    assert.throws(() => board.takeover(fresh, old.id, old.sessionId, "authorized takeover", { force: "true" as any }), /boolean/);
    assert.equal(board.acquireResume(old.id, old.sessionId, "old-consumer"), true);
    const inherited = board.takeover(fresh, old.id, old.sessionId, "explicitly replace live host session", { force: true });
    assert.equal(inherited.id, old.id);
    assert.equal(inherited.clientKind, "antigravity");
    assert.equal(inherited.bindingGeneration, 2);
    assert.equal(board.acquireResume(old.id, old.sessionId, "old-consumer"), false);
    assert.equal(board.pendingResume(old.id, "old-consumer"), null);
    assert.throws(() => board.sessionSide(old.sessionId), /replaced by a CoWork takeover/);
    assert.throws(() => board.register(old), /replaced by a CoWork takeover/);
    assert.throws(() => board.takeover(old, old.id, fresh.sessionId, "reclaim", { force: true }), /replaced by a CoWork takeover/);
    board.release(old); // A late old-host shutdown must not release the successor.
    assert.equal(board.sessionSide(fresh.sessionId)?.id, old.id);
    board.register({ ...inherited, name: "renamed" });
    board.release(inherited);
    const restored = resolveSideIdentity({ board, cwd: f.root, sessionId: fresh.sessionId, clientKind: "antigravity" });
    assert.equal(restored.id, old.id);
    assert.equal(restored.bindingGeneration, 2);
    assert.equal(board.takeover(restored, old.id, fresh.sessionId, "same binding", { force: true }).bindingGeneration, 2);
    assert.equal((board.status(old.id).takeovers as any[]).length, 1);
    const db = new DatabaseSync(board.dbPath);
    try {
      assert.ok(db.prepare("SELECT released_at FROM handoff_side_sessions WHERE session_id=?").get(old.sessionId)?.released_at);
      assert.equal(db.prepare("SELECT consumer FROM handoff_resume_state WHERE side_id=?").get(old.id)?.consumer, null);
    } finally { db.close(); }
  } finally { f.close(); }
});

test("released live sessions require an absent or expired lease; expired lease without release still refuses", () => {
  const f = fixture();
  const db = new DatabaseSync(f.board.dbPath);
  try {
    const { board, old, fresh } = f;
    board.acquireResume(old.id, old.sessionId, "consumer");
    db.prepare("UPDATE handoff_resume_state SET lease_until=? WHERE side_id=?").run(Date.now() - 1, old.id);
    assert.throws(() => board.takeover(fresh, old.id, old.sessionId, "lease expired only"), /still running/);
    board.acquireResume(old.id, old.sessionId, "consumer");
    board.release(old);
    assert.throws(() => board.takeover(fresh, old.id, old.sessionId, "released but consumer still active"), /still running/);
    assert.equal(board.historicalSessionSide(old.sessionId)?.bindingGeneration, 1);
    db.prepare("UPDATE handoff_resume_state SET lease_until=? WHERE side_id=?").run(Date.now() - 1, old.id);
    const inherited = board.takeover(fresh, old.id, old.sessionId, "released and lease expired");
    assert.equal(inherited.bindingGeneration, 2);
    assert.equal(inherited.id, old.id);
  } finally { db.close(); f.close(); }
});

test("a released live session with no lease can be inherited without force", () => {
  const f = fixture();
  try {
    f.board.release(f.old);
    const inherited = f.board.takeover(f.fresh, f.old.id, f.old.sessionId, "closed conversation in resident host");
    assert.equal(inherited.bindingGeneration, 2);
    assert.throws(() => f.board.register(f.old), /replaced by a CoWork takeover/);
  } finally { f.close(); }
});

test("force does not bypass expected ownership or the claimant's existing tasks", () => {
  const f = fixture();
  try {
    assert.throws(() => f.board.takeover(f.fresh, f.old.id, "stale", "explicit force", { force: true }), /ownership changed/);
    f.board.create({ subject: "own work", body: "preserve access", items: ["done"], requiresIntegration: false }, f.fresh.id);
    assert.throws(() => f.board.takeover(f.fresh, f.old.id, f.old.sessionId, "explicit force", { force: true }), /already owns tasks/);
    assert.equal(f.board.sessionSide(f.old.sessionId)?.bindingGeneration, 1);
    assert.equal((f.board.status(f.old.id).takeovers as any[]).length, 0);
  } finally { f.close(); }
});

test("legacy database migration backfills transfer generations, including archives, and survives reopening", () => {
  const f = fixture();
  try {
    const inherited = f.board.takeover(f.fresh, f.old.id, f.old.sessionId, "first", { force: true });
    const next: Side = { ...f.fresh, id: "pi_next", sessionId: "bare-pi-uuid", clientKind: "pi" };
    const owner: Side = { ...next, id: "pi_owner", sessionId: "owner" };
    f.board.register(next); f.board.register(owner);
    const final = f.board.takeover(next, inherited.id, inherited.sessionId, "second", { force: true });
    assert.equal(final.bindingGeneration, 3);
    f.board.removeSide(owner, final.id, final.sessionId, "archive finished side");
    f.board.close();
    const legacy = new DatabaseSync(f.board.dbPath);
    try { legacy.exec("DROP TRIGGER handoff_commit_changes_insert; DROP TRIGGER handoff_commit_changes_update; DROP TABLE handoff_commit_change_events; DROP INDEX handoff_commit_side_page; DROP TABLE db_meta; DROP TABLE schema_migrations; PRAGMA user_version=0; ALTER TABLE handoff_sides DROP COLUMN client_kind; ALTER TABLE handoff_sides DROP COLUMN binding_generation"); }
    finally { legacy.close(); }
    assert.throws(() => new HandoffStore(f.root), MigrationRequiredError);
    migrateLegacyHandoff(f.board.dbPath);
    for (let i = 0; i < 2; i++) {
      const upgraded = new HandoffStore(f.root);
      try {
        const archived = upgraded.historicalSessionSide(final.sessionId)!;
        assert.equal(archived.bindingGeneration, 3);
        assert.equal(archived.clientKind, undefined);
        assert.ok(archived.removedAt);
        assert.equal(upgraded.sessionSide(owner.sessionId)?.bindingGeneration, 1);
        assert.throws(() => upgraded.register(final), /removed/);
        assert.throws(() => upgraded.sessionSide(f.old.sessionId), /replaced/);
        assert.equal((upgraded.status(final.id).takeovers as any[]).length, 2);
      } finally { upgraded.close(); }
    }
  } finally { f.close(); }
});

test("host description prefers explicit kind, then session features, and only then historical side prefixes", () => {
  assert.equal(inferSideClientKind({ id: "agy_old", sessionId: "desktop:ssh:key" }), "desktop");
  assert.equal(inferSideClientKind({ id: "desk_old", sessionId: "agy:conv" }), "antigravity");
  assert.equal(inferSideClientKind({ id: "agy_old", sessionId: "pi:conv" }), "pi");
  assert.equal(inferSideClientKind({ id: "agy_old", sessionId: "bare-uuid", clientKind: "pi" }), "pi");
  assert.equal(inferSideClientKind({ id: "desk_old", sessionId: "bare-uuid", clientKind: "antigravity" }), "antigravity");
  assert.equal(inferSideClientKind({ id: "desk_legacy", sessionId: "unknown" }), "desktop");
  assert.equal(inferSideClientKind({ id: "agy_legacy", sessionId: "unknown" }), "antigravity");
  const legacy = `pi_${createHash("sha256").update("agy:legacy").digest("hex").slice(0, 24)}`;
  assert.equal(inferSideClientKind({ id: legacy, sessionId: "legacy" }), "antigravity");
  const ssh = describeSideClient({ id: "agy_old", sessionId: "desktop:ssh:key", clientKind: "desktop" });
  assert.equal(ssh.clientLabel, "PI-Desktop (SSH)");
  assert.equal(ssh.capabilities.sshBridge, true);
  assert.equal(ssh.capabilities.integration, true);
});

test("Desktop to Antigravity to Pi CLI keeps the side and tasks while bare UUID hosts update durable capabilities", async () => {
  const root = mkdtempSync(join(tmpdir(), "cowork-host-takeover-"));
  const state = join(root, "state"), repo = join(root, "repo");
  const previousState = process.env.PI_COWORK_STATE_DIR, previousCwd = process.cwd();
  process.env.PI_COWORK_STATE_DIR = state;
  execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" });
  execFileSync("git", ["config", "--local", "pi-cowork.enabled", "true"], { cwd: repo });
  const desktopTools = new Map<string, any>(), desktopHooks = new Map<string, any>();
  const piTools = new Map<string, any>(), piHooks = new Map<string, any>();
  const desktopContext = { cwd: repo, sessionManager: { getSessionId: () => "desktop-first" }, ui: { notify() {}, async select() {} } };
  const agySession = "0a7801a6-083f-4b30-872c-f548986810b7", piSession = "1e2f773e-4bee-448a-a044-36c1b78a17c6";
  const server = new CoworkMcpServer();
  const desktopCall = async (name: string, input = {}) => (await desktopTools.get(name).execute("call", input, undefined, undefined, desktopContext)).details;
  const agyRaw = (name: string, input = {}) => server.callTool(name, { ...input, __agySession: { conversationId: agySession, cwd: repo } });
  const agyCall = async (name: string, input = {}) => { const r = await agyRaw(name, input); assert(!r.isError, r.content[0].text); return JSON.parse(r.content[0].text); };
  const piContext = { sessionManager: { getSessionId: () => piSession, getSessionName: () => "Pi successor" }, ui: { notify() {} } };
  const piCall = async (name: string, input = {}) => (await piTools.get(name).execute("call", input, undefined, undefined, piContext)).details;
  try {
    await piCoworkDesktop({ exec: async () => ({ code: 0, stdout: "true" }), getSessionName: () => "Desktop origin", registerTool: (t: any) => desktopTools.set(t.name, t), registerCommand() {}, on: (name: string, fn: any) => desktopHooks.set(name, fn) } as any);
    await desktopHooks.get("session_start")({}, desktopContext);
    const original = (await desktopCall("cowork_identity", { bind: true })).self;
    assert.equal(original.clientKind, "desktop");
    assert.equal(original.bindingGeneration, 1);
    const task = (await desktopCall("cowork_create", { subject: "preserve task", body: "authorized work", items: ["done"], requiresIntegration: false })).task;
    const agy = (await agyCall("cowork_takeover", { from: original.id, expectedSessionId: original.sessionId, reason: "explicit cross-host replacement", force: true })).self;
    assert.equal(agy.id, original.id);
    assert.equal(agy.bindingGeneration, 2);
    assert.equal(agy.clientKind, "antigravity");
    assert.equal(agy.clientLabel, "Antigravity");
    assert.equal(agy.supportsAutoResume, true);
    assert.equal(agy.capabilities.integration, true);
    assert.equal((await agyCall("cowork_identity")).self.clientKind, "antigravity");
    await agyCall("cowork_check", { id: task.id, item: 1, checked: true });
    await assert.rejects(desktopCall("cowork_check", { id: task.id, item: 1, checked: false }), /replaced/);
    process.chdir(repo);
    piCowork({ registerTool: (t: any) => piTools.set(t.name, t), registerCommand() {}, on: (name: string, fn: any) => piHooks.set(name, fn) } as any);
    const pi = (await piCall("cowork_takeover", { from: original.id, expectedSessionId: agySession, reason: "explicit Pi succession", force: true })).self;
    assert.equal(pi.id, original.id);
    assert.equal(pi.bindingGeneration, 3);
    assert.equal(pi.clientKind, "pi");
    assert.equal(pi.clientLabel, "Pi CLI");
    assert.equal(pi.supportsAutoResume, true);
    assert.equal(pi.capabilities.sshBridge, false);
    assert.equal((await piCall("cowork_identity")).self.bindingGeneration, 3);
    const page = await piCall("cowork_sides");
    assert.equal(page.sides.find((s: Side) => s.id === original.id).clientKind, "pi");
    const rejected = await agyRaw("cowork_check", { id: task.id, item: 1, checked: false });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /replaced/);
    assert.equal((await piCall("cowork_read", { id: task.id })).task.items[0].checked, true);
    const reopened = new HandoffStore(resolveChannel(repo).rootDir);
    try { assert.equal(reopened.sessionSide(piSession)?.clientKind, "pi"); assert.equal(reopened.sessionSide(piSession)?.bindingGeneration, 3); }
    finally { reopened.close(); }
  } finally {
    await desktopHooks.get("session_shutdown")?.();
    await server.shutdown();
    await piHooks.get("session_shutdown")?.();
    process.chdir(previousCwd);
    if (previousState === undefined) delete process.env.PI_COWORK_STATE_DIR; else process.env.PI_COWORK_STATE_DIR = previousState;
    rmSync(root, { recursive: true, force: true });
  }
});
