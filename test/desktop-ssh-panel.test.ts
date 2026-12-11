import assert from 'node:assert/strict';
import { verify, createPublicKey } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import plugin from '../desktop/main.cjs';
import ssh from '../desktop-ssh-session.cjs';

test('panel binds and signs side actions for the selected SSH chat', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-panel-bind-'));
  const workspace = { path: 'remote-project:test', name: 'project', remote: { path: '/repo' } };
  let active = 'chat-a', switched = false, interactive = true, upgraded = true;
  const tasks = [{ id: 17, subject: 'Existing task' }];
  const sides: { id: string; name: string; clientKind: string; sshBinding?: string }[] = [];
  const branchPreviews: object[] = [];
  globalThis.pi = { workspace: { get: async () => workspace }, plugin: { getDataPath: async () => dir },
    session: { getActive: async () => ({ sessionId: active, projectPath: workspace.path }) },
    fs: { readPreview: async () => {
      if (switched) active = 'chat-b';
      return { kind: 'text', content: JSON.stringify({ schema: 1, generatedAt: new Date().toISOString(), board: {
        status: 'ready', selfId: 'untrusted', tasks, branches: [],
        ...(interactive && { interactive: true }),
        ...(interactive && upgraded && { manageSides: true, manageBranches: true, branchPreviews }),
        sides: interactive && upgraded ? sides : sides.map(({ id, name, clientKind }) => ({ id, name, clientKind })) } }) };
    } } };
  try {
    const bind = () => plugin.onPanelInvoke('cowork.board.bind');
    assert.equal((await plugin.onPanelInvoke('cowork.board.snapshot')).selfId, undefined);
    const ticket = JSON.parse((await bind()).command.match(/'([^']+)'$/)[1]);
    const key = ssh.sessionKey(dir, '/repo', active, false);
    assert.equal(key.key, ticket.key);
    const message = Buffer.from(ticket.message, 'base64url');
    assert(verify(null, message, createPublicKey(key.privateKey), Buffer.from(ticket.signature, 'base64url')));
    const bindBody = JSON.parse(message.toString());
    assert.equal(bindBody.tool, 'cowork_identity');
    assert.deepEqual(bindBody.input, { bind: true });
    assert.equal(ssh.isSshSessionBound(dir, '/repo', active), false);
    const sideId = 'desk_0123456789abcdef';
    const side = { id: sideId, name: '视频转译侧', clientKind: 'desktop' };
    sides.push({ ...side, sshBinding: key.id });
    const closeout = { observedAt: Date.now(), main: { state: 'current' }, totals: { active: 0, archive: 0, remote: 0 },
      active: [], archive: [], remote: [] };
    branchPreviews.push({ binding: key.id, sideId, closeout });
    upgraded = false;
    const legacy = await plugin.onPanelInvoke('cowork.board.snapshot');
    assert.equal(legacy.remoteMode, 'legacy');
    assert.deepEqual(legacy.sides, [side]);
    assert.deepEqual(legacy.tasks, tasks);
    assert.equal(legacy.selfId, undefined);
    assert.equal(legacy.manageSides, undefined);
    assert.equal(legacy.manageBranches, undefined);
    await assert.rejects(bind(), /更新并重启/);
    await assert.rejects(plugin.onPanelInvoke('cowork.board.branchAction', {
      context: legacy.context, operation: { action: 'preview' },
    }), /更新并重启/);
    upgraded = true;
    const snapshot = await plugin.onPanelInvoke('cowork.board.snapshot');
    assert.equal(snapshot.remoteMode, 'interactive');
    assert.equal(snapshot.selfId, sideId);
    assert.equal(ssh.isSshSessionBound(dir, '/repo', active), true, 'snapshot syncs remote SSH binding into local hint state');
    assert.deepEqual(snapshot.branchPreview, closeout);
    assert.equal(snapshot.branchPreviews, undefined);
    const branch = await plugin.onPanelInvoke('cowork.board.branchAction', { context: snapshot.context, operation: { action: 'preview' } });
    const branchTicket = JSON.parse(branch.command.match(/'([^']+)'$/)[1]);
    assert.equal(JSON.parse(Buffer.from(branchTicket.message, 'base64url').toString()).tool, 'cowork_desktop_branch_action');
    assert.equal(snapshot.manageSides, true);
    const operation = { action: 'archive_side', target: { id: 'worker', version: 'a'.repeat(64) } };
    const manage = () => plugin.onPanelInvoke('cowork.board.sideAction', { context: snapshot.context, operation });
    const signed = JSON.parse((await manage()).command.match(/'([^']+)'$/)[1]);
    assert.equal(signed.key, key.key);
    const action = Buffer.from(signed.message, 'base64url');
    assert(verify(null, action, createPublicKey(key.privateKey), Buffer.from(signed.signature, 'base64url')));
    const body = JSON.parse(action.toString());
    assert.equal(body.tool, 'cowork_desktop_board_action');
    assert.equal(body.cwd, '/repo');
    assert.deepEqual(body.input, operation);
    active = 'chat-b';
    const other = await plugin.onPanelInvoke('cowork.board.snapshot');
    assert.equal(other.selfId, undefined);
    assert.equal(other.remoteMode, 'interactive');
    assert.equal(other.branchPreview, undefined);
    assert.notEqual(JSON.parse((await bind()).command.match(/'([^']+)'$/)[1]).key, key.key);
    active = 'chat-a'; switched = true;
    assert.deepEqual(await manage(), { status: 'no-workspace' });
    active = 'chat-a';
    assert.deepEqual(await bind(), { status: 'no-workspace' });
    switched = false; interactive = false;
    const readOnly = await plugin.onPanelInvoke('cowork.board.snapshot');
    assert.equal(readOnly.remoteMode, 'read-only');
    assert.equal(readOnly.selfId, undefined);
    assert.deepEqual(readOnly.tasks, tasks);
    await assert.rejects(bind(), /尚未启用/);
    await assert.rejects(plugin.onPanelInvoke('cowork.board.bind', { tool: 'cowork_create' }), /Unsupported/);
  } finally { delete globalThis.pi; rmSync(dir, { recursive: true, force: true }); }
});

