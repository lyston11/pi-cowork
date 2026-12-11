import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { legacyHostCollectionKeys } from './memory-validation.ts';

// Reviewed phase-1 and phase-2 DDL, pinned here rather than imported from test/design code.
const baseDDL = `CREATE TABLE side_memory_episodes (
  id TEXT PRIMARY KEY, side_id TEXT NOT NULL, task_id INTEGER,
  role TEXT NOT NULL, goal TEXT NOT NULL, summary_short TEXT NOT NULL, summary_detail TEXT NOT NULL,
  approach TEXT NOT NULL, rationale TEXT NOT NULL, failed_attempts_json TEXT NOT NULL CHECK(json_valid(failed_attempts_json)),
  validation_json TEXT NOT NULL CHECK(json_valid(validation_json)), scope TEXT NOT NULL, next_step TEXT NOT NULL,
  source_refs_json TEXT NOT NULL CHECK(json_valid(source_refs_json)), model_id TEXT,
  generation INTEGER NOT NULL CHECK(generation>=1), superseded_by TEXT, forgotten_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(side_id,id),
  FOREIGN KEY(side_id,superseded_by) REFERENCES side_memory_episodes(side_id,id), CHECK(superseded_by IS NULL OR superseded_by<>id)
);
CREATE TABLE side_memory_notes (
  id TEXT PRIMARY KEY, side_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('role','decision','procedure','pitfall','checkpoint')),
  content TEXT NOT NULL, scope TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','superseded','forgotten')),
  verified_by TEXT, source_refs_json TEXT NOT NULL CHECK(json_valid(source_refs_json)), superseded_by TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(side_id,id),
  FOREIGN KEY(side_id,superseded_by) REFERENCES side_memory_notes(side_id,id),
  CHECK(superseded_by IS NULL OR superseded_by<>id), CHECK(status<>'superseded' OR superseded_by IS NOT NULL), CHECK(status<>'active' OR superseded_by IS NULL)
);
CREATE TABLE context_source_cursors (
  side_id TEXT NOT NULL, session_id TEXT NOT NULL, host_kind TEXT NOT NULL, log_path TEXT NOT NULL,
  byte_offset INTEGER NOT NULL CHECK(byte_offset>=0), last_message_id TEXT, updated_at TEXT NOT NULL,
  PRIMARY KEY(side_id,session_id,host_kind,log_path)
);
CREATE TABLE compression_jobs (
  id TEXT PRIMARY KEY, side_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','running','done','failed')),
  source_range_json TEXT NOT NULL CHECK(json_valid(source_range_json)), model_profile TEXT NOT NULL,
  lease_owner TEXT, lease_until TEXT, attempts INTEGER NOT NULL CHECK(attempts>=0), last_error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE side_memory_injections (
  side_id TEXT NOT NULL, binding_generation INTEGER NOT NULL CHECK(binding_generation>=0), session_id TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL, injected_at TEXT NOT NULL,
  PRIMARY KEY(side_id,binding_generation,session_id)
);
`;
const tombDDL = `CREATE TABLE side_memory_source_tombstones (
  id INTEGER PRIMARY KEY,side_id TEXT NOT NULL,fingerprint TEXT NOT NULL,
  source_ref_json TEXT NOT NULL CHECK(json_valid(source_ref_json)),forgotten_at TEXT NOT NULL,UNIQUE(side_id,fingerprint));`;
const pipelineDDL = `
CREATE TABLE side_memory_revisions(side_id TEXT PRIMARY KEY,revision INTEGER NOT NULL DEFAULT 0);
CREATE TABLE side_memory_evidence(side_id TEXT NOT NULL,source_key TEXT NOT NULL,payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),job_id TEXT REFERENCES compression_jobs(id),created_at INTEGER NOT NULL,PRIMARY KEY(side_id,source_key));
CREATE TABLE side_memory_collection(side_id TEXT NOT NULL,source_key TEXT NOT NULL,offset_value INTEGER NOT NULL DEFAULT 0,identity TEXT NOT NULL DEFAULT '',gap TEXT,updated_at TEXT NOT NULL,PRIMARY KEY(side_id,source_key));
CREATE TABLE memory_job_payloads(job_id TEXT PRIMARY KEY REFERENCES compression_jobs(id),payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),snapshot_revision INTEGER NOT NULL DEFAULT 0,next_attempt_at INTEGER NOT NULL DEFAULT 0);`;

const indexDDL = [
  'CREATE INDEX side_memory_episodes_recent ON side_memory_episodes(side_id,created_at DESC,id DESC)',
  'CREATE INDEX side_memory_notes_recent ON side_memory_notes(side_id,status,created_at DESC,id DESC)',
  'CREATE INDEX compression_jobs_side ON compression_jobs(side_id,created_at DESC,id DESC)',
  'CREATE INDEX side_memory_source_tombstones_side ON side_memory_source_tombstones(side_id,id)',
  'CREATE INDEX side_memory_evidence_queue ON side_memory_evidence(side_id,job_id,created_at)',
];
const budgetDDL = 'CREATE TABLE daily(day TEXT PRIMARY KEY,calls INTEGER NOT NULL,tokens INTEGER NOT NULL); CREATE TABLE leases(owner TEXT PRIMARY KEY,until_ms INTEGER NOT NULL);';
type Row = Record<string, any>;
export type LegacyShape = 'memory-v0-five' | 'memory-v2-six' | 'memory-v2-ten' | 'budget-v0';
export const sha256 = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');
export function canonical(value: any): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).filter(k => value[k] !== undefined).sort().map(k => JSON.stringify(k)+':'+canonical(value[k])).join(',') + '}';
  if (typeof value === 'bigint') return JSON.stringify({ sqliteInteger: String(value) });
  return value === undefined ? 'null' : JSON.stringify(value);
}
const hash = (v: any) => sha256(canonical(v));
const sqlTokens = (sql: string) => (sql.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|[A-Za-z_][A-Za-z_0-9]*|\d+|[^\s]/g) ?? [])
  .map(t => t.startsWith("'") ? t : t.toLowerCase()).filter(t => t !== ';').join(' ');
