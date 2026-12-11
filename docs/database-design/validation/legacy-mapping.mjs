// DESIGN FIXTURE MAPPING, NOT a production migrator. Only accepts an in-memory legacy DB.
// Scope: known v0/v2 shapes, records/aliases, external and acyclic internal provenance,
// tombstones, injections, cursor reconciliation, legacy job classification and budget opening balances.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tx, insert, evidence, version, hash, canonical, makeJob } from './protocol.mjs';

const baseSql = readFileSync(new URL('./legacy-memory-v0.sql', import.meta.url), 'utf8');
const tombSql = `CREATE TABLE side_memory_source_tombstones (
  id INTEGER PRIMARY KEY,side_id TEXT NOT NULL,fingerprint TEXT NOT NULL,
  source_ref_json TEXT NOT NULL CHECK(json_valid(source_ref_json)),forgotten_at TEXT NOT NULL,UNIQUE(side_id,fingerprint));`;
const pipelineSql = `
CREATE TABLE side_memory_revisions(side_id TEXT PRIMARY KEY,revision INTEGER NOT NULL DEFAULT 0);
CREATE TABLE side_memory_evidence(side_id TEXT NOT NULL,source_key TEXT NOT NULL,payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),job_id TEXT REFERENCES compression_jobs(id),created_at INTEGER NOT NULL,PRIMARY KEY(side_id,source_key));
CREATE TABLE side_memory_collection(side_id TEXT NOT NULL,source_key TEXT NOT NULL,offset_value INTEGER NOT NULL DEFAULT 0,identity TEXT NOT NULL DEFAULT '',gap TEXT,updated_at TEXT NOT NULL,PRIMARY KEY(side_id,source_key));
CREATE TABLE memory_job_payloads(job_id TEXT PRIMARY KEY REFERENCES compression_jobs(id),payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),snapshot_revision INTEGER NOT NULL DEFAULT 0,next_attempt_at INTEGER NOT NULL DEFAULT 0);`;
export function legacyFixture(shape='v0-five') {
  const db = new DatabaseSync(':memory:'); db.exec(baseSql);
  if(shape!=='v0-five') db.exec(tombSql+'PRAGMA user_version=2;');
  if(shape==='v2-ten') db.exec(pipelineSql);
  return db;
}
export function classifyShape(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r=>r.name);
  const version = db.prepare('PRAGMA user_version').get().user_version;
  for(const shape of ['v0-five','v2-six','v2-ten']) {
    const expected=legacyFixture(shape);
    try {
      if(expected.prepare('PRAGMA user_version').get().user_version!==version)continue;
      const names=expected.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r=>r.name);
      if(canonical(names)!==canonical(tables))continue;
      if(names.every(name=>canonical(db.prepare(`PRAGMA table_info('${name}')`).all().map(r=>[r.name,r.type,r.notnull,r.dflt_value,r.pk]))===canonical(expected.prepare(`PRAGMA table_info('${name}')`).all().map(r=>[r.name,r.type,r.notnull,r.dflt_value,r.pk])))) return shape;
    } finally { expected.close(); }
  }
  throw new Error('unknown legacy shape: quarantine without modifying source');
}
export function legacyCanonical(ref) {
  switch(ref.kind) {
    case 'task': return {kind:'task',taskId:ref.taskId};
    case 'commit': return {kind:'commit',commitOid:ref.commitOid};
    case 'message': return {kind:'message',sessionId:ref.sessionId,messageId:ref.messageId};
    case 'file': return {kind:'file',path:posix.normalize(ref.path),...(ref.startLine===undefined?{}:{startLine:ref.startLine}),...(ref.endLine===undefined?{}:{endLine:ref.endLine})};
    case 'episode':case 'note':return {kind:ref.kind,id:ref.id};
    default:throw new Error('unknown legacy reference');
  }
}
export const legacyFingerprint=ref=>hash(JSON.stringify(['memory-source-v1',legacyCanonical(ref)]));
const ms=value=>{const n=Date.parse(value);if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)||!Number.isSafeInteger(n)||n<0||new Date(n).toISOString()!==value)throw new Error('invalid legacy time');return n;};
export function cursorDecision(cursor,collection) {
  if(collection && collection.offset_value!==cursor.byte_offset) return {position:0,state:'gap',gap_code:'MIGRATION_CURSOR_CONFLICT',resume:false,
    originalOffsets:{cursor:cursor.byte_offset,collection:collection.offset_value}};
  return {position:cursor.byte_offset,state:'gap',gap_code:collection?.identity?'MIGRATED_BINDING_UNVERIFIED':'MIGRATED_IDENTITY_UNVERIFIED',resume:false,
    originalOffsets:{cursor:cursor.byte_offset,collection:collection?.offset_value??null}};
}
export function migrateFixture(old,target,{failAfterRecords=false}={}) {
  assert(old.prepare('PRAGMA database_list').all().every(r=>!r.file),'fixture mapping refuses disk legacy databases');
  const shape=classifyShape(old), rows=[];
  for(const [table,kind] of [['side_memory_episodes','episode'],['side_memory_notes','note']])
    for(const row of old.prepare(`SELECT * FROM ${table} ORDER BY side_id,id`).all())rows.push({...row,legacy_kind:kind});
  const identity=r=>`${r.side_id}:${r.legacy_kind}:${r.id}`;
  const mapped=new Map(rows.map(r=>[identity(r),`legacy-${hash(identity(r)).slice(0,24)}`]));
  const byId=new Map(rows.map(r=>[identity(r),r]));
  const tableNames=old.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r=>r.name);
  const manifest=hash({shape,tables:Object.fromEntries(tableNames.map(name=>[name,old.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]))});
  const importedHash=target.prepare('SELECT import_manifest_hash FROM db_meta WHERE singleton=1').get().import_manifest_hash;
  const already=target.prepare('SELECT count(*) AS n FROM legacy_record_ids').get().n;
  if(already || importedHash) {
    if(already!==rows.length)throw new Error('partial import must resume from an explicit manifest, not guess');
    for(const row of rows) {
      const found=target.prepare('SELECT record_id,version FROM legacy_record_ids WHERE side_id=? AND legacy_kind=? AND legacy_id=?').get(row.side_id,row.legacy_kind,row.id);
      if(!found || found.record_id!==mapped.get(identity(row)))throw new Error('import alias mismatch');
    }
    if(importedHash!==manifest)throw new Error('import manifest changed');
    return {duplicate:true,shape,rows:rows.length};
  }
  return tx(target,()=>{
    const waiting=[...rows], imported=new Set();
    while(waiting.length) {
      let progress=false;
      for(let i=waiting.length-1;i>=0;i--) {
        const r=waiting[i],refs=JSON.parse(r.source_refs_json);
        const parents=refs.filter(ref=>ref.kind==='note'||ref.kind==='episode');
        for(const ref of parents)if(!byId.has(`${r.side_id}:${ref.kind}:${ref.id}`))throw new Error('missing/cross-side legacy parent');
        if(parents.some(ref=>!imported.has(`${r.side_id}:${ref.kind}:${ref.id}`)))continue;
        const importProof=evidence(target,r.side_id,`legacy-row:${r.legacy_kind}:${r.id}`,'Legacy import provenance; not a truth assertion',
          {kind:'legacy_import',metadata:{legacyRowHash:hash(r),legacyVerifiedBy:r.verified_by??null,legacyScope:r.scope,legacyGeneration:r.generation??null}});
        const edges=[{evidenceId:importProof,current:false,kind:'context'}];
        for(const ref of refs) {
          if(ref.kind==='note'||ref.kind==='episode')edges.push({parent:mapped.get(`${r.side_id}:${ref.kind}:${ref.id}`),parentVersion:1,current:false});
          else edges.push({evidenceId:evidence(target,r.side_id,canonical(legacyCanonical(ref)),'Legacy pointer only; original evidence not read',
            {kind:ref.kind,fingerprintVersion:1,fingerprint:legacyFingerprint(ref),sourceRef:ref,metadata:{availability:'missing',legacyRef:ref}}),current:false});
        }
        const details=r.legacy_kind==='episode'?{role:r.role,goal:r.goal,summary_detail:r.summary_detail,approach:r.approach,rationale:r.rationale,
          failed_attempts:JSON.parse(r.failed_attempts_json),validation:JSON.parse(r.validation_json),next_step:r.next_step,legacyTaskId:r.task_id,
          legacyGeneration:r.generation,legacyScope:r.scope}:{legacyScope:r.scope,legacyVerifiedBy:r.verified_by};
        version(target,r.side_id,mapped.get(identity(r)),r.legacy_kind==='episode'?r.summary_short:r.content,edges,
          {type:r.legacy_kind==='episode'?'episode':'knowledge',kind:r.kind,origin:'legacy',scopeKey:'legacy-uninterpreted',details,createdAt:ms(r.created_at),now:ms(r.updated_at)});
        insert(target,'legacy_record_ids',{side_id:r.side_id,legacy_kind:r.legacy_kind,legacy_id:r.id,record_id:mapped.get(identity(r)),version:1});
        imported.add(identity(r));waiting.splice(i,1);progress=true;
      }
      if(!progress)throw new Error('cyclic legacy source graph requires quarantined review');
    }
    // Preserve replacement edges; do not guess that every edge is a version of the same claim.
    for(const r of rows)if(r.superseded_by) {
      const next=mapped.get(`${r.side_id}:${r.legacy_kind}:${r.superseded_by}`);if(!next)throw new Error('missing legacy replacement');
      // Explicit cycle detection before writing the new active/superseded projection.
      const seen=new Set([r.id]);let cursor=r;
      while(cursor.superseded_by) { if(seen.has(cursor.superseded_by))throw new Error('cyclic legacy replacement');seen.add(cursor.superseded_by);cursor=byId.get(`${r.side_id}:${r.legacy_kind}:${cursor.superseded_by}`);if(!cursor)throw new Error('missing legacy replacement'); }
      target.prepare("UPDATE memory_records SET lifecycle='superseded',superseded_by=?,revision=revision+1 WHERE side_id=? AND record_id=?")
        .run(next,r.side_id,mapped.get(identity(r)));
    }
    if(failAfterRecords)throw new Error('injected migration interruption');
    const addTomb=(side,ref,at,providedFingerprint)=>{
      const internal=ref.kind==='note'||ref.kind==='episode',record=internal?mapped.get(`${side}:${ref.kind}:${ref.id}`):null;
      target.prepare('INSERT OR IGNORE INTO memory_tombstones VALUES(?,1,?,?,?,?,?,?)')
        .run(side,providedFingerprint||legacyFingerprint(ref),JSON.stringify(ref),record||null,record?1:null,at,'legacy_import');
    };
    if(shape!=='v0-five')for(const t of old.prepare('SELECT * FROM side_memory_source_tombstones ORDER BY forgotten_at,id').all())addTomb(t.side_id,JSON.parse(t.source_ref_json),ms(t.forgotten_at),t.fingerprint);
    for(const r of rows)if(r.forgotten_at || r.status==='forgotten') {
      const at=ms(r.forgotten_at||r.updated_at),queue=[{kind:r.legacy_kind,id:r.id}],seen=new Set();
      while(queue.length) { const ref=queue.pop(),fp=legacyFingerprint(ref);if(seen.has(fp))continue;seen.add(fp);addTomb(r.side_id,ref,at);
        if(ref.kind==='note'||ref.kind==='episode'){const parent=byId.get(`${r.side_id}:${ref.kind}:${ref.id}`);if(!parent)throw new Error('missing forgotten ancestor');queue.push(...JSON.parse(parent.source_refs_json));}}
      const id=mapped.get(identity(r));insert(target,'memory_tombstones',{side_id:r.side_id,fingerprint_version:2,fingerprint:hash(['record-source-v2',id,null]),source_ref_json:canonical({kind:'record',id,version:null}),target_record_id:id,target_version:null,forgotten_at_ms:at,reason_code:'legacy_current_forget'});
      target.prepare("UPDATE memory_records SET lifecycle='forgotten',forgotten_at_ms=?,revision=revision+1 WHERE side_id=? AND record_id=?").run(at,r.side_id,id);
    }
    for(const r of old.prepare('SELECT * FROM side_memory_injections').all())insert(target,'memory_injections',{side_id:r.side_id,binding_generation:r.binding_generation,session_id:r.session_id,snapshot_hash:r.snapshot_hash,injected_at_ms:ms(r.injected_at)});
    for(const j of old.prepare('SELECT * FROM compression_jobs').all())makeJob(target,j.side_id,`legacy-${j.id}`,[],
      {key:`legacy:${j.id}`,legacyAttempts:j.attempts,legacyState:j.status,state:j.status==='done'?'legacy_done':'quarantined',createdAt:ms(j.created_at)});
    target.prepare('UPDATE db_meta SET import_manifest_hash=? WHERE singleton=1').run(manifest);
    return {duplicate:false,shape,rows:rows.length};
  });
}
export function importBudgetTotals(db,rows,importId='fixture-import') {
  return tx(db,()=>{for(const r of rows){const prior=db.prepare('SELECT * FROM legacy_budget_balances WHERE utc_day=?').get(r.day);
    if(prior){if(prior.calls!==r.calls||prior.tokens!==r.tokens||prior.import_id!==importId)throw new Error('legacy budget import changed');continue;}
    insert(db,'legacy_budget_balances',{utc_day:r.day,calls:r.calls,tokens:r.tokens,import_id:importId,imported_at_ms:1});}});
}
