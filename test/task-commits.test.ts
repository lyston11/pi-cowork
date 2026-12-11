import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, rmSync, renameSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HandoffStore } from '../store.ts';
import { WorkspaceLedger } from '../workspaces.ts';
import { createCoworkTools, runWorkspaceAudit } from '../tools.ts';
import { IntegrationQueue } from '../integration-store.ts';
import { IntegrationWorker, integrationRepository } from '../integration.ts';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cowork-commits-')), repo = join(root, 'repo'), remote = join(root, 'remote.git');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(root, 'init', '--bare', '--initial-branch=main', remote); git(root, 'clone', remote, repo);
  git(repo, 'config', 'user.name', 'Commit test'); git(repo, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(repo, 'base'), 'base\n'); git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base'); git(repo, 'push', 'origin', 'main');
  const base = git(repo, 'rev-parse', 'HEAD'), path = join(root, 'work'); git(repo, 'worktree', 'add', '-b', 'task/test', path, base);
  const store = new HandoffStore(join(root, 'state')), ledger = new WorkspaceLedger(store), db = new DatabaseSync(store.dbPath);
  for (const id of ['a', 'b', 'c']) store.register({ id, name: id, sessionId: id, pid: 2147483000, worktree: repo, branch: 'main' });
  const task = (code = true) => store.create({ to: 'b', subject: 'task', body: 'authorized work', items: ['done'], requiresIntegration: code }, 'a');
  const runtime: any = { cwd: repo, board: () => store, identity: () => store.sides().find(s => s.id === 'b') };
  const call = (name: string, input: any) => createCoworkTools().find(t => t.name === name)!.execute(input, runtime);
  let n = 0;
  const commit = (subject: string) => { const file = `file-${++n}`; writeFileSync(join(path, file), `${subject}\n`); git(path, 'add', file); git(path, 'commit', '-m', subject); return git(path, 'rev-parse', 'HEAD'); };
  const rows = () => db.prepare('SELECT * FROM handoff_task_commits ORDER BY rowid').all();
  return { root, repo, path, remote, base, git, store, ledger, db, task, call, runtime, commit, rows,
    close() { db.close(); ledger.close(); store.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('three commits are captured once in order with metadata; no commit produces no rows or hooks', async () => {
  const f = fixture(); try {
    const task = f.task();
    const hooks = join(f.repo, '.git', 'hooks');
    const before = readdirSync(hooks).map(n => [n, readFileSync(join(hooks, n), 'utf8')]);
    const w = await f.ledger.register(f.path, 'b', [task.id]);
    assert.equal(f.rows().length, 0);
    const oids = [f.commit('one'), f.commit('two'), f.commit('three')];
    await f.call('cowork_check', { id: task.id, item: 1, checked: true });
    const commits = f.store.taskCommits(task.id, 'a');
    assert.deepEqual(commits.map(c => c.commitOid), oids);
    assert.deepEqual(commits.map(c => c.parentOids[0]), [f.base, ...oids.slice(0, 2)]);
    assert.ok(commits.every(c => c.workspaceId === w.id && c.sideId === 'b' && !c.isSuperseded));
    assert.deepEqual(commits[0].filesStat, [{ path: 'file-1', added: 1, deleted: 0 }]);
    assert.equal(commits[0].author, 'Commit test <test@example.invalid>');
    assert.match(commits[0].authoredAt, /^\d{4}-/);
    await f.ledger.collectCommits(f.repo, 'b'); await f.ledger.register(f.path, 'b', [task.id]);
    assert.equal(f.rows().length, 3);
    assert.equal((await f.call('cowork_read', { id: task.id })).details.commits instanceof Array, true);
    assert.throws(() => f.store.taskCommits(task.id, 'c'), /visible|participant|permission|access|task/i);
    assert.deepEqual(readdirSync(hooks).map(n => [n, readFileSync(join(hooks, n), 'utf8')]), before);
  } finally { f.close(); }
});

test('multi-task titles attribute exactly one task; delivery claims only pending nodes within frozen tip', async () => {
  const f = fixture(); try {
    const a = f.task(), b = f.task(), w = await f.ledger.register(f.path, 'b', [a.id, b.id]);
    const one = f.commit(`implement #${a.id}`), two = f.commit(`implement #${b.id}`), pending = f.commit('unlabelled shared work');
    const ambiguous = f.commit(`touch #${a.id} and #${b.id}`), later = f.commit('after frozen tip');
    await f.ledger.collectCommits(f.repo, 'b');
    assert.deepEqual(f.rows().map(r => r.task_id), [a.id, b.id, null, null, null]);
    f.store.check(a.id, 'b', 1, true);
    const d = await f.ledger.snapshot(f.path, 'b', a.id, ambiguous);
    assert.deepEqual(d.commits, [one, two, pending, ambiguous]);
    assert.deepEqual(f.rows().map(r => r.task_id), [a.id, b.id, a.id, a.id, null]);
    assert.deepEqual(f.store.taskCommits(a.id, 'b').map(r => r.deliveryId), [d.id, d.id, d.id]);
    assert.equal(f.store.taskCommits(b.id, 'b')[0].deliveryId, null);
    assert.equal(f.rows().find(r => r.commit_oid === later)!.workspace_id, w.id);
    await f.ledger.snapshot(f.path, 'b', a.id, ambiguous);
    assert.equal(f.rows().length, 5);
  } finally { f.close(); }
});

test('amend and rebase retain original nodes and Git objects with superseded markers', async () => {
  const f = fixture(); try {
    const task = f.task(), w = await f.ledger.register(f.path, 'b', [task.id]);
    const first = f.commit('first'), second = f.commit('second'); await f.ledger.collectCommits(f.repo, 'b');
    f.git(f.path, 'commit', '--amend', '-m', 'second amended');
    const amended = f.git(f.path, 'rev-parse', 'HEAD'); await f.ledger.collectCommits(f.repo, 'b');
    assert.equal(f.store.taskCommits(task.id, 'b').find(r => r.commitOid === second)!.isSuperseded, true);
    f.git(f.path, 'reset', '--hard', f.base); f.commit('new parent');
    f.git(f.path, 'cherry-pick', first, amended); const rebased = f.git(f.path, 'rev-parse', 'HEAD');
    await f.ledger.collectCommits(f.repo, 'b');
    const rows = f.store.taskCommits(task.id, 'b');
    assert.ok([first, second, amended].every(oid => rows.find(r => r.commitOid === oid)!.isSuperseded));
    assert.equal(rows.find(r => r.commitOid === rebased)!.isSuperseded, false);
    f.git(f.path, 'reflog', 'expire', '--expire=now', '--all'); f.git(f.path, 'gc', '--prune=now');
    for (const oid of [first, second, amended]) assert.equal(f.git(f.path, 'rev-parse', `refs/pi-cowork/observed/${w.id}/${oid}`), oid);
    assert.equal(f.git(f.path, 'show', `${second}:file-2`), 'second');
    await f.ledger.collectCommits(f.repo, 'b'); assert.equal(f.rows().length, rows.length);
  } finally { f.close(); }
});

test('reply, block, complete, register and audit reuse scans; no-commit materials stay empty', async () => {
  const f = fixture(); try {
    const t = f.task(false), noCommit = f.task(false);
    const first = f.commit('before register');
    const w = await f.ledger.register(f.path, 'b', [t.id]);
    assert.equal(f.rows()[0].commit_oid, first);
    f.commit('reply checkpoint'); await f.call('cowork_reply', { id: t.id, message: 'progress', idempotencyKey: 'reply' });
    assert.equal(f.rows().length, 2);
    f.commit('block checkpoint'); await f.call('cowork_block', { id: t.id, reason: 'external input unavailable', waitingFor: 'external system', external: true });
    assert.equal(f.rows().length, 3); f.store.unblock(t.id, 'b', 'input recovered');
    f.commit('audit checkpoint');
    await runWorkspaceAudit({ cwd: f.repo, self: f.store.sides().find(s => s.id === 'b')!, board: () => f.store });
    assert.equal(f.rows().length, 4);
    f.store.check(t.id, 'b', 1, true); const last = f.commit('complete checkpoint');
    await f.call('cowork_complete', { id: t.id, commit: last, summary: 'material done', workspaceId: w.id });
    assert.equal(f.rows().length, 5); assert.ok(f.rows().every(r => r.source_kind === 'delivery' && r.task_id === t.id));
    assert.equal(f.git(f.path, 'rev-parse', `refs/pi-cowork/materials/${t.id}/${last}`), last);
    f.store.check(noCommit.id, 'b', 1, true);
    await f.call('cowork_complete', { id: noCommit.id, summary: 'discussion only' });
    assert.deepEqual(f.store.taskCommits(noCommit.id, 'b'), []);
    const explicit = f.task(false); await f.ledger.preserveMaterial(f.repo, 'b', explicit.id, f.base);
    assert.deepEqual(f.store.taskCommits(explicit.id, 'b').map(c => c.commitOid), [f.base]);
  } finally { f.close(); }
});

test('failed scans preserve watermark and normal task action, recover on the next action', async () => {
  const f = fixture(); try {
    const task = f.task(), w = await f.ledger.register(f.path, 'b', [task.id]);
    f.git(f.path, 'checkout', '-b', 'wrong'); const oid = f.commit('not in registered branch');
    const result = await f.call('cowork_check', { id: task.id, item: 1, checked: true });
    assert.equal(f.store.read(task.id, 'b').items[0].checked, true);
    assert.equal((result.details.commitCollectionErrors as any[]).length, 1); assert.equal(f.rows().length, 0);
    assert.equal(f.db.prepare('SELECT head_oid FROM handoff_commit_watermarks WHERE workspace_id=?').get(w.id)!.head_oid, f.base);
    f.git(f.path, 'checkout', 'task/test'); f.git(f.path, 'merge', '--ff-only', 'wrong');
    await f.call('cowork_reply', { id: task.id, message: 'recovered', idempotencyKey: 'recovery' });
    assert.deepEqual(f.store.taskCommits(task.id, 'b').map(c => c.commitOid), [oid]);
    assert.deepEqual(await f.ledger.collectCommits(f.repo, 'a'), []);
  } finally { f.close(); }
});

test('pushed integration records merge node without duplicating the work/delivery chain', async () => {
  const f = fixture(), queue = new IntegrationQueue(f.store); let worker: IntegrationWorker | undefined;
  try {
    const task = f.task(); await f.ledger.register(f.path, 'b', [task.id]);
    const first = f.commit('first'), last = f.commit('last'); f.store.check(task.id, 'b', 1, true);
    const d = await f.ledger.snapshot(f.path, 'b', task.id, last); f.store.complete(task.id, 'b', last, 'done', d.id);
    const target = integrationRepository(f.repo), checks = [{ command: process.execPath, args: ['-e', 'process.exit(0)'] }];
    const policy = await f.ledger.configure(f.repo, 'a', f.base, checks, 'baseline');
    const job = queue.enqueue({ taskId: task.id, actor: 'a', commit: last, repo: target.repo, remoteFingerprint: target.fingerprint,
      targetKey: target.targetKey, reviewedBase: d.base, checks, policyRevision: policy!.revision, deliveryId: d.id, approvedCommits: d.commits, note: 'reviewed' });
    worker = new IntegrationWorker(f.store, target.repo); await worker.tick(); await worker.stop(); worker = undefined;
    const receipt = queue.read(job.jobId); assert.equal(receipt.state, 'pushed', receipt.note);
    const rows = f.store.taskCommits(task.id, 'a'); assert.deepEqual(rows.map(c => c.commitOid), [first, last, receipt.mainCommit]);
    assert.deepEqual(rows.map(c => c.sourceKind), ['delivery', 'delivery', 'integration']);
    f.ledger.recordIntegration(f.repo, 'a', task.id, receipt.mainCommit!, d.id); assert.equal(f.rows().length, 3);
  } finally { await worker?.stop(); queue.close(); f.close(); }
});


test('local-only repositories do not report collection errors on ordinary task actions', async () => {
  const f = fixture(); try {
    f.git(f.repo, 'remote', 'remove', 'origin');
    const task = f.task(false);
    const check = await f.call('cowork_check', { id: task.id, item: 1, checked: true });
    const reply = await f.call('cowork_reply', { id: task.id, message: 'local research', idempotencyKey: 'local-only' });
    const block = await f.call('cowork_block', { id: task.id, reason: 'external result pending', waitingFor: 'external system', external: true });
    f.store.unblock(task.id, 'b', 'result available');
    const complete = await f.call('cowork_complete', { id: task.id, summary: 'local research complete', commit: f.base });
    for (const result of [check, reply, block, complete]) assert.equal(result.details.commitCollectionErrors, undefined);
    assert.deepEqual(f.store.taskCommits(task.id, 'b').map(c => c.commitOid), [f.base]);
    // Existing registrations continue to scan locally even if their remote is later removed.
    f.git(f.repo, 'remote', 'add', 'origin', f.remote);
    const next = f.task(); await f.ledger.register(f.path, 'b', [next.id]);
    f.git(f.repo, 'remote', 'remove', 'origin'); const oid = f.commit('local registered work');
    assert.deepEqual(await f.ledger.collectCommits(f.repo, 'b'), []);
    assert.deepEqual(f.store.taskCommits(next.id, 'b').map(c => c.commitOid), [oid]);
  } finally { f.close(); }
});

test('symlinked common Git directory uses one canonical identity for scans, materials and integrations', async () => {
  const f = fixture(); try {
    const gitDir = join(f.repo, '.git'), storage = join(f.root, 'git-storage');
    renameSync(gitDir, storage); symlinkSync(storage, gitDir, 'dir');
    const task = f.task(false), w = await f.ledger.register(f.path, 'b', [task.id]);
    assert.equal(w.repo, storage);
    assert.notEqual(f.git(f.repo, 'rev-parse', '--git-common-dir'), storage, 'fixture exercises the relative, symlinked common-dir entry');
    const first = f.commit('first via symlink'), last = f.commit('second via symlink');
    assert.deepEqual(await f.ledger.collectCommits(f.repo, 'b'), []);
    await f.ledger.preserveMaterial(f.path, 'b', task.id, last);
    const commits = f.store.taskCommits(task.id, 'b');
    assert.deepEqual(commits.map(c => c.commitOid), [first, last]);
    assert.ok(commits.every(c => c.repo === storage && c.workspaceId === w.id && c.sourceKind === 'delivery'));
    f.ledger.recordIntegration(f.repo, 'a', task.id, last);
    assert.equal(f.store.taskCommits(task.id, 'a').at(-1)!.repo, storage);
  } finally { f.close(); }
});


test('revision feed captures insert, delivery attribution and actual metadata changes once, without resume wakes', async () => {
  const f = fixture();
  try {
    const first = f.task(), second = f.task();
    f.store.check(first.id, 'b', 1, true);
    await f.ledger.register(f.path, 'b', [first.id, second.id]);
    const oid = f.commit('unattributed observation');
    const wakes = f.db.prepare('SELECT * FROM handoff_resume_events').all();
    await f.ledger.collectCommits(f.repo, 'b');
    let page = f.store.memoryEvidencePage('b', 'commits');
    assert.equal(page.length, 1); assert.equal(page[0].change_kind, 'insert'); assert.equal(page[0].task_id, null);
    assert.equal(page[0].commit_oid, oid); assert.equal(page[0].ledger_id, f.rows()[0].id);
    const position = Number(page[0].position), ledger = page[0].ledger_id;
    await f.ledger.collectCommits(f.repo, 'b');
    assert.deepEqual(f.store.memoryEvidencePage('b', 'commits', position), []);
    const delivery = await f.ledger.snapshot(f.path, 'b', first.id, oid);
    page = f.store.memoryEvidencePage('b', 'commits', position);
    assert.equal(page.length, 1); assert.equal(page[0].change_kind, 'update'); assert.equal(page[0].task_id, first.id);
    assert.equal(page[0].source_kind, 'delivery'); assert.equal(page[0].delivery_id, delivery.id); assert.equal(page[0].ledger_id, ledger);
    const attributedPosition = Number(page[0].position);
    await f.ledger.snapshot(f.path, 'b', first.id, oid);
    assert.deepEqual(f.store.memoryEvidencePage('b', 'commits', attributedPosition), []);
    f.db.prepare('UPDATE handoff_task_commits SET is_superseded=1 WHERE id=?').run(ledger);
    f.db.prepare('UPDATE handoff_task_commits SET is_superseded=1 WHERE id=?').run(ledger);
    page = f.store.memoryEvidencePage('b', 'commits', attributedPosition);
    assert.equal(page.length, 1); assert.equal(page[0].is_superseded, 1);
    assert.equal(page[0].ledger_id, ledger); assert.equal(page[0].task_id, first.id);
    assert.deepEqual(f.db.prepare('SELECT * FROM handoff_resume_events').all(), wakes);
    // Historical snapshots are not a join to today's mutable ledger row.
    const initial = f.store.memoryEvidencePage('b', 'commits')[0];
    assert.equal(initial.task_id, null); assert.equal(initial.source_kind, 'work'); assert.equal(initial.is_superseded, 0);
    assert.equal(JSON.parse(String(initial.snapshot_json)).id, ledger);
    assert.deepEqual(f.store.memoryEvidencePage('a', 'commits'), []);
    assert.deepEqual(f.store.memoryEvidencePage('c', 'commits'), []);
    assert.throws(() => f.db.exec("UPDATE handoff_commit_change_events SET change_kind='insert'"), /append-only/);
    assert.throws(() => f.db.exec('DELETE FROM handoff_commit_change_events'), /append-only/);
  } finally { f.close(); }
});

test('revision pages use stable seq keysets and snapshot task authorization, not current ledger attribution', async () => {
  const f = fixture();
  try {
    const task = f.task(); await f.ledger.register(f.path, 'b', [task.id]); f.commit('original snapshot');
    await f.ledger.collectCommits(f.repo, 'b'); const ledger = f.rows()[0].id;
    const initial = f.store.memoryEvidencePage('b', 'commits')[0];
    const wakes = f.db.prepare('SELECT * FROM handoff_resume_events').all();
    for (let i = 0; i < 30; i++) f.db.prepare('UPDATE handoff_task_commits SET subject=?,author=?,files_stat_json=? WHERE id=?')
      .run(`revision ${i}`, `author ${i}`, JSON.stringify([{ path: `file-${i}`, added: i, deleted: 0 }]), ledger);
    const one = f.store.memoryEvidencePage('b', 'commits', Number(initial.position));
    const two = f.store.memoryEvidencePage('b', 'commits', Number(one.at(-1)!.position));
    assert.equal(one.length, 24); assert.equal(two.length, 6);
    assert.deepEqual([...one, ...two].map(row => row.subject), Array.from({ length: 30 }, (_, i) => `revision ${i}`));
    assert.equal(new Set([...one, ...two].map(row => row.position)).size, 30);
    assert.ok([...one, ...two].every(row => row.ledger_id === ledger && row.task_id === task.id));
    assert.equal(f.store.memoryEvidencePage('b', 'commits')[0].subject, 'original snapshot');
    assert.deepEqual(f.db.prepare('SELECT * FROM handoff_resume_events').all(), wakes);
    const last = Number(two.at(-1)!.position);
    const hidden = f.store.create({ subject: 'not b task', body: 'private', items: ['done'] }, 'c');
    f.db.prepare('UPDATE handoff_task_commits SET task_id=? WHERE id=?').run(hidden.id, ledger);
    assert.deepEqual(f.store.memoryEvidencePage('b', 'commits', last), []);
    assert.equal(f.store.memoryEvidencePage('b', 'commits')[0].task_id, task.id);
    f.db.prepare('UPDATE handoff_task_commits SET task_id=NULL WHERE id=?').run(ledger);
    const unclaimed = f.store.memoryEvidencePage('b', 'commits', last);
    assert.equal(unclaimed.length, 1); assert.equal(unclaimed[0].task_id, null); assert.ok(Number(unclaimed[0].position) > last + 1);
    // Trigger events roll back with the ledger mutation.
    f.db.exec('BEGIN IMMEDIATE'); f.db.prepare("UPDATE handoff_task_commits SET subject='rolled back' WHERE id=?").run(ledger); f.db.exec('ROLLBACK');
    assert.deepEqual(f.store.memoryEvidencePage('b', 'commits', Number(unclaimed[0].position)), []);
  } finally { f.close(); }
});
