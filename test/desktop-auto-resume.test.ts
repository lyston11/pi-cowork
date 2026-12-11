import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { once } from "node:events";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { resolveChannel } from "../channel.ts";
import { ackLocalResume, claimLocalResume, readBoard, releaseLocalResume } from "../desktop-board.ts";
import { serializeBoard } from "../desktop-remote-board.mjs";
import { startDesktopSshService } from "../desktop-ssh-service.ts";
import { HandoffStore } from "../store.ts";
import { resolveSideIdentity } from "../tools.ts";

const require = createRequire(import.meta.url);
const { createAutoResumeService } = require("../desktop/auto-resume.cjs");
const { readRemoteBoard } = require("../desktop/remote-board.cjs");
const sshSession = require("../desktop-ssh-session.cjs");
const mainPlugin = require("../desktop/main.cjs");

const unix = { skip: process.platform === "win32" };

function initRepo(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pi-desktop-autoresume-"));
  const repo = join(dir, "repo");
  const state = join(dir, "state");
  const dataDir = join(dir, "plugin-data");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
  git("config", "--local", "pi-cowork.enabled", "true");
  writeFileSync(join(repo, "README.md"), "fixture\n");
  git("add", ".");
  git("-c", "user.email=pi@example.invalid", "-c", "user.name=Pi", "commit", "-q", "-m", "init");
  const oldState = process.env.PI_COWORK_STATE_DIR;
  process.env.PI_COWORK_STATE_DIR = state;
  t.after(() => {
    if (oldState === undefined) delete process.env.PI_COWORK_STATE_DIR;
    else process.env.PI_COWORK_STATE_DIR = oldState;
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, repo, state, dataDir, git };
}

async function rpc(socketPath: string, ticket: object) {
  const client = createConnection(socketPath);
  client.setTimeout(5000, () => client.destroy(new Error("RPC test deadline")));
  try {
    await once(client, "connect");
    client.end(JSON.stringify(ticket) + "\n");
    const chunks: Buffer[] = [];
    for await (const chunk of client) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { client.destroy(); }
}

test("local PI-Desktop auto-resume skips busy sessions, retries failed prompts, and acknowledges cursor on success", async t => {
  const f = initRepo(t);
  const store = new HandoffStore(resolveChannel(f.repo).rootDir);
  t.after(() => store.close());
  const localSide = resolveSideIdentity({ board: store, cwd: f.repo, sessionId: "desktop:local-1", defaultName: "Desktop Local" });
  const peerSide = resolveSideIdentity({ board: store, cwd: f.repo, sessionId: "agy:peer", defaultName: "Antigravity" });

  let isRunning = true;
  let failPrompt = false;
  const prompts: { sessionId: string; content: string }[] = [];
  const pi = {
    desktop: {
      async invoke({ operation, args }: { operation: string; args: any[] }) {
        if (operation === "session/list") return { sessions: [{ id: "local-1", projectPath: f.repo }] };
        if (operation === "agent/getStatus") return { status: { sessionId: args[0], isRunning, pendingToolConfirmations: 0 } };
        if (operation === "agent/prompt") {
          if (failPrompt) throw new Error("transient prompt failure");
          prompts.push(args[0]);
          return { ok: true, turnId: "t1" };
        }
        throw new Error(`Unexpected operation: ${operation}`);
      },
    },
    workspace: { get: async () => ({ path: f.repo }) },
    plugin: { getDataPath: async () => f.dataDir },
  };
  const service = createAutoResumeService({
    pi,
    boardLoader: () => ({ claimLocalResume, ackLocalResume, releaseLocalResume }),
    readRemoteBoard,
    sessionKey: sshSession.sessionKey,
  });

  // 1. Peer creates a task for the local Desktop side.
  const task = store.create({ to: localSide.id, subject: "Fix build", body: "PRIVATE TASK BODY", items: ["Fix it"], requiresIntegration: false }, peerSide.id);
  assert.equal(store.resumeStatus(localSide.id).pendingEvents, 1);

  // 2. While session is busy, tick releases lease without sending prompt or advancing cursor.
  assert.equal((await service.tick()).woken, 0);
  assert.equal(prompts.length, 0);
  assert.equal(store.resumeStatus(localSide.id).pendingEvents, 1);

  // 3. When session becomes idle but agent/prompt fails, cursor stays unacknowledged for retry.
  isRunning = false;
  failPrompt = true;
  assert.equal((await service.tick()).woken, 0);
  assert.equal(store.resumeStatus(localSide.id).pendingEvents, 1);

  // 4. Next tick succeeds: sends trusted wakeup prompt (no private body) and advances cursor to 0.
  failPrompt = false;
  assert.equal((await service.tick()).woken, 1);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].sessionId, "local-1");
  assert(prompts[0].content.includes(`#${task.id}`));
  assert(!prompts[0].content.includes("PRIVATE TASK BODY"));
  assert.equal(store.resumeStatus(localSide.id).pendingEvents, 0);

  // 5. Subsequent tick is a clean no-op; paused side is never woken.
  assert.equal((await service.tick()).woken, 0);
  store.setResumeEnabled(localSide.id, false, "User paused", true);
  store.reply(task.id, peerSide.id, "Follow-up", "r-1");
  assert.equal((await service.tick()).woken, 0);
  assert.equal(prompts.length, 1);
});

