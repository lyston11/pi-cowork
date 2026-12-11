import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import ssh from '../desktop-ssh-session.cjs';

const source = resolve(import.meta.dirname, '..');
const unix = { skip: process.platform === 'win32' };
function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-boot-')));
  const repo = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('-c', 'user.name=Pi', '-c', 'user.email=pi@example.invalid', 'commit', '--allow-empty', '-m', 'fixture');
  const env = { ...process.env, PI_COWORK_STATE_DIR: join(dir, 'state'), PI_COWORK_BOARD_REFRESH_MS: '100' };
  const pids = new Set<number>();
  const socket = join(repo, '.git/pi-cowork-desktop.sock');
  const cli = join(source, 'desktop-ssh-call.cjs');
  const ticket = (input = {}, cwd = repo, tool = 'cowork_identity') =>
    JSON.stringify(ssh.requestTicket(ssh.sessionKey(join(dir, 'keys'), cwd, 'bootstrap-chat', true), cwd, tool, input));
  const run = (line: string, cwd = repo, entry = cli) => {
    const result = spawnSync(process.execPath, [entry, line], { cwd, env, encoding: 'utf8', timeout: 15_000 });
    let reply;
    try { reply = JSON.parse(result.stdout); } catch {}
    if (reply?.result?.self?.pid) pids.add(reply.result.self.pid);
    return { ...result, reply };
  };
  t.after(async () => {
    for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch {} }
    const deadline = Date.now() + 3_000;
    while (pids.size && existsSync(socket) && Date.now() < deadline) await delay(25);
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, repo, git, env, socket, cli, ticket, run, pids };
}

test('explicit SSH bind opts in and starts publisher without a pre-existing remote session', unix, async t => {
  const f = fixture(t);
  const installed = join(f.dir, 'pi-cowork-ssh');
  copyFileSync(f.cli, installed);
  writeFileSync(`${installed}.runtime.json`, JSON.stringify({ source }));
  const result = f.run(f.ticket({ bind: true, name: '手机采集侧' }), f.repo, installed);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.reply.ok, true);
  assert.equal(result.reply.result.self.name, '手机采集侧');
  assert.equal(f.git('config', '--local', '--get', 'pi-cowork.enabled'), 'true');
  assert.equal(f.pids.size, 1);
  const deadline = Date.now() + 3_000;
  const file = join(f.repo, '.pi-cowork-board.json');
  while (!existsSync(file) && Date.now() < deadline) await delay(25);
  const board = JSON.parse(readFileSync(file, 'utf8')).board;
  assert.equal(board.interactive, true);
  assert.equal(board.manageSides, true);
  assert.equal(f.git('status', '--porcelain'), '');
  const again = f.run(f.ticket());
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.reply.result.self.id, result.reply.result.self.id);
  assert.equal(f.pids.size, 1, 'healthy service is reused');
  f.git('config', '--local', 'pi-cowork.enabled', 'false');
  const rebound = f.run(f.ticket({ bind: true }));
  assert.equal(rebound.status, 0, rebound.stderr);
  assert.equal(rebound.reply.result.self.id, result.reply.result.self.id);
  assert.equal(f.git('config', '--local', '--get', 'pi-cowork.enabled'), 'true');
  assert.equal(f.pids.size, 1, 'explicit rebind re-enables an existing service without restarting');
});

test('SSH bootstrap leaves disabled projects untouched until an explicit bind', unix, t => {
  const f = fixture(t);
  f.git('config', '--local', 'pi-cowork.enabled', 'false');
  const result = f.run(f.ticket());
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /当前项目尚未加入 CoWork/);
  assert.equal(f.git('config', '--local', '--get', 'pi-cowork.enabled'), 'false');
  assert(!existsSync(f.socket));
  assert(!existsSync(join(f.dir, 'state')));
});

test('SSH bootstrap rejects invalid tickets and non-Git parent directories without git init', unix, t => {
  const f = fixture(t);
  const invalid = JSON.parse(f.ticket({ bind: true }));
  invalid.signature = 'x'.repeat(86);
  assert.notEqual(f.run(JSON.stringify(invalid)).status, 0);
  assert(!existsSync(f.socket));
  assert.equal(f.git('config', '--local', '--get', 'core.repositoryformatversion'), '0');
  const nonGit = f.run(f.ticket({ bind: true }, f.dir), f.dir);
  assert.notEqual(nonGit.status, 0);
  assert.match(nonGit.stderr, /请选择|请在 Desktop 选择具体 Git 项目/);
  assert(!existsSync(join(f.dir, '.git')));
  assert(!existsSync(join(f.dir, 'state')));
});

