import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import piCoworkDesktop, { DESKTOP_RESUME_LIMITATION } from "../desktop.ts";
import { buildDesktop, runtimeFiles } from "../desktop/build.mjs";
import { resolveChannel } from "../channel.ts";
import { HandoffStore } from "../store.ts";
import { createCoworkTools, resolveSideIdentity } from "../tools.ts";
import { COWORK_CORE_RULES, buildCoworkRuntimeRules } from "../instructions.ts";
import { WorkspaceLedger, workspaceOccupancy } from "../workspaces.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pi-cowork-desktop-test-"));
  const repo = join(root, "project"), state = join(root, "state");
  execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe", encoding: "utf8" }).trim();
  git("config", "--local", "pi-cowork.enabled", "true");
  writeFileSync(join(repo, "README.md"), "fixture\n");
  git("add", ".");
  git("-c", "user.name=Pi Test", "-c", "user.email=pi@example.invalid", "commit", "-m", "fixture");
  const previous = process.env.PI_COWORK_STATE_DIR;
  process.env.PI_COWORK_STATE_DIR = state;
  const hosts: ReturnType<typeof host>[] = [];
  function host(id: string, cwd = repo) {
    const hooks = new Map<string, Function>();
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    const notices: string[] = [], selections: { title: string; choices: string[] }[] = [];
    const answers: (string | undefined)[] = [];
    const queued: string[] = [];
    // Deliberately no mode, getEntries, sessionManager.getSessionName, or TUI.
    const ctx = { cwd, sessionManager: { getSessionId: () => id },
      sendUserMessage: async (text: string, options: { deliverAs: string }) => {
        assert.equal(options.deliverAs, "followUp"); queued.push(text);
      }, ui: {
      notify: (message: string) => notices.push(message),
      select: async (title: string, choices: string[]) => { selections.push({ title, choices }); return answers.shift(); },
    } };
    const ready = piCoworkDesktop({
      on: (name, fn) => hooks.set(name, fn), getSessionName: () => `Desktop ${id}`,
      registerTool: tool => { assert(!tools.has(tool.name)); tools.set(tool.name, tool); },
      registerCommand: (name, spec) => commands.set(name, spec),
      async exec(command, args) {
        try { return { code: 0, stdout: execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) }; }
        catch { return { code: 1, stdout: "" }; }
      },
    });
    const h = {
      ctx, hooks, tools, commands, notices, selections, answers, queued, ready,
      start: async () => { await ready; return hooks.get("session_start")?.({}, ctx); },
      execute: (name: string, input: unknown = {}, context = ctx) => tools.get(name).execute("call", input, undefined, undefined, context),
      command: (args = "") => commands.get("cowork").handler(args, ctx),
      shutdown: async () => { await ready; return hooks.get("session_shutdown")?.({}, ctx); },
    };
    hosts.push(h);
    return h;
  }
  return { root, repo, state, git, host, async cleanup() {
    for (const h of hosts) await h.shutdown();
    if (previous === undefined) delete process.env.PI_COWORK_STATE_DIR; else process.env.PI_COWORK_STATE_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  } };
}

const payload = (result: any) => JSON.parse(result.content[0].text);

test("Desktop gates on ctx.cwd, not process.cwd, and leaves disabled/non-Git projects untouched", async () => {
  const f = fixture();
  try {
    f.git("config", "--local", "--unset", "pi-cowork.enabled");
    for (const directory of [f.repo, f.root, "remote-project:not-a-local-workspace"]) {
      const h = f.host(directory, directory);
      await h.start();
      assert.equal(h.tools.size, 0);
      assert.equal(h.commands.size, 0);
      assert.equal(h.hooks.size, 0);
    }
    assert(!existsSync(f.state), "no registry or board for disabled projects");
    f.git("config", "--local", "pi-cowork.enabled", "true");
    const enabled = f.host("enabled");
    assert.equal(enabled.tools.size, 0, "factory waits for host exec");
    await enabled.ready;
    assert(enabled.commands.has("cowork"), "commands must exist before session_start publication");
    assert(!existsSync(f.state), "factory registration creates no channel or identity");
    await enabled.start();
    assert(enabled.tools.has("cowork_list"));
    assert(enabled.tools.has("cowork_takeover"));
    assert.deepEqual([...enabled.tools.keys()], createCoworkTools().map(spec => spec.name));
    const identity = payload(await enabled.execute("cowork_identity"));
    assert.equal(identity.self.worktree, f.repo);
    assert.equal(identity.self.sessionId, "desktop:enabled");
    assert.equal(identity.self.clientKind, "desktop");
    assert.equal(identity.self.name, "Desktop enabled");
    assert.notEqual(f.repo, process.cwd(), "sidecar cwd intentionally differs");
    assert.deepEqual([...enabled.hooks.keys()], ["session_start", "before_agent_start", "agent_settled", "session_shutdown"]);
  } finally { await f.cleanup(); }
});

