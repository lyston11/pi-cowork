import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveChannel } from "../channel.ts";
import { HandoffStore } from "../store.ts";
import { readBoard } from "../desktop-board.ts";
import { WorkspaceLedger } from "../workspaces.ts";

const host = createRequire(import.meta.url)("../desktop/main.cjs");

test("Docked board reads existing project data without opening a new channel or writing to the board", () => {
  const temp = mkdtempSync(join(tmpdir(), "pi-docked-"));
  const repo = join(temp, "repo");
  const previous = process.env.PI_COWORK_STATE_DIR;
  process.env.PI_COWORK_STATE_DIR = join(temp, "state");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  try {
    execFileSync("git", ["init", "-b", "main", repo], { stdio: "pipe" });
    assert.equal(readBoard(repo, "a").status, "disabled");
    git("config", "--local", "pi-cowork.enabled", "true");
    assert.equal(readBoard(repo, "a").status, "waiting");
    assert(!existsSync(process.env.PI_COWORK_STATE_DIR));
    writeFileSync(join(repo, "example"), "board"); git("add", ".");
    git("-c", "user.name=Board", "-c", "user.email=board@example.invalid", "commit", "-m", "fixture");
    git("branch", "feature/panel");
    const channel = resolveChannel(repo);
    const writer = new HandoffStore(channel.rootDir);
    try {
      const actor = { id: "a", name: "设计", sessionId: "desktop:a", pid: process.pid, worktree: repo, branch: "main" };
      writer.register(actor);
      writer.create({ subject: "核对交付", body: "交付说明", items: ["确认入口"], priority: "high" }, actor.id);
      const prior = { ...actor, id: 'b', sessionId: 'prior', name: '归档侧' };
      writer.register(prior);
      writer.removeSide(actor, prior.id, prior.sessionId, 'fixture');
      writer.setResumeEnabled(actor.id, false, '手动停单', true);
      const board = readBoard(repo, "a");
      assert.equal(board.selfId, actor.id);
      assert.equal(board.tasks?.[0].body, "交付说明");
      assert.deepEqual(board.tasks?.[0].creator, { id: "a", name: "设计" });
      assert.equal(board.sides?.[0].branch, "main");
      assert.equal(board.sides?.[0].clientKind, 'desktop');
      assert.equal(board.sides?.[0].routingPaused, true);
      assert.equal(board.sides?.[0].openTasks, 1);
      assert.equal(board.historySides?.[0].id, prior.id);
      assert.equal(board.historySides?.[0].archived, true);
      assert.equal(board.historySides?.[0].alive, false);
      assert.deepEqual(board.sideCounts, { currentTotal: 1, historyTotal: 1, historyArchivedCount: 1, historyUnarchivedCount: 0 });
      assert.equal(board.tasks?.[0].assignee.availability, 'paused');
      assert.deepEqual(board.branches, [{ name: "feature/panel", current: false }, { name: "main", current: true }]);
      assert.equal(readBoard(repo, "different").selfId, undefined);
      const reader = new HandoffStore(channel.rootDir, { readOnly: true });
      try { assert.throws(() => reader.create({ subject: "x", body: "x", items: ["x"] }, "a"), /readonly/i); }
      finally { reader.close(); }
      git("config", "--local", "pi-cowork.enabled", "false");
      assert.equal(readBoard(repo, "a").status, "disabled");
    } finally { writer.close(); }
  } finally {
    if (previous === undefined) delete process.env.PI_COWORK_STATE_DIR;
    else process.env.PI_COWORK_STATE_DIR = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});

test("Board bridge accepts only the host selection and opens its own docked view", async () => {
  let revealed: unknown, command: { run(): Promise<void> };
  const api = { workspace: { get: async () => ({ path: "remote-project:one", name: "SSH" }) },
    session: { getActive: async () => ({ projectPath: "remote-project:one", sessionId: "a" }) },
    commands: { register: (value: typeof command) => { command = value; } }, ui: { revealView: (value: unknown) => { revealed = value; } } };
  globalThis.pi = api;
  try {
    await host.onLoad(); await command!.run();
    assert.deepEqual(revealed, { viewId: "board" });
    await assert.rejects(host.onPanelInvoke("cowork.board.snapshot", { cwd: "/somewhere" }), /Unsupported/);
    assert.equal((await host.onPanelInvoke("cowork.board.snapshot")).status, "remote");
    api.workspace.get = async () => ({ path: tmpdir(), name: "workspace" });
    api.session.getActive = async () => ({ projectPath: join(tmpdir(), "other"), sessionId: "b" });
    assert.equal((await host.onPanelInvoke("cowork.board.snapshot")).status, "no-workspace");
  } finally { delete globalThis.pi; }
});

test('local panel uses the current Desktop session and archives without rebinding released sides', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'pi-panel-side-'));
  const repo = join(temp, 'repo');
  const previous = process.env.PI_COWORK_STATE_DIR;
  process.env.PI_COWORK_STATE_DIR = join(temp, 'state');
  let active = 'panel';
  globalThis.pi = { workspace: { get: async () => ({ path: repo }) },
    session: { getActive: async () => ({ projectPath: repo, sessionId: active }) } };
  try {
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    execFileSync('git', ['-C', repo, 'config', '--local', 'pi-cowork.enabled', 'true']);
    const store = new HandoffStore(resolveChannel(repo).rootDir);
    try {
      const actor = { id: 'actor', name: '操作侧', sessionId: 'desktop:panel', pid: process.pid, worktree: repo, branch: 'main' };
      const worker = { ...actor, id: 'worker', name: '执行侧', sessionId: 'agy:worker' };
      const history = { ...actor, id: 'history', name: '历史侧', sessionId: 'past' };
      for (const side of [actor, worker, history]) store.register(side);
      store.release(history);
      const snapshot = () => host.onPanelInvoke('cowork.board.snapshot');
      const data = await snapshot();
      assert.equal(data.manageSides, true);
      const row = data.sides.find(side => side.id === worker.id);
      const operation = { action: 'rename_side', name: '审阅侧', target: { id: worker.id, version: row.version } };
      const invoke = (operation: object) => host.onPanelInvoke('cowork.board.sideAction', { context: data.context, operation });
      active = 'other';
      assert.deepEqual(await invoke(operation), { status: 'no-workspace' });
      active = 'panel';
      assert.deepEqual(await invoke(operation), { ok: true });
      const renamed = (await snapshot()).sides.find(side => side.id === worker.id);
      assert.equal(renamed.name, '审阅侧');
      const self = (await snapshot()).sides.find(side => side.id === actor.id);
      await assert.rejects(invoke({ action: 'archive_sides_batch', targets: [{ id: self.id, version: self.version }] }), /当前操作侧/);
      const released = (await snapshot()).historySides.find(side => side.id === history.id);
      store.register(history);
      await assert.rejects(invoke({ action: 'archive_side', target: { id: released.id, version: released.version } }), /已变化/);
      store.release(history);
      const target = { id: renamed.id, version: renamed.version };
      assert.equal((await invoke({ action: 'archive_sides_batch', targets: [target] })).archivedCount, 1);
      assert.equal((await invoke({ action: 'archive_history_batch' })).archivedCount, 1);
      assert.equal(store.isSideArchived(history.id), true);
      assert.equal(store.isSideArchived(worker.id), true);
      assert.equal(store.sessionSide(history.sessionId)?.removedAt != null, true);
    } finally { store.close(); }
  } finally {
    delete globalThis.pi;
    if (previous === undefined) delete process.env.PI_COWORK_STATE_DIR;
    else process.env.PI_COWORK_STATE_DIR = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});

