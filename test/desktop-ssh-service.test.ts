import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveChannel } from '../channel.ts';
import { startDesktopSshService } from '../desktop-ssh-service.ts';
import { buildDesktop } from '../desktop/build.mjs';
import { HandoffStore } from '../store.ts';
import { resolveSideIdentity } from '../tools.ts';
import { readBoard } from '../desktop-board.ts';
import ssh from '../desktop-ssh-session.cjs';
import { serializeBoard } from '../desktop-remote-board.mjs';
import { WorkspaceLedger } from '../workspaces.ts';

const unix = { skip: process.platform === 'win32' };
const publisher = resolve(import.meta.dirname, '../desktop-remote-board.mjs');
function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pi-ssh-')));
  const repo = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('config', '--local', 'pi-cowork.enabled', 'true');
  git('-c', 'user.email=pi@example.invalid', '-c', 'user.name=Pi', 'commit', '--allow-empty', '-m', 'fixture');
  const old = process.env.PI_COWORK_STATE_DIR;
  process.env.PI_COWORK_STATE_DIR = join(dir, 'state');
  const services: Awaited<ReturnType<typeof startDesktopSshService>>[] = [];
  const stores: HandoffStore[] = [];
  t.after(async () => {
    try { for (const service of services) await service.close(); }
    finally {
      for (const store of stores) store.close();
      if (old === undefined) delete process.env.PI_COWORK_STATE_DIR; else process.env.PI_COWORK_STATE_DIR = old;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, repo, git, path: join(git('rev-parse', '--absolute-git-dir'), 'pi-cowork-desktop.sock'),
    async start() { const service = await startDesktopSshService(repo); services.push(service); return service; },
    board() { const store = new HandoffStore(resolveChannel(repo).rootDir); stores.push(store); return store; } };
}

function signer(cwd: string) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url');
  function ticket(tool = 'cowork_identity', input: object = {}, fields = {}) {
    const bytes = Buffer.from(JSON.stringify({ v: 1, cwd, exp: Date.now() + 90_000, nonce: randomBytes(16).toString('hex'), tool, input, ...fields }));
    return { v: 1, key, message: bytes.toString('base64url'), signature: sign(null, bytes, privateKey).toString('base64url') };
  }
  return { key, ticket };
}

async function rpc(path: string, ticket: object | string) {
  const client = createConnection(path);
  client.setTimeout(5000, () => client.destroy(new Error('RPC test deadline')));
  try {
    await once(client, 'connect');
    client.end(typeof ticket === 'string' ? ticket : JSON.stringify(ticket) + '\n');
    const chunks: Buffer[] = [];
    for await (const chunk of client) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    assert.deepEqual(text.split('\n').slice(1), ['']);
    return JSON.parse(text);
  } finally { client.destroy(); }
}

function success(reply: any) { assert.equal(reply.ok, true, reply.error); return reply.result; }
function failure(reply: any, error?: RegExp) { assert.equal(reply.ok, false); assert.match(reply.error, error ?? /\S/); }

