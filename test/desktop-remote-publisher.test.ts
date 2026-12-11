import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveChannel } from '../channel.ts';
import { serializeBoard } from '../desktop-remote-board.mjs';
import { buildDesktop } from '../desktop/build.mjs';
import { HandoffStore } from '../store.ts';

const project = resolve(import.meta.dirname, '..');
const filename = '.pi-cowork-board.json';
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pi-remote-publisher-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'project');
  const state = join(root, 'state');
  const env = { ...process.env, PI_COWORK_STATE_DIR: state, GIT_CONFIG_GLOBAL: join(root, 'global'), GIT_CONFIG_NOSYSTEM: '1' };
  let entry = join(project, 'desktop-remote-board.mjs');
  if (!existsSync(join(project, 'desktop/runtime/board.cjs'))) {
    // A clean checkout can run the test suite without building into the source tree.
    buildDesktop(join(root, 'desktop/runtime'));
    copyFileSync(entry, join(root, 'desktop-remote-board.mjs'));
    entry = join(root, 'desktop-remote-board.mjs');
  }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env });
  const run = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], { cwd: root, env, encoding: 'utf8' });
  function publish() { const r = run(repo); assert.equal(r.status, 0, r.stderr); }
  const file = join(repo, filename);
  return { root, repo, state, env, entry, git, run, publish, file, read: () => JSON.parse(readFileSync(file, 'utf8')) };
}

test('serialized overview bounds UTF-8 bytes and selects fields recursively', () => {
  const secret = { selfId: 'private-binding', sessionId: 'private-binding', pid: 123, worktree: '/private-binding' };
  const actor = { id: 'side-id', name: '作業', ...secret };
  const long = '💬\n\u0000'.repeat(8000);
  const task = { id: 1, creator: actor, assignee: actor, body: long, block: { reason: 'waiting', ...secret },
    items: Array(40).fill({ checked: true, text: long, ...secret }), ...secret };
  const raw = serializeBoard({ status: 'ready', tasks: Array(120).fill(task), sides: [actor], branches: [{ name: 'main', current: true, ...secret }], ...secret });
  const { board, schema, generatedAt } = JSON.parse(raw);
  assert.equal(schema, 1);
  assert.equal(new Date(generatedAt).toISOString(), generatedAt);
  assert(Buffer.byteLength(raw, 'utf8') < 400 * 1024);
  assert(board.truncated && board.tasks.length > 0 && board.tasks.length < 100);
  assert(board.tasks[0].body.endsWith('…'));
  assert.deepEqual(board.tasks[0].block, { reason: 'waiting' });
  assert.deepEqual(board.tasks[0].creator, { id: 'side-id', name: '作業' });
  assert.deepEqual(board.branches, [{ name: 'main', current: true }]);
  assert.doesNotMatch(raw, /private-binding|selfId|sessionId|worktree|"pid"/);
  for (const status of ['waiting', 'disabled']) {
    const empty = JSON.parse(serializeBoard({ status, tasks: [task], sides: [actor], branches: [{ name: 'hidden' }] })).board;
    assert.deepEqual([empty.tasks, empty.sides, empty.branches], [[], [], []]);
  }
});

test('one-shot uses only the named opted-in root and reads real Git and bound board data', t => {
  const f = fixture(t);
  const exclude = join(f.repo, '.git/info/exclude');
  const prior = readFileSync(exclude, 'utf8');
  f.git('config', '--global', 'pi-cowork.enabled', 'true');
  f.publish();
  assert(!existsSync(f.file) && !existsSync(f.state));
  assert.equal(readFileSync(exclude, 'utf8'), prior);
  assert.notEqual(f.run().status, 0);
  assert.notEqual(f.run('project').status, 0);
  mkdirSync(join(f.repo, 'sub'));
  assert.notEqual(f.run(join(f.repo, 'sub')).status, 0);
  f.git('config', '--local', 'pi-cowork.enabled', 'true');
  f.publish();
  assert.equal(f.read().board.status, 'waiting');
  f.git('-c', 'user.name=Pi', '-c', 'user.email=pi@example.invalid', 'commit', '--allow-empty', '-m', 'fixture');
  f.git('branch', 'feature/board');
  f.publish();
  assert.deepEqual(f.read().board.branches, [{ name: 'feature/board', current: false }, { name: 'main', current: true }]);
  assert(!existsSync(f.state));
  assert.equal(statSync(f.file).mode & 0o777, 0o600);
  assert.equal(f.git('check-ignore', '--', filename), filename);
  assert.equal(readFileSync(exclude, 'utf8').split('\n').filter(s => s === '/' + filename).length, 1);
  assert.equal(f.git('status', '--porcelain'), '');

  const previousState = process.env.PI_COWORK_STATE_DIR;
  process.env.PI_COWORK_STATE_DIR = f.state;
  try {
    const store = new HandoffStore(resolveChannel(f.repo).rootDir);
    try {
      const actor = { id: 'human-ui', name: '开发', sessionId: 'desktop:', pid: process.pid, worktree: f.repo, branch: 'main' };
      store.register(actor);
      store.create({ subject: '交付', body: '消息', items: ['交接清单'] }, actor.id);
    } finally { store.close(); }
  } finally {
    if (previousState === undefined) delete process.env.PI_COWORK_STATE_DIR;
    else process.env.PI_COWORK_STATE_DIR = previousState;
  }
  f.publish();
  const raw = readFileSync(f.file, 'utf8');
  assert.doesNotMatch(raw, /selfId|sessionId|desktop:|worktree/);
  assert(!raw.includes(f.repo));
  const { board } = JSON.parse(raw);
  assert.equal(board.tasks[0].body, '消息');
  assert.deepEqual(board.tasks[0].items, [{ text: '交接清单', checked: false }]);
  assert.deepEqual(board.tasks[0].creator, { id: 'human-ui', name: '开发' });
  assert.equal(board.sides[0].branch, 'main');
  f.git('config', '--local', 'pi-cowork.enabled', 'false');
  f.publish();
  assert(!existsSync(f.file));
  assert(!readdirSync(join(f.repo, '.git')).some(s => s.startsWith('pi-cowork-board-')));
});