test('local branch actions preview the remote, guard the active session and clean only reviewed tips', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'pi-panel-branch-'));
  const repo = join(temp, 'repo'), remote = join(temp, 'remote'), tree = join(temp, 'tree');
  const previous = process.env.PI_COWORK_STATE_DIR;
  process.env.PI_COWORK_STATE_DIR = join(temp, 'state');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Board', '-c', 'user.email=board@example.invalid',
    '-c', 'commit.gpgSign=false', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  let reads = 0, switchAfter = Infinity;
  globalThis.pi = { workspace: { get: async () => ({ path: repo }) },
    session: { getActive: async () => ({ projectPath: repo, sessionId: ++reads >= switchAfter ? 'other' : 'panel' }) } };
  try {
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    git('config', '--local', 'pi-cowork.enabled', 'true');
    git('remote', 'add', 'origin', remote);
    git('commit', '--allow-empty', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    git('commit', '--allow-empty', '-m', 'remote update');
    const upstream = git('rev-parse', 'HEAD');
    git('push', 'origin', 'main');
    git('reset', '--soft', base);
    git('worktree', 'add', '-b', 'task/accepted', tree, base);
    git('branch', 'unregistered', base);
    const store = new HandoffStore(resolveChannel(repo).rootDir);
    const ledger = new WorkspaceLedger(store);
    try {
      store.register({ id: 'author', name: 'Author', sessionId: 'desktop:panel', pid: process.pid, worktree: repo, branch: 'main' });
      await ledger.register(tree, 'author');
      git('worktree', 'remove', tree);
      git('push', 'origin', 'task/accepted');
      const { context } = await host.onPanelInvoke('cowork.board.snapshot');
      const invoke = (operation: object) => host.onPanelInvoke('cowork.board.branchAction', { context, operation });
      const { preview } = await invoke({ action: 'preview' });
      assert.equal(preview.main.state, 'fast-forward-available');
      assert.equal(preview.main.remoteTip, upstream);
      assert.equal(preview.active.find(row => row.name === 'unregistered').target, undefined);
      const target = preview.active.find(row => row.name === 'task/accepted').target;
      assert.deepEqual(target, { branch: 'refs/heads/task/accepted', expectedTip: base });
      const cleanup = () => invoke({ action: 'cleanup_branches', targets: [target] });
      await assert.rejects(invoke({ action: 'cleanup_branches', targets: [{ ...target, branch: 'refs/heads/main' }] }), /无效/);
      git('update-ref', target.branch, upstream, base);
      assert.equal((await cleanup()).cleanup.retained, 1);
      git('update-ref', target.branch, base, upstream);
      switchAfter = reads + 4;
      assert.deepEqual(await invoke({ action: 'sync_main' }), { status: 'no-workspace' });
      assert.equal(git('rev-parse', 'main'), base);
      switchAfter = Infinity;
      assert.equal((await invoke({ action: 'sync_main' })).localMain.state, 'synced');
      assert.equal(git('rev-parse', 'main'), upstream);
      const { cleanup: result } = await cleanup();
      assert.equal(result.retired, 1);
      assert.equal(git('rev-parse', result.results[0].ref), base);
      assert.throws(() => git('rev-parse', '--verify', target.branch));
      assert.equal(git('ls-remote', 'origin', target.branch).split(/\s+/)[0], base);
    } finally { ledger.close(); store.close(); }
  } finally {
    delete globalThis.pi;
    if (previous === undefined) delete process.env.PI_COWORK_STATE_DIR;
    else process.env.PI_COWORK_STATE_DIR = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});