test('signed Desktop mailboxes and Pi exchange and review tasks through the same store', unix, async t => {
  const f = fixture(t), service = await f.start(), piBoard = f.board();
  const cli = resolveSideIdentity({ board: piBoard, cwd: f.repo, sessionId: 'real-pi', defaultName: 'Remote Pi' });
  const desktop = signer(f.repo), stranger = signer(f.repo);
  const call = async (tool: string, input = {}) => success(await rpc(f.path, desktop.ticket(tool, input)));
  const self = (await call('cowork_identity', { name: 'Desktop' })).self;
  assert.equal(self.sessionId, `desktop:ssh:${desktop.key}`);
  assert.equal(self.pid, process.pid);
  assert.equal(self.clientKind, 'desktop');
  assert.equal(lstatSync(f.path).mode & 0o777, 0o600);
  assert((await call('cowork_sides')).sides.some((s: any) => s.id === cli.id));
  const task = { subject: 'Review material', body: 'Check the attached note', items: ['Read it'], requiresIntegration: false };
  const outbound = (await call('cowork_create', { ...task, to: cli.id })).task;
  assert.equal(piBoard.read(outbound.id, cli.id).creator.id, self.id);
  piBoard.reply(outbound.id, cli.id, 'Review received', 'pi-reply');
  assert.equal((await call('cowork_read', { id: outbound.id })).task.events.at(-1).data.message, 'Review received');
  const commit = f.git('rev-parse', 'HEAD');
  const idOut = outbound.id;
  failure(await rpc(f.path, desktop.ticket('cowork_complete', { id: idOut, commit, summary: 'Premature' })), /assignee/);
  assert.equal(f.git('for-each-ref', '--format=%(refname)', `refs/pi-cowork/materials/${idOut}`), '');
  piBoard.check(idOut, cli.id, 1, true);
  piBoard.complete(idOut, cli.id, commit, 'First draft');
  assert.equal((await call('cowork_reopen', { id: idOut, note: 'Missing citation' })).task.state, 'open');
  piBoard.check(idOut, cli.id, 1, true);
  piBoard.complete(idOut, cli.id, commit, 'Added citation');
  assert.equal((await call('cowork_close', { id: idOut, commit, note: 'Verified citation' })).task.state, 'closed');
  assert.equal(piBoard.read(idOut, cli.id).events.at(-1)?.data.reviewMode, 'peer');
  const local = (await call('cowork_create', task)).task;
  assert.equal((await call('cowork_cancel', { id: local.id, reason: 'Superseded' })).task.state, 'cancelled');

  const { id } = piBoard.create({ ...task, to: self.id }, cli.id);
  assert((await call('cowork_list', { activeOnly: true })).tasks.some((row: any) => row.id === id));
  await call('cowork_reply', { id, message: 'Checked on Desktop', idempotencyKey: 'desktop-reply' });
  assert.equal(piBoard.read(id, cli.id).events.at(-1)?.data.message, 'Checked on Desktop');
  await call('cowork_check', { id, item: 1, checked: true });
  await call('cowork_priority', { id, priority: 'high' });
  assert.equal((await call('cowork_complete', { id, commit, summary: 'Verified the note' })).task.state, 'completed');
  assert.equal(piBoard.closeTask(id, cli.id, commit, 'Reviewed and accepted').state, 'closed');

  const other = success(await rpc(f.path, stranger.ticket())).self;
  assert.notEqual(other.id, self.id);
  assert.deepEqual(success(await rpc(f.path, stranger.ticket('cowork_list'))).tasks, []);
  for (const [tool, input] of [['cowork_read', { id }], ['cowork_reply', { id, message: 'spoof', idempotencyKey: 'x' }]] as const) {
    failure(await rpc(f.path, stranger.ticket(tool, input)));
  }
  await service.close();
  assert(!existsSync(f.path));
  assert.equal(piBoard.sessionSide(self.sessionId), undefined);
  assert.equal(piBoard.sessionSide(other.sessionId), undefined);
  assert.equal(piBoard.sessionSide(cli.sessionId)?.id, cli.id);
  await f.start();
  assert.equal((await call('cowork_identity')).self.id, self.id);
});

test('signed SSH memory calls share side isolation, schema and one-shot binding receipts', unix, async t => {
  const f = fixture(t); await f.start();
  const own = signer(f.repo), other = signer(f.repo);
  const call = async (tool: string, input = {}) => success(await rpc(f.path, own.ticket(tool, input)));
  const note = (await call('cowork_memory', { action: 'note', kind: 'decision', content: 'SSH private decision', scope: 'side' })).note;
  assert.equal((await call('cowork_memory', { action: 'search', query: 'private' })).items[0].note.id, note.id);
  assert((await call('cowork_identity', { bind: true })).handoffMemory);
  for (let i = 0; i < 100; i++) assert.equal((await call('cowork_identity', { bind: true })).handoffMemory, undefined);
  failure(await rpc(f.path, other.ticket('cowork_memory', { action: 'expand', noteId: note.id })), /not found or not visible/);
  failure(await rpc(f.path, own.ticket('cowork_memory', { action: 'search', sideId: 'spoof' })), /parameters/);
  assert.equal((await call('cowork_memory', { action: 'expand', noteId: note.id })).note.content, 'SSH private decision');
  assert((await call('cowork_memory', { action: 'brief', budgetTokens: 500 })).handoffMemory.budget.serializedChars <= 2000);
  await call('cowork_memory', { action: 'forget', noteId: note.id });
  assert.equal((await call('cowork_memory', { action: 'search' })).items.length, 0);
});