test('preserves user files, edited exports, symlinks, tracked targets and ignore overrides', t => {
  const f = fixture(t);
  const exclude = join(f.repo, '.git/info/exclude');
  f.git('config', '--local', 'pi-cowork.enabled', 'true');
  const other = join(f.root, 'other');
  writeFileSync(other, 'sentinel');
  symlinkSync(other, f.file);
  assert.notEqual(f.run(f.repo).status, 0);
  assert(lstatSync(f.file).isSymbolicLink());
  assert.equal(readFileSync(other, 'utf8'), 'sentinel');
  unlinkSync(f.file);
  writeFileSync(f.file, serializeBoard({ status: 'waiting' }));
  assert.notEqual(f.run(f.repo).status, 0);
  assert(existsSync(f.file));
  f.git('add', '-f', '--', filename);
  unlinkSync(f.file);
  assert.notEqual(f.run(f.repo).status, 0);
  assert(!existsSync(f.file));
  f.git('rm', '--cached', '--', filename);
  unlinkSync(exclude);
  symlinkSync(other, exclude);
  assert.notEqual(f.run(f.repo).status, 0);
  assert(!existsSync(f.file));
  assert.equal(readFileSync(other, 'utf8'), 'sentinel');
  unlinkSync(exclude);
  f.publish();
  writeFileSync(join(f.repo, '.gitignore'), '!/' + filename + '\n');
  assert.notEqual(f.run(f.repo).status, 0);
  assert(!existsSync(f.file));
  unlinkSync(join(f.repo, '.gitignore'));
  f.publish();
  writeFileSync(f.file, 'user edit');
  assert.notEqual(f.run(f.repo).status, 0);
  f.git('config', '--local', 'pi-cowork.enabled', 'false');
  f.run(f.repo);
  assert.equal(readFileSync(f.file, 'utf8'), 'user edit');
});

test('watch refreshes unchanged data and stops on SIGTERM', async t => {
  const f = fixture(t);
  f.git('config', '--local', 'pi-cowork.enabled', 'true');
  const child = spawn(process.execPath, [f.entry, '--watch', f.repo], { env: f.env, stdio: 'ignore' });
  const exited = once(child, 'exit');
  try {
    const deadline = Date.now() + 20_000;
    let first = '', updated = '';
    while (Date.now() < deadline && !updated) {
      await delay(100);
      if (existsSync(f.file)) {
        const { generatedAt } = f.read();
        if (!first) first = generatedAt;
        else if (first !== generatedAt) updated = generatedAt;
      }
    }
    assert(first && updated > first, 'fresh timestamp on an unchanged board');
  } finally {
    child.kill('SIGTERM');
    assert.deepEqual(await exited, [0, null]);
  }
});

test('snapshot pending token is bounded and invalid tokens never leak',()=>{
  const row={id:'ssh',name:'side',clientKind:'desktop',pendingEvents:2,pendingToken:'a'.repeat(16),autoResumeEnabled:true};
  const first=JSON.parse(serializeBoard({status:'ready',interactive:true,sides:[row]})).board.sides[0];
  assert.equal(first.pendingToken,row.pendingToken);assert.equal(first.autoResumeEnabled,true);
  const bad=JSON.parse(serializeBoard({status:'ready',interactive:true,sides:[{...row,pendingToken:'secret invalid'}]})).board.sides[0];
  assert.equal(bad.pendingToken,undefined);
});
