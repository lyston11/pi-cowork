import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { initializeHandoffSchema } from './store.ts';
import { initializeRegistrySchema } from './channel.ts';
import { reviewedLegacyHandoffProfile } from './database-legacy.ts';

export type DatabaseFamily = 'cowork-channels' | 'cowork-handoff' | 'cowork-memory' | 'cowork-memory-budget';
export interface VersionedDatabaseOptions {
  family: DatabaseFamily;
  version: number;
  readOnly?: boolean;
  create?: boolean;
  channelId?: string;
  initialize?: (db: DatabaseSync) => void;
  schemaKey?: string;
  schemaChecksum?: string;
  /** Existing hot/registry writers retain their 30-second contention policy. */
  busyTimeoutMs?: number;
  /** Additional coordinator sentinel; default gates also check path.maintenance
   * and .cowork-maintenance in ancestor directories. No live cutover is performed. */
  maintenanceSentinel?: string;
}

export class MigrationRequiredError extends Error {
  readonly code = 'MIGRATION_REQUIRED';
  constructor(reason = 'incompatible database') {
    super(`CoWork database: ${reason}; explicit maintenance required. Stop related writers, back up the database, and use the approved maintenance API.`);
    this.name = 'MigrationRequiredError';
  }
}

const families = new Set<DatabaseFamily>(['cowork-channels', 'cowork-handoff', 'cowork-memory', 'cowork-memory-budget']);
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const checksumPattern = /^[0-9a-f]{64}$/;
// Tokenize rather than collapse whitespace inside SQL string literals.
const schemaHash = (sql: string) => sha((sql.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|\[(?:[^\]])*\]|[A-Za-z_][A-Za-z_0-9]*|\d+|[^\s]/g) ?? []).join(' '));
const installedSchemas = new WeakMap<DatabaseSync, string>();
const hasTable = (db: DatabaseSync, name: string) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);

/** Schema-only diagnostic: no task bodies, paths, session IDs or connection secrets. */
export function databaseSchemaInfo(db: DatabaseSync) {
  return db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY name").all()
    .map(row => ({ type: String(row.type), name: String(row.name), table: String(row.tbl_name), checksum: schemaHash(String(row.sql)) }));
}

function checkOptions(options: VersionedDatabaseOptions) {
  if (!families.has(options.family) || !Number.isSafeInteger(options.version) || options.version < 1) throw new Error('Invalid database family/version');
  if (options.channelId !== undefined && (!options.channelId.trim() || options.channelId.length > 128)) throw new Error('Invalid database channel identity');
  if (options.schemaChecksum !== undefined && !checksumPattern.test(options.schemaChecksum)) throw new Error('Invalid schema checksum');
  if (options.busyTimeoutMs !== undefined && (!Number.isSafeInteger(options.busyTimeoutMs) || options.busyTimeoutMs < 0 || options.busyTimeoutMs > 30000)) throw new Error('Invalid database busy timeout');
}

