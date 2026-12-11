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
    assert(!existsSync(f.state), "opening a new Desktop session must not create channel or register a side");
    const unbound = payload(await enabled.execute("cowork_identity"));
    assert.equal(unbound.bound, false);
    assert.equal(unbound.self, null);
    assert(!existsSync(f.state), "read-only cowork_identity must not register a side");
    await assert.rejects(enabled.execute("cowork_list"), /尚未绑定\/注册/);
    const identity = payload(await enabled.execute("cowork_identity", { bind: true }));
    assert.equal(identity.bound, true);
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
    // Unbound ordinary session gets only the lightweight unbound notice and creates zero SQLite state.
    const unboundPrompt = await h.hooks.get("before_agent_start")!(event, h.ctx);
    assert(unboundPrompt.systemPrompt.startsWith(`${event.systemPrompt}\n\n`));
    assert.match(unboundPrompt.systemPrompt, /\[Pi CoWork · 普通会话（未绑定协作侧）\]/);
    assert(!unboundPrompt.systemPrompt.includes(COWORK_CORE_RULES));
    assert(!existsSync(f.state), "before_agent_start on an unbound session must not create channel or side");

    // After explicit bind (including via Desktop board panel), before_agent_start immediately injects full Desktop rules.
    const { bindLocalSession } = await import("../desktop-board.ts");
    const bound = bindLocalSession(f.repo, "prompt", "执行侧");
    assert.equal(bound.ok, true);
    const result = await h.hooks.get("before_agent_start")!(event, h.ctx);
    assert(result.systemPrompt.startsWith(`${event.systemPrompt}\n\n`));
    assert(result.systemPrompt.includes(COWORK_CORE_RULES));
    assert(result.systemPrompt.includes("PI-Desktop 宿主约定"));
    assert(!result.systemPrompt.includes("/reload"));
    assert(!result.systemPrompt.includes("notify_user"));
    assert.equal(event.systemPrompt, "BASE / previous extension");
    assert.equal(payload(await h.execute("cowork_identity")).self.name, "执行侧");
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
    const identity = payload(await a.execute("cowork_identity", { bind: true })).self;
    const other = payload(await b.execute("cowork_identity", { bind: true })).self;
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
    await owner.start();
    await peer.start();
    // Explicit binding activates audit timers and integration without auto-registering on session_start.
    const side = payload(await owner.execute("cowork_identity", { bind: true })).self;
    await peer.execute("cowork_identity", { bind: true });
    await owner.hooks.get("before_agent_start")!({ systemPrompt: "" }, owner.ctx);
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
    assert.equal(identity.supportsAutoResume, true);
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

test("Desktop auto control toggles real background auto-resume and participation state", async () => {
  const f = fixture();
  try {
    const h = f.host("manual"); await h.start();
    await assert.rejects(h.execute("cowork_auto", {}), /尚未绑定\/注册/);
    await h.command("bind");
    const initial = payload(await h.execute("cowork_auto", {}));
    assert.equal(initial.autoResume.supported, true);
    assert.equal(initial.autoResume.enabled, true);
    const paused = payload(await h.execute("cowork_auto", { enabled: false }));
    assert.equal(paused.autoResume.supported, true);
    assert.equal(paused.autoResume.enabled, false);
    assert.equal(paused.autoResume.participationEnabled, false);
    const resumed = payload(await h.execute("cowork_auto", { enabled: true }));
    assert.equal(resumed.autoResume.supported, true);
    assert.equal(resumed.autoResume.enabled, true);
    assert.equal(resumed.autoResume.participationEnabled, true);
    await h.command("auto on");
    assert.equal(JSON.parse(h.notices.at(-1)!).autoResume.supported, true);
    assert(DESKTOP_RESUME_LIMITATION.includes("cowork-resume"));
  } finally { await f.cleanup(); }
});

test("Desktop resume retains rejected events, serializes admission and consumes an accepted batch once", async () => {
  const f = fixture();
  try {
    const sender = f.host("sender"), receiver = f.host("receiver");
    await sender.start(); await receiver.start();
    await sender.execute("cowork_identity", { bind: true });
    const side = payload(await receiver.execute("cowork_identity", { bind: true })).self;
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
    await h.command("bind");
    await other.command("bind");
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
    assert(h.notices.at(-1)!.includes('"automaticResumeSupported": true'));
    await h.command("init");
    assert(readFileSync(join(f.repo, "AGENTS.md"), "utf8").includes("PI-COWORK:START"));
    const request = "绑定本会话为 视频转译侧";
    await h.command(request);
    assert.deepEqual(h.queued, [request]);
    assert.deepEqual(other.queued, []);
    assert.equal(payload(await h.execute("cowork_identity")).self.name, "Native Frontend");
  } finally { await f.cleanup(); }
});