test('signed forced takeover inherits a live SSH mailbox and revokes the replaced key across restart', unix, async t => {
  const f = fixture(t), service = await f.start(), board = f.board();
  const original = signer(f.repo), replacement = signer(f.repo);
  const target = success(await rpc(f.path, original.ticket('cowork_identity', { name: 'Inherited SSH side' }))).self;
  const temporary = success(await rpc(f.path, replacement.ticket())).self;
  assert.equal(target.pid, process.pid);
  assert.equal(temporary.pid, process.pid);
  const task = success(await rpc(f.path, original.ticket('cowork_create', {
    subject: 'Continue inherited work', body: 'Keep the existing mailbox and task', items: ['Verify inherited work'],
  }))).task;
  const input = { from: target.id, expectedSessionId: target.sessionId, reason: 'User explicitly requested takeover' };
  failure(await rpc(f.path, replacement.ticket('cowork_takeover', input)), /still running/);
  failure(await rpc(f.path, replacement.ticket('cowork_takeover', { ...input, force: false })), /still running/);
  failure(await rpc(f.path, replacement.ticket('cowork_takeover', { ...input, expectedSessionId: 'stale-session', force: true })), /ownership changed/);
  for (const force of ['true', 1, null]) {
    failure(await rpc(f.path, replacement.ticket('cowork_takeover', { ...input, force })), /parameters/);
  }
  const unsignedForce = replacement.ticket('cowork_takeover', { ...input, force: false });
  const altered = JSON.parse(Buffer.from(unsignedForce.message, 'base64url').toString());
  altered.input.force = true;
  failure(await rpc(f.path, { ...unsignedForce, message: Buffer.from(JSON.stringify(altered)).toString('base64url') }), /signature/);
  assert.equal(board.sessionSide(target.sessionId)?.id, target.id);

  const ticket = replacement.ticket('cowork_takeover', { ...input, force: true });
  const inherited = success(await rpc(f.path, ticket)).self;
  assert.equal(inherited.id, target.id);
  assert.equal(inherited.name, target.name);
  assert.equal(inherited.sessionId, temporary.sessionId);
  assert.equal(inherited.clientKind, 'desktop');
  assert(board.isSideArchived(temporary.id));
  failure(await rpc(f.path, ticket), /already used/);
  failure(await rpc(f.path, original.ticket('cowork_check', { id: task.id, item: 1, checked: true })), /replaced.*takeover/i);
  failure(await rpc(f.path, original.ticket()), /replaced.*takeover/i);
  assert.equal(board.read(task.id, inherited.id).items[0].checked, false);

  const call = async (tool: string, params = {}) => success(await rpc(f.path, replacement.ticket(tool, params)));
  const self = (await call('cowork_identity')).self;
  assert.equal(self.id, target.id, 'the service cache must track the inherited side, not the temporary side');
  assert.equal(self.clientKind, 'desktop');
  assert.equal(self.supportsAutoResume, false);
  assert.equal(self.capabilities.sshBridge, true);
  assert.equal(self.capabilities.worktrees, false);
  assert.equal(self.capabilities.integration, false);
  assert.equal((await call('cowork_read', { id: task.id })).task.body, 'Keep the existing mailbox and task');
  assert((await call('cowork_list')).tasks.some((row: any) => row.id === task.id));
  await call('cowork_reply', { id: task.id, message: 'Continuing inherited work', idempotencyKey: 'inherited-reply' });
  await call('cowork_check', { id: task.id, item: 1, checked: true });
  const completed = (await call('cowork_complete', {
    id: task.id, artifactRef: 'reports/inherited.md', summary: 'Inherited work verified',
  })).task;
  assert.equal(completed.state, 'completed');
  assert.equal(completed.assignee.id, target.id);
  assert.equal((await call('cowork_close', { id: task.id, note: 'Verified the inherited report' })).task.state, 'closed');

  await service.close();
  assert.equal(board.sessionSide(inherited.sessionId), undefined);
  assert.throws(() => board.sessionSide(target.sessionId), /replaced.*takeover/i);
  await f.start();
  assert.equal((await call('cowork_identity')).self.id, target.id);
  assert.equal((await call('cowork_read', { id: task.id })).task.state, 'closed');
  failure(await rpc(f.path, original.ticket('cowork_reply', {
    id: task.id, message: 'Old key must not write', idempotencyKey: 'revoked-reply',
  })), /replaced.*takeover/i);
  failure(await rpc(f.path, ticket), /already used/);
});

