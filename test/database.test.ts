import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { assertDatabaseVersion, databaseSchemaInfo, installSqlSchema, migrateLegacyHandoff, migrateLegacyRegistry,
  MigrationRequiredError, openVersionedDatabase, type DatabaseFamily } from '../database.ts';
import { HandoffStore, initializeHandoffSchema } from '../store.ts';
import { initializeRegistrySchema } from '../channel.ts';

const families: { family: DatabaseFamily; version: number; initialize: (db: DatabaseSync) => void }[] = [
  { family: 'cowork-channels', version: 1, initialize: initializeRegistrySchema },
  { family: 'cowork-handoff', version: 1, initialize: initializeHandoffSchema },
  { family: 'cowork-memory', version: 3, initialize: db => installSqlSchema(db, 'memory') },
  { family: 'cowork-memory-budget', version: 1, initialize: db => installSqlSchema(db, 'budget') },
];
const temporary = () => mkdtempSync(join(tmpdir(), 'cowork-versioned-db-'));
const required = (error: unknown) => error instanceof MigrationRequiredError && error.code === 'MIGRATION_REQUIRED'
  && /explicit maintenance required/.test(error.message);
function legacyHot(root: string) {
  const store = new HandoffStore(root), path = store.dbPath;
  store.register({ id: 'side', name: 'side', sessionId: 'session', pid: 1, worktree: root, branch: 'main' });
  const task = store.create({ subject: 'fixture', body: 'private fixture', items: ['done'] }, 'side');
  store.close();
  const db = new DatabaseSync(path);
  db.exec(`DROP TRIGGER handoff_commit_changes_insert; DROP TRIGGER handoff_commit_changes_update;
    DROP TABLE handoff_commit_change_events; DROP INDEX handoff_commit_side_page; DROP TABLE db_meta; DROP TABLE schema_migrations; PRAGMA user_version=0;`);
  return { db, path, task };
}

