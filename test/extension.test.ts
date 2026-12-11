import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import piCowork, { resolveChannel } from "../index.ts";
import { taskLines } from "../ui.ts";
import { HandoffStore } from "../store.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { COWORK_RULES, COWORK_RUNTIME_RULES } from "../instructions.ts";

function initRepo(root: string) {
  execFileSync("git", ["init", "-b", "main"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["config", "--local", "pi-cowork.enabled", "true"], { cwd: root, stdio: "ignore" });
  writeFileSync(join(root, "README.md"), "fixture\n");
  execFileSync("git", ["add", "README.md"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["-c", "user.name=Pi Test", "-c", "user.email=pi@example.invalid", "commit", "-m", "fixture"], { cwd: root, stdio: "ignore" });
}

test("projects stay inactive without an explicit local opt-in and create no channel or runtime registrations", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-project-disabled-"));
  const state = mkdtempSync(join(tmpdir(), "pi-project-state-"));
  const previousCwd = process.cwd(), previousState = process.env.PI_COWORK_STATE_DIR;
  const registered: string[] = [];
  const pi = { registerTool: () => registered.push("tool"), registerCommand: () => registered.push("command"), on: () => registered.push("event") };
  try {
    process.chdir(root); process.env.PI_COWORK_STATE_DIR = state;
    piCowork(pi as any); // Non-Git directories such as projects/ are never enabled.
    initRepo(root);
    for (const value of [undefined, "false", "invalid"]) {
      execFileSync("git", value === undefined ? ["config", "--local", "--unset", "pi-cowork.enabled"] : ["config", "--local", "pi-cowork.enabled", value], { cwd: root });
      piCowork(pi as any);
    }
    assert.deepEqual(registered, []);
    assert.deepEqual(readdirSync(state), [], "disabled projects must not even resolve a channel");
  } finally {
    process.chdir(previousCwd);
    if (previousState === undefined) delete process.env.PI_COWORK_STATE_DIR; else process.env.PI_COWORK_STATE_DIR = previousState;
    rmSync(root, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true });
  }
});

test("repository opt-in covers linked worktrees and subdirectories but does not enable independent clones", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-project-enabled-")), linked = `${root}-linked`, clone = `${root}-clone`, state = `${root}-state`;
  const previousCwd = process.cwd(), previousState = process.env.PI_COWORK_STATE_DIR;
  try {
    initRepo(root);
    const subdir = join(root, "src"); mkdirSync(subdir);
    execFileSync("git", ["worktree", "add", "-b", "task/linked", linked], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["clone", root, clone], { stdio: "ignore" });
    process.env.PI_COWORK_STATE_DIR = state;
    for (const directory of [root, subdir, linked, clone]) {
      process.chdir(directory);
      const tools: string[] = [], commands: string[] = [], hooks: string[] = [];
      piCowork({ registerTool: (tool: any) => tools.push(tool.name), registerCommand: (name: string) => commands.push(name), on: (name: string) => hooks.push(name) } as any);
      assert.equal(tools.includes("cowork_create"), directory !== clone);
      assert.equal(commands.includes("cowork"), directory !== clone);
      assert.equal(hooks.includes("before_agent_start"), directory !== clone);
    }
  } finally {
    process.chdir(previousCwd);
    if (previousState === undefined) delete process.env.PI_COWORK_STATE_DIR; else process.env.PI_COWORK_STATE_DIR = previousState;
    for (const directory of [linked, clone, root, state]) rmSync(directory, { recursive: true, force: true });
  }
});