export function schemaObjects(db: DatabaseSync): Row[] {
  return db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY name").all() as Row[];
}
export function recognizeLegacy(db: DatabaseSync): LegacyShape {
  const version = db.prepare('PRAGMA user_version').get()!.user_version;
  if (db.prepare('PRAGMA application_id').get()!.application_id !== 0) throw new Error('Unknown legacy application_id');
  const actual = schemaObjects(db);
  for (const shape of ['memory-v0-five','memory-v2-six','memory-v2-ten','budget-v0'] as LegacyShape[]) {
    if (version !== (shape.includes('v2') ? 2 : 0)) continue;
    const expected = new DatabaseSync(':memory:');
    try {
      expected.exec(shape === 'budget-v0' ? budgetDDL : baseDDL + (shape.includes('v2') ? tombDDL : '') + (shape.endsWith('ten') ? pipelineDDL : ''));
      const required = schemaObjects(expected);
      if (shape !== 'budget-v0') {
        for (const sql of indexDDL) { try { expected.exec(sql); } catch { /* index for a table absent in this historical stage */ } }
        if (shape.endsWith('ten')) for (const table of ['side_memory_episodes','side_memory_notes','side_memory_source_tombstones']) {
          for (const op of ['INSERT','UPDATE']) expected.exec(`CREATE TRIGGER ${table}_revision_${op} AFTER ${op} ON ${table}
            BEGIN INSERT INTO side_memory_revisions(side_id,revision) VALUES(NEW.side_id,1)
            ON CONFLICT(side_id) DO UPDATE SET revision=revision+1; END;`);
        }
      }
      const approved=schemaObjects(expected), allowed = new Map(approved.map(r => [r.name,r]));
      const actualTriggers=actual.filter(r=>r.type==='trigger');
      if(actualTriggers.length && actualTriggers.length!==approved.filter(r=>r.type==='trigger').length)continue;
      if (required.every(r => actual.some(a => a.name === r.name)) && actual.every(a => {
        const e = allowed.get(a.name); return e && a.type === e.type && a.tbl_name === e.tbl_name && sqlTokens(a.sql) === sqlTokens(e.sql);
      })) return shape;
    } finally { expected.close(); }
  }
  throw new Error('Unknown/malformed legacy version and shape; no source changes permitted');
}
export function strictUtcMs(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) throw new Error('INVALID_UTC_TIME');
  const ms = Date.parse(value);
  if (!Number.isSafeInteger(ms) || ms < 0 || new Date(ms).toISOString() !== value) throw new Error('INVALID_UTC_TIME');
  return ms;
}
function integer(value: any, min = 0): number {
  if (!Number.isSafeInteger(value) || value < min) throw new Error('INVALID_INTEGER'); return value;
}
function text(value: any): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('INVALID_TEXT'); return value;
}
function object(value: any): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_OBJECT'); return value;
}
export function legacyCanonical(ref: Row): Row {
  object(ref);
  const allowed: Record<string,string[]> = { task:['taskId'],commit:['commitOid','taskId'],message:['sessionId','messageId','logPath'],file:['path','startLine','endLine'],episode:['id'],note:['id'] };
  if (!allowed[ref.kind] || Object.keys(ref).some(k => k !== 'kind' && !allowed[ref.kind].includes(k))) throw new Error('INVALID_REFERENCE');
  switch (ref.kind) {
    case 'task': return {kind:'task',taskId:integer(ref.taskId,1)};
    case 'commit':
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(ref.commitOid)) throw new Error('INVALID_COMMIT');
      if (ref.taskId !== undefined) integer(ref.taskId,1);
      return {kind:'commit',commitOid:ref.commitOid};
    case 'message':
      if (ref.logPath !== undefined) text(ref.logPath);
      return {kind:'message',sessionId:text(ref.sessionId),messageId:text(ref.messageId)};
    case 'file': {
      const out: Row = {kind:'file',path:posix.normalize(text(ref.path))};
      if (ref.startLine !== undefined) out.startLine=integer(ref.startLine,1);
      if (ref.endLine !== undefined) { if (out.startLine === undefined) throw new Error('INVALID_LINES'); out.endLine=integer(ref.endLine,out.startLine); }
      return out;
    }
    default: return {kind:ref.kind,id:text(ref.id)};
  }
}
export const legacyFingerprint = (ref: Row): string => sha256(JSON.stringify(['memory-source-v1',legacyCanonical(ref)]));
function references(value: any): Row[] {
  const refs = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(refs)) throw new Error('INVALID_REFERENCES');
  refs.forEach(legacyCanonical); return refs;
}
const internal = (r: Row) => r.kind === 'note' || r.kind === 'episode';
export function insertRow(db: DatabaseSync, table: string, row: Row): void {
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`).run(...keys.map(k => row[k]));
}
export function legacyRows(db: DatabaseSync): Record<string, Row[]> {
  return Object.fromEntries(schemaObjects(db).filter(r => r.type === 'table').map(r => {
    const statement = db.prepare(`SELECT * FROM "${String(r.name).replaceAll('"','""')}" ORDER BY rowid`);
    // Retain even out-of-range SQLite integers as tagged strings, never round them.
    statement.setReadBigInts(true);
    const rows = statement.all().map(row => Object.fromEntries(Object.entries(row).map(([k,v]) => [k,
      typeof v === 'bigint' ? (v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(v) : {sqliteInteger:String(v)}) : v])));
    return [r.name,rows];
  }));
}
export interface ImportIssue { table: string; key: string; code: string; blocking: boolean }
export interface ImportReport {
  shape: LegacyShape; manifestHash: string; sourceCounts: Record<string,number>; importedRecords: number;
  quarantinedRecords: number; evidenceRows: number; jobs: number; tombstones: number; injections: number;
  issues: ImportIssue[]; cutoverAllowed: boolean;
}
/** Caller supplies a NEW schema-only shadow, inside one transaction. No source writes or store imports. */
export function importLegacyMemory(source: DatabaseSync, target: DatabaseSync, importedAtMs: number): ImportReport {
  const ownReadSnapshot=!source.isTransaction;if(ownReadSnapshot)source.exec('BEGIN');
  try{return importMemorySnapshot(source,target,importedAtMs);}finally{if(ownReadSnapshot&&source.isTransaction)source.exec('ROLLBACK');}
}
function importMemorySnapshot(source: DatabaseSync, target: DatabaseSync, importedAtMs: number): ImportReport {
  integer(importedAtMs);
  const shape = recognizeLegacy(source);
  if (shape === 'budget-v0') throw new Error('Not a legacy memory database');
  if (!target.isTransaction || schemaObjects(target).some(t=>t.type==='table'&&!['db_meta','schema_migrations'].includes(t.name)&&target.prepare(`SELECT 1 FROM ${t.name} LIMIT 1`).get())) throw new Error('Fresh transactional shadow required');
  const tables = legacyRows(source), manifestHash = hash({shape,tables});
  const report: ImportReport = {shape,manifestHash,sourceCounts:Object.fromEntries(Object.entries(tables).map(([k,v]) => [k,v.length])),
    importedRecords:0,quarantinedRecords:0,evidenceRows:0,jobs:0,tombstones:0,injections:0,issues:[],cutoverAllowed:true};
  const issue = (table: string, key: string, code: string, blocking = true) => {
    report.issues.push({table,key,code,blocking}); if (blocking) report.cutoverAllowed=false;
  };
  const gap = (side: string, key: string, code: string, locator: any, position=0, cursor='none', kind='legacy', session: string|null=null, host: string|null=null) => {
    insertRow(target,'source_streams',{side_id:side,stream_id:'legacy-stream-'+hash([side,key]),stream_key:'legacy:'+key,generation:1,
      source_kind:kind,cursor_kind:cursor,session_id:session,host_kind:host,source_identity:hash(locator),locator_json:canonical(locator),position,
      revision:0,state:'gap',gap_code:code,updated_at_ms:importedAtMs});
  };
  const evidenceCache = new Map<string,string>();
  const evidence = (side: string, key: string, payload: Row, ref: Row = {kind:'legacy_import'}, at=importedAtMs, aliases: Row[]=[], task: number|null=null): string => {
    const cacheKey=canonical([side,key,payload,task]); const prior=evidenceCache.get(cacheKey); if (prior) return prior;
    const id='legacy-evidence-'+hash(cacheKey), sourceId='legacy-source-'+hash([side,key]);
    const existing=target.prepare('SELECT current_revision,revision FROM memory_sources WHERE side_id=? AND source_id=?').get(side,sourceId);
    const revision=existing ? Number(existing.current_revision)+1 : 1;
    const legacy=ref.kind !== 'legacy_import' && ref.kind !== 'event';
    const fp=legacy ? legacyFingerprint(ref) : hash(['memory-source-v2',ref.kind,key]);
    if (!existing) {
      // Pointer sources are deduplicated by exact v1 identity; payload sources have a separate v2 identity.
      insertRow(target,'memory_sources',{side_id:side,source_id:sourceId,kind:ref.kind,canonical_key:key,fingerprint_version:legacy?1:2,
        fingerprint:fp,source_ref_json:canonical(ref),current_revision:null,revision:0,created_at_ms:at});
    }
    for (const alias of new Map(aliases.map(a => [legacyFingerprint(a),a])).values()) {
      const fp=legacyFingerprint(alias);
      if(!target.prepare('SELECT 1 FROM source_barrier_aliases WHERE side_id=? AND source_id=? AND fingerprint_version=1 AND fingerprint=?').get(side,sourceId,fp))
        insertRow(target,'source_barrier_aliases',{side_id:side,source_id:sourceId,fingerprint_version:1,fingerprint:fp,reason:'legacy_coverage'});
    }
    const body=canonical(payload);
    if (Buffer.byteLength(body)>65536) throw new Error('PAYLOAD_TOO_LARGE');
    insertRow(target,'evidence_snapshots',{side_id:side,evidence_id:id,source_id:sourceId,source_revision:revision,task_id:task,
      payload_version:1,redaction_version:1,payload_json:body,content_hash:hash({payload,taskId:task}),observed_at_ms:at});
    target.prepare('UPDATE memory_sources SET current_revision=?,revision=revision+1 WHERE side_id=? AND source_id=?').run(revision,side,sourceId);
    evidenceCache.set(cacheKey,id); report.evidenceRows++; return id;
  };
  // Every original row is retained, including malformed payloads, all sides and orphan rows.
  // Chunking is lossless base64, not a fabricated source body or redaction claim.
  const proofs=new Map<Row,string[]>();
  for (const [table,rows] of Object.entries(tables)) for (let n=0;n<rows.length;n++) {
    const row=rows[n], raw=Buffer.from(canonical(row)), ids:string[]=[];
    const side=typeof row.side_id==='string' && row.side_id ? row.side_id : 'legacy-unassigned';
    for (let offset=0;offset<raw.length;offset+=24000) ids.push(evidence(side,`archive:${table}:${n}:${offset}`,{
      kind:'legacy_archive',table,rowIndex:n,rowHash:sha256(raw),encoding:'base64',offset,totalBytes:raw.length,
      bytes:raw.subarray(offset,offset+24000).toString('base64'),availability:'historical_unverified',observedAt:'import_time'}));
    proofs.set(row,ids);
  }
  const rows:Row[]=[];
  for (const [table,kind] of [['side_memory_episodes','episode'],['side_memory_notes','note']]) for (const r of tables[table]) rows.push({...r,legacy_kind:kind,table,proofs:proofs.get(r)});
  const identity=(r:Row) => canonical([r.side_id,r.legacy_kind,r.id]);
  const refKey=(side:string,r:Row) => canonical([side,r.kind,r.id]);
  const byId=new Map(rows.map(r => [identity(r),r]));
  const ids=new Map(rows.map(r => [identity(r),'legacy-record-'+hash(identity(r))]));
  const bad=new Map<string,string>();
  for (const r of rows) try {
    text(r.side_id);text(r.id); r.at=strictUtcMs(r.created_at);r.updated=strictUtcMs(r.updated_at);
    if (r.updated<r.at) throw new Error('INVALID_TIME_ORDER');
    if (r.forgotten_at) r.forgotten=strictUtcMs(r.forgotten_at);
    r.refs=references(r.source_refs_json); r.content=text(r.legacy_kind==='episode'?r.summary_short:r.content);
    if (Buffer.byteLength(r.content)>131072) throw new Error('CONTENT_TOO_LARGE');
    if (r.legacy_kind==='episode') {
      integer(r.generation,1);text(r.role);text(r.goal);
      const attempts=JSON.parse(r.failed_attempts_json),checks=JSON.parse(r.validation_json);
      if(!Array.isArray(attempts)||!Array.isArray(checks))throw new Error('INVALID_EPISODE_DETAILS');
      for(const attempt of attempts){object(attempt);text(attempt.approach);text(attempt.outcome);}
      for(const check of checks){object(check);text(check.check);if(!['passed','failed','skipped'].includes(check.result)||check.detail!==undefined&&typeof check.detail!=='string')throw new Error('INVALID_EPISODE_DETAILS');}
    }
    for (const ref of r.refs.filter(internal)) if (!byId.has(refKey(r.side_id,ref))) throw new Error('MISSING_OR_CROSS_SIDE_PARENT');
    const seen=new Set([identity(r)]);let next=r;
    while(next.superseded_by) {
      const key=refKey(r.side_id,{kind:r.legacy_kind,id:next.superseded_by});
      if(seen.has(key)) throw new Error('REPLACEMENT_CYCLE');seen.add(key);
      next=byId.get(key)!; if(!next) throw new Error('MISSING_REPLACEMENT');
    }
  } catch (e) { bad.set(identity(r),e instanceof Error?e.message:'INVALID_RECORD'); }
  const visiting=new Set<string>(), visited=new Set<string>();
  function visit(key:string):void {
    if (visited.has(key)||bad.has(key)) return;
    if (visiting.has(key)) {bad.set(key,'PROVENANCE_CYCLE');return;}
    visiting.add(key);const r=byId.get(key)!;
    for(const ref of r.refs.filter(internal)) {const p=refKey(r.side_id,ref);visit(p);if(bad.has(p))bad.set(key,'QUARANTINED_PARENT');}
    visiting.delete(key);visited.add(key);
  }
  for(const key of byId.keys())visit(key);
  // Quarantine replacement chains into invalid records too; never silently drop an edge.
  let changed=true;while(changed){changed=false;for(const r of rows)if(!bad.has(identity(r))) {
    const badReplacement=r.superseded_by&&bad.has(refKey(r.side_id,{kind:r.legacy_kind,id:r.superseded_by}));
    const badParent=r.refs.filter(internal).some((ref:Row)=>bad.has(refKey(r.side_id,ref)));
    if(badReplacement||badParent){bad.set(identity(r),badReplacement?'QUARANTINED_REPLACEMENT':'QUARANTINED_PARENT');changed=true;}
  }}
  const imported=new Set<string>();
  function importRecord(key:string):void {
    if(imported.has(key)||bad.has(key))return;
    const r=byId.get(key)!,id=ids.get(key)!;
    for(const ref of r.refs.filter(internal))importRecord(refKey(r.side_id,ref));
    insertRow(target,'memory_records',{side_id:r.side_id,record_id:id,record_type:r.legacy_kind==='episode'?'episode':'knowledge',knowledge_kind:r.kind??null,
      lifecycle:'draft',current_version:null,revision:0,created_at_ms:r.at});
    const details={scope:r.scope,sourceRefs:r.refs,verifiedBy:r.verified_by??null,modelId:r.model_id??null,legacyScope:r.scope,legacyVerifiedBy:r.verified_by??null,legacyGeneration:r.generation??null,legacyUpdatedAt:r.updated_at,legacyRowEvidence:r.proofs,
      ...(r.legacy_kind==='episode'?{role:r.role,goal:r.goal,summaryShort:r.summary_short,summaryDetail:r.summary_detail,approach:r.approach,rationale:r.rationale,
        failedAttempts:JSON.parse(r.failed_attempts_json),validation:JSON.parse(r.validation_json),nextStep:r.next_step,taskId:r.task_id,modelId:r.model_id,generation:r.generation}: {kind:r.kind,content:r.content})};
    // Large historical details remain in the lossless raw archive, not silently truncated.
    const detailText=canonical(details);
    insertRow(target,'memory_versions',{side_id:r.side_id,record_id:id,version:1,content:r.content,payload_version:1,
      details_json:Buffer.byteLength(detailText)<=131072?detailText:canonical({legacyRowEvidence:r.proofs,legacyScope:r.scope,legacyVerifiedBy:r.verified_by??null,detailsInArchive:true}),
      scope_kind:'side',scope_key:'legacy-uninterpreted',conditions_json:'{}',scope_hash:hash(['side','legacy-uninterpreted',{}]),content_hash:sha256(r.content),
      valid_from_ms:r.at,origin:'legacy',authored_by:'legacy-import',created_at_ms:r.at});
    const edges=new Map<string,Row>();
    for(const proof of r.proofs)edges.set('e:'+proof,{evidence_id:proof,edge_kind:'context'});
    for(const ref of r.refs) {
      if(internal(ref)){const p=ids.get(refKey(r.side_id,ref))!;edges.set('p:'+p,{parent_record_id:p,parent_version:1,edge_kind:'supports'});}
      else {const proof=evidence(r.side_id,canonical(legacyCanonical(ref)),{kind:'legacy_pointer',sourceRef:ref,availability:'original_not_read'},ref,r.at);
        edges.set('e:'+proof,{evidence_id:proof,edge_kind:'supports'});}
    }
    for(const [edge,data] of edges)insertRow(target,'memory_provenance',{side_id:r.side_id,record_id:id,version:1,edge_id:hash(edge),require_current:0,...data});
    target.prepare("UPDATE memory_records SET current_version=1,lifecycle='active',revision=revision+1 WHERE side_id=? AND record_id=?").run(r.side_id,id);
    insertRow(target,'legacy_record_ids',{side_id:r.side_id,legacy_kind:r.legacy_kind,legacy_id:r.id,record_id:id,version:1});
    imported.add(key);report.importedRecords++;
  }
  for(const r of rows) {
    const key=identity(r);
    if(bad.has(key)){report.quarantinedRecords++;issue(r.table,String(r.id),bad.get(key)!);gap(r.side_id,'record:'+key,bad.get(key)!,{legacyRowEvidence:r.proofs});}
    else importRecord(key);
  }
  for(const r of rows)if(imported.has(identity(r))&&r.superseded_by)target.prepare("UPDATE memory_records SET lifecycle='superseded',superseded_by=?,revision=revision+1 WHERE side_id=? AND record_id=?")
    .run(ids.get(refKey(r.side_id,{kind:r.legacy_kind,id:r.superseded_by}))!,r.side_id,ids.get(identity(r))!);

  // Reconcile both cursor sets only by the historical collector's EXACT key construction.
  const collections=tables.side_memory_collection??[], usedCollections=new Set<Row>();
  for(const c of tables.context_source_cursors) {
    const keys=legacyHostCollectionKeys(c.host_kind,c.session_id,c.log_path),local=keys[0];
    const match=collections.filter(r=>r.side_id===c.side_id&&keys.includes(r.source_key));
    match.forEach(r=>usedCollections.add(r));let position=0,code='MIGRATED_IDENTITY_UNVERIFIED';
    try {position=integer(c.byte_offset);strictUtcMs(c.updated_at);for(const m of match){integer(m.offset_value);strictUtcMs(m.updated_at);}
      if(match.length>1 || match.some(m=>m.offset_value!==position)){position=0;code='MIGRATION_CURSOR_CONFLICT';issue('context_source_cursors',local,code);}
      else if(match.length===1)code='MIGRATED_BINDING_UNVERIFIED';
    }catch{code='INVALID_CURSOR';position=0;issue('context_source_cursors',local,code);}
    const host=['pi','desktop','desktop-ssh','antigravity'].includes(c.host_kind)?c.host_kind:null;
    gap(c.side_id,'cursor:'+canonical([c.session_id,c.host_kind,c.log_path]),code,{cursor:c,collection:match},position,'byte',host?'host_log':'legacy',c.session_id,host);
  }
  for(const c of collections)if(!usedCollections.has(c)) {
    const kinds:Row={'task-feed:tasks':'task_created','task-feed:events':'task_events','task-feed:commits':'commit_changes'};
    let position=0,code=kinds[c.source_key]?'MIGRATED_HOT_WATERMARK_UNVERIFIED':'UNRECOGNIZED_COLLECTION_KEY';
    try{position=integer(c.offset_value);strictUtcMs(c.updated_at);}catch{code='INVALID_COLLECTION';issue('side_memory_collection',c.source_key,code);}
    gap(c.side_id,'collection:'+c.source_key,code,{collection:c},position,'sequence',kinds[c.source_key]??'legacy');
  }
  const validatePayload=(p:any,key?:string):Row=>{
    object(p);text(p.key);text(p.content);references(p.sourceRefs);
    if(key!==undefined&&p.key!==key)throw new Error('PAYLOAD_KEY_CONFLICT');
    if(p.milestone!==undefined&&typeof p.milestone!=='boolean')throw new Error('INVALID_PAYLOAD');
    if(p.range){object(p.range);text(p.range.sessionId);text(p.range.hostKind);text(p.range.logPath);integer(p.range.startByte);integer(p.range.endByte,p.range.startByte);}
    if(Buffer.byteLength(canonical(p))>60000)throw new Error('PAYLOAD_TOO_LARGE');return p;
  };
  const payloadEvidence=(side:string,p:Row,at:number):string=>{
    const refs=references(p.sourceRefs), taskRefs=refs.filter(r=>r.kind==='task'||r.kind==='commit'&&r.taskId!==undefined);
    const tasks=[...new Set(taskRefs.map(r=>r.taskId))];
    const task=tasks.length===1?tasks[0]:null;
    // Preserve every original identity as a barrier alias, including task-wide event and task-independent commit identities.
    const event=/^task-feed:events:(\d+)$/.exec(p.key);
    const ref=event&&task?{kind:'event',taskId:task,eventSeq:integer(Number(event[1]),1)}:{kind:'legacy_import',legacySourceKey:p.key};
    return evidence(side,ref.kind==='event'?canonical(ref):'payload:'+p.key,{...p,kind:'legacy_payload',availability:'historical_unverified',redaction:'legacy_unspecified'},ref,at,refs,task);
  };
  const queued=tables.side_memory_evidence??[], evidenceByKey=new Map<string,{row:Row,payload:Row,id:string}>();
  for(const r of queued)try{
    const p=validatePayload(JSON.parse(r.payload_json),r.source_key),at=integer(r.created_at),id=payloadEvidence(r.side_id,p,at);
    evidenceByKey.set(canonical([r.side_id,r.source_key]),{row:r,payload:p,id});
  }catch(e){issue('side_memory_evidence',r.source_key,e instanceof Error?e.message:'INVALID_PAYLOAD');gap(r.side_id,'payload:'+r.source_key,'INVALID_PAYLOAD',{legacyRowEvidence:proofs.get(r)});}
  const payloads=tables.memory_job_payloads??[], jobs=tables.compression_jobs;
  for(const p of payloads)if(!jobs.some(j=>j.id===p.job_id))issue('memory_job_payloads',p.job_id,'ORPHAN_JOB_PAYLOAD');
  for(const r of queued)if(r.job_id&&!jobs.some(j=>j.id===r.job_id&&j.side_id===r.side_id))issue('side_memory_evidence',r.source_key,'ORPHAN_OR_CROSS_SIDE_JOB');
  for(const j of jobs) {
    let at=importedAtMs,updated=importedAtMs,attempts=0,code=j.status==='running'?'LEGACY_RUNNING_INVALIDATED':'LEGACY_REVIEW_REQUIRED';
    const inputs:string[]=[];const p=payloads.find(p=>p.job_id===j.id);
    try {
      at=strictUtcMs(j.created_at);updated=strictUtcMs(j.updated_at);if(updated<at)throw new Error('INVALID_TIME_ORDER');attempts=integer(j.attempts);
      if(j.lease_until!==null)strictUtcMs(j.lease_until);
      const ranges=JSON.parse(j.source_range_json);if(!Array.isArray(ranges))throw new Error('INVALID_SOURCE_RANGES');
      for(const range of ranges){object(range);text(range.sessionId);text(range.hostKind);text(range.logPath);integer(range.startByte);integer(range.endByte,range.startByte);}
      if(!p)throw new Error('MISSING_JOB_PAYLOAD');integer(p.snapshot_revision);integer(p.next_attempt_at);
      const list=JSON.parse(p.payload_json);if(!Array.isArray(list)||!list.length)throw new Error('EMPTY_JOB_PAYLOAD');
      const keys=new Set<string>();
      for(const item of list){const clean=validatePayload(item);if(keys.has(clean.key))throw new Error('DUPLICATE_JOB_INPUT');keys.add(clean.key);
        const match=evidenceByKey.get(canonical([j.side_id,clean.key]));
        const id=payloadEvidence(j.side_id,clean,at);inputs.push(id);
        if(!match || match.row.job_id!==j.id || canonical(match.payload)!==canonical(clean)) {code='CONFLICTING_JOB_PAYLOAD';issue('compression_jobs',j.id,code);}
      }
      if(queued.some(r=>r.side_id===j.side_id&&r.job_id===j.id&&!keys.has(r.source_key))) {code='INCOMPLETE_JOB_PAYLOAD';issue('compression_jobs',j.id,code);}
    }catch(e){code=e instanceof Error?e.message:'INVALID_JOB';issue('compression_jobs',j.id,code);}
    const policy={legacyModelProfile:j.model_profile,legacySourceRanges:j.source_range_json,legacyAttempts:j.attempts,legacyCreatedAt:j.created_at,legacyUpdatedAt:j.updated_at,invalidTimestampBasis:'import_observation_not_legacy_time',legacyRowEvidence:proofs.get(j),
      legacyPayloadEvidence:p?proofs.get(p):[],snapshotRevision:p?.snapshot_revision??null,nextAttemptAt:p?.next_attempt_at??null,reviewRequired:true};
    const inputIds=[...new Set(inputs)];const id='legacy-job-'+hash([j.side_id,j.id]);
    insertRow(target,'memory_jobs',{side_id:j.side_id,job_id:id,kind:'compress',idempotency_key:'legacy:'+j.id,state:'draft',
      input_hash:hash(inputIds.map(id=>target.prepare('SELECT evidence_id,content_hash,task_id FROM evidence_snapshots WHERE side_id=? AND evidence_id=?').get(j.side_id,id))),
      policy_json:canonical(policy),policy_hash:hash(policy),next_attempt_at_ms:importedAtMs,max_attempts:1,legacy_attempts:attempts,
      legacy_state:['pending','running','failed','done'].includes(j.status)?j.status:null,fence:0,created_at_ms:at,updated_at_ms:Math.max(at,updated)});
    inputIds.forEach((input,index)=>insertRow(target,'memory_job_inputs',{side_id:j.side_id,job_id:id,input_index:index,evidence_id:input,require_current:0}));
    target.prepare('UPDATE memory_jobs SET state=?,error_code=? WHERE side_id=? AND job_id=?').run(j.status==='done'?'legacy_done':'quarantined',code,j.side_id,id);
    report.jobs++;
  }
  for(const r of tables.side_memory_injections)try{
    const at=strictUtcMs(r.injected_at);integer(r.binding_generation);text(r.session_id);
    if(!/^[a-f0-9]{64}$/.test(r.snapshot_hash))throw new Error('INVALID_INJECTION_HASH');
    insertRow(target,'memory_injections',{side_id:r.side_id,binding_generation:r.binding_generation,session_id:r.session_id,snapshot_hash:r.snapshot_hash,injected_at_ms:at});report.injections++;
  }catch(e){issue('side_memory_injections',canonical([r.side_id,r.session_id,r.binding_generation]),e instanceof Error?e.message:'INVALID_INJECTION');}

  // Barriers are deliberately last: historical evidence is retained, not replayed into current visibility.
  const tombs=new Map<string,Row>(), explicitTombs=new Set<string>();
  const addTomb=(side:string,ref:Row,at:number,provided?:string)=>{
    const fp=legacyFingerprint(ref);if(provided!==undefined&&provided!==fp)throw new Error('TOMBSTONE_FINGERPRINT_MISMATCH');
    const key=canonical([side,fp]),old=tombs.get(key);
    if(old&&explicitTombs.has(key)){if(at<old.forgotten_at_ms)issue('side_memory_source_tombstones',fp,'FORGET_TIMESTAMP_CONFLICT');return;}
    if(provided!==undefined)explicitTombs.add(key);
    if(old&&old.forgotten_at_ms<=at&&provided===undefined)return;
    const targetKey=internal(ref)?refKey(side,ref):null,record=targetKey&&imported.has(targetKey)?ids.get(targetKey):null;
    tombs.set(key,{side_id:side,fingerprint_version:1,fingerprint:fp,source_ref_json:canonical(ref),target_record_id:record??null,target_version:record?1:null,
      forgotten_at_ms:at,reason_code:'legacy_import'});
  };
  for(const t of tables.side_memory_source_tombstones??[])try{addTomb(t.side_id,JSON.parse(t.source_ref_json),strictUtcMs(t.forgotten_at),t.fingerprint);}
  catch(e){issue('side_memory_source_tombstones',String(t.id),e instanceof Error?e.message:'INVALID_TOMBSTONE');}
  for(const r of rows)if(r.forgotten_at||r.status==='forgotten')try{
    const at=strictUtcMs(r.forgotten_at??r.updated_at),pending=[{kind:r.legacy_kind,id:r.id}],seen=new Set<string>();
    while(pending.length){const ref=pending.pop()!,fp=legacyFingerprint(ref);if(seen.has(fp))continue;seen.add(fp);addTomb(r.side_id,ref,at);
      if(internal(ref)){const parent=byId.get(refKey(r.side_id,ref));if(!parent)throw new Error('MISSING_FORGOTTEN_ANCESTOR');pending.push(...references(parent.source_refs_json));}}
  }catch(e){issue(r.table,String(r.id),e instanceof Error?e.message:'INVALID_FORGET_CLOSURE');}
  for(const t of tombs.values())insertRow(target,'memory_tombstones',t);
  for(const r of rows)if(imported.has(identity(r))&&(r.forgotten_at||r.status==='forgotten')) {
    const id=ids.get(identity(r))!,at=strictUtcMs(r.forgotten_at??r.updated_at);
    insertRow(target,'memory_tombstones',{side_id:r.side_id,fingerprint_version:2,fingerprint:hash(['record-source-v2',id,null]),source_ref_json:canonical({kind:'record',id,version:null}),
      target_record_id:id,target_version:null,forgotten_at_ms:at,reason_code:'legacy_current_forget'});
    target.prepare("UPDATE memory_records SET lifecycle='forgotten',forgotten_at_ms=?,revision=revision+1 WHERE side_id=? AND record_id=?").run(at,r.side_id,id);
  }
  report.tombstones=Number(target.prepare('SELECT count(*) AS n FROM memory_tombstones').get()!.n);
  target.prepare('UPDATE db_meta SET import_manifest_hash=?,mode=? WHERE singleton=1').run(manifestHash,report.cutoverAllowed?'ready':'read_only');
  validateMemoryImport(target,report);
  for(const r of rows)if(imported.has(identity(r))) {
    const mapped=target.prepare('SELECT record_id,version FROM legacy_record_ids WHERE side_id=? AND legacy_kind=? AND legacy_id=?').get(r.side_id,r.legacy_kind,r.id);
    if(mapped?.record_id!==ids.get(identity(r))||mapped?.version!==1)throw new Error('Exact legacy ID mapping failed');
  }
  for(const t of tables.side_memory_source_tombstones??[]) {
    if(report.issues.some(i=>i.table==='side_memory_source_tombstones'&&i.key===String(t.id)))continue;
    const found=target.prepare('SELECT * FROM memory_tombstones WHERE side_id=? AND fingerprint_version=1 AND fingerprint=?').get(t.side_id,t.fingerprint);
    if(!found||found.forgotten_at_ms!==strictUtcMs(t.forgotten_at)||found.source_ref_json!==canonical(JSON.parse(t.source_ref_json)))throw new Error('Legacy tombstone coverage failed');
  }
  for(const [row,ids] of proofs) {
    const chunks=ids.map(id=>target.prepare('SELECT payload_json FROM evidence_snapshots WHERE evidence_id=?').get(id)!);
    const reconstructed=Buffer.concat(chunks.map(r=>Buffer.from(JSON.parse(String(r.payload_json)).bytes,'base64'))).toString('utf8');
    if(reconstructed!==canonical(row))throw new Error('Lossless source-row archive reconciliation failed');
  }
  return report;
}
export function validateMemoryImport(db:DatabaseSync,report:ImportReport):void {
  if(db.prepare('PRAGMA integrity_check').get()!.integrity_check!=='ok'||db.prepare('PRAGMA foreign_key_check').get())throw new Error('Shadow integrity/FK failure');
  const count=(table:string)=>Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n);
  if(count('legacy_record_ids')!==report.importedRecords || report.importedRecords+report.quarantinedRecords!==report.sourceCounts.side_memory_episodes+report.sourceCounts.side_memory_notes
    || count('memory_jobs')!==report.sourceCounts.compression_jobs || count('evidence_snapshots')!==report.evidenceRows)throw new Error('Shadow count reconciliation failed');
  if(count('memory_tombstones')!==report.tombstones||count('memory_injections')!==report.injections)throw new Error('Barrier/receipt count mismatch');
  for(const e of db.prepare('SELECT payload_json,task_id,content_hash FROM evidence_snapshots').all())if(hash({payload:JSON.parse(String(e.payload_json)),taskId:e.task_id})!==e.content_hash)throw new Error('Evidence checksum mismatch');
  if(db.prepare('SELECT 1 FROM memory_versions v WHERE NOT EXISTS(SELECT 1 FROM memory_provenance p WHERE p.side_id=v.side_id AND p.record_id=v.record_id AND p.version=v.version)').get())throw new Error('Missing provenance');
  if(db.prepare("SELECT 1 FROM memory_jobs WHERE state NOT IN ('legacy_done','quarantined') OR lease_owner IS NOT NULL OR lease_until_ms IS NOT NULL").get()
    || count('memory_publications') || count('memory_calls') || count('memory_attempts') || count('memory_verifications'))throw new Error('Fabricated runtime authority');
  for(const job of db.prepare('SELECT side_id,job_id,input_hash FROM memory_jobs').all()) {
    const inputs=db.prepare('SELECT e.evidence_id,e.content_hash,e.task_id FROM memory_job_inputs i JOIN evidence_snapshots e USING(side_id,evidence_id) WHERE i.side_id=? AND i.job_id=? ORDER BY i.input_index').all(job.side_id,job.job_id);
    if(hash(inputs)!==job.input_hash)throw new Error('Frozen job input manifest mismatch');
  }
  if(db.prepare("SELECT 1 FROM memory_records r WHERE lifecycle='forgotten' AND NOT EXISTS(SELECT 1 FROM memory_blocked_versions b WHERE b.side_id=r.side_id AND b.record_id=r.record_id AND b.version=r.current_version)").get())throw new Error('Missing forgotten barrier');
}
export function importLegacyBudget(source:DatabaseSync,target:DatabaseSync,importedAtMs:number) {
  const ownReadSnapshot=!source.isTransaction;if(ownReadSnapshot)source.exec('BEGIN');
  try{return importBudgetSnapshot(source,target,importedAtMs);}finally{if(ownReadSnapshot&&source.isTransaction)source.exec('ROLLBACK');}
}
function importBudgetSnapshot(source:DatabaseSync,target:DatabaseSync,importedAtMs:number) {
  integer(importedAtMs);if(recognizeLegacy(source)!=='budget-v0'||!target.isTransaction)throw new Error('Fresh transactional budget shadow required');
  if(target.prepare('SELECT 1 FROM legacy_budget_balances').get()||target.prepare('SELECT 1 FROM model_call_ledger').get())throw new Error('Budget shadow not fresh');
  const rows=legacyRows(source),manifestHash=hash(rows),issues:ImportIssue[]=[];
  for(const r of rows.daily)try{
    if(typeof r.day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(r.day))throw new Error('INVALID_UTC_DAY');
    strictUtcMs(r.day+'T00:00:00.000Z');integer(r.calls);integer(r.tokens);
    insertRow(target,'legacy_budget_balances',{utc_day:r.day,calls:r.calls,tokens:r.tokens,import_id:manifestHash,imported_at_ms:importedAtMs});
  }catch{issues.push({table:'daily',key:String(r.day),code:'INVALID_OPENING_BALANCE',blocking:true});}
  // No fake per-call rows and no live global leases. Original rows remain in the backup + controlled archive.
  for(const r of rows.leases)try{text(r.owner);integer(r.until_ms);}catch{issues.push({table:'leases',key:String(r.owner),code:'INVALID_LEGACY_LEASE',blocking:true});}
  if(issues.length)target.exec("UPDATE db_meta SET mode='read_only'");
  return {shape:'budget-v0' as const,manifestHash,balances:Number(target.prepare('SELECT count(*) AS n FROM legacy_budget_balances').get()!.n),
    invalidatedLeases:rows.leases.length,issues,cutoverAllowed:issues.length===0,archive:rows};
}
