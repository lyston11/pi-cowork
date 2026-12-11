// Synthetic legacy fixtures only. This is not a deployable migration command.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fixture, insert, tx, hash, check, effective, reserve } from './protocol.mjs';
import { legacyFixture, classifyShape, migrateFixture, cursorDecision, legacyFingerprint, importBudgetTotals } from './legacy-mapping.mjs';
const iso='2026-12-09T10:00:00.000Z';
function setup(t,shape='v0-five') { const old=legacyFixture(shape),target=fixture();t.after(()=>{old.close();target.close();});return {old,target}; }
function note(db,id,patch={}) {insert(db,'side_memory_notes',{id,side_id:'a',kind:'procedure',content:`legacy ${id}`,scope:'legacy plain scope',status:'active',verified_by:'session-recorded-not-truth',source_refs_json:'[]',superseded_by:null,created_at:iso,updated_at:iso,...patch});}
function episode(db,id,patch={}) {insert(db,'side_memory_episodes',{id,side_id:'a',task_id:9,role:'execution',goal:'fixture goal',summary_short:'fixture historical summary',summary_detail:'fixture detail',approach:'fixture method',rationale:'fixture reason',failed_attempts_json:'[]',validation_json:'[]',scope:'fixture scope',next_step:'fixture next',source_refs_json:'[]',model_id:'legacy-model',generation:2,superseded_by:null,forgotten_at:null,created_at:iso,updated_at:iso,...patch});}

test('real five-table v0 and distinct six/ten-table v2 shapes are identified by columns as well as version',()=>{
  for(const shape of ['v0-five','v2-six','v2-ten']){const old=legacyFixture(shape);try{assert.equal(classifyShape(old),shape);
    assert.equal(old.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().n,shape==='v0-five'?5:shape==='v2-six'?6:10);
  }finally{old.close();}}
});

test('unknown columns and fake legacy-v0 nine-table fixtures are refused without modifying the source',t=>{
  const {old,target}=setup(t,'v2-ten');old.exec('DROP TABLE side_memory_source_tombstones; PRAGMA user_version=0');
  const before=old.prepare("SELECT count(*) AS n FROM sqlite_master").get().n;
  assert.throws(()=>migrateFixture(old,target),/unknown legacy shape/);assert.equal(old.prepare('PRAGMA user_version').get().user_version,0);
  assert.equal(old.prepare("SELECT count(*) AS n FROM sqlite_master").get().n,before);
  assert.equal(target.prepare('SELECT count(*) AS n FROM memory_records').get().n,0);
  const other=legacyFixture();try{other.exec('ALTER TABLE side_memory_notes ADD COLUMN unknown_owner TEXT');assert.throws(()=>classifyShape(other),/unknown/);}finally{other.close();}
});

test('legacy IDs, replacement relation and source-free records survive without being declared verified',t=>{
  const {old,target}=setup(t);note(old,'new');note(old,'old',{status:'superseded',superseded_by:'new'});note(old,'b-note',{side_id:'b',kind:'role'});episode(old,'ep');
  const sourceBefore=old.prepare('SELECT * FROM side_memory_notes ORDER BY id').all();
  assert.equal(migrateFixture(old,target).rows,4);
  assert.equal(target.prepare('SELECT count(*) AS n FROM memory_records').get().n,4);
  assert.equal(target.prepare('SELECT count(*) AS n FROM memory_versions').get().n,4);
  const aliases=target.prepare('SELECT * FROM legacy_record_ids ORDER BY legacy_id').all();
  const oldId=aliases.find(r=>r.legacy_id==='old').record_id,newId=aliases.find(r=>r.legacy_id==='new').record_id;
  assert.equal(target.prepare('SELECT superseded_by FROM memory_records WHERE record_id=?').get(oldId).superseded_by,newId);
  assert.equal(effective(target,'a',newId,Date.parse(iso)+1),'candidate');
  assert.equal(target.prepare('SELECT count(*) AS n FROM memory_verifications').get().n,0);
  assert.deepEqual(old.prepare('SELECT * FROM side_memory_notes ORDER BY id').all(),sourceBefore);
  assert.equal(migrateFixture(old,target).duplicate,true);check(target);
});

test('acyclic old internal references are mapped to precise version edges rather than JSON-only IDs',t=>{
  const {old,target}=setup(t);note(old,'parent');note(old,'child',{source_refs_json:JSON.stringify([{kind:'note',id:'parent'}])});
  migrateFixture(old,target);
  const edge=target.prepare('SELECT * FROM memory_provenance WHERE parent_record_id IS NOT NULL').get();assert(edge);assert.equal(edge.parent_version,1);
  assert.equal(target.prepare('SELECT count(*) AS n FROM legacy_record_ids').get().n,2);check(target);
});

test('cross-side and cyclic legacy source references are quarantined by failing atomically',t=>{
  const {old,target}=setup(t);note(old,'a',{source_refs_json:JSON.stringify([{kind:'note',id:'b'}])});note(old,'b',{side_id:'b'});
  assert.throws(()=>migrateFixture(old,target),/cross-side/);
  assert.equal(target.prepare('SELECT count(*) AS n FROM memory_records').get().n,0);
  old.prepare("UPDATE side_memory_notes SET side_id='a',source_refs_json=? WHERE id='b'").run(JSON.stringify([{kind:'note',id:'a'}]));
  assert.throws(()=>migrateFixture(old,target),/cyclic/);
  assert.equal(target.prepare('SELECT count(*) AS n FROM memory_sources').get().n,0);check(target);
});