test("SSH slash command forwards natural language, injects SSH rules, exposes full SSH tools, and pre-flight validates Bash tickets", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-cowork-ssh-desktop-"));
  const oldDataDir = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = dataDir;
  try {
    const queued: string[] = [];
    const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
    const hooks = new Map<string, Function>();
    const tools = new Map<string, any>();
    await piCoworkDesktop({
      on: (name, fn) => hooks.set(name, fn),
      registerTool: (spec) => tools.set(spec.name, spec),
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
    // Unbound SSH session gets lightweight unbound notice (does NOT inject full SSH rules).
    const unboundPrompt = hooks.get("before_agent_start")?.({ systemPrompt: "BASE" }, ctx);
    assert.match(unboundPrompt.systemPrompt, /\[Pi CoWork · 普通会话（未绑定协作侧）\]/);
    assert.doesNotMatch(unboundPrompt.systemPrompt, /PI-Desktop \(SSH\) 宿主约定/);

    // Explicit bind via cowork_identity({ bind: true }) records local SSH binding and switches next turn to full SSH rules.
    await tools.get("cowork_identity").execute("c0", { bind: true }, undefined, undefined, ctx);
    const promptResult = hooks.get("before_agent_start")?.({ systemPrompt: "BASE" }, ctx);
    assert.match(promptResult.systemPrompt, /PI-Desktop \(SSH\) 宿主约定/);
    assert.doesNotMatch(promptResult.systemPrompt, /\/reload|notify_user/);
    for (const name of ["cowork_block", "cowork_unblock", "cowork_action", "cowork_workspace", "cowork_reconcile", "cowork_auto", "cowork_integration_policy", "cowork_integrate", "cowork_takeover", "cowork_memory"]) {
      assert(tools.has(name), `SSH should register ${name}`);
    }
    assert.equal(tools.has("cowork_remove_side"), false);

    // SSH tool returns unescaped verbatim command text while preserving structured details.
    const preparedResult = await tools.get("cowork_read").execute("c1", { id: 1072 }, undefined, undefined, ctx);
    assert.equal(preparedResult.details.prepared, true);
    const validCommand: string = preparedResult.details.command;
    assert(preparedResult.content[0].text.includes(validCommand), "text output should include raw unescaped command");
    assert(!preparedResult.content[0].text.includes('\\"'), "text output should not double-escape command quotes");

    const toolCall = hooks.get("tool_call")!;
    assert(toolCall, "SSH mode should register tool_call pre-flight guard");

    // 1. Valid verbatim command passes locally.
    assert.equal(toolCall({ toolName: "Bash", input: { command: validCommand } }), undefined);

    // 2. Unrelated Bash commands mentioning pi-cowork-ssh pass untouched.
    assert.equal(toolCall({ toolName: "Bash", input: { command: "ls -la ~/.local/bin/pi-cowork-ssh" } }), undefined);
    assert.equal(toolCall({ toolName: "Bash", input: { command: 'install -Dm755 desktop-ssh-call.cjs "$HOME/.local/bin/pi-cowork-ssh"' } }), undefined);
    assert.equal(toolCall({ toolName: "Bash", input: { command: '"$HOME/.local/bin/pi-cowork-ssh" - <<\'EOF\'\n{}\nEOF' } }), undefined);

    // 3. Single-character base64url transcription typo (e.g. cowork_read -> cowork_bead) is blocked locally with exact recovery command.
    const mistyped = validCommand.replace("X3JlYWQ", "X2JlYWQ");
    assert.notEqual(mistyped, validCommand);
    const typoBlock = toolCall({ toolName: "Bash", input: { command: mistyped } });
    assert.equal(typoBlock?.block, true);
    assert.match(typoBlock.reason, /Invalid ticket signature/);
    assert.match(typoBlock.reason, /字符不一致/);
    assert(typoBlock.reason.includes(validCommand), "block reason must return exact original command");

    // 4. Corrupted signature (with intact message nonce) still recovers exact original command.
    const ticketObj = JSON.parse(validCommand.match(/'([^']+)'$/)![1]);
    const flippedSig = (ticketObj.signature[0] === "A" ? "B" : "A") + ticketObj.signature.slice(1);
    const badSigCmd = validCommand.replace(ticketObj.signature, flippedSig);
    const sigBlock = toolCall({ toolName: "Bash", input: { command: badSigCmd } });
    assert.equal(sigBlock?.block, true);
    assert(sigBlock.reason.includes(validCommand));

    // 5. Truncated ticket command (missing closing quote) is blocked locally with exact original command.
    const truncated = validCommand.slice(0, -12);
    const truncBlock = toolCall({ toolName: "Bash", input: { command: truncated } });
    assert.equal(truncBlock?.block, true);
    assert.match(truncBlock.reason, /Truncated/);
    assert(truncBlock.reason.includes(validCommand));

    // 6. Independently signed valid ticket (e.g., from UI panel main.cjs) passes local Ed25519 check.
    const require = createRequire(import.meta.url);
    const ssh = require("../desktop-ssh-session.cjs");
    const panelKey = ssh.sessionKey(join(dataDir, "plugins", "data", "pi.cowork"), "/ssh/project", "ssh-chat", false);
    const panelCmd = ssh.remoteCommand(ssh.requestTicket(panelKey, "/ssh/project", "cowork_identity", {}));
    assert.equal(toolCall({ toolName: "Bash", input: { command: panelCmd } }), undefined);

    // 7. Expired ticket is blocked locally before SSH with guidance to re-mint.
    const expiredBytes = Buffer.from(JSON.stringify({ v: 1, cwd: "/ssh/project", exp: Date.now() - 1000, nonce: "a".repeat(32), tool: "cowork_read", input: { id: 1072 } }));
    const crypto = require("node:crypto");
    const expiredTicket = { v: 1, key: panelKey.key, message: expiredBytes.toString("base64url"), signature: crypto.sign(null, expiredBytes, panelKey.privateKey).toString("base64url") };
    const expBlock = toolCall({ toolName: "Bash", input: { command: ssh.remoteCommand(expiredTicket) } });
    assert.equal(expBlock?.block, true);
    assert.match(expBlock.reason, /已过期/);
    assert.match(expBlock.reason, /cowork_read/);

    const command = commands.get("cowork")!;
    const request = "绑定本会话为 视频转译侧";
    await command(request, ctx);
    assert.deepEqual(queued, [request]);
    await command("name 视频转译侧", ctx);
    assert.match(queued[1], /cowork_identity.*\{"bind":true,"name":"视频转译侧"\}/);
    await command("auto off", ctx);
    assert.match(queued[2], /cowork_auto.*\{"enabled":false\}/);
    await command("bind", ctx);
    assert.match(queued[3], /cowork_identity.*\{"bind":true\}/);
  } finally {
    if (oldDataDir === undefined) delete process.env.PI_DESKTOP_DATA_DIR;
    else process.env.PI_DESKTOP_DATA_DIR = oldDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Desktop build includes the agent runtime and a standalone docked board reader", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-cowork-desktop-build-"));
  try {
    const runtime = join(root, "runtime");
    const result = buildDesktop(runtime);
    assert.equal(result.version, "5.5.0");
    assert.deepEqual(readdirSync(runtime).sort(), [...new Set(runtimeFiles.map(file => file.split("/")[0])), "board.cjs", "package.json"].sort());
    assert.deepEqual(readdirSync(join(runtime,"schema")).sort(),["budget.sql","memory.sql"]);
    for (const file of runtimeFiles) {
      const source = readFileSync(join(runtime, file), "utf8");
      assert(!source.includes("@earendil-works/pi-tui"), file);
      for (const match of source.matchAll(/from\s+["']\.\/([^"']+)["']/g)) assert(existsSync(join(runtime, match[1])), `${file} imports missing ${match[1]}`);
    }
    const manifest = JSON.parse(readFileSync(new URL("../desktop/manifest.json", import.meta.url), "utf8"));
    assert.deepEqual(manifest.permissions, ["agent.extension", "ui.view", "fs.read", "background.service", "desktop.control"]);
    assert.deepEqual(manifest.fs.read, { root: "workspace", scope: [".pi-cowork-board.json"] });
    assert.equal(manifest.contributes.services[0].id, "cowork-resume");
    assert.equal(manifest.contributes.views[0].entry, "renderer/index.html");
    assert.deepEqual(manifest.contributes.agentExtensions, ["runtime/desktop.ts"]);
    const require = createRequire(import.meta.url);
    assert.equal(typeof require(join(runtime, "board.cjs")).readBoard, "function");
    assert.equal(typeof require("../desktop/main.cjs").onPanelInvoke, "function");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
