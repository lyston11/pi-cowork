import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { HandoffStore } from '../store.ts';
import { IntegrationQueue } from '../integration-store.ts';
import type { Side } from '../types.ts';

const owner: Side = { id: 'owner', sessionId: 'owner-session', name: 'owner', pid: process.pid, worktree: '/owner', branch: 'task/owner' };
const old: Side = { ...owner, id: 'old', sessionId: 'old-session', name: 'old', pid: 2147483647 };
const commit = 'a'.repeat(40);
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'pi-cowork-removal-')), store = new HandoffStore(root);
  store.register(owner); store.register(old);
  return { root, store, close() { store.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('removing a stopped side hides discovery, preserves closed history and survives reload without resurrection', () => {
  const f = fixture();
  try {
    const task = f.store.create({ to: old.id, subject: 'completed task', body: 'preserve history', items: ['done'] }, owner.id);
    f.store.check(task.id, old.id, 1, true); f.store.complete(task.id, old.id, commit, 'delivered'); f.store.closeTask(task.id, owner.id, commit, 'reviewed');
    const before = f.store.read(task.id, owner.id);
    assert(f.store.removeSide(owner, old.id, old.sessionId, 'User requested deletion').removedAt);
    assert.equal(f.store.sides().some(side => side.id === old.id), false);
    assert.equal(f.store.sidePage({ query: old.id }).sides.length, 0);
    assert.deepEqual(f.store.read(task.id, owner.id).events, before.events);
    assert.equal(f.store.read(task.id, owner.id).assignee.name, old.name);
    const snapshot = f.store.listForHumanUi();
    assert.equal(snapshot.tasks[0].assignee.name, old.name);
    assert.throws(() => f.store.create({ to: old.id, subject: 'new', body: 'no', items: ['no'] }, owner.id), /Assignee not found/);
    assert.throws(() => f.store.setResumeEnabled(old.id, true), /removed/);
    assert.equal(f.store.acquireResume(old.id, old.sessionId, 'new-consumer'), false);
    assert.throws(() => f.store.register(old), /removed/);
    assert.throws(() => f.store.reopen(task.id, owner.id, 'must not reopen a closed task'), /completed task/);
    f.store.close();
    const restarted = new HandoffStore(f.root);
    try {
      assert.equal(restarted.db.prepare('SELECT session_id FROM handoff_side_bindings WHERE side_id=?').get(old.id)?.session_id, null);
      assert.equal(restarted.sides().length, 1);
      assert.equal(restarted.sidePage().sides.length, 1);
      assert.equal(restarted.read(task.id, old.id).state, 'closed');
      const legacy = new DatabaseSync(restarted.dbPath);
      try {
        assert.throws(() => legacy.prepare('UPDATE handoff_sides SET name=? WHERE id=?').run('resurrect', old.id), /removed/);
        assert.throws(() => legacy.exec('DELETE FROM handoff_side_removals'), /append-only/);
      } finally { legacy.close(); }
    } finally { restarted.close(); }
  } finally { f.close(); }
});

test('archive keeps unfinished work and live workspaces, rejects stale ownership and preserves peer rights', () => {
  const f = fixture();
  try {
    f.store.register({ ...old, pid: process.pid });
    const unfinished = f.store.create({ to: old.id, subject: 'unfinished', body: 'keep', items: ['done'] }, owner.id);
    const delivered = f.store.create({ to: old.id, subject: 'delivered', body: 'keep', items: ['done'] }, owner.id);
    const sent = f.store.create({ to: owner.id, subject: 'sent', body: 'keep', items: ['done'] }, old.id);
    f.store.check(delivered.id, old.id, 1, true);
    const before = f.store.complete(delivered.id, old.id, commit, 'delivered');
    const blocked = f.store.block(sent.id, owner.id, 'Need peer evidence', old.id, [], undefined, undefined,
      { owner: old.id, action: 'Check evidence', expectedResult: 'Return the receipt' });
    f.store.db.prepare("INSERT INTO handoff_workspaces(id,repo,target_key,owner,path,branch,base,tasks_json,at) VALUES('w','repo','target',?,'/workspace','task/w',?,'[]','now')").run(old.id, commit);
    assert(f.store.acquireResume(old.id, old.sessionId, 'live-consumer'));
    assert.throws(() => f.store.removeSide(owner, old.id, 'outdated-session', 'delete'), /ownership changed/);
    assert.equal(f.store.resumeStatus(old.id).enabled, true);
    const archived = f.store.removeSide(owner, old.id, old.sessionId, 'delete');
    assert(archived.removedAt);
    assert.equal(f.store.removeSide(owner, old.id, old.sessionId, 'duplicate').removedAt, archived.removedAt);
    assert.equal(f.store.sidePage({ scope: 'history', query: old.id }).sides[0].removedAt, archived.removedAt);
    assert.equal(f.store.resumeStatus(old.id).enabled, false);
    const lease = f.store.db.prepare('SELECT consumer,lease_until FROM handoff_resume_state WHERE side_id=?').get(old.id);
    assert.deepEqual({ ...lease }, { consumer: null, lease_until: 0 });
    assert.equal(f.store.sideForHumanUi(old.id).workspaces, 1);
    assert.equal(f.store.read(unfinished.id, owner.id).state, 'open');
    assert.deepEqual(f.store.read(delivered.id, owner.id).events, before.events);
    assert.equal(f.store.blockerAction(blocked.block!.action!.id, owner.id).ownerAvailability, 'archived');
    assert.throws(() => f.store.reopen(delivered.id, owner.id, 'return'), /archived side/);
    assert.throws(() => f.store.check(unfinished.id, old.id, 1, true), /Archived sides/);
    const pending = f.store.resumeStatus(old.id).pendingEvents;
    assert.equal(f.store.closeTask(delivered.id, owner.id, commit, 'reviewed').state, 'closed');
    assert.equal(f.store.resumeStatus(old.id).pendingEvents, pending);
  } finally { f.close(); }
});

test('an archived creator cannot enqueue work but its previously approved integration can finish', () => {
  const f = fixture(), queue = new IntegrationQueue(f.store);
  try {
    const task = f.store.create({ to: owner.id, subject: 'code', body: 'keep', items: ['done'], requiresIntegration: true }, old.id);
    f.store.check(task.id, owner.id, 1, true);
    f.store.complete(task.id, owner.id, commit, 'delivered');
    const input = { taskId: task.id, actor: old.id, commit, repo: 'repo', remoteFingerprint: 'remote',
      reviewedBase: 'b'.repeat(40), checks: [{ command: 'true', args: [] }], note: 'approved' };
    const job = queue.enqueue(input);
    f.store.removeSide(owner, old.id, old.sessionId, 'archive');
    assert.throws(() => queue.enqueue(input), /Archived sides/);
    assert.equal(queue.claim('repo')?.jobId, job.jobId);
    queue.finish(job.jobId, 'pushed', 'finished', 'c'.repeat(40));
    assert.equal(f.store.read(task.id, owner.id).integration?.state, 'pushed');
  } finally { queue.close(); f.close(); }
});

test('a current side archives itself and releases its live consumer atomically', () => {
  const f = fixture();
  try {
    assert(f.store.acquireResume(owner.id, owner.sessionId, 'consumer'));
    assert(f.store.removeSide(owner, owner.id, owner.sessionId, 'delete me').removedAt);
    assert.equal(f.store.resumeStatus(owner.id).enabled, false);
    assert.equal(f.store.sessionSide(owner.sessionId)?.removedAt != null, true);
    assert.equal(f.store.db.prepare('SELECT session_id FROM handoff_side_bindings WHERE side_id=?').get(owner.id)?.session_id, null);
    assert.throws(() => f.store.register(owner), /removed/);
  } finally { f.close(); }
});

test('restoring an archived side appends lifecycle audit, allows resume/takeover and re-archiving without deleting removal history', () => {
  const f = fixture();
  try {
    const archived = f.store.removeSide(owner, old.id, old.sessionId, 'Archived by mistake');
    assert.ok(archived.removedAt);
    assert.equal(f.store.isSideArchived(old.id), true);
    assert.throws(() => f.store.register(old), /removed/);

    const restored = f.store.restoreSide(owner, old.id, 'User asked to restore');
    assert.equal(restored.removedAt, undefined);
    assert.equal(f.store.isSideArchived(old.id), false);
    assert.equal(f.store.sides().some(s => s.id === old.id), true, 'restored side should immediately return to current bindings');
    assert.equal(f.store.resumeStatus(old.id).enabled, true);

    // Restored side can re-register (resume its session) and receive tasks again.
    f.store.register({ ...old, pid: process.pid });
    assert.equal(f.store.sides().some(s => s.id === old.id), true);
    const task = f.store.create({ to: old.id, subject: 'back in action', body: 'restored', items: ['ok'] }, owner.id);
    assert.equal(task.assignee.id, old.id);

    // Can also be archived a second time without hitting PRIMARY KEY conflict on handoff_side_removals.
    const reArchived = f.store.removeSide(owner, old.id, old.sessionId, 'Archived again later');
    assert.ok(reArchived.removedAt);
    assert.equal(f.store.isSideArchived(old.id), true);
    assert.throws(() => f.store.register(old), /removed/);

    // Original append-only audit guarantees remain intact.
    const db = new DatabaseSync(f.store.dbPath);
    try {
      assert.throws(() => db.exec('DELETE FROM handoff_side_removals'), /append-only/);
      assert.throws(() => db.exec('DELETE FROM handoff_side_lifecycle'), /append-only/);
      const actions = db.prepare('SELECT action FROM handoff_side_lifecycle WHERE side_id=? ORDER BY seq').all(old.id).map((r: any) => r.action);
      assert.deepEqual(actions, ['archive', 'restore', 'archive']);
    } finally { db.close(); }
  } finally { f.close(); }
});