function checkMaintenance(path: string, options: VersionedDatabaseOptions) {
  if (options.maintenanceSentinel && existsSync(options.maintenanceSentinel)) throw new MigrationRequiredError('maintenance in progress');
  if (path === ':memory:') return;
  if (existsSync(`${path}.maintenance`)) throw new MigrationRequiredError('maintenance in progress');
  for (let directory = dirname(resolve(path));;) {
    if (existsSync(join(directory, '.cowork-maintenance'))) throw new MigrationRequiredError('maintenance in progress');
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
}

function configure(db: DatabaseSync, readOnly: boolean, busyTimeoutMs?: number) {
  db.exec(`PRAGMA busy_timeout=${readOnly ? 1500 : busyTimeoutMs ?? 3000}; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;`);
  if (readOnly) db.exec('PRAGMA query_only=ON');
}

export function assertDatabaseVersion(db: DatabaseSync, options: { family: DatabaseFamily; version: number; readOnly?: boolean }): void {
  checkOptions(options);
  try {
    if (!hasTable(db, 'db_meta') || !hasTable(db, 'schema_migrations')) throw new MigrationRequiredError('unversioned database');
    const rows = db.prepare('SELECT * FROM db_meta').all();
    const meta = rows[0];
    if (rows.length !== 1 || meta.singleton !== 1 || meta.family !== options.family
        || meta.schema_version !== options.version || !Number.isSafeInteger(meta.min_reader) || Number(meta.min_reader) < 1
        || !Number.isSafeInteger(meta.min_writer) || Number(meta.min_writer) < 1
        || Number(meta.min_reader) > options.version || (!options.readOnly && Number(meta.min_writer) > options.version)
        || typeof meta.store_id !== 'string' || !meta.store_id || !Number.isSafeInteger(meta.created_at_ms) || Number(meta.created_at_ms) < 0
        || !['ready', ...(options.readOnly ? ['read_only'] : [])].includes(String(meta.mode))) {
      throw new MigrationRequiredError('incompatible family, version or access mode');
    }
    const migration = db.prepare('SELECT * FROM schema_migrations ORDER BY version DESC LIMIT 1').get();
    if (!migration || migration.version !== options.version || !Number.isSafeInteger(migration.predecessor)
        || Number(migration.predecessor) < 0 || Number(migration.predecessor) >= options.version
        || typeof migration.migration_key !== 'string' || !migration.migration_key
        || !checksumPattern.test(String(migration.checksum)) || !Number.isSafeInteger(migration.applied_at_ms)
        || Number(migration.applied_at_ms) < 0 || db.prepare('PRAGMA user_version').get()!.user_version !== options.version) {
      throw new MigrationRequiredError('inconsistent version ledger');
    }
  } catch (error) {
    if (error instanceof MigrationRequiredError) throw error;
    throw new MigrationRequiredError('unsupported metadata shape');
  }
}

function checkIdentity(db: DatabaseSync, options: VersionedDatabaseOptions) {
  assertDatabaseVersion(db, options);
  const meta = db.prepare('SELECT * FROM db_meta WHERE singleton=1').get()!;
  if (options.channelId !== undefined && 'channel_id' in meta && meta.channel_id !== options.channelId) throw new MigrationRequiredError('channel identity mismatch');
  if (options.schemaChecksum !== undefined || options.schemaKey !== undefined) {
    const migration = db.prepare('SELECT * FROM schema_migrations WHERE version=?').get(options.version)!;
    if ((options.schemaChecksum !== undefined && migration.checksum !== options.schemaChecksum)
        || (options.schemaKey !== undefined && migration.migration_key !== options.schemaKey)) throw new MigrationRequiredError('schema definition mismatch');
  }
}

function empty(db: DatabaseSync) {
  return !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()
    && db.prepare('PRAGMA user_version').get()!.user_version === 0
    && db.prepare('PRAGMA application_id').get()!.application_id === 0;
}

function installMetadata(db: DatabaseSync, options: VersionedDatabaseOptions) {
  if (!hasTable(db, 'db_meta')) db.exec(`CREATE TABLE db_meta (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), family TEXT NOT NULL, store_id TEXT NOT NULL,
    channel_id TEXT, schema_version INTEGER NOT NULL CHECK(schema_version>0),
    min_reader INTEGER NOT NULL CHECK(min_reader>0), min_writer INTEGER NOT NULL CHECK(min_writer>0),
    mode TEXT NOT NULL CHECK(mode IN ('migrating','ready','read_only')), created_at_ms INTEGER NOT NULL CHECK(created_at_ms>=0)
  ) STRICT;`);
  if (!hasTable(db, 'schema_migrations')) db.exec(`CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY CHECK(version>0), predecessor INTEGER NOT NULL CHECK(predecessor>=0 AND predecessor<version),
    migration_key TEXT NOT NULL UNIQUE, checksum TEXT NOT NULL CHECK(length(checksum)=64 AND checksum NOT GLOB '*[^0-9a-f]*'),
    applied_at_ms INTEGER NOT NULL CHECK(applied_at_ms>=0)
  ) STRICT;`);
  const now = Date.now();
  if (!db.prepare('SELECT 1 FROM db_meta').get()) {
    const columns = db.prepare('PRAGMA table_info(db_meta)').all();
    const channel = columns.find(row => row.name === 'channel_id');
    if (channel?.notnull && !options.channelId) throw new Error('Database schema requires channelId');
    const names = ['singleton', 'family', 'store_id', 'schema_version', 'min_reader', 'min_writer', 'mode', 'created_at_ms'];
    const values: (number | string | null)[] = [1, options.family, randomUUID(), options.version, options.version, options.version, 'ready', now];
    if (channel) { names.push('channel_id'); values.push(options.channelId ?? null); }
    db.prepare(`INSERT INTO db_meta(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`).run(...values);
  }
  if (!db.prepare('SELECT 1 FROM schema_migrations').get()) {
    const checksum = options.schemaChecksum ?? installedSchemas.get(db) ?? sha(JSON.stringify(databaseSchemaInfo(db)));
    db.prepare('INSERT INTO schema_migrations(version,predecessor,migration_key,checksum,applied_at_ms) VALUES(?,0,?,?,?)')
      .run(options.version, options.schemaKey ?? `${options.family}:v${options.version}:initialize`, checksum, now);
  }
  db.exec(`PRAGMA user_version=${options.version}`);
  checkIdentity(db, options);
}

/** Loads shipped runtime assets, never documentation fixtures. The caller owns the transaction. */
export function installSqlSchema(db: DatabaseSync, name: 'memory' | 'budget'): void {
  if (name !== 'memory' && name !== 'budget') throw new Error('Unknown SQL schema');
  if (!db.isTransaction) throw new Error('SQL schema installation requires an initialization transaction');
  const root = typeof __dirname === 'string' ? __dirname : dirname(fileURLToPath(import.meta.url));
  const sql = readFileSync(join(root, 'schema', `${name}.sql`), 'utf8');
  const begins = [...sql.matchAll(/^BEGIN IMMEDIATE;[ \t]*$/gm)], commits = [...sql.matchAll(/^COMMIT;[ \t]*$/gm)];
  if (begins.length !== 1 || commits.length !== 1 || begins[0].index! >= commits[0].index!
      || sql.slice(commits[0].index! + commits[0][0].length).trim()) throw new Error('SQL schema must contain exactly one outer BEGIN IMMEDIATE / COMMIT');
  // Remove only the two wrapper statements; trigger BEGIN/END and all PRAGMAs remain unchanged.
  db.exec(sql.replace(/^BEGIN IMMEDIATE;[ \t]*$/m, '').replace(/^COMMIT;[ \t]*$/m, ''));
  installedSchemas.set(db, sha(sql));
}

export function openVersionedDatabase(path: string, options: VersionedDatabaseOptions): DatabaseSync {
  checkOptions(options);
  checkMaintenance(path, options);
  const readOnly = options.readOnly === true, create = options.create !== false && !readOnly;
  if (path !== ':memory:' && !existsSync(path)) {
    if (!create) throw new MigrationRequiredError('database missing');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(path, { readOnly });
  try {
    configure(db, readOnly, options.busyTimeoutMs);
    if (empty(db) && create) {
      db.exec('BEGIN IMMEDIATE');
      let initialized = false;
      try {
        checkMaintenance(path, options);
        // A concurrent opener may have completed initialization while we waited.
        if (empty(db)) {
          options.initialize?.(db);
          installMetadata(db, options);
          initialized = true;
        } else checkIdentity(db, options);
        db.exec('COMMIT');
      } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
      // Journal mode is persistent, not a setting to mutate on ordinary reads/opens.
      if (initialized && options.family !== 'cowork-channels') db.exec('PRAGMA journal_mode=WAL');
    } else checkIdentity(db, options);
    return db;
  } catch (error) { db.close(); throw error; }
}

/** Explicit offline maintenance only. Caller must stop all old writers and take a
 * consistent backup first. No process control, backup, cutover or automatic invocation. */
function migrate(path: string, options: VersionedDatabaseOptions, validate: (db: DatabaseSync) => void): void {
  checkOptions(options);
  if (!existsSync(path)) throw new MigrationRequiredError('database missing');
  const db = new DatabaseSync(path);
  try {
    configure(db, false, 30000);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (hasTable(db, 'db_meta')) checkIdentity(db, { ...options, schemaKey: undefined, schemaChecksum: undefined });
      else {
        if (db.prepare('PRAGMA user_version').get()!.user_version !== 0 || db.prepare('PRAGMA application_id').get()!.application_id !== 0) throw new MigrationRequiredError('unsupported legacy version');
        validate(db);
        if (db.prepare('PRAGMA integrity_check').get()!.integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) throw new MigrationRequiredError('legacy integrity check failed');
        options.initialize!(db);
        installMetadata(db, options);
        if (db.prepare('PRAGMA foreign_key_check').get()) throw new MigrationRequiredError('migration integrity check failed');
      }
      db.exec('COMMIT');
    } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  } finally { db.close(); }
}

/** Upgrade only the exact unversioned two-table registry. Idempotent for current v1. */
export function migrateLegacyRegistry(path: string): void {
  migrate(path, { family: 'cowork-channels', version: 1, initialize: initializeRegistrySchema, schemaKey: 'cowork-channels:v1:legacy-baseline' }, db => {
    const expected = new DatabaseSync(':memory:');
    try {
      initializeRegistrySchema(expected);
      if (JSON.stringify(databaseSchemaInfo(db)) !== JSON.stringify(databaseSchemaInfo(expected))) throw new MigrationRequiredError('unsupported legacy registry shape');
    } finally { expected.close(); }
  });
}

export interface LegacyHandoffMigrationOptions {
  /** Reviewed, exact schema checksums from databaseSchemaInfo, for additional
   * ordinary tables only. No implicit messages/board_entries shape is trusted.
   * Extra triggers/views/virtual tables are rejected, even with a supplied hash. */
  preservedTables?: Readonly<Record<string, string>>;
}

/** The regular initializer also retires historical notification placeholders.
 * Maintenance must preserve existing delivery receipts, not claim they were
 * delivered now. This connection-local guard only suppresses that cleanup; the
 * initializer still installs all current guards and initializes missing tables.
 * The caller has already validated the schema and owns the transaction. */
function initializeLegacyHandoffSchema(db: DatabaseSync): void {
  const preserveNotifications = hasTable(db, 'handoff_user_request_notifications');
  if (preserveNotifications) db.exec(`CREATE TEMP TRIGGER cowork_legacy_preserve_notifications
    BEFORE UPDATE ON main.handoff_user_request_notifications BEGIN SELECT RAISE(IGNORE); END`);
  try { initializeHandoffSchema(db); }
  finally { if (preserveNotifications) db.exec('DROP TRIGGER temp.cowork_legacy_preserve_notifications'); }
}

/** Upgrade the pinned e02f781 baseline/variants or one exact reviewed historical
 * profile. Additional preservedTables retain the original baseline-only rules;
 * they cannot relax profile checks or authorize triggers/indexes/views.
 * channelId defaults to the enclosing channel directory name. Offline only. */
export function migrateLegacyHandoff(path: string, channelId = basename(dirname(dirname(resolve(path)))), options: LegacyHandoffMigrationOptions = {}): void {
  migrate(path, { family: 'cowork-handoff', version: 1, channelId, initialize: initializeLegacyHandoffSchema, schemaKey: 'cowork-handoff:v1:legacy-baseline' }, db => {
    const objects = databaseSchemaInfo(db);
    if (!Object.keys(options.preservedTables ?? {}).length && reviewedLegacyHandoffProfile(objects)) return;
    const remaining = new Set(Object.keys(legacyHandoffManifest));
    const preserved = new Set(Object.keys(options.preservedTables ?? {}));
    const optional: Record<string, string> = {
      handoff_branch_retirements: schemaHash('CREATE TABLE handoff_branch_retirements(id TEXT PRIMARY KEY,repo TEXT NOT NULL,actor TEXT NOT NULL,branch TEXT NOT NULL,tip TEXT NOT NULL,ref TEXT NOT NULL,note TEXT NOT NULL,evidence_json TEXT NOT NULL)'),
      desktop_ssh_receipts: schemaHash('CREATE TABLE desktop_ssh_receipts(session TEXT NOT NULL, nonce TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(session,nonce))'),
      desktop_ssh_receipts_expiry: schemaHash('CREATE INDEX desktop_ssh_receipts_expiry ON desktop_ssh_receipts(expires)'),
    };
    for (const object of objects) {
      const expected = (legacyHandoffManifest as Record<string, string>)[object.name];
      if (expected) {
        const variant = object.name === 'handoff_sides' ? legacyHandoffVariants.preIdentitySides : (legacyHandoffVariants as Record<string, string>)[object.name];
        if (object.checksum !== expected && object.checksum !== variant) throw new MigrationRequiredError('unsupported legacy hot schema object');
        remaining.delete(object.name);
      } else if (optional[object.name]) {
        if (object.checksum !== optional[object.name]) throw new MigrationRequiredError('unsupported legacy lazy-table shape');
      } else {
        const checksum = options.preservedTables?.[object.name];
        const sql = db.prepare('SELECT sql FROM sqlite_schema WHERE name=?').get(object.name)?.sql;
        if (object.type !== 'table' || typeof sql !== 'string' || !/^CREATE TABLE\b/i.test(sql)
            || !checksum || !checksumPattern.test(checksum) || object.checksum !== checksum) throw new MigrationRequiredError('unknown legacy schema object; review a preservation manifest');
        preserved.delete(object.name);
      }
    }
    const receipts = hasTable(db, 'desktop_ssh_receipts');
    const expiry = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='desktop_ssh_receipts_expiry'").get();
    if (receipts !== expiry) throw new MigrationRequiredError('incomplete legacy lazy-table schema');
    if (remaining.size || preserved.size) throw new MigrationRequiredError('incomplete legacy schema manifest');
  });
}

// Pinned from the trusted e02f781 initializer in an isolated fixture.
// Full SQL fingerprints include columns, PK/FK/CHECK constraints, indexes and triggers.
const legacyHandoffManifest = {
  "handoff_active_action_guard": "e29e11296aa9028c636083e09051c5253a997d6c0e976ce0ff39b98f3f0995a0",
  "handoff_archived_side_notification": "cabadfcff79b81e683ee453c87ff91ee71444c4e0ad25a4c237ce90ad5d8037a",
  "handoff_archived_side_reopen": "4b607837c8aafe23d5946fbf70c4f507107d7912b4ba1bae0ea673f1463625a0",
  "handoff_archived_side_resume_event": "5290aafd5275a55758f02cf86cc51901e016e271ccb663f63c47c6c023ce2c35",
  "handoff_background_results": "52518e08f0d7eb376656931ff7f8503d127c2577624acf0f9f46778072db8185",
  "handoff_background_waiting": "a54964a67d56100890619b9606c954725b245b205c47671811e16fb6e47073e3",
  "handoff_blocker_action_result": "7b1c0546f44dbb8f6aad6578c0bb611396544a931c1b6ae55423e3af18851b34",
  "handoff_blocker_actions": "72ebece74b60f6aa86abd43365509733320db0a807d0df41cd4d71b16572b7ee",
  "handoff_blocker_actions_no_delete": "302b54faf5ef8fba7558b2cd889febce3385e4d1db71e22f4fb5a4b966a04cb1",
  "handoff_blocker_actions_no_update": "7c9210de70a646ad32b338d0c62303a4dcd749f15da019a447d89e23087ee275",
  "handoff_blocker_actions_owner": "dfd6640dc157a8037de053ce1add7392020812ee7d96a16afcfdf2ac34bfcfcb",
  "handoff_blocker_actions_task": "2eed84abe26821690a239bed6d659dbf48082a20b274a410d44d787cdb301c6e",
  "handoff_cancel_guard": "4b21d21ce7ba2c689e80da2510291989499a7989fe0b1bdd6ab3dc2114fe1ecf",
  "handoff_cancel_terminal_guard": "f60ecdddab97243d9515139167833c6a09bb704faa8bd51d35766f93609a9021",
  "handoff_commit_integration_unique": "6b3f53551ee604d51f64b9db6dc51691045ff2abfed39ccfcd69fbeeb4145635",
  "handoff_commit_task": "80768f18248377f1446bf5a9eb637617545aa9db4faf0ba457d564637874af58",
  "handoff_commit_watermarks": "cb13299b27d4e9166792d0808ca82ac9baa99e8ba80cc12c5434763750f02f3f",
  "handoff_commit_work_unique": "66390bc960e130547d4111b1fced07602cfaedc91ea6f4e1b565bca091c10761",
  "handoff_deliveries": "6aa825fc6c247afae6b3696fad497df150604a6955b5fc8c314fb0f1c6d2f554",
  "handoff_deliveries_no_delete": "a7d76e21e435a4bf892efe7725c1cfd0122e394731b06ad345825afb37826b41",
  "handoff_deliveries_no_update": "2a340e35782cdb6d8c6bf8f0b84dd637341f26f64c0d01aaed68fe809e8fd2b3",
  "handoff_dependency_index": "8e63c664cc723094f4a562a3c4f0eb7d02f689838f15ddd7e6361fa3619e9471",
  "handoff_dependency_target": "87631c6ce40357c216eeb0ba71a3f0f59004270529e93c6a54e367d3935397bc",
  "handoff_integration_close_guard": "e00eda35a6b6ffcd3df4d27467231e72b581b853d961776799cd1ad6b333c7f7",
  "handoff_integration_locks": "68f5768302a71e6d77009f2162e6de0a97cab0c3f11a61c80f2cb8971ffc2ebb",
  "handoff_integration_pending": "861ed3908d620bd205b054a136fc468d39cafb1e000e1a062a4c704afddb5c76",
  "handoff_integration_reopen_guard": "614e3d7ba9388663eb761756db072c9db18dea019daf19ea27e7dd84014b714d",
  "handoff_integration_targets": "00145ab5afbeb5bb48a4f61258095841aa2f5c68c54116b9b82600c9b82bd406",
  "handoff_integrations": "18846379a690b59eaa4ccb8492f77b451bbd3c7e08814bcb89dd6296557a1fa4",
  "handoff_main_sync_locks": "f5991d5821df7149bd3214b9c4396f3bde201acab2237a87ff11dcaec0c18f0e",
  "handoff_main_sync_results": "e84d6b83b0ed0e3b74c03d61db8482a7739554dcd2623ba1fea50fbc1f6b8a11",
  "handoff_reconcile_observations": "7f8ab5e9a675147899c569fa973ba3d5a08f86f14e2f9d582a1cfde97937989d",
  "handoff_removed_side_event": "d9e7af1939b18562a7f585568a16310abd45ff61a9d71019fd15c348944c9b1f",
  "handoff_removed_side_insert": "4ab84a015298a2ba9989ceb000c882938317c3958594d788c22ec75c634e6da0",
  "handoff_removed_side_task": "b9f1ac75c683bfe7b574e641de756e8da31e5df3c589617e4514fa4e6617287a",
  "handoff_removed_side_update": "6b8703a0f47323bf14fe36e552f2a1abdb7d19a15b5d5b5a22016b4a47894f2c",
  "handoff_reply_key": "ad834c41efcbfa677cbecbfa6351b9ac5b901fafdf3ddd61f7b8ec5be3f1dc29",
  "handoff_resume_blocked": "0d21f2bab8fb949d84d0a6c396b3f9d5aacb9a844098373538fab3eca366ee57",
  "handoff_resume_changed": "a9a367974f7a08f850d463cea104e93005e29810b8d35917e18610d732f737a5",
  "handoff_resume_created": "de0c4f826569321ce9524725ac68c5ef63af0b6955a7ab592c33848c69e82cf2",
  "handoff_resume_dependency": "ec3707976c926494b720ce74413e641c4e9f2d9f285a9c31d9419a60898a6b7d",
  "handoff_resume_events": "ebc23d6e0bea3200868c38a1ba13697ee374006daf3e48a51f4b5ef6eff642b4",
  "handoff_resume_events_no_delete": "3eb81160689f77705830bfab2af118d35a9b1937e8e1df10db609fd6e6084dc7",
  "handoff_resume_events_no_update": "045c9015bf4586ed9451c1a9944af3866be459b7652a4c330cdcf07893ace043",
  "handoff_resume_integration": "4a3912a0f73968262360cc658eb2c491ecae36e8870fe91f20c1ef0e13de071d",
  "handoff_resume_priority": "96732e02241181f584918022651c5b27a724e7081134c61c89e837a8d55df5b1",
  "handoff_resume_recipient": "cf102826eabd020b1d249a955659af0881543d2e2293299b2bc4e68ebd3ea77e",
  "handoff_resume_reply": "c509754ff16186ce93fd68cf3de594580837710a4df52544c38465ed2ac71195",
  "handoff_resume_state": "326fefd98b377703ecaaa85fe200ea1bffce1ef3cd70181e3814ddce9a27c822",
  "handoff_side_bindings": "bb54494bbe24295516c833d9092b0e53f4321b977635f0ad1135e9305b725d53",
  "handoff_side_lifecycle": "e8c552e6f05ccc51b5075087ab027dc97055419b669bcdb89b120e3e9b183ae3",
  "handoff_side_lifecycle_no_delete": "df870ac3c0a4caabd324fe35cd13e3b9219ab486118f8415ca7fbe9d8e3c20d9",
  "handoff_side_lifecycle_no_update": "6287f30cfb89b786c9b7c94fcb34c698d8ff8fa19c56542c41a60f5bab30bba0",
  "handoff_side_lifecycle_side": "cd59ba92cac976ae0cbafb725809ded0fed029ab74c84da51272688f5f9d6d06",
  "handoff_side_owner_guard_v3": "fa1af53b8287e5b19002ef4b35cd3afd78b996b73155bd20dd786591cb887e54",
  "handoff_side_removals": "0682f78ac5fbde457d2c5d5cd49cc14353bfbe0b3256031e16071ee6f096b1eb",
  "handoff_side_removals_mirror": "7c631a4941f0d5ac37dad00a4f4531c5ee5e0d98bd168499e45d9475353b6778",
  "handoff_side_removals_no_delete": "aed45c42d27c2db42c0f6862ecf3e1c5782e7021000e1d48dd6847d2e07009f1",
  "handoff_side_removals_no_update": "73eab43e8db01477ceaed15837bae0d22c278267ad4d53f37df557ba6853f4ae",
  "handoff_side_sessions": "4ffe92e62fd3c874d181f2c1c630e7115901e01b5f323583f9276f3390c4830d",
  "handoff_side_transfers": "b0d0e83e6c6010affa218bd4d722fe9b3b0ba43b2ad9bd71c244f6b41338d94f",
  "handoff_side_transfers_no_delete": "c5f9b0b7db31f0888b9c43a4ab2d732e228aa27f91f1544f46f4e6ed21694411",
  "handoff_side_transfers_no_update": "5066b8e70efd076ed10990f0fc60caf826a087f77917c5371471037b5f06e1c2",
  "handoff_sides": "ae3063c5c3e16d17b64b922f11191a63679ff9d54ccbb96f51fe5a6ddbe92ba0",
  "handoff_suppress_user_request_placeholders": "fe8b3ee321d159b176de8116060228f61dfac4b15ce642dceff6c89c6947a205",
  "handoff_target_events": "10d1a12c29492d395fe5e4a21a055626622b8ca740e36f80632423472afa20cf",
  "handoff_target_events_no_delete": "b7ab8b0dd5bf7f5a83d609da00c55f4a392c18c045962fd1e7e14a679bd97389",
  "handoff_target_events_no_update": "001ac98b4655fb310dd13bad8aedc28703b43b0c669689b8a8037db9c7b01adc",
  "handoff_task_commits": "564ffda85b4650a6090293a66d18dfd28ad56bddc103344aa749b5ba26d0631d",
  "handoff_task_dependencies": "2145b4cba998d5098b6a090862620517154ec2f9844b4c2e4e28077cbfd0cfe1",
  "handoff_task_dependencies_no_delete": "6d656f6a4e67a5e08d152a09a587b69dca136b4b8c4cb13d1deec1b7442f453b",
  "handoff_task_dependencies_no_update": "0c6385054998719023eeea38d14de6715f72d34b54721c7b2f676e27c38292e8",
  "handoff_task_events": "62927e207c83f67d692ca0d01cc260687cd350c3d51456f4dbb9d3fcd8f79943",
  "handoff_task_events_no_delete": "2ba8fe06254f5bf8ddc3e9352a97a1d90ae92ab4e04a3b1182bb4670aae35242",
  "handoff_task_events_no_update": "41839a3fc48f93269c1f411bec7fe61d10ac7bdb907ddfafded2f9ac15918d66",
  "handoff_task_history": "63b484365b09244373599c4179bf85b294bdca6c009e2bd460c65068018af24d",
  "handoff_tasks": "bb9986ca3e78e131a1e00102f5e5bbfcf5fcdc48e7acbbff745aff916f2d6b41",
  "handoff_tasks_assignee": "ce19a15f9d3af5545cbbff2b6b6ff117518c8d06a7d9d1a9a1836a171068505b",
  "handoff_tasks_creator": "0a1584e61abc198d7e436cb3133ac577f65f5baa344661a0d563555bdea24b3d",
  "handoff_tasks_no_delete": "22203081463fec9ceb3aaf74eac71dc3a0427b679f32cd160dbf37ee832687eb",
  "handoff_tasks_no_update": "992c0abaaba08520fbf06300c45a921e3b5796c2351a342d1885a1b4ddf892ed",
  "handoff_user_request_notifications": "6c436e0efd81534c28e13a372801685292e2ff017b2a73203a60ac1ea87641ef",
  "handoff_user_request_pending": "e25c5b8edf5c673fd318f17cdd00f547bf908b95622eb9cbedce966ee14fff6e",
  "handoff_workspace_branch": "b88359cf6b5e4f769ea16e1ce4d2b411957d288482fd86a4f25af15e72872e85",
  "handoff_workspace_events": "6135e6f4c2eb6003582820fc0d69f6a0a54c1c983eac42068b46fcb28015c3c9",
  "handoff_workspace_events_no_delete": "3ae7f2bd0cb13d1ee4f0a69621bd926f22f6d1692733ec25a1ca20e7fa7e1513",
  "handoff_workspace_events_no_update": "f3dacb81c6680d3c409657dd0f935b907eed5c97451e5069e55f006c8d87274a",
  "handoff_workspace_path": "0eb614f7da3972b70c827c8c5ba0f0138a9cdfdeb508874e9194a116c0ee182c",
  "handoff_workspaces": "26baade551a6bd4052b01e94459a7f6cf2cd1965f52c0c169e1c6f4d3bd62cf4"
};
const legacyHandoffVariants = {
  "preIdentitySides": "24a575811adbc002024e36b0bf5c0511e4c821aa3f1a690fab6529ace2fecea9",
  "handoff_integrations": "40220721ea452a9e82f1d69b07e0b41b4c8e4b8cb347f8b73d41e2a6d2f38194",
  "handoff_blocker_actions_no_delete": "7722f7b724d3767ab2d747f7916f08c135b6b1d7c5bc63a23a1372e951692d5f",
  "handoff_blocker_actions_no_update": "026dfa6c7377d8c4ecf192efd38035ccc428e70f782dc5e04234bdbc8fb3714e",
  "handoff_deliveries_no_delete": "28107494a578969582791cdebcd0c6508a1ca3fba872c0da3e8f059516bf371f",
  "handoff_deliveries_no_update": "1bf994be60d7965abcde15c0e1c28e25f1db30b44d3049e75e350052fafe8233",
  "handoff_resume_events_no_delete": "97b2bec2ff9d623017b3f6a42dbb5f151ad52299ae1c8166a937ed6eaeedd1c8",
  "handoff_resume_events_no_update": "d65cc92d17ef56052c50f4352e003ba1940bc4b68fc92a39b7d8453708008f37",
  "handoff_side_lifecycle_no_delete": "5550bbd0ec83914a0f9a565b6c151ec16384b1c603fff43582bb67cafd60caf8",
  "handoff_side_lifecycle_no_update": "01017c99619a83028e5542da1dcfb13df0caed75f4430f93a49f244ae1e25c73",
  "handoff_side_removals_no_delete": "d608416a3668f4d9072b0d24eb697c42c503c384fdefa0abb9b06dfd0f4d8a3a",
  "handoff_side_removals_no_update": "a8598a32c8d2abf0803730d6017e36f028dfb6c0c21edcc095e193fecb246455",
  "handoff_side_transfers_no_delete": "c790b31802e3b652161f444a124e84ee3865989c36c77192c9e5c00af56809ae",
  "handoff_side_transfers_no_update": "ab33b93e0361394a994c04afc3d347905b2a754404eff39466cbc331ddd58d59",
  "handoff_target_events_no_delete": "bafabbe905b16b4260e07777f001e0f1de5577c980efbb5c550fe014f347dde1",
  "handoff_target_events_no_update": "e44e51e74da1ee2a3ae374d14fe016459ef296bde5c35893667f991f31e2ee88",
  "handoff_task_dependencies_no_delete": "5faa45688b3813edb4bd8119fbd19ecd6bc5d165f1e63a9c5927aa7635d87daf",
  "handoff_task_dependencies_no_update": "b43f0998dcb350d27bbf71f60ed6556ba23569eddbb08f6d7c668a49bbb2a30f",
  "handoff_task_events_no_delete": "5289cc2756cf70f3c034dbc5799ac0b5c53cedcfe2a2999be8199f67be880741",
  "handoff_task_events_no_update": "de88edf5e14c5e9033f0f1e7f10f2f126cd535ef3592024f87d6f3132ea4ae6f",
  "handoff_tasks_no_delete": "583ac37c1a1bdb9aaddd21486598fa782a4e329d75ca2517ba2c3c7fcd5688d3",
  "handoff_tasks_no_update": "48b16f04329ab8b9030e3741a708b56845ff4e5b73617af1ef0da262ff2bf3f1",
  "handoff_workspace_events_no_delete": "01f1b12b2cf6aae34d94f3620cf700da43430d22dc500e6e75835861710692ac",
  "handoff_workspace_events_no_update": "28ce5f1593e759f03752cb497edffd87e2b7a8144b3f34d9711704603fbaa2c9"
};
