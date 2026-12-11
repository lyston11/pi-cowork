import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { databaseSchemaInfo, migrateLegacyHandoff, MigrationRequiredError } from '../database.ts';
import { reviewedLegacyHandoffProfile } from '../database-legacy.ts';
import { HandoffStore, initializeHandoffSchema } from '../store.ts';

type SchemaObject = ReturnType<typeof databaseSchemaInfo>[number] & { sql: string };
const fixture = JSON.parse(readFileSync(new URL('./fixtures/legacy-handoff-profiles.json', import.meta.url), 'utf8')) as {
  objects: Record<string, SchemaObject>;
  profiles: { name: string; checksum: string; objects: string[] }[];
};
type Profile = typeof fixture.profiles[number];
const quote = (s: string) => `"${s.replaceAll('"', '""')}"`;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const at = '2026-01-02T03:04:05.000Z', oid = 'a'.repeat(40);
const required = (error: unknown) => error instanceof MigrationRequiredError;
// All test writes stay in this implementation worktree; never open production DBs.
function temporary() { return mkdtempSync(fileURLToPath(new URL('../.legacy-test-', import.meta.url))); }
function columns(db: DatabaseSync, table: string) {
  return db.prepare(`PRAGMA table_info(${quote(table)})`).all().map(row => String(row.name));
}
function insert(db: DatabaseSync, table: string, row: Record<string, string | number | null>) {
  const names = columns(db, table);
  if (!names.length) return; // A historical profile need not have later tables/columns.
  const keys = Object.keys(row).filter(key => names.includes(key));
  db.prepare(`INSERT INTO ${quote(table)}(${keys.map(quote).join(',')}) VALUES(${keys.map(() => '?').join(',')})`)
    .run(...keys.map(key => row[key]));
}
function seed(db: DatabaseSync) {
  for (const id of ['actor', 'worker', 'archived']) insert(db, 'handoff_sides', {
    id, name: id, session_id: `${id}-session`, pid: 1, worktree: '/synthetic', branch: 'fixture',
  });
  for (const id of [7, 41]) insert(db, 'handoff_tasks', {
    id, creator: 'actor', assignee: 'worker', subject: 'synthetic', body: 'synthetic-only', items_json: '[]', refs_json: '[]',
    created_at: at, idempotency_key: `task-${id}`, payload_hash: 'synthetic', priority: 'normal', requires_integration: 0,
  });
  insert(db, 'handoff_task_events', { seq: 17, task_id: 7, actor: 'worker', kind: 'reply', data_json: '{"text":"synthetic"}', at });
  insert(db, 'handoff_task_events', { seq: 25, task_id: 41, actor: 'worker', kind: 'block',
    data_json: '{"actionId":3,"dependencies":[{"id":7,"seq":17}],"waitingFor":"user","userRequest":"Review synthetic fixture"}', at });
  for (const side_id of ['actor', 'worker']) insert(db, 'handoff_side_bindings', { side_id, session_id: `${side_id}-session` });
  for (const side_id of ['actor', 'worker', 'archived']) insert(db, 'handoff_side_sessions', {
    side_id, session_id: `${side_id}-session`, released_at: side_id === 'archived' ? at : null,
  });
  insert(db, 'handoff_side_sessions', { side_id: 'worker', session_id: 'old-worker-session', released_at: at });
  insert(db, 'handoff_side_transfers', { seq: 4, side_id: 'worker', from_session: 'old-worker-session', to_session: 'worker-session', actor_side: 'actor', reason: 'synthetic', at });
  insert(db, 'handoff_side_removals', { side_id: 'archived', session_id: 'archived-session', actor: 'actor', reason: 'synthetic', at });
  insert(db, 'handoff_side_lifecycle', { seq: 5, side_id: 'archived', session_id: 'archived-session', action: 'archive', actor: 'actor', reason: 'synthetic', at });
  insert(db, 'handoff_resume_events', { seq: 11, recipient: 'worker', task_id: 7, kind: 'reply', source: 'reply:17' });
  insert(db, 'handoff_resume_state', { side_id: 'worker', ack_seq: 11, enabled: 1, routing_paused: 1, reason: 'synthetic', consumer: 'synthetic', lease_until: 0, pause_kind: 'manual', retry_after: 0, error_streak: 2 });
  insert(db, 'handoff_task_dependencies', { block_seq: 25, task_id: 41, dependency_id: 7, observed_seq: 17 });
  insert(db, 'handoff_background_results', { id: 9, task_id: 41, actor: 'worker', generation: 1, path: '/synthetic/result', deadline: 10, state: 'waiting' });
  insert(db, 'handoff_blocker_actions', { id: 3, task_id: 41, owner: 'actor', action: 'synthetic', expected_result: 'synthetic' });
  insert(db, 'handoff_user_request_notifications', { task_id: 41, block_seq: 25, side_id: 'actor', delivered_at: null });
  insert(db, 'handoff_workspaces', { id: 'workspace', repo: '/synthetic/repo', target_key: 'target', owner: 'worker', path: '/synthetic/work', branch: 'fixture', base: oid, tasks_json: '[7,41]', state: 'active', at });
  insert(db, 'handoff_deliveries', { id: 'delivery', workspace_id: 'workspace', base: oid, tip: 'b'.repeat(40), tree: 'c'.repeat(40), commits_json: JSON.stringify([oid]), files_json: '[]', digest: 'synthetic', ref: 'refs/synthetic', at });
  insert(db, 'handoff_workspace_events', { seq: 6, workspace_id: 'workspace', actor: 'worker', kind: 'synthetic', data_json: '{}', at });
  insert(db, 'handoff_integration_targets', { target_key: 'target', revision: 'revision', baseline: oid, checks_json: '[]', note: 'synthetic', actor: 'actor' });
  insert(db, 'handoff_target_events', { seq: 3, target_key: 'target', revision: 'revision', baseline: oid, checks_json: '[]', actor: 'actor', note: 'synthetic', at });
  insert(db, 'handoff_integrations', { id: 'integration', task_id: 7, creator: 'actor', commit_hash: oid, repo: '/synthetic/repo', remote_fingerprint: 'synthetic', reviewed_base: oid, checks_json: '[]', state: 'pushed', note: 'synthetic', main_commit: 'b'.repeat(40), attempts: 2, owner: null, target_key: 'target', delivery_id: 'delivery', policy_revision: 'revision', approved_json: JSON.stringify([oid]), source_job_id: null, direct_release_json: null, extra_checks_json: '[{"command":"synthetic","args":[]}]' });
  insert(db, 'handoff_integration_locks', { repo: '/synthetic/repo', owner: 'worker', pid: 1, start_key: 'synthetic' });
  insert(db, 'handoff_main_sync_locks', { repo: '/synthetic/repo', owner: 'worker', pid: 1 });
  insert(db, 'handoff_main_sync_results', { repo: '/synthetic/repo', result_json: '{}', at });
  insert(db, 'handoff_reconcile_observations', { owner: 'worker', repo: '/synthetic/repo', digest: 'synthetic', report_json: '{}' });
  insert(db, 'handoff_branch_retirements', { id: 'retirement', repo: '/synthetic/repo', actor: 'worker', branch: 'old-fixture', tip: oid, ref: 'refs/synthetic/old', note: 'synthetic', evidence_json: '{}' });
  insert(db, 'desktop_ssh_receipts', { session: 'synthetic', nonce: 'synthetic', expires: 100 });
  // These deliberately nonempty V3 tables must not be dropped or republished.
  insert(db, 'messages', { id: 'v3-message', sender_side: 'v3-sender', subject: 'synthetic V3', body: 'synthetic-only V3', body_hash: 'synthetic', priority: 'normal', requires_ack: 1, created_at: at, sender_session: 'v3-session', sender_branch: 'v3-fixture', sender_worktree: '/synthetic/v3', idempotency_key: 'v3-idempotency', payload_hash: 'synthetic', schema_version: 3 });
  insert(db, 'events', { id: 19, message_id: 'v3-message', actor_side: 'v3-sender', target_side: 'worker', kind: 'synthetic', status: null, note: 'synthetic', at, session_id: 'v3-session', branch: 'v3-fixture', worktree: '/synthetic/v3', source_key: 'v3-source' });
  insert(db, 'event_cursors', { side: 'worker', last_event_id: 19, updated_at: at });
  insert(db, 'message_refs', { message_id: 'v3-message', ordinal: 1, value: 'synthetic' });
  insert(db, 'recipients', { message_id: 'v3-message', side: 'worker', read_at: null, current_status: 'synthetic', status_at: at });
  insert(db, 'metadata', { key: 'schema_version', value: '3' });
  insert(db, 'peers', { instance_id: 'v3-instance', side: 'worker', display_name: 'synthetic', session_id: 'v3-session', branch: 'v3-fixture', worktree: '/synthetic/v3', pid: 1, extension_version: 'synthetic', last_seen: at });
  insert(db, 'side_leases', { side: 'worker', instance_id: 'v3-instance', last_seen: at });
  insert(db, 'legacy_imports', { path: '/synthetic/import', mtime_ms: 1.5, size: 12, imported_at: at });
}
function createLegacy(path: string, profile: Profile, transform = (o: SchemaObject) => o.sql) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
  const objects = profile.objects.map(key => fixture.objects[key]);
  for (const type of ['table', 'index']) for (const object of objects.filter(o => o.type === type)) db.exec(transform(object));
  seed(db);
  for (const object of objects.filter(o => o.type === 'trigger')) db.exec(transform(object));
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.exec('COMMIT');
  return db;
}
function snapshot(db: DatabaseSync, original?: { name: string; columns: string[] }[]) {
  const tables = original ?? db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all()
    .map(row => ({ name: String(row.name), columns: columns(db, String(row.name)) }));
  return tables.map(({ name, columns }) => {
    const rows = db.prepare(`SELECT rowid AS original_rowid,${columns.map(quote).join(',')} FROM ${quote(name)} ORDER BY rowid`).all();
    return { name, columns, count: rows.length, digest: sha(JSON.stringify(rows)) };
  });
}
function healthy(db: DatabaseSync) {
  assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check), ['ok']);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
}