test("Desktop returns prompt replacement without mutating input or needing CLI sections", async () => {
  const f = fixture();
  try {
    const h = f.host("prompt"); await h.start();
    const event = { systemPrompt: "BASE / previous extension", prompt: "user request" };
    const result = await h.hooks.get("before_agent_start")!(event, h.ctx);
    assert(result.systemPrompt.startsWith(`${event.systemPrompt}\n\n`));
    assert(result.systemPrompt.includes(COWORK_CORE_RULES));
    assert(result.systemPrompt.includes("PI-Desktop 宿主约定"));
    assert(!result.systemPrompt.includes("/reload"));
    assert(!result.systemPrompt.includes("notify_user"));
    assert.equal(event.systemPrompt, "BASE / previous extension");
    f.git("config", "--local", "pi-cowork.enabled", "false");
    assert.equal(await h.hooks.get("before_agent_start")!(event, h.ctx), undefined);
    await assert.rejects(h.execute("cowork_list"), /disabled/);
  } finally { await f.cleanup(); }
});

test("Desktop and CLI share tasks but session identities and participant access stay separate", async () => {
  const f = fixture();
  let peer: HandoffStore | undefined;
  try {
    const a = f.host("a"), b = f.host("b"); await a.start(); await b.start();
    const identity = payload(await a.execute("cowork_identity")).self;
    const other = payload(await b.execute("cowork_identity")).self;
    peer = new HandoffStore(resolveChannel(f.repo).rootDir);
    const cli = resolveSideIdentity({ board: peer, cwd: f.repo, sessionId: "a", sessionName: "CLI" });
    assert.notEqual(identity.id, cli.id, "Desktop IDs are namespaced");
    const task = peer.create({ to: identity.id, subject: "CLI handoff", body: "PRIVATE CLI BODY", items: ["verify"], requiresIntegration: false }, cli.id);
    const list = payload(await a.execute("cowork_list", { activeOnly: true }));
    assert.equal(list.tasks[0].id, task.id);
    assert(!JSON.stringify(list).includes("PRIVATE CLI BODY"));
    assert.equal(payload(await a.execute("cowork_read", { id: task.id })).task.body, "PRIVATE CLI BODY");
    await assert.rejects(b.execute("cowork_read", { id: task.id, actor: identity.id }), /not found or not visible/);
    const local = payload(await a.execute("cowork_create", { subject: "local", body: "Own work", items: ["checked"], requiresIntegration: false })).task;
    assert.equal(local.kind, "local");
    assert.equal(local.assignee.id, identity.id);
    await a.execute("cowork_check", { id: local.id, item: 1, checked: true });
    const commit = f.git("rev-parse", "HEAD");
    await a.execute("cowork_complete", { id: local.id, commit, summary: "Verified" });
    const closed = payload(await a.execute("cowork_close", { id: local.id, commit, note: "Self verified" })).task;
    assert.equal(closed.state, "closed");
    assert.equal(other.worktree, f.repo);
  } finally { peer?.close(); await f.cleanup(); }
});