test("tool boundary binds identity to session, never accepts an actor from arguments, and checks real commits", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-task-extension-"));
  const state = mkdtempSync(join(tmpdir(), "pi-task-state-"));
  const previousCwd = process.cwd(), previousState = process.env.PI_COWORK_STATE_DIR;
  const handlers = new Map<string, Function>();
  try {
    initRepo(root); process.chdir(root); process.env.PI_COWORK_STATE_DIR = state;
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    piCowork({ registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand: (name: string, command: any) => commands.set(name, command), on: (name: string, handler: Function) => handlers.set(name, handler) } as any);
    assert.equal(handlers.has("tool_call"), false);
    assert.equal(commands.has('cowork'), true);
    assert.equal(tools.has('cowork_branch'), true);
    assert.equal(tools.has('cowork_cleanup'), true);
    assert.equal(tools.has('cowork_wait_result'), true);
    assert.match(commands.get('cowork').description, /branches/);
    assert.equal(commands.has('handoff'), false);
    assert.match(tools.get('cowork_create').description, /Items must reflect the original requirements/);
    assert.match(tools.get('cowork_block').description, /unmet original requirement/);
    const blockSchema = JSON.stringify(tools.get('cowork_block').parameters);
    assert.doesNotMatch(blockSchema, /\"authorization\"|\"authority\"/);
    assert.match(tools.get('cowork_block').description, /Approvals and implementation decisions belong to Agents/);
    assert.match(tools.get('cowork_complete').description, /Reuse verified evidence/);
    assert.ok(tools.get('cowork_integrate').description.includes('reuse existing project merge/push authorization'));
    assert.match(tools.get('cowork_close').description, /as soon as those requirements are met/);
    assert.match(tools.get('cowork_reopen').description, /minimum correction/);
    assert.match(tools.get('cowork_cancel').description, /Either task participant/);
    assert.equal(tools.get('cowork_cancel').description.includes('Creator/owner only'), false);
    assert.equal([...tools.keys()].some(name => name.startsWith('handoff_')), false);
    assert.doesNotMatch([...tools.values()].map(tool => tool.label).join('\n'), /handoff/i);
    const notifications: string[] = [];
    const context = (session: string) => ({ sessionManager: { getSessionId: () => session, getSessionName: () => `side ${session}` }, ui: { notify: (message: string) => notifications.push(message) } });
    const execute = (session: string, tool: string, args: unknown) => tools.get(tool).execute("call", args, undefined, undefined, context(session));
    const a = (await execute("one", "cowork_identity", { name: "project lead" })).details.self;
    const b = (await execute("two", "cowork_identity", { name: "data" })).details.self;
    await execute("three", "cowork_identity", { name: "frontend" });
    await assert.rejects(execute("one", "cowork_create", { to: "missing-side", subject: "secret", body: "PRIVATE-TEXT", items: ["done"], requiresIntegration: false }), /use an id from cowork_sides/);
    const created = await execute("one", "cowork_create", { to: b.id, subject: "secret", body: "PRIVATE-TEXT", items: ["done"], priority: "high", requiresIntegration: false });
    const id = created.details.task.id;
    const resultPath = join(root, 'final.json');
    await assert.rejects(execute('one', 'cowork_wait_result', { id, path: resultPath, timeoutSeconds: 60 }), /Only the assignee/);
    const watch = (await execute('two', 'cowork_wait_result', { id, path: resultPath, timeoutSeconds: 60 })).details.backgroundResult;
    assert.equal(watch.state, 'waiting');
    assert.deepEqual(JSON.parse((await execute('two', 'cowork_list', { activeOnly: true })).content[0].text).tasks[0].backgroundResult, watch);
    assert.equal((await execute('one', 'cowork_read', { id })).details.task.backgroundResult, undefined);
    const compactCreated = JSON.parse(created.content[0].text).task;
    assert.equal(compactCreated.priority, 'high');
    assert.equal(compactCreated.body, undefined);
    assert.equal(compactCreated.events, undefined);
    assert.deepEqual(compactCreated.progress, { checked: 0, total: 1 });
    assert.equal(created.details.task.body, 'PRIVATE-TEXT', 'UI details remain complete');
    const prioritized = await execute('two', 'cowork_priority', { id, priority: 'urgent' });
    assert.equal(prioritized.details.task.priority, 'urgent');
    const listed = JSON.parse((await execute('one', 'cowork_list', { activeOnly: true })).content[0].text);
    assert.equal(listed.tasks[0].priority, 'urgent');
    assert.equal(listed.tasks[0].items, undefined);
    assert.equal(listed.tasks[0].refs, undefined);
    const same = JSON.parse((await execute('one', 'cowork_list', { activeOnly: true })).content[0].text);
    assert.deepEqual(same, listed, 'unchanged tasks produce identical model output');
    const sides = JSON.parse((await execute('one', 'cowork_sides', { query: 'data', limit: 1 })).content[0].text);
    assert.deepEqual(sides.sides.map((side: any) => side.id), [b.id]);
    assert.equal(sides.scope, 'current');
    assert.equal(sides.currentTotal, 1);
    assert.equal(sides.historyTotal, 0);
    assert.equal(sides.nextAfter, null);
    const allSides = JSON.parse((await execute('one', 'cowork_sides', { scope: 'all', limit: 100 })).content[0].text);
    assert.equal(allSides.currentTotal, 3);
    assert.equal(allSides.historyTotal, 0);
    assert.equal(allSides.total, 3);
    await assert.rejects(execute("one", "cowork_block", { id, reason: "missing external evidence", waitingFor: "reviewer", external: true }), /Only the assignee/);
    await assert.rejects(execute("two", "cowork_block", { id, reason: "peer check", waitingFor: "reviewer" }), /dependency task IDs or assign an internalAction/);
    await execute("two", "cowork_block", { id, reason: "missing external evidence", waitingFor: "reviewer", external: true, userRequest: null, userAction: null, internalAction: null });
    const fullRead = await execute('one', 'cowork_read', { id });
    assert.equal(fullRead.details.task.block.waitingFor, 'reviewer');
    assert.equal(fullRead.details.task.block.userRequest, undefined);
    assert.equal(fullRead.details.task.block.userAction, undefined);
    const fullTask = JSON.parse(fullRead.content[0].text).task;
    assert.equal(fullTask.body, 'PRIVATE-TEXT');
    assert.equal(fullTask.items[0].text, 'done');
    assert.equal(fullTask.events.at(-1).kind, 'block');
    assert.equal(JSON.parse(fullRead.content[0].text).revision, JSON.parse((await execute('one', 'cowork_list', {})).content[0].text).tasks[0].revision);
    const blocked = JSON.parse((await execute('one', 'cowork_list', {})).content[0].text).tasks[0];
    assert.notEqual(blocked.revision, compactCreated.revision);
    assert.equal(blocked.block.waitingFor, 'reviewer');
    assert.equal(blocked.block.reason, 'missing external evidence');
    const reply = await execute('one', 'cowork_reply', { id, message: 'INPUT_ONLY_IN_FULL_READ', idempotencyKey: 'input-1' });
    const replySummary = JSON.parse(reply.content[0].text).task;
    assert.equal(replySummary.lastReply.actor, a.id);
    assert.doesNotMatch(reply.content[0].text, /INPUT_ONLY_IN_FULL_READ/);
    assert.equal(replySummary.block.needsReview, true);
    assert.notEqual(replySummary.revision, blocked.revision);
    const replyRead = JSON.parse((await execute('two', 'cowork_read', { id })).content[0].text);
    assert.equal(replyRead.revision, replySummary.revision);
    assert.equal(replyRead.task.events.at(-1).data.message, 'INPUT_ONLY_IN_FULL_READ');
    await assert.rejects(execute('three', 'cowork_reply', { id, message: 'private', idempotencyKey: 'intrusion' }), /not found or not visible/);
    await assert.rejects(execute("three", "cowork_unblock", { id, note: "override" }), /not found or not visible/);
    await execute("two", "cowork_unblock", { id, note: "approval verified" });
    const userTest = await execute("one", "cowork_create", { to: b.id, subject: "manual verification", body: "Test a real UI path", items: ["report result"], requiresIntegration: false });
    const userTestId = userTest.details.task.id;
    await assert.rejects(execute("two", "cowork_block", { id: userTestId, reason: "Must verify with user data", waitingFor: "user" }), /userRequest is required/);
    const action = { kind: 'manual', limitation: 'The user has the only physical device; no Agent can operate it remotely' };
    await assert.rejects(execute("two", "cowork_block", { id: userTestId, reason: "Read-only verification already authorized", waitingFor: "user", userRequest: "Approve continuing the task" }), /userAction is required/);
    await assert.rejects(execute("two", "cowork_block", { id: userTestId, reason: "Read-only verification already authorized", waitingFor: "user", userRequest: "Approve continuing the task", userAction: { kind: 'authorization', limitation: 'Needs approval' } }), /Approvals belong to Agents/);
    await assert.rejects(execute('two', 'cowork_block', { id: userTestId, reason: 'Peer fix pending', waitingFor: 'side 3', userRequest: '无用户操作；等待3侧沿#16/#189交修后证据。', userAction: { kind: 'input', limitation: '本阻塞为3侧工程依赖，无需用户输入。' } }), /No user action/);
    assert.equal(notifications.length, 0, 'invalid requests never enter either notification channel');
    assert.equal((await execute('two', 'cowork_read', { id: userTestId })).details.task.block, null);
    const blockedRequest = await execute("two", "cowork_block", { id: userTestId, reason: "Must verify with user data", waitingFor: "user", userRequest: "Open the real project, test import and report the exact error", userAction: action });
    assert.equal(notifications.length, 1);
    assert.match(notifications[0], /manual verification/);
    assert.match(notifications[0], /report the exact error/);
    assert.deepEqual(blockedRequest.details.userNotification, {
      required: true,
      tool: "notify_user",
      title: "CoWork 需要你配合",
      message: `#${userTestId} manual verification：Open the real project, test import and report the exact error`,
      priority: "high",
    });
    assert.match(blockedRequest.content[0].text, /userNotification/);
    const repeatedRequest = await execute("two", "cowork_block", { id: userTestId, reason: "Must verify with user data", waitingFor: "user", userRequest: "Open the real project, test import and report the exact error", userAction: action });
    assert.equal(repeatedRequest.details.userNotification, undefined);
    assert.equal(repeatedRequest.details.terminalNotification, undefined);
    assert.equal(notifications.length, 1);
    const surfaced = (await execute("one", "cowork_read", { id: userTestId })).details.task;
    assert.equal(surfaced.block.userRequest, "Open the real project, test import and report the exact error");
    assert.match(taskLines(surfaced, false, { fg: (_color: string, value: string) => value, strikethrough: (value: string) => value } as any, 140).join("\n"), /需要你配合/);
    const ownList = (await execute("three", "cowork_list", {})).details;
    assert.equal(ownList.tasks.length, 0);
    assert.equal(ownList.self.sessionId, "three");
    await assert.rejects(execute("three", "cowork_read", { id, actor: a.id }), /not found or not visible/);
    const uiTheme = { fg: (_color: string, value: string) => value, strikethrough: (value: string) => value };
    await commands.get("cowork").handler("", { ...context("three"), mode: "tui", ui: {
      custom: async (factory: Function, options: any) => {
        assert.equal(options.overlay, true);
        assert.equal(options.overlayOptions.width, "100%");
        assert.equal(options.overlayOptions.anchor, "bottom-center");
        const terminal = { rows: 24 };
        let exited = false;
        const panel = factory({ terminal, requestRender() {} }, uiTheme, {}, () => { exited = true; });
        const render = () => panel.render(200).join("\n");
        assert.match(render(), /本侧/);
        assert.match(render(), /暂无与你相关的任务/);
        panel.handleInput("\t");
        assert.match(render(), /全项目/);
        assert.match(render(), /需要你配合 1 项/);
        assert.match(render(), /project lead → data/);
        assert.match(render(), /▸/);
        assert.doesNotMatch(render(), /PRIVATE-TEXT/);
        panel.handleInput("\r");
        assert.match(render(), /任务详情 · #2/);
        assert.match(render(), /Test a real UI path/);
        assert.doesNotMatch(render(), /PRIVATE-TEXT/);
        panel.handleInput("\t");
        assert.match(render(), /Test a real UI path/, "scope switching is inactive inside task details");
        panel.handleInput("\r");
        assert.match(render(), /全项目/);
        assert.doesNotMatch(render(), /Test a real UI path/);
        assert.doesNotMatch(render(), /PRIVATE-TEXT/);
        panel.handleInput("\t");
        assert.match(render(), /本侧/);
        assert.doesNotMatch(render(), /secret|PRIVATE-TEXT/);
        panel.handleInput("\t");
        assert.match(render(), /全项目/);
        assert.doesNotMatch(render(), /PRIVATE-TEXT/);
        for (let i = 0; i < 32; i++) await execute("one", "cowork_create", { to: b.id, subject: `任务 ${i}`, body: Array.from({ length: 40 }, (_, line) => `DETAIL-${line}`).join("\n"), items: ["最后一项"], requiresIntegration: false });
        panel.handleInput("r");
        const frame = panel.render(80);
        assert.equal(frame.length, Math.floor(terminal.rows * 0.6));
        assert(frame.every((line: string) => visibleWidth(line) === 80));
        assert.match(frame[0], /╭─+╮/);
        assert.match(frame.at(-1), /╰─+╯/);
        assert.match(frame.at(-2), /Esc退出/);
        assert.match(frame.at(-2), /行 /);
        assert.match(frame.at(-3), /├─+┤/);
        const wide = panel.render(220);
        assert(wide.at(-2).includes("Home/End首尾"));
        assert(wide.at(-2).includes("r刷新"));
        assert(!wide.at(-2).includes("n加载"));
        assert.match(wide.at(-2), /34项/);
        assert(wide.at(-2).includes("Tab本侧/全项目"));
        assert.doesNotMatch(frame.join("\n"), /任务 31/);
        panel.handleInput("\x1b[6~");
        const paged = render();
        const selectedAfterPage = Number(paged.match(/> ▸ \[P[0-3] [^\]]+\] #([0-9]+)/)?.[1]);
        assert(selectedAfterPage > 1, "page down should select a visible task");
        panel.handleInput("\r");
        const detail = render();
        assert(detail.includes(`任务详情 · #${selectedAfterPage} `));
        assert.deepEqual([...new Set([...detail.matchAll(/#([0-9]+)/g)].map(match => Number(match[1])))], [selectedAfterPage], "the whole viewport belongs to the selected task");
        panel.handleInput("\x1b[B");
        assert.notEqual(render(), detail, "down scrolls task details by one line");
        panel.handleInput("\x1b[A");
        assert.equal(render(), detail, "up returns to the same detail position");
        panel.handleInput("\x1b[6~");
        assert.match(render(), /DETAIL-/);
        panel.handleInput("\r");
        assert(render().includes(`> ▸ [P2 普通] #${selectedAfterPage} `), "return retains the same selected task");
        for (const key of ["\x1b[5~", "\x1b[F", "\x1b[H"]) {
          panel.handleInput(key);
          assert.match(render(), /> ▸ \[P[0-3] [^\]]+\] #[0-9]+/, "scrolling keeps a visible selection");
        }
        panel.handleInput("r");
        render();
        panel.handleInput("\x1b[6~");
        panel.handleInput("\r");
        assert.doesNotMatch(render(), /PRIVATE-TEXT/, "rapid PageDown then Enter must not open hidden task one");
        panel.handleInput("\r");
        panel.handleInput("r");
        render();
        for (let i = 0; i < 33; i++) { panel.handleInput("\x1b[B"); render(); }
        assert.match(render(), /> ▸ \[P2 普通\] #34 .*任务 31/, "down arrows automatically cross the page boundary");
        panel.handleInput("\t"); panel.handleInput("\t");
        panel.handleInput("r");
        render();
        for (let i = 0; i < 5; i++) { panel.handleInput("\x1b[6~"); render(); }
        assert.match(render(), /任务 31/, "PageDown automatically continues through later pages");
        panel.handleInput("r");
        panel.handleInput("\x1b[F");
        assert.match(render(), /任务 31/);
        for (let i = 0; i < 32; i++) panel.handleInput("\x1b[B");
        render();
        panel.handleInput("\r");
        render();
        panel.handleInput("\x1b[6~");
        assert.match(render(), /DETAIL-/);
        panel.handleInput("\x1b[F");
        assert.match(render(), /DETAIL-39/);
        assert.match(render(), /最后一项/);
        panel.handleInput("\x1b[H");
        assert.match(render(), /任务详情 · #34/);
        assert.match(render(), /DETAIL-0/);
        terminal.rows = 12;
        const small = panel.render(50);
        assert.equal(small.length, 7);
        assert(small.every((line: string) => visibleWidth(line) === 50));
        assert.match(small.at(-1), /╰─+╯/);
        assert.match(small.at(-2), /Enter\/Esc返回/);
        assert.match(small.at(-3), /├─+┤/);
        panel.handleInput("\x1b");
        assert.equal(exited, false, "Esc returns from details instead of closing the panel");
        assert.match(render(), /交接任务/);
        assert.match(render(), /> ▸ \[P2 普通\] #34 /);
        panel.handleInput("\x1b[H");
        assert.match(render(), /需要你配合/);
        const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
        await execute("two", "cowork_unblock", { id: 2, note: "User test result received and verified." });
        for (const taskId of [2, 3]) {
          await execute("two", "cowork_check", { id: taskId, item: 1, checked: true });
          await execute("two", "cowork_complete", { id: taskId, commit, summary: "done" });
        }
        await execute("one", "cowork_close", { id: 2, commit, note: "reviewed" });
        terminal.rows = 24;
        const visibleIds = () => [...render().matchAll(/#([0-9]+)/g)].map((match) => Number(match[1]));
        panel.handleInput("r");
        assert.match(render(), /待处理优先/);
        assert.match(panel.render(80).at(-2), /s排序/);
        assert.deepEqual(visibleIds().slice(0, 3), [1, 4, 5]);
        panel.handleInput("s");
        assert.match(render(), /已验收优先/);
        assert.deepEqual(visibleIds().slice(0, 3), [2, 3, 1]);
        panel.handleInput("s");
        assert.match(render(), /编号升序/);
        assert.deepEqual(visibleIds().slice(0, 3), [1, 2, 3]);
        panel.handleInput("s");
        assert.match(render(), /待处理优先/);
        panel.handleInput("\r");
        render();
        panel.handleInput("\x1b");
        assert.equal(exited, false);
        panel.handleInput("\x1b");
        assert.equal(exited, true, "Esc in the list exits the panel");
      },
    } });
    assert.deepEqual((await execute("three", "cowork_list", {})).details.tasks, []);
    await assert.rejects(execute("three", "cowork_read", { id }), /not found or not visible/);
    const owner = allSides.sides.find((side: any) => side.name === 'frontend');
    const blockedAction = (await execute('two', 'cowork_block', { id, reason: 'Need the observed occupancy', waitingFor: owner.id,
      internalAction: { owner: owner.id, action: 'Read occupancy receipt', expectedResult: 'Return the actual window' } })).details.task.block.action;
    const actionList = (await execute('three', 'cowork_list', { activeOnly: true })).details;
    assert.deepEqual(actionList.tasks, []);
    assert.equal(actionList.actions[0].id, blockedAction.id);
    assert.equal((await execute('three', 'cowork_list', { activeOnly: true, before: Number.MAX_SAFE_INTEGER })).details.actions[0].id, blockedAction.id);
    await commands.get('cowork').handler('', { ...context('three'), mode: 'tui', ui: {
      custom: async (factory: Function) => {
        const panel = factory({ terminal: { rows: 24 }, requestRender() {} }, uiTheme, {}, () => {});
        assert.match(panel.render(180).join('\n'), /前置 1 项/);
        assert.match(panel.render(180).join('\n'), /Read occupancy receipt/);
        assert.doesNotMatch(panel.render(180).join('\n'), /PRIVATE-TEXT/);
        panel.handleInput('\r');
        assert.match(panel.render(180).join('\n'), /前置动作 · A/);
        assert.match(panel.render(180).join('\n'), /Return the actual window/);
        panel.handleInput('\x1b');
        assert.match(panel.render(180).join('\n'), /交接任务/);
      },
    } });
    const untouchedAction = (await execute('three', 'cowork_action', { id: blockedAction.id, operation: 'read', revision: 0, evidence: 'Ignored on read', dependencyId: id })).details.action;
    assert.equal(untouchedAction.revision, 0);
    assert.equal(untouchedAction.status, 'pending');
    const readyAction = (await execute('three', 'cowork_action', { id: blockedAction.id, operation: 'ready', revision: 0, evidence: 'Window receipt 23 verified', dependencyId: null })).details.action;
    await execute('two', 'cowork_unblock', { id, note: 'Verified current receipt', actionRevision: readyAction.revision });
    await execute("two", "cowork_check", { id, item: 1, checked: true });
    await assert.rejects(execute("two", "cowork_complete", { id, commit: "f".repeat(40), summary: "fake" }), /not available/);
    const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    const completion = (await execute("two", "cowork_complete", { id, commit, summary: "done" })).details;
    assert.equal(completion.material.state, 'preserved-not-integrated');
    assert.equal(execFileSync('git', ['rev-parse', completion.material.ref], { cwd: root, encoding: 'utf8' }).trim(), commit);
    const completed = completion.task;
    const theme = { fg: (_color: string, value: string) => value, strikethrough: (value: string) => `\x1b[9m${value}\x1b[29m` };
    assert.equal(taskLines(completed, false, theme as any, 80).some((line) => line.includes("PRIVATE-TEXT")), false);
    await assert.rejects(execute("three", "cowork_close", { id, commit, note: "unrelated side" }), /not found or not visible/);
    const archivedTask = await execute("two", "cowork_close", { id, commit, note: "Verified my delivered material" });
    const closed = archivedTask.details.task;
    assert.equal(closed.state, "closed");
    assert.equal(archivedTask.details.material.ref, completion.material.ref);
    const receipt = (await execute("one", "cowork_read", { id })).details.task.events.at(-1);
    assert.equal(receipt.actor, b.id);
    assert.equal(receipt.data.reviewMode, "self");
    assert.match(taskLines(closed, false, theme as any, 80).join("\n"), /\x1b\[9m/);
    const component = tools.get("cowork_list").renderResult({ details: { tasks: [closed] } }, { expanded: false }, theme);
    assert.equal(component.render(30).length > 0, true);
    assert.doesNotThrow(() => component.invalidate());
    await handlers.get("session_shutdown")!();
    // After shutdown release, read-only cowork_identity reports unbound until re-attached or explicitly bound.
    assert.equal((await execute("one", "cowork_identity", {})).details.bound, false);
    assert.equal((await execute("one", "cowork_identity", { bind: true })).details.self.id, a.id);
    assert.equal((await execute("one", "cowork_read", { id })).details.task.state, "closed");
    const event = { systemPromptOptions: { sections: {} } };
    handlers.get("before_agent_start")!(event);
    assert.doesNotMatch(JSON.stringify(event), /PRIVATE-TEXT|project lead/);
    assert.equal((event.systemPromptOptions.sections as any).pi_cowork, COWORK_RUNTIME_RULES);
    // An unbound ordinary session gets the unbound notice instead of full CoWork rules.
    const unboundEvent = { systemPromptOptions: { sections: {} } };
    handlers.get("before_agent_start")!(unboundEvent, context("brand-new-ordinary"));
    assert.match((unboundEvent.systemPromptOptions.sections as any).pi_cowork, /未绑定协作侧/);
    await assert.rejects(execute("brand-new-ordinary", "cowork_list", { activeOnly: true }), /尚未绑定\/注册/);
    await commands.get("cowork").handler("init", context("one"));
    const installed = readFileSync(join(root, "AGENTS.md"), "utf8");
    assert(installed.includes(COWORK_RULES));
    await commands.get("cowork").handler("init", context("one"));
    assert.equal(readFileSync(join(root, "AGENTS.md"), "utf8"), installed);
    const third = (await execute('three', 'cowork_identity', {})).details.self;
    await assert.rejects(execute('one', 'cowork_remove_side', { id: third.id, expectedSessionId: 'stale', reason: 'user request' }), /ownership changed/);
    const thirdTask = (await execute('one', 'cowork_create', { to: third.id, subject: 'pending work', body: 'keep', items: ['item'], requiresIntegration: false })).details.task;
    await commands.get('cowork').handler(`remove ${third.id}`, context('one'));
    assert((await execute('three', 'cowork_identity', {})).details.self.removedAt);
    assert.equal((await execute('one', 'cowork_read', { id: thirdTask.id })).details.task.state, 'open');
    await assert.rejects(execute('three', 'cowork_workspace', { action: 'sync-main' }), /已归档/);
    const archived = await execute('three', 'cowork_remove_side', { id: third.id, expectedSessionId: third.sessionId, reason: 'user request' });
    assert(archived.details.removed.removedAt);
    assert.equal((await execute('one', 'cowork_sides', {})).details.sides.some((side: any) => side.id === third.id), false);
  } finally {
    handlers.get("session_shutdown")?.(); process.chdir(previousCwd);
    if (previousState === undefined) delete process.env.PI_COWORK_STATE_DIR; else process.env.PI_COWORK_STATE_DIR = previousState;
    rmSync(root, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true });
  }
});

test("tool and command takeover both bind later calls to the inherited side and revoke its old session", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-takeover-extension-"));
  const state = mkdtempSync(join(tmpdir(), "pi-takeover-state-"));
  const previousCwd = process.cwd(), previousState = process.env.PI_COWORK_STATE_DIR;
  const tools = new Map<string, any>(), commands = new Map<string, any>(), handlers = new Map<string, Function>();
  let direct: HandoffStore | undefined;
  try {
    initRepo(root); process.chdir(root); process.env.PI_COWORK_STATE_DIR = state;
    piCowork({ registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand: (name: string, command: any) => commands.set(name, command), on: (name: string, handler: Function) => handlers.set(name, handler) } as any);
    const context = (session: string) => ({ sessionManager: { getSessionId: () => session, getSessionName: () => session }, ui: { notify() {} } });
    const execute = (session: string, name: string, input: unknown) => tools.get(name).execute("call", input, undefined, undefined, context(session));
    const lead = (await execute("lead", "cowork_identity", { bind: true })).details.self;
    const old = (await execute("old", "cowork_identity", { name: "tools" })).details.self;
    const task = (await execute("lead", "cowork_create", { to: old.id, subject: "continue", body: "private", items: ["done"] })).details.task;
    direct = new HandoffStore(resolveChannel(root, state).rootDir);
    direct.register({ ...old, pid: 2147483647 });
    // An unbound fresh session can directly inherit a stopped side via cowork_takeover.
    const inherited = (await execute("replacement", "cowork_takeover", { from: old.id, expectedSessionId: old.sessionId, reason: "User explicitly requested takeover" })).details.self;
    assert.equal(inherited.id, old.id);
    assert.equal(inherited.name, old.name);
    assert.equal((await execute("replacement", "cowork_read", { id: task.id })).details.task.id, task.id);
    await execute("replacement", "cowork_check", { id: task.id, item: 1, checked: true });
    await assert.rejects(execute("old", "cowork_list", {}), /replaced/);
    await execute("unrelated", "cowork_identity", { bind: true });
    await assert.rejects(execute("unrelated", "cowork_read", { id: task.id }), /not found or not visible/);
    await handlers.get("session_shutdown")!();
    assert.equal((await execute("replacement", "cowork_identity", { bind: true })).details.self.id, old.id);
    const commandTarget = (await execute("command-old", "cowork_identity", { name: "review" })).details.self;
    direct.register({ ...commandTarget, pid: 2147483647 });
    await commands.get("cowork").handler(`takeover ${commandTarget.id}`, context("command-new"));
    assert.equal((await execute("command-new", "cowork_identity", {})).details.self.id, commandTarget.id);
    await assert.rejects(execute("command-old", "cowork_identity", {}), /replaced/);
    assert.equal((await execute("command-new", "cowork_status", {})).details.takeovers.length, 1);
    assert.equal(lead.sessionId, "lead");
  } finally {
    direct?.close(); handlers.get("session_shutdown")?.(); process.chdir(previousCwd);
    if (previousState === undefined) delete process.env.PI_COWORK_STATE_DIR; else process.env.PI_COWORK_STATE_DIR = previousState;
    rmSync(root, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true });
  }
});

test("main, another branch and linked worktree resolve the same Git-independent storage", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-task-channel-")), linked = `${root}-linked`, state = `${root}-state`;
  try {
    initRepo(root);
    const first = resolveChannel(root, state);
    execFileSync("git", ["worktree", "add", "-b", "task/linked", linked], { cwd: root, stdio: "ignore" });
    assert.equal(resolveChannel(linked, state).rootDir, first.rootDir);
    execFileSync("git", ["switch", "-c", "task/other"], { cwd: root, stdio: "ignore" });
    assert.equal(resolveChannel(root, state).rootDir, first.rootDir);
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }), "");
  } finally { rmSync(linked, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true }); }
});