test('SSH shutdown releases the inherited binding immediately after takeover without another identity read', unix, async t => {
  const f = fixture(t), service = await f.start(), board = f.board();
  const original = signer(f.repo), replacement = signer(f.repo);
  const target = success(await rpc(f.path, original.ticket())).self;
  const inherited = success(await rpc(f.path, replacement.ticket('cowork_takeover', {
    from: target.id, expectedSessionId: target.sessionId, reason: 'User requested session replacement', force: true,
  }))).self;
  await service.close();
  assert.equal(inherited.id, target.id);
  assert.equal(board.sessionSide(inherited.sessionId), undefined, 'shutdown must release the inherited, not temporary, side');
  assert(!board.sidePage({ scope: 'current' }).sides.some(side => side.id === target.id));
  await f.start();
  assert.equal(success(await rpc(f.path, replacement.ticket())).self.id, target.id);
  failure(await rpc(f.path, original.ticket()), /replaced.*takeover/i);
});

test('signed panel actions require an existing SSH binding and update the shared side directory', unix, async t => {
  const f = fixture(t);
  const origin = join(f.dir, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  f.git('remote', 'add', 'origin', origin);
  f.git('push', '-q', '-u', 'origin', 'main');
  await f.start();
  const board = f.board(), desktop = signer(f.repo);
  const worker = resolveSideIdentity({ board, cwd: f.repo, sessionId: 'agy:worker', defaultName: 'Worker' });
  const target = (archived = false) => {
    const data = readBoard(f.repo, '');
    const side = (archived ? data.historySides : data.sides)?.find(row => row.id === worker.id);
    assert(side);
    return { id: side.id, version: side.version };
  };
  const call = (operation: object) => rpc(f.path, desktop.ticket('cowork_desktop_board_action', operation));
  const rename = { action: 'rename_side', target: target(), name: '前端' };
  failure(await call(rename), /Bind the current/);
  success(await rpc(f.path, desktop.ticket()));
  failure(await call({ ...rename, cwd: f.dir }), /无效/);
  assert.deepEqual(success(await call(rename)), { ok: true });
  assert.equal(board.sessionSide(worker.sessionId)?.name, '前端');
  failure(await call({ action: 'archive_side', target: rename.target }), /已变化/);
  success(await call({ action: 'toggle_auto', target: target(), enabled: false }));
  assert.equal(board.resumeStatus(worker.id).routingPaused, true);
  success(await call({ action: 'archive_side', target: target() }));
  assert.equal(board.isSideArchived(worker.id), true);
  success(await call({ action: 'restore_side', target: target(true) }));
  assert.equal(board.isSideArchived(worker.id), false);
  assert.equal(board.resumeStatus(worker.id).routingPaused, false);
});

test('signed SSH branch actions publish an actor-specific preview and preserve the reviewed tip on cleanup', unix, async t => {
  const f = fixture(t), remote = join(f.dir, 'remote'), tree = join(f.dir, 'tree');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  f.git('remote', 'add', 'origin', remote);
  f.git('push', 'origin', 'main');
  const service = await f.start(), board = f.board(), desktop = signer(f.repo);
  const call = (operation: object) => rpc(f.path, desktop.ticket('cowork_desktop_branch_action', operation));
  failure(await call({ action: 'preview' }), /Bind the current/);
  const { self } = success(await rpc(f.path, desktop.ticket()));
  f.git('worktree', 'add', '-b', 'task/accepted', tree);
  const ledger = new WorkspaceLedger(board);
  try { await ledger.register(tree, self.id); } finally { ledger.close(); }
  f.git('worktree', 'remove', tree);
  const { preview } = success(await call({ action: 'preview' }));
  assert.equal(preview.main.state, 'current');
  assert.equal(preview.active[0].name, 'task/accepted');
  const raw = serializeBoard({ ...readBoard(f.repo, ''), interactive: true, manageSides: true,
    manageBranches: true, branchPreviews: service.branchPreviews() });
  const { board: snapshot } = JSON.parse(raw);
  assert.equal(snapshot.sides[0].id, self.id);
  assert.equal(snapshot.sides[0].sshBinding, ssh.sshBoardBinding(self.sessionId));
  const [entry] = snapshot.branchPreviews;
  assert.equal(entry.binding, snapshot.sides[0].sshBinding);
  assert.equal(entry.sideId, self.id);
  assert.equal(entry.closeout.observedAt, preview.observedAt);
  assert.deepEqual(entry.closeout.active[0].target, preview.active[0].target);
  assert.doesNotMatch(raw, /desktop:ssh:|sessionId|worktree/);
  const { cleanup } = success(await call({ action: 'cleanup_branches', targets: [preview.active[0].target] }));
  assert.equal(cleanup.retired, 1);
  assert.equal(f.git('rev-parse', cleanup.results[0].ref), preview.active[0].tip);
  assert.deepEqual(service.branchPreviews(), []);
});

test('signature, canonical encoding, repository, TTL, schema and replay protection precede task dispatch', unix, async t => {
  const f = fixture(t), desktop = signer(f.repo), stranger = signer(f.repo);
  f.git('config', '--local', 'pi-cowork.enabled', 'false');
  await assert.rejects(f.start(), /disabled/);
  assert(!existsSync(f.path));
  f.git('config', '--local', 'pi-cowork.enabled', 'true');
  const service = await f.start();
  const first = desktop.ticket();
  failure(await rpc(f.path, { ...first, key: stranger.key }), /signature/);
  failure(await rpc(f.path, { ...first, message: first.message + '=' }), /base64url/);
  success(await rpc(f.path, first));
  failure(await rpc(f.path, first), /already used/);
  failure(await rpc(f.path, desktop.ticket(undefined, {}, { exp: Date.now() - 1 })), /expired/);
  failure(await rpc(f.path, desktop.ticket(undefined, {}, { exp: Date.now() + 130_000 })), /120-second/);
  failure(await rpc(f.path, desktop.ticket(undefined, {}, { cwd: f.dir })), /worktree/);
  failure(await rpc(f.path, desktop.ticket(undefined, {}, { nonce: 'z'.repeat(32) })), /nonce/);
  for (const tool of ['cowork_remove_side', 'cowork_integrate', 'cowork_workspace']) {
    failure(await rpc(f.path, desktop.ticket(tool)), /not allowed/);
  }
  failure(await rpc(f.path, desktop.ticket('cowork_identity', { actor: 'real-pi', sessionId: 'real-pi' })), /parameters/);
  const bad = desktop.ticket('cowork_read', { id: '1' });
  failure(await rpc(f.path, bad), /parameters/);
  failure(await rpc(f.path, bad), /already used/);
  f.git('config', '--local', 'pi-cowork.enabled', 'false');
  const disabled = desktop.ticket();
  failure(await rpc(f.path, disabled), /disabled/);
  f.git('config', '--local', 'pi-cowork.enabled', 'true');
  await service.close();
  await f.start();
  failure(await rpc(f.path, first), /already used/);
  failure(await rpc(f.path, disabled), /already used/);
  failure(await rpc(f.path, 'x'.repeat(1024 * 1024) + '\n'), /1 MiB/);
  failure(await rpc(f.path, '{}\n{}\n'), /single JSON line/);
  failure(await rpc(f.path, '{}'), /newline/);
  // A live connection to the old inode cannot operate on a replacement checkout.
  const moved = join(f.dir, 'moved');
  renameSync(f.repo, moved);
  mkdirSync(f.repo);
  failure(await rpc(join(moved, '.git/pi-cowork-desktop.sock'), desktop.ticket()), /binding changed|worktree/i);
});

test('refuses foreign sockets and files and preserves changed bindings on shutdown', unix, async t => {
  const f = fixture(t);
  writeFileSync(f.path, 'keep me');
  await assert.rejects(f.start(), /unexpected existing/);
  assert.equal(readFileSync(f.path, 'utf8'), 'keep me');
  unlinkSync(f.path);
  const foreign = createServer();
  foreign.listen(f.path);
  await once(foreign, 'listening');
  try { await assert.rejects(f.start(), /unexpected existing/); assert(lstatSync(f.path).isSocket()); }
  finally { await new Promise<void>(resolve => foreign.close(() => resolve())); }
  const service = await f.start();
  await assert.rejects(f.start(), /already listening/);
  const desktop = signer(f.repo);
  const self = success(await rpc(f.path, desktop.ticket())).self;
  const board = f.board();
  board.register({ ...self, pid: process.ppid });
  failure(await rpc(f.path, desktop.ticket()), /binding changed/);
  unlinkSync(f.path);
  writeFileSync(f.path, 'replacement');
  await service.close();
  assert.equal(readFileSync(f.path, 'utf8'), 'replacement');
  assert.equal(board.sessionSide(self.sessionId)?.pid, process.ppid);
});

test('interactive watcher recovers its own socket after SIGKILL and releases the recovered mailbox on SIGTERM', unix, async t => {
  const f = fixture(t), desktop = signer(f.repo), first = desktop.ticket();
  let entry = publisher;
  if (!existsSync(resolve(import.meta.dirname, '../desktop/runtime/board.cjs'))) {
    buildDesktop(join(f.dir, 'desktop/runtime'));
    entry = join(f.dir, 'desktop-remote-board.mjs');
    copyFileSync(publisher, entry);
    symlinkSync(resolve(import.meta.dirname, '../desktop-ssh-service.ts'), join(f.dir, 'desktop-ssh-service.ts'));
  }
  async function watch() {
    const child = spawn(process.execPath, [entry, '--interact', '--watch', f.repo], { stdio: 'pipe' });
    const exited = once(child, 'exit');
    let stderr = '';
    child.stderr.on('data', b => { stderr += b; });
    t.after(async () => { if (child.exitCode === null && !child.signalCode) { child.kill('SIGKILL'); await exited; } });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        const reply = await rpc(f.path, desktop.ticket());
        return { child, exited, self: success(reply).self };
      } catch (err) {
        if (!['ENOENT', 'ECONNREFUSED'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
        await delay(25);
      }
    }
    assert.fail('Watcher failed to start: ' + stderr);
  }
  const one = await watch();
  assert.equal(JSON.parse(readFileSync(join(f.repo, '.pi-cowork-board.json'), 'utf8')).board.status, 'ready');
  success(await rpc(f.path, first));
  one.child.kill('SIGKILL');
  assert.deepEqual(await one.exited, [null, 'SIGKILL']);
  assert(lstatSync(f.path).isSocket());
  const two = await watch();
  assert.equal(two.self.id, one.self.id);
  assert.equal(two.self.pid, two.child.pid);
  failure(await rpc(f.path, first), /already used/);
  two.child.kill('SIGTERM');
  assert.deepEqual(await two.exited, [0, null]);
  assert(!existsSync(f.path));
  assert.equal(f.board().sessionSide(two.self.sessionId), undefined);
});

test('SIGHUP graceful reload preserves inherited SSH bindings and restarted watcher immediately adopts them without re-binding', unix, async t => {
  const f = fixture(t), desktop = signer(f.repo);
  buildDesktop(join(f.dir, 'desktop/runtime'));
  const entry = join(f.dir, 'desktop-remote-board.mjs');
  copyFileSync(publisher, entry);
  for (const name of ['desktop-ssh-service.ts', 'desktop-ssh-session.cjs', 'tools.ts', 'store.ts', 'types.ts',
    'channel.ts', 'repository.ts', 'workspaces.ts', 'integration.ts', 'integration-store.ts', 'instructions.ts',
    'resume.ts', 'user-notification.ts', 'board-side-actions.ts', 'board-branch-actions.ts', 'desktop-branch-board.ts']) {
    symlinkSync(resolve(import.meta.dirname, '..', name), join(f.dir, name));
  }
  symlinkSync(resolve(import.meta.dirname, '../agy'), join(f.dir, 'agy'));
  symlinkSync(resolve(import.meta.dirname, '../node_modules'), join(f.dir, 'node_modules'));

  const env = { ...process.env, PI_COWORK_BOARD_REFRESH_MS: '150', PI_COWORK_RELOAD_ON_CHANGE: '1' };
  const spawnWatcher = () => {
    const child = spawn(process.execPath, [entry, '--interact', '--watch', f.repo], { stdio: 'pipe', env });
    const exited = once(child, 'exit');
    let stderr = '';
    child.stderr.on('data', b => { stderr += b; });
    t.after(async () => { if (child.exitCode === null && !child.signalCode) { child.kill('SIGKILL'); await exited; } });
    return { child, exited, stderr: () => stderr };
  };
  const waitReady = async (w: ReturnType<typeof spawnWatcher>) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && w.child.exitCode === null) {
      if (existsSync(f.path) && existsSync(join(f.repo, '.pi-cowork-board.json'))) return;
      await delay(30);
    }
    assert.fail('Watcher failed to become ready: ' + w.stderr());
  };

  // 1. Start publisher #1 and inherit a live Desktop SSH session's mailbox.
  const one = spawnWatcher();
  await waitReady(one);
  const original = signer(f.repo);
  const target = success(await rpc(f.path, original.ticket('cowork_identity', { name: '视频转译侧' }))).self;
  const bound = success(await rpc(f.path, desktop.ticket('cowork_takeover', {
    from: target.id, expectedSessionId: target.sessionId, reason: 'User requested a replacement SSH session', force: true,
  }))).self;
  assert.equal(bound.id, target.id);
  assert.equal(bound.sessionId, `desktop:ssh:${desktop.key}`);
  assert.match(bound.id, /^desk_[0-9a-f]{16}$/);

  // 2. SIGHUP closes socket cleanly with exit 75 WITHOUT releasing the binding.
  one.child.kill('SIGHUP');
  assert.deepEqual(await one.exited, [75, null]);
  assert(!existsSync(f.path));
  assert.equal(f.board().sessionSide(bound.sessionId)?.id, bound.id, 'SIGHUP must preserve bound Desktop SSH side');

  // 3. Publisher #2 starts up, immediately adopts the preserved binding with its new PID,
  //    publishes sshBinding + alive: true, and accepts board actions without needing cowork_identity again.
  const two = spawnWatcher();
  await waitReady(two);
  const adopted = f.board().sessionSide(bound.sessionId);
  assert.equal(adopted?.id, bound.id);
  assert.equal(adopted?.name, '视频转译侧');
  assert.equal(adopted?.pid, two.child.pid);
  assert.equal(adopted?.clientKind, 'desktop');
  failure(await rpc(f.path, original.ticket()), /replaced.*takeover/i);
  let sideRow: any;
  const snapDeadline = Date.now() + 5000;
  while (Date.now() < snapDeadline) {
    const snap = JSON.parse(readFileSync(join(f.repo, '.pi-cowork-board.json'), 'utf8')).board;
    sideRow = snap.sides.find((s: any) => s.id === bound.id);
    if (sideRow) break;
    await delay(30);
  }
  assert.equal(sideRow?.alive, true);
  assert.equal(sideRow?.sshBinding, ssh.sshBoardBinding(bound.sessionId));
  assert.deepEqual(
    success(await rpc(f.path, desktop.ticket('cowork_desktop_board_action', {
      action: 'rename_side', target: { id: sideRow.id, version: sideRow.version }, name: '视频转译侧v2',
    }))),
    { ok: true },
  );

  // 4. Touching runtime/board.cjs triggers automatic binding-preserving reload (exit 75).
  writeFileSync(join(f.dir, 'desktop/runtime/board.cjs'), readFileSync(join(f.dir, 'desktop/runtime/board.cjs')));
  assert.deepEqual(await two.exited, [75, null]);
  assert.equal(f.board().sessionSide(bound.sessionId)?.name, '视频转译侧v2');
});