test("idle Desktop owner retires its clean task worktree after peer closure without a model turn", async t => {
  const f = fixture();
  try {
    const remote = join(f.root, "origin.git"), path = join(f.root, "task-worktree");
    f.git("init", "--bare", "-b", "main", remote);
    f.git("remote", "add", "origin", remote); f.git("push", "origin", "main");
    t.mock.timers.enable({ apis: ["setInterval"] }); // Git and SQLite remain real.
    const owner = f.host("owner"), peer = f.host("reviewer");
    const ends = t.mock.method(WorkspaceLedger.prototype, "close");
    const waitEnd = (count: number) => t.waitFor(() => assert.equal(ends.mock.callCount(), count), { timeout: 15_000 });
    await owner.start(); await waitEnd(1);
    await peer.start(); await waitEnd(2);
    await owner.hooks.get("before_agent_start")!({ systemPrompt: "" }, owner.ctx);
    const side = payload(await owner.execute("cowork_identity")).self;
    const task = payload(await peer.execute("cowork_create", { to: side.id, subject: "Prepare note", body: "Record the review", items: ["written"], requiresIntegration: false })).task;
    f.git("worktree", "add", "-b", "task/note", path, "main");
    const workspace = payload(await owner.execute("cowork_workspace", { action: "register", path, tasks: [task.id] })).workspace;
    writeFileSync(join(path, "note.md"), "Reviewed\n"); f.git("-C", path, "add", "note.md");
    f.git("-C", path, "-c", "user.name=Pi Test", "-c", "user.email=pi@example.invalid", "commit", "-m", "review note");
    const commit = f.git("-C", path, "rev-parse", "HEAD");
    await owner.execute("cowork_check", { id: task.id, item: 1, checked: true });
    await owner.execute("cowork_complete", { id: task.id, commit, workspaceId: workspace.id, summary: "Note written" });
    const settled = ends.mock.callCount() + 1;
    owner.hooks.get("agent_settled")!({}, owner.ctx); await waitEnd(settled);

    const audits = t.mock.method(WorkspaceLedger.prototype, "reconcile");
    t.mock.timers.tick(60_000);
    assert.equal(audits.mock.callCount(), 0, "completed but unreviewed is not a candidate");
    await peer.execute("cowork_close", { id: task.id, commit, note: "Accepted note" });
    f.git("config", "--local", "pi-cowork.enabled", "false"); t.mock.timers.tick(60_000);
    await new Promise<void>(done => setImmediate(done)); // Drain the disabled tick before advancing the clock.
    assert.equal(audits.mock.callCount(), 0, "disabled repository stays untouched");
    f.git("config", "--local", "pi-cowork.enabled", "true");
    const occupied = workspaceOccupancy(path), retired = ends.mock.callCount() + 1;
    t.mock.timers.tick(60_000); t.mock.timers.tick(60_000);
    assert.equal(audits.mock.callCount(), 1, "only the owner schedules one audit");
    assert.deepEqual(audits.mock.calls[0].arguments, [f.repo, side.id]);
    await waitEnd(retired);
    if (occupied) {
      assert(existsSync(path), occupied); assert.equal(f.git("rev-parse", workspace.branch), commit);
      t.diagnostic(`Worktree retained: ${occupied}`);
    } else {
      assert(!existsSync(path)); assert.throws(() => f.git("rev-parse", "--verify", workspace.branch));
      assert.equal(f.git("rev-parse", `refs/pi-cowork/retired/${workspace.id}`), commit);
      const count = audits.mock.callCount(); t.mock.timers.tick(60_000);
      assert.equal(audits.mock.callCount(), count, "retired workspace no longer schedules audits");
    }
    assert.deepEqual(owner.queued, []); assert.deepEqual(owner.notices, []);
  } finally { await f.cleanup(); }
});

test("Desktop rejects another session/workspace and restores its own identity on reload", async () => {
  const f = fixture();
  try {
    const h = f.host("stable"); await h.start();
    const original = payload(await h.execute("cowork_identity", { name: "Frontend" })).self;
    const created = payload(await h.execute("cowork_create", { subject: "persist", body: "Preserved", items: ["done"], requiresIntegration: false })).task;
    await assert.rejects(h.execute("cowork_identity", {}, { ...h.ctx, sessionManager: { getSessionId: () => "intruder" } }), /binding changed/);
    await assert.rejects(h.execute("cowork_identity", {}, { ...h.ctx, cwd: f.root }), /binding changed/);
    await h.shutdown();
    const observer = new HandoffStore(resolveChannel(f.repo).rootDir);
    try { assert(!observer.sidePage({ scope: "current" }).sides.some(side => side.id === original.id)); }
    finally { observer.close(); }
    await assert.rejects(h.execute("cowork_list"), /binding changed/);
    const restored = f.host("stable"); await restored.start();
    const next = payload(await restored.execute("cowork_identity")).self;
    assert.equal(next.id, original.id);
    assert.equal(next.name, "Frontend");
    assert.equal(payload(await restored.execute("cowork_read", { id: created.id })).task.body, "Preserved");
  } finally { await f.cleanup(); }
});

