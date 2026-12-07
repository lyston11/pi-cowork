import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { onPanelInvoke } = require('../desktop/main.cjs');
const { readRemoteBoard } = require('../desktop/remote-board.cjs');
const workspace = { path: 'remote-project:fixture', remote: { path: '/remote/repo', readOnly: true }, name: 'Fixture' };
const content = (date = new Date()) => JSON.stringify({ schema: 1, generatedAt: date.toISOString(), board: {
  status: 'ready', selfId: 'other-session', tasks: [{ id: 17 }], sides: [], branches: [] } });

test('SSH view reads only the active host snapshot, drops foreign identity and rechecks selection', async () => {
  let changed = false;
  let session = 'first';
  const calls = [];
  const api = { workspace: { get: async () => workspace }, session: { getActive: async () => ({ projectPath: workspace.path, sessionId: session }) },
    fs: { readPreview: async (...args) => { calls.push(args); if (changed) session = 'second'; return { kind: 'text', content: content() }; } } };
  globalThis.pi = api;
  try {
    const result = await onPanelInvoke('cowork.board.snapshot');
    assert.deepEqual(calls, [['.pi-cowork-board.json', { workspacePath: workspace.path }]]);
    assert.equal(result.project, 'Fixture'); assert.deepEqual(result.tasks, [{ id: 17 }]); assert.equal(result.selfId, undefined);
    changed = true;
    assert.deepEqual(await onPanelInvoke('cowork.board.snapshot'), { status: 'no-workspace' });
  } finally { delete globalThis.pi; }
});

test('SSH view handles missing, expired and invalid data without returning old tasks', async () => {
  const read = fn => readRemoteBoard({ fs: { readPreview: fn } }, workspace);
  assert.equal((await read(async () => { throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' }); })).status, 'remote-missing');
  assert.equal((await read(async () => ({ kind: 'text', content: content(new Date(0)) }))).status, 'remote-stale');
  await assert.rejects(read(async () => ({ kind: 'tooLarge' })), /Invalid/);
  await assert.rejects(read(async () => ({ kind: 'text', content: '{' })));
  await assert.rejects(read(async () => { throw new Error('PERMISSION_DENIED'); }), /PERMISSION_DENIED/);
});

test('SSH closeout and history round-trip with row caps and no published session or directory fields', async () => {
  const { serializeBoard } = await import('../desktop-remote-board.mjs');
  const privateFields = { sessionId: 'private-dir-or-binding', worktree: '/private-dir-or-binding' };
  const row = { name: 'feature', tip: 'a'.repeat(40), reason: '需核对归属', ...privateFields };
  const raw = serializeBoard({ status: 'ready', historySides: [{ id: 'prior', clientKind: 'pi', archived: true,
    totalTasks: 8, ...privateFields }], sideCounts: { currentTotal: 0, historyTotal: 1, historyArchivedCount: 1, historyUnarchivedCount: 0 },
    closeout: { main: { state: 'current', remoteTip: row.tip }, active: [row], archive: [], remote: [], totals: { active: 1, archive: 0, remote: 0 } } });
  assert(!raw.includes('private-dir-or-binding'));
  const read = value => readRemoteBoard({ fs: { readPreview: async () => ({ kind: 'text', content: value }) } }, workspace);
  const result = await read(raw);
  assert.equal(result.closeout.main.remoteTip, row.tip);
  assert.equal(result.closeout.active[0].reason, row.reason);
  assert.equal(result.historySides[0].totalTasks, 8);
  assert.equal(result.sideCounts.historyArchivedCount, 1);
  const invalid = JSON.parse(raw);
  invalid.board.closeout.active = Array(101).fill(row);
  await assert.rejects(read(JSON.stringify(invalid)), /Invalid/);
});