test('SSH supports block/unblock/action/reconcile, commit-less non-code completion, and exposes client capabilities', unix, async t => {
  const f = fixture(t);
  const origin = join(f.dir, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  f.git('remote', 'add', 'origin', origin);
  f.git('push', '-q', '-u', 'origin', 'main');
  await f.start();
  const piBoard = f.board();
  const cli = resolveSideIdentity({ board: piBoard, cwd: f.repo, sessionId: 'cli-peer', defaultName: 'CLI Peer' });
  const desktop = signer(f.repo);
  const call = async (tool: string, input = {}) => success(await rpc(f.path, desktop.ticket(tool, input)));

  const self = (await call('cowork_identity', { name: 'Bench SSH' })).self;
  assert.equal(self.supportsAutoResume, false);
  assert.equal(self.wakeMode, 'manual');
  assert.equal(self.capabilities.sshBridge, true);
  assert.equal(self.capabilities.blocking, true);
  assert.equal(self.capabilities.integration, false);

  const sides = (await call('cowork_sides')).sides;
  const cliRow = sides.find((s: any) => s.id === cli.id);
  const sshRow = sides.find((s: any) => s.id === self.id);
  assert.equal(cliRow.supportsAutoResume, true);
  assert.equal(sshRow.supportsAutoResume, false);

  // Omitting requiresIntegration over SSH defaults to false so self-owned non-code tasks self-close cleanly.
  const research = (await call('cowork_create', {
    subject: '5060 Ti ASR benchmark',
    body: 'Compare INT8 vs BF16 CER',
    items: ['Run eval script and record CER'],
  })).task;
  assert.equal(research.requiresIntegration, false);

  // cowork_block with explicit waitMode='external' + closeoutHint, then unblock.
  const blockedRes = await call('cowork_block', {
    id: research.id,
    waitMode: 'external',
    waitingFor: 'GPU driver download',
    reason: 'Waiting for CUDA wheel mirror to finish downloading',
  });
  assert.equal(blockedRes.task.block.external, true);
  assert.equal(blockedRes.closeoutHint.remainingActiveCount, 1);

  await call('cowork_unblock', { id: research.id, note: 'Wheel downloaded and verified' });
  await call('cowork_check', { id: research.id, item: 1, checked: true });

  // Commit-less non-code completion with artifactRef, followed by commit-less close!
  const completedRes = await call('cowork_complete', {
    id: research.id,
    artifactRef: 'reports/asr-5060ti.md',
    summary: 'CER 2.95% on INT8 vs 5.02% on 0.6B',
  });
  assert.equal(completedRes.task.state, 'completed');
  assert.equal(completedRes.task.commit, null);
  assert.equal(completedRes.task.artifactRef, 'reports/asr-5060ti.md');

  const closedRes = await call('cowork_close', { id: research.id, note: 'Benchmark report verified' });
  assert.equal(closedRes.task.state, 'closed');
  assert.equal(closedRes.closeoutHint.remainingActiveCount, 0);

  // Code tasks (explicit requiresIntegration=true) still strictly require a real Git commit.
  const codeTask = (await call('cowork_create', {
    subject: 'Real code fix',
    body: 'Fix parser',
    items: ['Patch code'],
    requiresIntegration: true,
  })).task;
  await call('cowork_check', { id: codeTask.id, item: 1, checked: true });
  failure(await rpc(f.path, desktop.ticket('cowork_complete', { id: codeTask.id, summary: 'Forgot commit' })), /real Git commit/);

  // cowork_action & cowork_reconcile are also available over SSH.
  const blockedWithAction = await call('cowork_block', {
    id: codeTask.id,
    waitMode: 'action',
    reason: 'Need CLI peer to verify fixture',
    internalAction: { owner: cli.id, action: 'Verify fixture', expectedResult: 'Fixture SHA' },
  });
  const actionId = blockedWithAction.task.block.action.id;
  const actionRead = await call('cowork_action', { id: actionId, operation: 'read' });
  assert.equal(actionRead.action.id, actionId);
  const reconciled = await call('cowork_reconcile', {});
  assert.ok(reconciled.reconciliation);
});


test('signed internal memory ingestion is session-scoped, replay-safe and not a model tool', unix, async t => {
  const f = fixture(t); const service = await f.start();
  const own = signer(f.repo), stranger = signer(f.repo);
  const self = success(await rpc(f.path, own.ticket())).self;
  const batch = { version: 1, logId: 'a'.repeat(64), identity: 'b'.repeat(64), startByte: 0, endByte: 128,
    messages: [{ messageId: 'desktop-m1', role: 'user', text: 'decision Authorization: Bearer secret' }] };
  const ticket = own.ticket('cowork_desktop_memory_ingest', batch);
  assert.equal(success(await rpc(f.path, ticket)).nextByte, 128);
  failure(await rpc(f.path, ticket), /already used/);
  assert.equal(success(await rpc(f.path, own.ticket('cowork_desktop_memory_ingest', batch))).duplicate, true);
  failure(await rpc(f.path, stranger.ticket('cowork_desktop_memory_ingest', batch)), /Bind/);
  failure(await rpc(f.path, own.ticket('cowork_desktop_memory_ingest', { ...batch, sideId: self.id })), /Invalid/);
  failure(await rpc(f.path, own.ticket('cowork_desktop_memory_ingest', { ...batch, endByte: 100000 })), /Invalid/);
  const status = success(await rpc(f.path, own.ticket('cowork_memory', { action: 'status' })));
  assert.equal(status.cursors.items[0].byteOffset, 128);
  assert.equal(status.compression.unbatched, 1);
  assert.equal(status.collection.hasGap, false);
  service.memoryTick();
  await new Promise(resolve => setTimeout(resolve, 10));
});