test("Desktop inherits another client's stable side id while keeping Desktop identity and shutdown binding", async () => {
  const f = fixture();
  let peer: HandoffStore | undefined;
  try {
    peer = new HandoffStore(resolveChannel(f.repo).rootDir);
    const target = resolveSideIdentity({ board: peer, cwd: f.repo, sessionId: "agy:stopped-desktop-target",
      clientKind: "antigravity", defaultName: "Inherited side", pid: 2147483647 });
    const task = peer.create({ subject: "Inherited task", body: "Keep original access", items: ["Verify"], requiresIntegration: false }, target.id);
    const h = f.host("inheritor"); await h.start();
    const inherited = payload(await h.execute("cowork_takeover", {
      from: target.id, expectedSessionId: target.sessionId, reason: "User requested inheritance",
    })).self;
    assert.equal(inherited.id, target.id);
    assert.equal(inherited.name, target.name);
    const identity = payload(await h.execute("cowork_identity")).self;
    assert.equal(identity.id, target.id);
    assert.equal(identity.clientKind, "desktop");
    assert.equal(identity.supportsAutoResume, false);
    assert.equal(identity.capabilities.sshBridge, false);
    assert.equal(identity.capabilities.integration, true);
    assert.equal(payload(await h.execute("cowork_read", { id: task.id })).task.body, task.body);
    await h.execute("cowork_check", { id: task.id, item: 1, checked: true });
    assert.equal(payload(await h.execute("cowork_complete", { id: task.id, artifactRef: "report.md", summary: "Verified" })).task.state, "completed");
    await h.shutdown();
    assert.equal(peer.sessionSide(inherited.sessionId), undefined);
    assert.throws(() => peer!.sessionSide(target.sessionId), /replaced.*takeover/i);
    const restored = f.host("inheritor"); await restored.start();
    assert.equal(payload(await restored.execute("cowork_identity")).self.id, target.id);
    assert.equal(payload(await restored.execute("cowork_identity")).self.clientKind, "desktop");
  } finally { peer?.close(); await f.cleanup(); }
});

test("Desktop auto control reports no idle scheduler instead of silently enabling unsupported APIs", async () => {
  const f = fixture();
  try {
    const h = f.host("manual"); await h.start();
    for (const enabled of [undefined, false, true]) {
      const result = payload(await h.execute("cowork_auto", enabled === undefined ? {} : { enabled }));
      assert.equal(result.autoResume.enabled, false);
      assert.equal(result.autoResume.supported, false);
      if (enabled !== undefined) assert.equal(result.autoResume.participationEnabled, enabled);
      assert.equal(result.autoResume.reason, DESKTOP_RESUME_LIMITATION);
    }
    await h.command("auto on");
    assert(h.notices.at(-1)!.includes(DESKTOP_RESUME_LIMITATION));
  } finally { await f.cleanup(); }
});

test("Desktop resume retains rejected events, serializes admission and consumes an accepted batch once", async () => {
  const f = fixture();
  try {
    const sender = f.host("sender"), receiver = f.host("receiver");
    await sender.start(); await receiver.start();
    const side = payload(await receiver.execute("cowork_identity")).self;
    const task = payload(await sender.execute("cowork_create", { to: side.id, subject: "handoff", body: "PRIVATE BODY", items: ["check"], requiresIntegration: false })).task;
    await sender.command("resume");
    assert.deepEqual(sender.queued, []);
    const send = receiver.ctx.sendUserMessage;
    receiver.ctx.sendUserMessage = async () => { throw new Error("host queue rejected"); };
    await assert.rejects(receiver.command("resume"), /host queue rejected/);
    await receiver.command("auto off");
    await receiver.command("resume");
    assert.match(receiver.notices.at(-1)!, /暂停/);
    await receiver.command("auto on");
    const admitted = Promise.withResolvers<void>();
    receiver.ctx.sendUserMessage = async (...args) => { await admitted.promise; return send(...args); };
    const first = receiver.command("resume");
    try {
      await receiver.command("resume");
      assert.match(receiver.notices.at(-1)!, /其他续跑请求/);
    } finally { admitted.resolve(); await first; }
    await receiver.command("resume");
    assert.match(receiver.notices.at(-1)!, /暂无/);
    assert.equal(receiver.queued.length, 1);
    assert(receiver.queued[0].includes(`#${task.id} created`));
    assert(!receiver.queued[0].includes("PRIVATE BODY"));
  } finally { await f.cleanup(); }
});

