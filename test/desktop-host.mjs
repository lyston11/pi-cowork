// Run against the real, bundled PI-Desktop runner, not a mock ExtensionAPI:
// node test/desktop-host.mjs /absolute/path/to/runner.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { HandoffStore } from "../store.ts";
import { resolveChannel } from "../channel.ts";

if (!process.argv[2]) throw new Error("Pass the bundled PI-Desktop extensions/runner.ts module path");
const { TrustedExtensionRunner } = await import(pathToFileURL(resolve(process.argv[2])).href);
const root = mkdtempSync(join(tmpdir(), "pi-cowork-real-desktop-"));
const repo = join(root, "repo"), state = join(root, "state");
const previous = process.env.PI_COWORK_STATE_DIR;
process.env.PI_COWORK_STATE_DIR = state;
const oldDesktopData = process.env.PI_DESKTOP_DATA_DIR;
process.env.PI_DESKTOP_DATA_DIR = join(root, "desktop-data");
const runners = [];
const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe", encoding: "utf8" }).trim();
const entry = resolve(import.meta.dirname, "../desktop/runtime/desktop.ts");
function host(sessionId, remoteWorkspace = false) {
  const publications = [], notifications = [], queued = [];
  const runner = new TrustedExtensionRunner({
    specs: [{ id: entry, entry, label: "Pi CoWork", source: "plugin", root: resolve(import.meta.dirname, "../desktop") }],
    reservedToolNames: () => [],
    bridge: {
      sessionId, cwd: remoteWorkspace ? "/ssh/fixture" : repo, remoteWorkspace,
      getModel: () => undefined, setModel: async () => false,
      getThinkingLevel: () => "off", setThinkingLevel() {},
      isIdle: () => true, abort() {}, hasPendingMessages: () => false,
      getContextUsage: () => undefined, compact() {}, getSystemPrompt: () => "BASE",
      getActiveTools: () => [], getAllTools: () => [], setActiveTools() {},
      getSessionName: () => `Host ${sessionId}`, setSessionName() {},
      sendUserMessage: async (content, options) => { queued.push({ content, options }); },
      waitForIdle: async () => {}, newSession: async () => ({ cancelled: true }), fork: async () => ({ cancelled: true }),
      requestUi: async (_extension, request) => {
        notifications.push(request);
        return request.kind === "select" ? { kind: "select", value: undefined } : { kind: request.kind };
      },
      publishCommands: commands => publications.push(commands), publishDiagnostics() {},
    },
  });
  runners.push(runner);
  const execute = (name, input = {}) => {
    const tool = runner.getAgentTools().find(tool => tool.name === name);
    assert(tool, `Missing ${name}`);
    return tool.execute("host-smoke", input);
  };
  return { runner, publications, notifications, queued, execute };
}
try {
  execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" });
  writeFileSync(join(repo, "README.md"), "host smoke\n");
  git("add", ".");
  git("-c", "user.name=Pi Test", "-c", "user.email=pi@example.invalid", "commit", "-m", "fixture");
  git("config", "--local", "pi-cowork.enabled", "true");
  const a = host("host-a"), b = host("host-b");
  await a.runner.load(); await b.runner.load();
  assert(a.publications[0].some(command => command.name === "cowork"), "command was not published before session_start");
  assert(a.runner.getLoadReports()[0].toolNames.includes("cowork_list"));
  const self = (await a.execute("cowork_identity", { bind: true })).details.self;
  const peer = (await b.execute("cowork_identity", { bind: true })).details.self;
  assert.equal(self.sessionId, "desktop:host-a");
  assert.notEqual(self.id, peer.id);
  const task = (await a.execute("cowork_create", { to: peer.id, subject: "Host handoff", body: "Real runner", items: ["verified"], requiresIntegration: false })).details.task;
  assert.equal((await b.execute("cowork_read", { id: task.id })).details.task.body, "Real runner");
  assert.equal(b.queued.length, 0);
  await b.runner.runCommand("cowork", "resume");
  await b.runner.runCommand("cowork", "resume");
  assert.equal(b.queued.length, 1);
  assert.equal(a.queued.length, 0);
  assert(b.queued[0].content.includes(`#${task.id} created`));
  assert(!b.queued[0].content.includes("Real runner"));
  assert.deepEqual(b.queued[0].options, { deliverAs: "followUp" });
  const prompt = await a.runner.emitBeforeAgentStart("Inspect tasks", "BASE / previous extension");
  assert(prompt.startsWith("BASE / previous extension\n\n"));
  assert(prompt.includes("PI-Desktop 宿主约定"));
  await a.runner.runCommand("cowork", "status");
  await a.runner.runCommand("cowork", "");
  assert(a.notifications.some(request => request.kind === "select"));
  const namingRequest = "绑定本会话为 视频转译侧";
  await a.runner.runCommand("cowork", namingRequest);
  assert.deepEqual(a.queued, [{ content: namingRequest, options: { deliverAs: "followUp" } }]);
  await a.runner.runCommand("cowork", "name 视频转译侧");
  assert.equal((await a.execute("cowork_identity")).details.self.name, "视频转译侧");
  assert.equal((await a.execute("cowork_auto", { enabled: true })).details.autoResume.supported, true);
  assert.deepEqual(a.runner.getDiagnostics(), []);
  assert.deepEqual(b.runner.getDiagnostics(), []);
  await a.runner.dispose();
  const board = new HandoffStore(resolveChannel(repo).rootDir);
  try { assert(!board.sidePage({ scope: "current" }).sides.some(side => side.id === self.id)); }
  finally { board.close(); }
  const remote = host("remote", true);
  await remote.runner.load();
  assert.equal(remote.runner.getAgentTools().length, 20);
  const ssh = (await remote.execute("cowork_list")).details;
  assert.equal(ssh.prepared, true);
  const ticket = JSON.parse(ssh.command.match(/'([^']+)'$/)[1]);
  const operation = JSON.parse(Buffer.from(ticket.message, "base64url"));
  assert.equal(operation.cwd, "/ssh/fixture");
  assert.equal(operation.tool, "cowork_list");
  await remote.runner.runCommand("cowork", "resume");
  assert.match(remote.queued[0].content, /cowork_list/);
  await remote.runner.runCommand("cowork", namingRequest);
  assert.deepEqual(remote.queued[1], { content: namingRequest, options: { deliverAs: "followUp" } });
  assert.deepEqual(remote.runner.getDiagnostics(), []);
  git("config", "--local", "pi-cowork.enabled", "false");
  const disabled = host("disabled"); await disabled.runner.load();
  assert.equal(disabled.runner.getAgentTools().length, 0);
  assert.deepEqual(disabled.runner.getDiagnostics(), []);
  console.log(JSON.stringify({ ok: true, runner: process.argv[2], tools: a.runner.getAgentTools().length, sshTools: remote.runner.getAgentTools().length, checks: ["command publication", "load report", "real tool execution", "session isolation", "cross-session handoff", "prompt replacement", "native dialogs", "on-demand follow-up admission", "shutdown release", "SSH signed request", "repository opt-in", "zero diagnostics"] }, null, 2));
} finally {
  for (const runner of runners) await runner.dispose();
  if (previous === undefined) delete process.env.PI_COWORK_STATE_DIR; else process.env.PI_COWORK_STATE_DIR = previous;
  if (oldDesktopData === undefined) delete process.env.PI_DESKTOP_DATA_DIR; else process.env.PI_DESKTOP_DATA_DIR = oldDesktopData;
  rmSync(root, { recursive: true, force: true });
}
