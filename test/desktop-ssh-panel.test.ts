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
    assert.equal(JSON.parse(message.toString()).tool, 'cowork_identity');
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