test("Desktop slash command uses native paginated dialogs and preserves participant visibility", async () => {
  const f = fixture();
  try {
    const h = f.host("dialogs"), other = f.host("private"); await h.start(); await other.start();
    for (let i = 1; i <= 51; i++) {
      await h.execute("cowork_create", { subject: `Task ${i}`, body: `Body ${i}`, items: ["Acceptance"], refs: ["README.md"], requiresIntegration: false });
    }
    const hidden = payload(await other.execute("cowork_create", { subject: "HIDDEN", body: "PRIVATE", items: ["done"], requiresIntegration: false })).task;
    h.answers.push("下一页", "#1 [open] Task 1", "返回", "关闭");
    await h.command();
    assert(h.selections[0].choices.includes("下一页"));
    assert(h.selections[1].choices.includes("#1 [open] Task 1"));
    assert(h.selections[2].choices.includes("Body 1"));
    assert(h.selections[2].choices.includes("资料：README.md"));
    assert(!JSON.stringify(h.selections).includes("HIDDEN"));
    await assert.rejects(h.command(`read ${hidden.id}`), /not found or not visible/);
    await h.command("name Native Frontend");
    assert.equal(payload(await h.execute("cowork_identity")).self.name, "Native Frontend");
    await h.command("status");
    assert(h.notices.at(-1)!.includes('"automaticResumeSupported": false'));
    await h.command("init");
    assert(readFileSync(join(f.repo, "AGENTS.md"), "utf8").includes("PI-COWORK:START"));
    const request = "绑定本会话为 视频转译侧";
    await h.command(request);
    assert.deepEqual(h.queued, [request]);
    assert.deepEqual(other.queued, []);
    assert.equal(payload(await h.execute("cowork_identity")).self.name, "Native Frontend");
  } finally { await f.cleanup(); }
});

test("SSH slash command forwards natural language, injects SSH rules, and exposes block/action/reconcile/takeover tools", async () => {
  const queued: string[] = [];
  const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
  const hooks = new Map<string, Function>();
  const tools = new Set<string>();
  await piCoworkDesktop({
    on: (name, fn) => hooks.set(name, fn),
    registerTool: (spec) => tools.add(spec.name),
    getSessionName: () => undefined,
    registerCommand: (name, spec) => commands.set(name, spec.handler),
    async exec() { throw Object.assign(new Error("SSH extension exec is unavailable"), { errorCode: "CAPABILITY_UNAVAILABLE" }); },
  });
  const ctx = {
    cwd: "/ssh/project", sessionManager: { getSessionId: () => "ssh-chat" },
    ui: { notify() {}, async select() { return undefined; } },
    async sendUserMessage(text: string, options: { deliverAs: string }) {
      assert.deepEqual(options, { deliverAs: "followUp" });
      queued.push(text);
    },
  };
  hooks.get("session_start")?.({}, ctx);
  const promptResult = hooks.get("before_agent_start")?.({ systemPrompt: "BASE" }, ctx);
  assert.match(promptResult.systemPrompt, /PI-Desktop \(SSH\) 宿主约定/);
  assert.doesNotMatch(promptResult.systemPrompt, /\/reload|notify_user/);
  for (const name of ["cowork_block", "cowork_unblock", "cowork_action", "cowork_reconcile", "cowork_takeover", "cowork_memory"]) {
    assert(tools.has(name), `SSH should register ${name}`);
  }
  assert.equal(tools.has("cowork_integrate"), false);
  assert.equal(tools.has("cowork_workspace"), false);

  const command = commands.get("cowork")!;
  const request = "绑定本会话为 视频转译侧";
  await command(request, ctx);
  assert.deepEqual(queued, [request]);
  await command("name 视频转译侧", ctx);
  assert.match(queued[1], /cowork_identity.*\{"name":"视频转译侧"\}/);
});

test("Desktop build includes the agent runtime and a standalone docked board reader", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-cowork-desktop-build-"));
  try {
    const runtime = join(root, "runtime");
    const result = buildDesktop(runtime);
    assert.equal(result.version, "5.4.13");
    assert.deepEqual(readdirSync(runtime).sort(), [...new Set(runtimeFiles.map(file => file.split("/")[0])), "board.cjs", "package.json"].sort());
    assert.deepEqual(readdirSync(join(runtime,"schema")).sort(),["budget.sql","memory.sql"]);
    for (const file of runtimeFiles) {
      const source = readFileSync(join(runtime, file), "utf8");
      assert(!source.includes("@earendil-works/pi-tui"), file);
      for (const match of source.matchAll(/from\s+["']\.\/([^"']+)["']/g)) assert(existsSync(join(runtime, match[1])), `${file} imports missing ${match[1]}`);
    }
    const manifest = JSON.parse(readFileSync(new URL("../desktop/manifest.json", import.meta.url), "utf8"));
    assert.deepEqual(manifest.permissions, ["agent.extension", "ui.view", "fs.read"]);
    assert.deepEqual(manifest.fs.read, { root: "workspace", scope: [".pi-cowork-board.json"] });
    assert.equal(manifest.contributes.views[0].entry, "renderer/index.html");
    assert.deepEqual(manifest.contributes.agentExtensions, ["runtime/desktop.ts"]);
    const require = createRequire(import.meta.url);
    assert.equal(typeof require(join(runtime, "board.cjs")).readBoard, "function");
    assert.equal(typeof require("../desktop/main.cjs").onPanelInvoke, "function");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