test('migration interruption rolls back records and import digest; the same snapshot can be retried',t=>{
  const {old,target}=setup(t);note(old,'one');episode(old,'two');
  assert.throws(()=>migrateFixture(old,target,{failAfterRecords:true}),/interruption/);
  assert.equal(target.prepare('SELECT count(*) AS n FROM legacy_record_ids').get().n,0);
  assert.equal(target.prepare('SELECT import_manifest_hash FROM db_meta').get().import_manifest_hash,null);
  assert.equal(migrateFixture(old,target).rows,2);assert(target.prepare('SELECT import_manifest_hash FROM db_meta').get().import_manifest_hash);
  old.prepare("UPDATE side_memory_notes SET content='changed old snapshot' WHERE id='one'").run();
  assert.throws(()=>migrateFixture(old,target),/manifest changed/);check(target);
});

test('v0 forgotten records backfill exact v1 source/self fingerprints and preserve original forget time',t=>{
  const {old,target}=setup(t);const ref={kind:'task',taskId:9};note(old,'forgotten',{status:'forgotten',source_refs_json:JSON.stringify([ref])});
  migrateFixture(old,target);
  for(const source of [ref,{kind:'note',id:'forgotten'}]) {
    const t=target.prepare('SELECT * FROM memory_tombstones WHERE side_id=? AND fingerprint_version=1 AND fingerprint=?').get('a',legacyFingerprint(source));
    assert(t);assert.equal(t.forgotten_at_ms,Date.parse(iso));
  }
  const alias=target.prepare('SELECT record_id FROM legacy_record_ids').get();assert.equal(effective(target,'a',alias.record_id),'hidden');
  assert.equal(target.prepare('SELECT content FROM memory_versions').get().content,'legacy forgotten');check(target);
});

test('v2 tombstones and original injection triple/hash/time migrate without duplicate receipts',t=>{
  const {old,target}=setup(t,'v2-six'),ref={kind:'message',sessionId:'s',messageId:'m',logPath:'/old/location.jsonl'};
  note(old,'note',{source_refs_json:JSON.stringify([ref])});
  insert(old,'side_memory_source_tombstones',{side_id:'a',fingerprint:legacyFingerprint(ref),source_ref_json:JSON.stringify(ref),forgotten_at:iso});
  insert(old,'side_memory_injections',{side_id:'a',binding_generation:7,session_id:'s',snapshot_hash:hash('pack'),injected_at:iso});
  migrateFixture(old,target);
  const receipt=target.prepare('SELECT * FROM memory_injections').get();assert.equal(receipt.binding_generation,7);assert.equal(receipt.session_id,'s');assert.equal(receipt.snapshot_hash,hash('pack'));assert.equal(receipt.injected_at_ms,Date.parse(iso));
  assert.equal(target.prepare('SELECT fingerprint FROM memory_tombstones WHERE fingerprint_version=1').get().fingerprint,legacyFingerprint({...ref,logPath:'/new/location.jsonl'}));
  assert.equal(target.prepare('SELECT count(*) AS n FROM memory_current_versions').get().n,0);assert.equal(migrateFixture(old,target).duplicate,true);check(target);
});

test('conflicting cursors never choose the larger offset and all imported bindings start untrusted',()=>{
  const a={byte_offset:100},b={offset_value:200,identity:'old-file'};
  const conflict=cursorDecision(a,b);assert.equal(conflict.position,0);assert.equal(conflict.resume,false);assert.equal(conflict.gap_code,'MIGRATION_CURSOR_CONFLICT');
  assert.deepEqual(conflict.originalOffsets,{cursor:100,collection:200});
  const equal=cursorDecision(a,{offset_value:100,identity:'old-file'});assert.equal(equal.position,100);assert.equal(equal.resume,false);assert.equal(equal.state,'gap');
  assert.equal(cursorDecision(a,null).gap_code,'MIGRATED_IDENTITY_UNVERIFIED');
});

test('old done/running jobs retain status/counts without invented attempts or reusable leases',t=>{
  const {old,target}=setup(t);
  for(const [id,status]of [['done','done'],['running','running']])insert(old,'compression_jobs',{id,side_id:'a',status,source_range_json:'[]',model_profile:'old-profile',lease_owner:status==='running'?'old-worker':null,lease_until:status==='running'?'2026-12-10T10:00:00.000Z':null,attempts:2,last_error:null,created_at:iso,updated_at:iso});
  migrateFixture(old,target);
  const done=target.prepare("SELECT * FROM memory_jobs WHERE job_id='legacy-done'").get(),run=target.prepare("SELECT * FROM memory_jobs WHERE job_id='legacy-running'").get();
  assert.equal(done.state,'legacy_done');assert.equal(run.state,'quarantined');assert.equal(run.legacy_state,'running');assert.equal(run.legacy_attempts,2);assert.equal(run.lease_owner,null);assert.equal(run.fence,0);
  assert.equal(target.prepare('SELECT count(*) AS n FROM memory_attempts').get().n,0);assert.equal(target.prepare('SELECT count(*) AS n FROM memory_publications').get().n,0);check(target);
});

test('legacy daily totals remain charged exactly once without fabricating model calls',t=>{
  const db=fixture('budget');t.after(()=>db.close());const rows=[{day:'2026-12-10',calls:9,tokens:900}];
  importBudgetTotals(db,rows);importBudgetTotals(db,rows);assert.equal(db.prepare('SELECT calls FROM daily_budget_usage').get().calls,9);assert.equal(db.prepare('SELECT count(*) AS n FROM model_call_ledger').get().n,0);
  assert.throws(()=>importBudgetTotals(db,[{...rows[0],calls:8}]),/changed/);
  const result=reserve(db,{id:'new',side:'a',jobId:'j',attemptId:'a1'},{concurrency:1,calls:9,tokens:100000},Date.UTC(2026,11,10));assert.equal(result.accepted,false);check(db);
});