test('local panel can explicitly bind an unbound Desktop session via cowork.board.bind', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'pi-panel-bind-local-'));
  const repo = join(temp, 'repo');
  const previous = process.env.PI_COWORK_STATE_DIR;
  process.env.PI_COWORK_STATE_DIR = join(temp, 'state');
  let active = 'fresh-session';
  globalThis.pi = {
    workspace: { get: async () => ({ path: repo }) },
    session: { getActive: async () => ({ projectPath: repo, sessionId: active }) },
  };
  try {
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    execFileSync('git', ['-C', repo, 'config', '--local', 'pi-cowork.enabled', 'true']);
    // Before binding: snapshot is waiting with canBind=true and zero SQLite files created.
    const before = await host.onPanelInvoke('cowork.board.snapshot');
    assert.equal(before.status, 'waiting');
    assert.equal(before.canBind, true);
    assert(!existsSync(process.env.PI_COWORK_STATE_DIR!));

    // Explicit bind from board panel registers the current Desktop session.
    const bound = await host.onPanelInvoke('cowork.board.bind', { name: '执行侧' });
    assert.equal(bound.ok, true);
    assert.equal(bound.self.sessionId, 'desktop:fresh-session');
    assert.equal(bound.self.name, '执行侧');

    // Subsequent snapshot recognizes selfId and enables management; another unbound session still sees canBind=true.
    const after = await host.onPanelInvoke('cowork.board.snapshot');
    assert.equal(after.status, 'ready');
    assert.equal(after.selfId, bound.self.id);
    assert.equal(after.manageSides, true);

    active = 'other-ordinary';
    const otherSnap = await host.onPanelInvoke('cowork.board.snapshot');
    assert.equal(otherSnap.selfId, undefined);
    assert.equal(otherSnap.canBind, true);
    assert.equal(otherSnap.sides.length, 1, 'viewing board from ordinary session must not register a second side');
  } finally {
    delete globalThis.pi;
    if (previous === undefined) delete process.env.PI_COWORK_STATE_DIR;
    else process.env.PI_COWORK_STATE_DIR = previous;
    rmSync(temp, { recursive: true, force: true });
  }
});