for (const spec of families) test(`${spec.family}: new/current/read-only metadata, connection policy and no reinitialization`, () => {
  const root = temporary(), path = join(root, 'store.sqlite');
  try {
    let calls = 0;
    const options = { ...spec, channelId: 'channel', initialize(db: DatabaseSync) { calls++; spec.initialize(db); } };
    const db = openVersionedDatabase(path, options);
    assert.equal(calls, 1);
    const meta = db.prepare('SELECT * FROM db_meta').get()!;
    assert.match(String(meta.store_id), /^[0-9a-f-]{36}$/);
    assert.equal(meta.family, spec.family); assert.equal(meta.mode, 'ready');
    assert.equal(meta.schema_version, spec.version); assert.equal(meta.min_reader, spec.version); assert.equal(meta.min_writer, spec.version);
    assert.equal(db.prepare('PRAGMA foreign_keys').get()!.foreign_keys, 1);
    assert.equal(db.prepare('PRAGMA synchronous').get()!.synchronous, 2);
    assert.equal(db.prepare('PRAGMA busy_timeout').get()!.timeout, 3000);
    assert.match(String(db.prepare('SELECT checksum FROM schema_migrations').get()!.checksum), /^[0-9a-f]{64}$/);
    const before = databaseSchemaInfo(db); db.close();
    for (const readOnly of [false, true]) {
      const current = openVersionedDatabase(path, { ...options, readOnly });
      try {
        assert.equal(calls, 1); assert.deepEqual(databaseSchemaInfo(current), before);
        assert.equal(current.prepare('SELECT store_id FROM db_meta').get()!.store_id, meta.store_id);
        assert.equal(current.prepare('PRAGMA busy_timeout').get()!.timeout, readOnly ? 1500 : 3000);
        assert.equal(current.prepare('PRAGMA foreign_keys').get()!.foreign_keys, 1);
        assert.equal(current.prepare('PRAGMA synchronous').get()!.synchronous, 2);
        if (readOnly) assert.throws(() => current.exec('CREATE TABLE forbidden(x)'), /readonly|read-only/);
      } finally { current.close(); }
    }
    // Version/mode rejection is connection-only: no schema, ledger or file writes.
    const raw = new DatabaseSync(path); raw.exec("UPDATE db_meta SET mode='migrating'"); raw.close();
    const bytes = readFileSync(path);
    for (const readOnly of [false, true]) assert.throws(() => openVersionedDatabase(path, { ...options, readOnly }), required);
    assert.deepEqual(readFileSync(path), bytes);
    const recover = new DatabaseSync(path); recover.exec("UPDATE db_meta SET mode='read_only'"); recover.close();
    assert.throws(() => openVersionedDatabase(path, options), required);
    openVersionedDatabase(path, { ...options, readOnly: true }).close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const spec of families) test(`${spec.family}: missing/empty read-only and create:false do not create paths or schemas`, () => {
  const root = temporary(), missing = join(root, 'absent', 'db.sqlite'), empty = join(root, 'empty.sqlite');
  try {
    const options = { ...spec, channelId: 'channel' };
    for (const flags of [{ readOnly: true }, { create: false }]) assert.throws(() => openVersionedDatabase(missing, { ...options, ...flags }), required);
    assert.deepEqual(readdirSync(root), []);
    writeFileSync(empty, '');
    for (const flags of [{ readOnly: true }, { create: false }]) assert.throws(() => openVersionedDatabase(empty, { ...options, ...flags }), required);
    assert.equal(readFileSync(empty).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('wrong family/channel/checksum, newer/older version and reader/writer floors reject without mutation', () => {
  const root = temporary(), path = join(root, 'db.sqlite');
  const options = { family: 'cowork-channels' as const, version: 1, channelId: 'channel' };
  try {
    openVersionedDatabase(path, options).close();
    const bytes = readFileSync(path);
    for (const change of [{ family: 'cowork-handoff' as const }, { version: 2 }, { channelId: 'other' }, { schemaChecksum: 'a'.repeat(64) }, { schemaKey: 'other' }]) {
      for (const readOnly of [false, true]) assert.throws(() => openVersionedDatabase(path, { ...options, ...change, readOnly }), required);
    }
    assert.deepEqual(readFileSync(path), bytes);
    const db = new DatabaseSync(path);
    db.exec('UPDATE db_meta SET min_writer=2');
    assert.throws(() => assertDatabaseVersion(db, options), required);
    assertDatabaseVersion(db, { ...options, readOnly: true });
    db.exec('UPDATE db_meta SET min_reader=2');
    assert.throws(() => assertDatabaseVersion(db, { ...options, readOnly: true }), required);
    db.exec('UPDATE db_meta SET min_reader=1,min_writer=1,schema_version=2; PRAGMA user_version=2');
    assert.throws(() => assertDatabaseVersion(db, { ...options, readOnly: true }), required);
    db.exec('UPDATE db_meta SET schema_version=1; PRAGMA user_version=1; DELETE FROM schema_migrations');
    assert.throws(() => assertDatabaseVersion(db, options), required);
    db.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('fresh initialization is atomic and nonempty legacy databases never invoke callbacks', () => {
  const root = temporary(), path = join(root, 'db.sqlite');
  const options = { family: 'cowork-channels' as const, version: 1 };
  try {
    assert.throws(() => openVersionedDatabase(path, { ...options, initialize(db) { db.exec('CREATE TABLE interrupted(x)'); throw new Error('injected interruption'); } }), /injected interruption/);
    const empty = new DatabaseSync(path); assert.deepEqual(databaseSchemaInfo(empty), []); empty.close();
    const legacy = new DatabaseSync(path); legacy.exec('CREATE TABLE old_private(body TEXT)'); legacy.close();
    const before = readFileSync(path); let calls = 0;
    for (const readOnly of [false, true]) assert.throws(() => openVersionedDatabase(path, { ...options, readOnly, initialize() { calls++; } }), required);
    assert.equal(calls, 0); assert.deepEqual(readFileSync(path), before);
    assert.throws(() => migrateLegacyRegistry(path), required);
    assert.deepEqual(readFileSync(path), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('maintenance sentinels block all ordinary modes before mkdir/open, without live cutover', () => {
  const root = temporary(), path = join(root, 'nested', 'db.sqlite');
  const options = { family: 'cowork-channels' as const, version: 1 };
  try {
    const sentinel = join(root, '.cowork-maintenance'); writeFileSync(sentinel, 'coordinator fixture');
    for (const readOnly of [false, true]) assert.throws(() => openVersionedDatabase(path, { ...options, readOnly }), required);
    assert.deepEqual(readdirSync(root), ['.cowork-maintenance']); rmSync(sentinel);
    openVersionedDatabase(path, options).close();
    for (const target of [`${path}.maintenance`, join(root, 'custom.lock')]) {
      writeFileSync(target, 'fixture');
      const before = readFileSync(path);
      for (const readOnly of [false, true]) assert.throws(() => openVersionedDatabase(path, { ...options, readOnly, maintenanceSentinel: target }), required);
      assert.deepEqual(readFileSync(path), before); rmSync(target);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('concurrent fresh hot opens initialize once and preserve WAL and 30s writer policy', async () => {
  const root = temporary();
  try {
    const script = `import { HandoffStore } from ${JSON.stringify(new URL('../store.ts', import.meta.url).href)};
      const store=new HandoffStore(process.argv[1]); store.close();`;
    await Promise.all(Array.from({ length: 6 }, () => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, root], { stdio: ['ignore', 'pipe', 'pipe'] });
      let errors = ''; child.stderr.on('data', data => { errors += data; }); child.on('error', reject);
      child.on('close', code => code === 0 ? resolve() : reject(new Error(errors)));
    })));
    const db = openVersionedDatabase(join(root, 'pi-handoff', 'handoff.sqlite'), { family: 'cowork-handoff', version: 1, busyTimeoutMs: 30000 });
    try {
      assert.equal(db.prepare('PRAGMA journal_mode').get()!.journal_mode, 'wal');
      assert.equal(db.prepare('PRAGMA busy_timeout').get()!.timeout, 30000);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM schema_migrations').get()!.n, 1);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM handoff_commit_change_events').get()!.n, 0);
      assert.ok(databaseSchemaInfo(db).some(row => row.name === 'handoff_branch_retirements'));
      assert.ok(databaseSchemaInfo(db).some(row => row.name === 'desktop_ssh_receipts'));
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('legacy hot baseline upgrades explicitly, backfills once, and leaves resume wakeups unchanged', () => {
  const root = temporary();
  try {
    const { db, path, task } = legacyHot(root);
    db.prepare(`INSERT INTO handoff_task_commits(id,task_id,side_id,repo,commit_oid,parent_oids_json,subject,author,authored_at,files_stat_json,source_kind,observed_at)
      VALUES('ledger',?,'side','repo',?,'[]','original','author','2026-01-01T00:00:00.000Z','[]','work','2026-01-01T00:00:00.000Z')`).run(task.id, 'a'.repeat(40));
    const wakeups = db.prepare('SELECT * FROM handoff_resume_events').all();
    db.exec('DROP TABLE handoff_branch_retirements; DROP TABLE desktop_ssh_receipts'); db.close();
    const before = readFileSync(path);
    assert.throws(() => new HandoffStore(root), required); assert.throws(() => new HandoffStore(root, { readOnly: true }), required);
    assert.deepEqual(readFileSync(path), before);
    migrateLegacyHandoff(path); migrateLegacyHandoff(path);
    const current = new HandoffStore(root, { readOnly: true });
    try {
      const rows = current.memoryEvidencePage('side', 'commits');
      assert.equal(rows.length, 1); assert.equal(rows[0].change_kind, 'initial_snapshot');
      assert.equal(rows[0].ledger_id, 'ledger'); assert.equal(rows[0].task_id, task.id); assert.equal(rows[0].position, 1);
      assert.equal(rows[0].commit_oid, 'a'.repeat(40));
    } finally { current.close(); }
    const check = new DatabaseSync(path, { readOnly: true });
    assert.deepEqual(check.prepare('SELECT * FROM handoff_resume_events').all(), wakeups);
    assert.equal(check.prepare('SELECT COUNT(*) n FROM schema_migrations').get()!.n, 1); check.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('legacy hot migration refuses unknown columns, altered guards and partial lazy schema without mutation', () => {
  for (const ddl of ["ALTER TABLE handoff_sides ADD COLUMN surprise TEXT", 'DROP TRIGGER handoff_tasks_no_delete',
    'DROP INDEX desktop_ssh_receipts_expiry', 'CREATE TABLE unknown(body TEXT)']) {
    const root = temporary();
    try {
      const { db, path } = legacyHot(root); db.exec(ddl); db.close(); const before = readFileSync(path);
      assert.throws(() => migrateLegacyHandoff(path), required); assert.deepEqual(readFileSync(path), before);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test('unknown historical tables require an exact explicit preservation manifest; data is not republished', () => {
  const root = temporary();
  try {
    const { db, path } = legacyHot(root);
    db.exec("CREATE TABLE messages(body TEXT); INSERT INTO messages VALUES('private original V3')");
    const checksum = databaseSchemaInfo(db).find(row => row.name === 'messages')!.checksum; db.close();
    const before = readFileSync(path); assert.throws(() => migrateLegacyHandoff(path), required);
    assert.throws(() => migrateLegacyHandoff(path, undefined, { preservedTables: { messages: '0'.repeat(64) } }), required);
    assert.deepEqual(readFileSync(path), before);
    migrateLegacyHandoff(path, undefined, { preservedTables: { messages: checksum } });
    const current = new HandoffStore(root); assert.equal(current.memoryEvidencePage('unrelated', 'tasks').length, 0); current.close();
    const check = new DatabaseSync(path, { readOnly: true });
    assert.equal(check.prepare('SELECT body FROM messages').get()!.body, 'private original V3'); check.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('foreign-key failure aborts maintenance before metadata or revision backfill', () => {
  const root = temporary();
  try {
    const { db, path } = legacyHot(root);
    db.exec("PRAGMA foreign_keys=OFF; INSERT INTO handoff_side_bindings(side_id,session_id) VALUES('missing','orphan')"); db.close();
    const before = readFileSync(path); assert.throws(() => migrateLegacyHandoff(path), required);
    assert.deepEqual(readFileSync(path), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test('interrupted explicit hot upgrade rolls back all DDL and retries with exactly one version receipt', () => {
  const root = temporary(), exec = DatabaseSync.prototype.exec;
  try {
    const { db, path } = legacyHot(root); db.exec('DROP TABLE handoff_branch_retirements; DROP TABLE desktop_ssh_receipts'); db.close();
    const before = readFileSync(path);
    DatabaseSync.prototype.exec = function(sql: string) {
      if (sql.includes('CREATE TABLE IF NOT EXISTS handoff_commit_change_events')) throw new Error('injected upgrade interruption');
      return exec.call(this, sql);
    };
    try { assert.throws(() => migrateLegacyHandoff(path), /injected upgrade interruption/); }
    finally { DatabaseSync.prototype.exec = exec; }
    assert.deepEqual(readFileSync(path), before);
    migrateLegacyHandoff(path); migrateLegacyHandoff(path);
    const current = new HandoffStore(root); current.close();
    const check = new DatabaseSync(path, { readOnly: true });
    assert.equal(check.prepare('SELECT COUNT(*) n FROM schema_migrations').get()!.n, 1);
    assert.equal(check.prepare('SELECT COUNT(*) n FROM handoff_commit_change_events').get()!.n, 0); check.close();
  } finally { DatabaseSync.prototype.exec = exec; rmSync(root, { recursive: true, force: true }); }
});