test('SSH client recovers a stopped publisher and keeps the same bound identity', unix, async t => {
  const f = fixture(t);
  const first = f.run(f.ticket({ bind: true }));
  assert.equal(first.status, 0, first.stderr);
  const id = first.reply.result.self.id;
  process.kill(first.reply.result.self.pid, 'SIGTERM');
  const deadline = Date.now() + 3_000;
  while (existsSync(f.socket) && Date.now() < deadline) await delay(25);
  assert(!existsSync(f.socket));
  const recovered = f.run(f.ticket());
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(recovered.reply.result.self.id, id);
  assert.notEqual(recovered.reply.result.self.pid, first.reply.result.self.pid);
});

test('SSH bootstrap preserves unknown socket-path files', unix, t => {
  const f = fixture(t);
  f.git('config', '--local', 'pi-cowork.enabled', 'true');
  writeFileSync(f.socket, 'user data');
  const result = f.run(f.ticket({ bind: true }));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /socket 路径被其他文件占用/);
  assert.equal(readFileSync(f.socket, 'utf8'), 'user data');
});

test('SSH client never replays a request after a service accepted the connection', unix, async t => {
  const f = fixture(t);
  f.git('config', '--local', 'pi-cowork.enabled', 'true');
  let requests = 0;
  const server = createServer(socket => {
    socket.once('data', () => { requests++; socket.end(); });
  });
  await new Promise<void>(done => server.listen(f.socket, done));
  try {
    await assert.rejects(promisify(execFile)(process.execPath, [f.cli, f.ticket({ bind: true })], { cwd: f.repo, env: f.env }), /Incomplete CoWork response/);
    assert.equal(requests, 1);
    assert(!existsSync(join(f.dir, 'state')));
    assert.equal(f.git('config', '--local', '--get', 'pi-cowork.enabled'), 'true');
  } finally { await new Promise<void>(done => server.close(() => done())); }
});

test('bootstrap refuses non-canonical signed paths before enabling or starting anything', unix, t => {
  const f = fixture(t);
  const result = f.run(f.ticket({ bind: true }, `${f.repo}/`));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /规范的 Git 根目录/);
  assert.throws(() => f.git('config', '--local', '--get', 'pi-cowork.enabled'));
  assert(!existsSync(f.socket));
  assert(!existsSync(join(f.dir, 'state')));
});

test('bootstrap refuses an unowned snapshot before starting a background service', unix, t => {
  const f = fixture(t);
  const file = join(f.repo, '.pi-cowork-board.json');
  writeFileSync(file, JSON.stringify({ schema: 1, generatedAt: new Date().toISOString(), board: { interactive: true } }));
  const original = readFileSync(file, 'utf8');
  const result = f.run(f.ticket({ bind: true }));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Refusing unexpected existing/);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.throws(() => f.git('config', '--local', '--get', 'pi-cowork.enabled'));
  assert(!existsSync(f.socket));
  assert(!existsSync(join(f.dir, 'state')));
});

test('first bind in a linked worktree starts its own publisher instead of submitting to the main service', unix, async t => {
  const f = fixture(t);
  const main = f.run(f.ticket({ bind: true }));
  assert.equal(main.status, 0, main.stderr);
  const linked = join(f.dir, 'linked');
  f.git('worktree', 'add', '-b', 'linked', linked);
  const socket = join(f.git('-C', linked, 'rev-parse', '--absolute-git-dir'), 'pi-cowork-desktop.sock');
  try {
    const result = f.run(f.ticket({ bind: true }, linked), linked);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(result.reply.result.self.worktree, linked);
    assert.notEqual(result.reply.result.self.pid, main.reply.result.self.pid);
    assert.equal(JSON.parse(readFileSync(join(linked, '.pi-cowork-board.json'), 'utf8')).board.interactive, true);
    const primary = f.run(f.ticket(), linked);
    assert.equal(primary.status, 0, primary.stderr || primary.stdout);
    assert.equal(primary.reply.result.self.id, main.reply.result.self.id, 'main tickets still route to the common service');
  } finally {
    for (const pid of f.pids) if (pid !== main.reply.result.self.pid) { try { process.kill(pid, 'SIGTERM'); } catch {} }
    const deadline = Date.now() + 3_000;
    while (existsSync(socket) && Date.now() < deadline) await delay(25);
  }
});