for (const profile of fixture.profiles) {
  test(`${profile.name}: exact reviewed DDL, all historical rows/IDs survive, no invented tasks/commits, repeat/reopen`, () => {
    const root = temporary(), path = join(root, 'pi-handoff', 'handoff.sqlite');
    try {
      let db = createLegacy(path, profile);
      const schema = databaseSchemaInfo(db), before = snapshot(db);
      assert.equal(sha(JSON.stringify(schema)), profile.checksum);
      assert.equal(reviewedLegacyHandoffProfile(schema), profile.name);
      assert.ok(before.every(table => table.count > 0), 'every historical table has synthetic preservation evidence');
      const sequences = db.prepare('SELECT * FROM sqlite_sequence ORDER BY name').all(); db.close();
      const bytes = readFileSync(path);
      for (const readOnly of [false, true]) assert.throws(() => new HandoffStore(root, { readOnly }), required);
      assert.deepEqual(readFileSync(path), bytes, 'ordinary opens never migrate');
      migrateLegacyHandoff(path);
      db = new DatabaseSync(path, { readOnly: true });
      healthy(db); assert.deepEqual(snapshot(db, before), before);
      for (const row of sequences) assert.equal(db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get(row.name)!.seq, row.seq);
      assert.deepEqual(db.prepare('SELECT id FROM handoff_tasks ORDER BY id').all().map(row => row.id), [7, 41]);
      assert.deepEqual(db.prepare('SELECT seq FROM handoff_task_events ORDER BY seq').all().map(row => row.seq), [17, 25]);
      for (const name of ['handoff_task_commits', 'handoff_commit_watermarks', 'handoff_commit_change_events']) {
        assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${name}`).get()!.n, 0);
      }
      assert.equal(db.prepare("SELECT binding_generation FROM handoff_sides WHERE id='worker'").get()!.binding_generation,
        profile.name === 'three-table' ? 1 : 2);
      assert.equal(db.prepare("SELECT binding_generation FROM handoff_sides WHERE id='archived'").get()!.binding_generation, 1);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM handoff_sides WHERE client_kind IS NULL').get()!.n, 3);
      const after = snapshot(db), afterSchema = databaseSchemaInfo(db); db.close();
      migrateLegacyHandoff(path); migrateLegacyHandoff(path);
      for (const readOnly of [true, false]) {
        const store = new HandoffStore(root, { readOnly });
        try {
          assert.deepEqual(store.memoryEvidencePage('worker', 'tasks').map(row => row.id), [7, 41]);
          assert.deepEqual(store.memoryEvidencePage('worker', 'events').map(row => row.position), [17, 25]);
          assert.deepEqual(store.memoryEvidencePage('worker', 'commits'), []);
        } finally { store.close(); }
      }
      db = new DatabaseSync(path); healthy(db);
      assert.deepEqual(snapshot(db), after); assert.deepEqual(databaseSchemaInfo(db), afterSchema);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM schema_migrations').get()!.n, 1);
      assert.throws(() => db.exec('DELETE FROM handoff_tasks WHERE id=7'), /append-only/);
      assert.throws(() => db.exec("UPDATE handoff_task_events SET kind='reply' WHERE seq=25"), /append-only/);
      if (profile.name !== 'three-table') {
        assert.throws(() => db.exec("UPDATE handoff_sides SET name='changed' WHERE id='archived'"), /removed/);
        assert.equal(db.prepare('SELECT delivered_at FROM handoff_user_request_notifications').get()!.delivered_at, null);
        // The temporary preservation guard must not survive maintenance.
        db.exec('BEGIN; UPDATE handoff_user_request_notifications SET delivered_at=123');
        assert.equal(db.prepare('SELECT delivered_at FROM handoff_user_request_notifications').get()!.delivered_at, 123);
        db.exec('ROLLBACK');
      }
      db.close();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test(`${profile.name}: changed/missing guards, unknown objects, reordered constraints and corrupt FKs roll back`, () => {
    const alterations = [
      'DROP TRIGGER handoff_tasks_no_delete',
      'DROP INDEX handoff_tasks_assignee',
      'ALTER TABLE handoff_sides ADD COLUMN unknown TEXT',
      'CREATE TABLE unreviewed(body TEXT)',
      'CREATE VIEW unreviewed AS SELECT id FROM handoff_tasks',
      'CREATE INDEX unreviewed ON handoff_tasks(subject)',
      "CREATE TRIGGER unreviewed AFTER INSERT ON handoff_tasks BEGIN DELETE FROM handoff_sides; END",
      "DROP TRIGGER handoff_tasks_no_update; CREATE TRIGGER handoff_tasks_no_update BEFORE UPDATE ON handoff_tasks BEGIN SELECT 1; END",
      "PRAGMA foreign_keys=OFF; INSERT INTO handoff_task_events(task_id,actor,kind,data_json,at) VALUES(999,'worker','note','{}','synthetic')",
      'PRAGMA user_version=9',
      'PRAGMA application_id=42',
      'reorder-unique',
    ];
    for (const alteration of alterations) {
      const root = temporary(), path = join(root, 'pi-handoff', 'handoff.sqlite');
      try {
        const db = createLegacy(path, profile, object => alteration === 'reorder-unique' && object.name === 'handoff_tasks'
          ? object.sql.replace('UNIQUE(creator, idempotency_key)', 'UNIQUE(idempotency_key, creator)') : object.sql);
        if (alteration !== 'reorder-unique') db.exec(alteration);
        const unknown = databaseSchemaInfo(db).find(row => row.name === 'unreviewed');
        db.close(); const before = readFileSync(path);
        assert.throws(() => migrateLegacyHandoff(path), required, alteration);
        // Even an exact caller hash cannot broaden the historical-profile allowlist.
        if (unknown) assert.throws(() => migrateLegacyHandoff(path, undefined, { preservedTables: { unreviewed: unknown.checksum } }), required);
        assert.deepEqual(readFileSync(path), before, alteration);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
  });

  test(`${profile.name}: interruption after initializer DDL rolls back identity/backfills/schema then retries once`, () => {
    const root = temporary(), path = join(root, 'pi-handoff', 'handoff.sqlite'), exec = DatabaseSync.prototype.exec;
    try {
      const db = createLegacy(path, profile); db.close(); const before = readFileSync(path);
      DatabaseSync.prototype.exec = function(sql: string) {
        if (sql.includes('CREATE TABLE IF NOT EXISTS handoff_commit_change_events')) throw new Error('synthetic interruption');
        return exec.call(this, sql);
      };
      try { assert.throws(() => migrateLegacyHandoff(path), /synthetic interruption/); }
      finally { DatabaseSync.prototype.exec = exec; }
      assert.deepEqual(readFileSync(path), before);
      migrateLegacyHandoff(path); migrateLegacyHandoff(path);
      const check = new DatabaseSync(path, { readOnly: true });
      healthy(check); assert.equal(check.prepare('SELECT COUNT(*) n FROM schema_migrations').get()!.n, 1); check.close();
    } finally { DatabaseSync.prototype.exec = exec; rmSync(root, { recursive: true, force: true }); }
  });
}

test('a partial V3 set or mix-and-match reviewed columns is not a reviewed historical profile', () => {
  for (const alteration of ['DROP INDEX idx_events_message_id', 'DROP TABLE event_cursors', 'swap-resume-columns']) {
    const profile = fixture.profiles.find(p => p.name === 'pre-ledger-v3')!;
    const root = temporary(), path = join(root, 'pi-handoff', 'handoff.sqlite');
    try {
      const db = createLegacy(path, profile, object => alteration === 'swap-resume-columns' && object.name === 'handoff_resume_state'
        ? object.sql.replace('retry_after INTEGER NOT NULL DEFAULT 0, error_streak INTEGER NOT NULL DEFAULT 0',
          'error_streak INTEGER NOT NULL DEFAULT 0, retry_after INTEGER NOT NULL DEFAULT 0') : object.sql);
      if (alteration !== 'swap-resume-columns') db.exec(alteration);
      db.close(); const before = readFileSync(path);
      assert.throws(() => migrateLegacyHandoff(path), required); assert.deepEqual(readFileSync(path), before);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});


test('original e02 preIdentity and ordinary preservedTables APIs remain valid without authorizing triggers', () => {
  const root = temporary(), path = join(root, 'pi-handoff', 'handoff.sqlite');
  try {
    mkdirSync(dirname(path), { recursive: true });
    let db = new DatabaseSync(path); db.exec('BEGIN'); initializeHandoffSchema(db);
    db.exec(`DROP TRIGGER handoff_commit_changes_insert; DROP TRIGGER handoff_commit_changes_update;
      DROP TABLE handoff_commit_change_events; DROP INDEX handoff_commit_side_page;
      ALTER TABLE handoff_sides DROP COLUMN binding_generation; ALTER TABLE handoff_sides DROP COLUMN client_kind;
      CREATE TABLE preserved_notes(id INTEGER PRIMARY KEY, value TEXT);
      INSERT INTO preserved_notes VALUES(13,'synthetic');
      INSERT INTO handoff_sides(id,name,session_id,pid,worktree,branch) VALUES('actor','actor','session',1,'/synthetic','fixture');
      CREATE TRIGGER unreviewed AFTER INSERT ON preserved_notes BEGIN SELECT 1; END; COMMIT;`);
    const info = databaseSchemaInfo(db);
    const checksum = info.find(row => row.name === 'preserved_notes')!.checksum;
    const triggerChecksum = info.find(row => row.name === 'unreviewed')!.checksum;
    assert.equal(info.find(row => row.name === 'handoff_sides')!.checksum, '24a575811adbc002024e36b0bf5c0511e4c821aa3f1a690fab6529ace2fecea9');
    db.close(); let bytes = readFileSync(path);
    assert.throws(() => migrateLegacyHandoff(path, undefined, { preservedTables: { preserved_notes: checksum, unreviewed: triggerChecksum } }), required);
    assert.deepEqual(readFileSync(path), bytes);
    db = new DatabaseSync(path); db.exec('DROP TRIGGER unreviewed'); db.close(); bytes = readFileSync(path);
    assert.throws(() => migrateLegacyHandoff(path), required); assert.deepEqual(readFileSync(path), bytes);
    migrateLegacyHandoff(path, undefined, { preservedTables: { preserved_notes: checksum } });
    migrateLegacyHandoff(path, undefined, { preservedTables: { preserved_notes: checksum } });
    db = new DatabaseSync(path, { readOnly: true }); healthy(db);
    assert.equal(db.prepare('SELECT value FROM preserved_notes WHERE id=13').get()!.value, 'synthetic');
    assert.equal(db.prepare("SELECT binding_generation FROM handoff_sides WHERE id='actor'").get()!.binding_generation, 1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM schema_migrations').get()!.n, 1); db.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