test("SSH PI-Desktop auto-resume wakes on unmaterialized action-result, deduplicates across restarts, and drains on cowork_list", unix, async t => {
  const f = initRepo(t);
  const serviceRpc = await startDesktopSshService(f.repo);
  t.after(() => serviceRpc.close());
  const board = new HandoffStore(resolveChannel(f.repo).rootDir);
  t.after(() => board.close());

  const sessionId = "63b119a4-da38-4e76-b973-1c32a1f011a0";
  const workspace = { path: "remote-project:resume-diag", name: "repo", remote: { path: f.repo } };
  const bindingKey = sshSession.sessionKey(f.dataDir, f.repo, sessionId, true);
  const callSsh = async (tool: string, input: object = {}) => {
    const reply = await rpc(serviceRpc.socketPath, sshSession.requestTicket(bindingKey, f.repo, tool, input));
    assert.equal(reply.ok, true, reply.error);
    return reply.result;
  };

  const sshSide = (await callSsh("cowork_identity", { name: "执行侧" })).self;
  const agySide = resolveSideIdentity({ board, cwd: f.repo, sessionId: "agy:creator", defaultName: "Antigravity" });
  assert.equal(sshSide.supportsAutoResume, true);
  assert.equal(sshSide.capabilities.autoResume, true);

  // Create task, let SSH side read active list (drains initial created event), then block with an internalAction.
  const task = board.create({ to: sshSide.id, subject: "P0-1", body: "Fix proxy", items: ["Fix"], requiresIntegration: false }, agySide.id);
  await callSsh("cowork_list", { activeOnly: true });
  assert.equal(board.resumeStatus(sshSide.id).pendingEvents, 0, "cowork_list(activeOnly=true) drains observed resume cursor");

  const blocked = await callSsh("cowork_block", {
    id: task.id,
    waitMode: "action",
    reason: "Waiting on prerequisite",
    internalAction: { owner: agySide.id, action: "Prepare fixture", expectedResult: "Ready" },
  });
  const actionId = blocked.task.block.action.id;

  // Antigravity marks the prerequisite action ready -> unmaterialized action-result immediately updates pendingEvents & pendingToken!
  const actionRead = board.blockerAction(actionId, agySide.id);
  board.reportBlockerAction(actionId, agySide.id, actionRead.revision, "ready", "Fixture ready");
  const statusAfterReady = board.resumeStatus(sshSide.id);
  assert.equal(statusAfterReady.pendingEvents, 1);
  assert.match(String(statusAfterReady.pendingToken), /^[a-f0-9]{16}$/);

  let nowMs = 1_700_000_000_000;
  let isRunning = false;
  const prompts: { sessionId: string; content: string }[] = [];
  const makePi = () => ({
    desktop: {
      async invoke({ operation, args }: { operation: string; args: any[] }) {
        if (operation === "session/list") return { sessions: [{ id: sessionId, projectPath: workspace.path }] };
        if (operation === "agent/getStatus") return { status: { sessionId: args[0], isRunning, pendingToolConfirmations: 0 } };
        if (operation === "agent/prompt") {
          prompts.push(args[0]);
          return { ok: true, turnId: `t-${prompts.length}` };
        }
        throw new Error(`Unexpected operation: ${operation}`);
      },
    },
    workspace: { get: async () => workspace },
    session: { getActive: async () => ({ sessionId, projectPath: workspace.path }) },
    plugin: { getDataPath: async () => f.dataDir },
    fs: {
      readPreview: async () => ({
        kind: "text",
        size: 1024,
        content: serializeBoard({ ...readBoard(f.repo, ""), interactive: true, manageSides: true, manageBranches: true }),
      }),
    },
  });

  // 1. Busy SSH session is not interrupted, and background tick syncs remote SSH binding into local hint state.
  isRunning = true;
  assert.equal(sshSession.isSshSessionBound(f.dataDir, f.repo, sessionId), false);
  const wake1 = createAutoResumeService({
    pi: makePi(),
    boardLoader: () => ({}),
    readRemoteBoard,
    sessionKey: sshSession.sessionKey,
    syncSshBoardBindings: sshSession.syncSshBoardBindings,
    cooldownMs: 10_000,
    now: () => nowMs,
  });
  assert.equal((await wake1.tick()).sshWoken, 0);
  assert.equal(prompts.length, 0);
  assert.equal(sshSession.isSshSessionBound(f.dataDir, f.repo, sessionId), true);

  // 2. Idle SSH session is automatically woken ONCE for the ready action-result.
  isRunning = false;
  assert.equal((await wake1.tick()).sshWoken, 1);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].sessionId, sessionId);
  assert.match(prompts[0].content, /cowork_list\(activeOnly=true\)/);

  // 3. Same pendingToken does NOT re-wake, even after service restart (persisted state).
  nowMs += 60_000;
  const wake2 = createAutoResumeService({
    pi: makePi(),
    boardLoader: () => ({}),
    readRemoteBoard,
    sessionKey: sshSession.sessionKey,
    cooldownMs: 10_000,
    now: () => nowMs,
  });
  assert.equal((await wake2.tick()).sshWoken, 0);
  assert.equal(prompts.length, 1);

  // 4. SSH session calls cowork_list(activeOnly=true) -> drains pendingEvents back to 0.
  await callSsh("cowork_list", { activeOnly: true });
  assert.equal(board.resumeStatus(sshSide.id).pendingEvents, 0);
  assert.equal((await wake2.tick()).sshWoken, 0);

  // 5. A new reply arrives -> new pendingToken -> wakes SSH session again.
  board.reply(task.id, agySide.id, "New update", "r-ssh-2");
  nowMs += 30_000;
  assert.equal((await wake2.tick()).sshWoken, 1);
  assert.equal(prompts.length, 2);

  // 6. Pausing via cowork_auto over SSH suppresses wakeup.
  const paused = await callSsh("cowork_auto", { enabled: false });
  assert.equal(paused.autoResume.enabled, false);
  board.reply(task.id, agySide.id, "While paused", "r-ssh-3");
  nowMs += 30_000;
  assert.equal((await wake2.tick()).sshWoken, 0);
  assert.equal(prompts.length, 2);
});

test("auto-resume degrades gracefully without desktop.control permission and registers via main.cjs onLoad", async () => {
  const registeredServices: { id: string; start: Function; stop: Function }[] = [];
  const logs: string[] = [];
  const api = {
    commands: { register: async () => {} },
    services: { register: (svc: any) => registeredServices.push(svc) },
    desktop: {
      invoke: async () => {
        throw Object.assign(new Error("desktop.control not granted"), { code: "PERMISSION_DENIED" });
      },
    },
  };
  (globalThis as any).pi = api;
  try {
    await mainPlugin.onLoad();
    assert.equal(registeredServices.length, 1);
    assert.equal(registeredServices[0].id, "cowork-resume");
    const svc = createAutoResumeService({
      pi: api,
      boardLoader: () => ({}),
      readRemoteBoard,
      sessionKey: sshSession.sessionKey,
      log: (msg: string) => logs.push(msg),
    });
    const r1 = await svc.tick();
    const r2 = await svc.tick();
    assert.equal(r1.unavailable, true);
    assert.equal(r2.unavailable, true);
    assert.equal(logs.length, 1, "permission warning should log once without spamming");
  } finally {
    delete (globalThis as any).pi;
  }
});