test('panel executes SSH bind and side actions directly over loopback TCP when reachable and falls back to command when unreachable', { skip: process.platform === 'win32' }, async () => {
  const { execFileSync } = await import('node:child_process');
  const { realpathSync } = await import('node:fs');
  const { startDesktopSshService } = await import('../desktop-ssh-service.ts');
  const { readBoard } = await import('../desktop-board.ts');
  const { serializeBoard } = await import('../desktop-remote-board.mjs');
  const { resolveChannel } = await import('../channel.ts');
  const { HandoffStore } = await import('../store.ts');
  const { resolveSideIdentity } = await import('../tools.ts');

  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-direct-ssh-')));
  const repo = join(rootDir, 'repo');
  const stateDir = join(rootDir, 'state');
  const dataDir = join(rootDir, 'plugin-data');
  const oldState = process.env.PI_COWORK_STATE_DIR;
  process.env.PI_COWORK_STATE_DIR = stateDir;
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, 'config', '--local', 'pi-cowork.enabled', 'true']);
  execFileSync('git', ['-C', repo, '-c', 'user.email=pi@example.invalid', '-c', 'user.name=Pi', 'commit', '--allow-empty', '-m', 'init']);

  let mutatedCount = 0;
  const service = await startDesktopSshService(repo, { onMutated: () => { mutatedCount += 1; } });
  const store = new HandoffStore(resolveChannel(repo).rootDir);
  const worker = resolveSideIdentity({ board: store, cwd: repo, sessionId: 'agy:worker', defaultName: 'Worker' });
  const workspace = { path: 'remote-project:wsl', name: 'repo', remote: { path: repo } };
  const sessionId = 'chat-direct-1';

  globalThis.pi = {
    workspace: { get: async () => workspace },
    plugin: { getDataPath: async () => dataDir },
    session: { getActive: async () => ({ sessionId, projectPath: workspace.path }) },
    fs: {
      readPreview: async () => ({
        kind: 'text',
        size: 4096,
        content: serializeBoard({
          ...readBoard(repo, ''),
          interactive: true,
          manageSides: true,
          manageBranches: true,
          rpc: service.rpc,
          branchPreviews: service.branchPreviews(),
        }),
      }),
    },
  };

  try {
    assert(service.rpc && service.rpc.port > 0, 'loopback RPC endpoint should start');
    assert.equal(await ssh.pingRemoteRpc(service.rpc), true);
    assert.equal(await ssh.pingRemoteRpc({ port: service.rpc.port, id: '0'.repeat(32) }), false);

    // 1. Snapshot detects directSsh=true and strips internal rpc coordinates from renderer payload.
    const snapBefore = await plugin.onPanelInvoke('cowork.board.snapshot');
    assert.equal(snapBefore.directSsh, true);
    assert.equal(snapBefore.rpc, undefined);
    assert.equal(snapBefore.selfId, undefined);

    // 2. TCP rejects tickets missing matching serviceId without mutating state.
    const keyDraft = ssh.sessionKey(dataDir, repo, sessionId, true);
    const badServiceTicket = ssh.requestTicket(keyDraft, repo, 'cowork_identity', { bind: true }, { serviceId: 'f'.repeat(32) });
    const badReply = await ssh.callRemoteRpc(service.rpc, badServiceTicket);
    assert.equal(badReply.ok, false);
    assert.equal(badReply.transportError, true);

    // 3. cowork.board.bind executes directly (no command string!), updates local bound hint, and triggers onMutated.
    const bound = await plugin.onPanelInvoke('cowork.board.bind', { name: '直连侧' });
    assert.equal(bound.ok, true);
    assert.equal(bound.command, undefined);
    assert.equal(bound.self.name, '直连侧');
    assert.equal(ssh.isSshSessionBound(dataDir, repo, sessionId), true);
    assert(mutatedCount >= 1);

    // 4. Direct sideAction (rename worker, then archive self) executes immediately with zero copy-paste command.
    const snapBound = await plugin.onPanelInvoke('cowork.board.snapshot');
    assert.equal(snapBound.selfId, bound.self.id);
    const workerRow = snapBound.sides.find((s: any) => s.id === worker.id);
    const selfRow = snapBound.sides.find((s: any) => s.id === bound.self.id);
    assert(workerRow && selfRow);

    const renameRes = await plugin.onPanelInvoke('cowork.board.sideAction', {
      context: snapBound.context,
      operation: { action: 'rename_side', target: { id: workerRow.id, version: workerRow.version }, name: '新名称' },
    });
    assert.deepEqual(renameRes, { ok: true });
    assert.equal(store.sessionSide(worker.sessionId)?.name, '新名称');

    const archiveSelfRes = await plugin.onPanelInvoke('cowork.board.sideAction', {
      context: snapBound.context,
      operation: { action: 'archive_side', target: { id: selfRow.id, version: selfRow.version } },
    });
    assert.deepEqual(archiveSelfRes, { ok: true });
    assert.equal(store.isSideArchived(bound.self.id), true);
    assert.equal(ssh.isSshSessionBound(dataDir, repo, sessionId), false, 'archiving self clears local SSH bound hint');

    // 5. After TCP service stops (unreachable remote), bind gracefully falls back to returning a signed command.
    await service.close();
    const fallbackBind = await plugin.onPanelInvoke('cowork.board.bind');
    assert.equal(typeof fallbackBind.command, 'string');
    assert.match(fallbackBind.command, /pi-cowork-ssh/);
  } finally {
    delete globalThis.pi;
    await service.close().catch(() => {});
    store.close();
    if (oldState === undefined) delete process.env.PI_COWORK_STATE_DIR;
    else process.env.PI_COWORK_STATE_DIR = oldState;
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('missing SSH publisher offers an explicit in-chat connection without prompting on passive reads', async () => {
  const workspace = { path: 'remote-project:bootstrap', remote: { path: '/repo' } };
  let active = 'chat-a', switched = false, stale = false;
  const calls: any[] = [];
  globalThis.pi = {
    workspace: { get: async () => workspace },
    session: { getActive: async () => ({ sessionId: active, projectPath: workspace.path }) },
    fs: { readPreview: async () => {
      if (switched) active = 'chat-b';
      if (stale) return { kind: 'text', content: JSON.stringify({ schema: 1, generatedAt: new Date(0).toISOString(), board: {} }) };
      throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' });
    } },
    desktop: { invoke: async (request: any) => { calls.push(request); } },
  };
  try {
    const snapshot = await plugin.onPanelInvoke('cowork.board.snapshot');
    assert.equal(snapshot.status, 'remote-missing');
    assert.equal(snapshot.canBind, true);
    assert.deepEqual(calls, [], 'opening a board never starts a model turn or registers an identity');
    assert.deepEqual(await plugin.onPanelInvoke('cowork.board.bind', { name: '手机采集侧' }), { ok: true, queued: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].operation, 'agent/prompt');
    assert.equal(calls[0].args[0].sessionId, 'chat-a');
    assert.match(calls[0].args[0].content, /cowork_identity.*"bind":true.*手机采集侧/);
    assert.match(calls[0].args[0].content, /不要 git init/);
    stale = true;
    assert.equal((await plugin.onPanelInvoke('cowork.board.snapshot')).canBind, true);
    switched = true;
    assert.deepEqual(await plugin.onPanelInvoke('cowork.board.bind'), { status: 'no-workspace' });
    assert.equal(calls.length, 1, 'switching chats cannot prompt the previous selection');
    switched = false;
    globalThis.pi.desktop.invoke = async () => { throw new Error('PERMISSION_DENIED'); };
    await assert.rejects(plugin.onPanelInvoke('cowork.board.bind'), /PERMISSION_DENIED/);
  } finally { delete globalThis.pi; }
});
