import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, readFileSync, existsSync, writeFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostname } from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { legacyFixture } from '../docs/database-design/validation/legacy-mapping.mjs';
import { MemoryStore } from '../memory-store.ts';
import { installSqlSchema, openVersionedDatabase } from '../database.ts';
import { importLegacyMemory, importLegacyBudget, insertRow, legacyFingerprint, recognizeLegacy, schemaObjects, strictUtcMs, canonical } from '../memory-migration.ts';
import { acquireMaintenance, backupDatabase, backupMaintenanceSet, buildMaintenanceShadows, captureProcessIdentity, cutoverMaintenanceSet, diagnoseDatabase,
  prepareMaintenance, readMaintenanceManifest, recoverMaintenanceLock, releaseMaintenanceWriters, verifyOfflineProof } from '../database-maintenance.ts';
import type { MaintenanceManifest, OfflineProof } from '../database-maintenance.ts';
const base=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const at='2026-03-01T12:30:15.000Z', later='2026-03-02T12:30:15.000Z', now=Date.parse(later), fp='a'.repeat(64);
function dir(t:any){const d=mkdtempSync(join(base,'.maintenance-test-'));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;}
function oldMemory(path:string,shape='v0-five'){
  const template=legacyFixture(shape),db=new DatabaseSync(path);
  for(const o of schemaObjects(template))db.exec(o.sql);
  db.exec(`PRAGMA user_version=${shape==='v0-five'?0:2}`);template.close();return db;
}
function oldBudget(path:string){const db=new DatabaseSync(path);db.exec('CREATE TABLE daily(day TEXT PRIMARY KEY,calls INTEGER NOT NULL,tokens INTEGER NOT NULL); CREATE TABLE leases(owner TEXT PRIMARY KEY,until_ms INTEGER NOT NULL)');return db;}
function note(db:DatabaseSync,id:string,changes:any={}){insertRow(db,'side_memory_notes',{id,side_id:'s',kind:'decision',content:'content '+id,scope:'uninterpreted old scope',status:'active',verified_by:'old model claim',source_refs_json:'[]',superseded_by:null,created_at:at,updated_at:later,...changes});}
function episode(db:DatabaseSync,id:string,changes:any={}){insertRow(db,'side_memory_episodes',{id,side_id:'s',task_id:null,role:'role',goal:'goal',summary_short:'episode '+id,summary_detail:'details',approach:'approach',rationale:'why',failed_attempts_json:'[]',validation_json:'[]',scope:'scope',next_step:'next',source_refs_json:'[]',model_id:'old-model',generation:3,superseded_by:null,forgotten_at:null,created_at:at,updated_at:later,...changes});}
function job(db:DatabaseSync,id:string,status='pending',changes:any={}){insertRow(db,'compression_jobs',{id,side_id:'s',status,source_range_json:'[]',model_profile:'old-profile',lease_owner:status==='running'?'old-pid':null,lease_until:status==='running'?later:null,attempts:2,last_error:null,created_at:at,updated_at:later,...changes});}
function shadowMemory(){return openVersionedDatabase(':memory:',{family:'cowork-memory',version:3,channelId:'channel',initialize:db=>installSqlSchema(db,'memory')});}
function convert(old:DatabaseSync){const db=shadowMemory();db.exec('BEGIN IMMEDIATE');try{const report=importLegacyMemory(old,db,now);db.exec('COMMIT');return {db,report};}catch(e){db.exec('ROLLBACK');db.close();throw e;}}
function proof(m:MaintenanceManifest):OfflineProof{const self=captureProcessIdentity(process.pid);return {version:1,runId:m.runId,host:hostname(),bootId:self.bootId,issuedAtMs:Date.now(),processes:[],databasePaths:m.files.map(f=>f.path),attestor:'fixture operator',attestation:'ALL_WRITERS_STOPPED_SUPERVISORS_DISABLED_COMPATIBLE_ENTRYPOINTS_ONLY',noWriterProcessesEverStarted:true,externalRequests:'NONE_OR_ACCOUNTED_WITHOUT_REFUND'};}
const count=(db:DatabaseSync,table:string)=>Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n);

test('explicit version AND complete DDL shape recognition, including real legacy indexes/triggers',()=>{
  for(const shape of ['v0-five','v2-six','v2-ten']){
    const db=legacyFixture(shape);try{
      assert.equal(recognizeLegacy(db),'memory-'+shape);
      db.exec('CREATE INDEX side_memory_episodes_recent ON side_memory_episodes(side_id,created_at DESC,id DESC)');
      assert.equal(recognizeLegacy(db),'memory-'+shape);
      if(shape==='v2-ten'){
        db.exec(`CREATE TRIGGER side_memory_notes_revision_INSERT AFTER INSERT ON side_memory_notes BEGIN INSERT INTO side_memory_revisions(side_id,revision) VALUES(NEW.side_id,1) ON CONFLICT(side_id) DO UPDATE SET revision=revision+1; END`);
        assert.throws(()=>recognizeLegacy(db),/shape/);
        db.exec('DROP TRIGGER side_memory_notes_revision_INSERT');
        for(const table of ['side_memory_episodes','side_memory_notes','side_memory_source_tombstones'])for(const op of ['INSERT','UPDATE'])
          db.exec(`CREATE TRIGGER ${table}_revision_${op} AFTER ${op} ON ${table} BEGIN INSERT INTO side_memory_revisions(side_id,revision) VALUES(NEW.side_id,1) ON CONFLICT(side_id) DO UPDATE SET revision=revision+1; END`);
        assert.equal(recognizeLegacy(db),'memory-v2-ten');
      }
      db.exec(`PRAGMA user_version=${shape==='v0-five'?2:0}`);assert.throws(()=>recognizeLegacy(db),/shape/);
      db.exec('PRAGMA user_version=99');assert.throws(()=>recognizeLegacy(db),/shape/);
    }finally{db.close();}
  }
  for(const alteration of ['ALTER TABLE side_memory_notes ADD COLUMN unknown TEXT',"CREATE TRIGGER extra AFTER INSERT ON side_memory_notes BEGIN SELECT 1; END",'CREATE TABLE unknown(x)']){
    const db=legacyFixture();try{db.exec(alteration);assert.throws(()=>recognizeLegacy(db),/shape/);}finally{db.close();}
  }
  const original=legacyFixture(),db=new DatabaseSync(':memory:');try{for(const o of schemaObjects(original))db.exec(o.sql.replace('generation>=1','generation>=0'));assert.throws(()=>recognizeLegacy(db),/shape/);}finally{db.close();original.close();}
});
test('UTC parser rejects normalization, offsets, leap errors and noncanonical forms',()=>{
  for(const date of ['2026-02-30T00:00:00.000Z','2025-02-29T00:00:00.000Z','2026-04-31T00:00:00.000Z','2026-01-01T24:00:00.000Z','2026-01-01T00:00:00Z','2026-01-01T00:00:00.000+00:00','1969-12-31T23:59:59.999Z'])assert.throws(()=>strictUtcMs(date),/UTC/);
  assert.equal(strictUtcMs('2024-02-29T00:00:00.000Z'),Date.parse('2024-02-29T00:00:00.000Z'));
});
test('diagnose is read-only, unknown shapes remain unknown, missing paths never create files',t=>{
  const d=dir(t),path=join(d,'old.sqlite'),db=oldMemory(path);note(db,'a');db.close();const before=readFileSync(path),mtime=statSync(path).mtimeMs;
  assert.equal(diagnoseDatabase(path).shape,'memory-v0-five');assert.deepEqual(readFileSync(path),before);assert.equal(statSync(path).mtimeMs,mtime);
  assert.throws(()=>diagnoseDatabase(join(d,'missing.sqlite')));assert.equal(existsSync(join(d,'missing.sqlite')),false);
  assert.throws(()=>openVersionedDatabase(path,{family:'cowork-memory',version:3,channelId:'channel'}),/maintenance/);
  assert.deepEqual(readFileSync(path),before);
});
test('node sqlite backup includes committed WAL without checkpointing or modifying source',async t=>{
  const d=dir(t),path=join(d,'wal.sqlite'),db=oldMemory(path);db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
  note(db,'wal-only');assert.ok(statSync(path+'-wal').size>0);const main=readFileSync(path),wal=readFileSync(path+'-wal');
  const receipt=await backupDatabase(path,join(d,'backup.sqlite'));
  const copy=new DatabaseSync(receipt.path,{readOnly:true});try{assert.equal(count(copy,'side_memory_notes'),1);}finally{copy.close();}
  assert.deepEqual(readFileSync(path),main);assert.deepEqual(readFileSync(path+'-wal'),wal);db.close();
  assert.match(receipt.sha256,/^[a-f0-9]{64}$/);assert.throws(()=>diagnoseDatabase(join(d,'missing')));
  await assert.rejects(()=>backupDatabase(path,receipt.path),/exists/);
});
test('five-table import preserves every side, exact old IDs, separate superseded identities, candidate status and v0 forget closure',()=>{
  const old=legacyFixture();episode(old,'ep',{source_refs_json:JSON.stringify([{kind:'task',taskId:7}])});
  note(old,'new');note(old,'old',{status:'superseded',superseded_by:'new'});
  note(old,'child',{source_refs_json:JSON.stringify([{kind:'note',id:'old'}])});
  note(old,'forgot',{status:'forgotten',source_refs_json:JSON.stringify([{kind:'episode',id:'ep'}])});
  note(old,'other',{side_id:'other-side'});
  insertRow(old,'side_memory_injections',{side_id:'s',binding_generation:3,session_id:'session',snapshot_hash:fp,injected_at:at});
  const {db,report}=convert(old);try{
    assert.equal(report.cutoverAllowed,true);assert.equal(count(db,'legacy_record_ids'),6);assert.equal(count(db,'memory_verifications'),0);
    const alias=(id:string)=>db.prepare('SELECT * FROM legacy_record_ids WHERE legacy_id=?').get(id)!;
    assert.notEqual(alias('old').record_id,alias('new').record_id);assert.equal(alias('old').version,1);
    const parent=db.prepare('SELECT parent_record_id,parent_version FROM memory_provenance WHERE record_id=? AND parent_record_id IS NOT NULL').get(alias('child').record_id as string)!;
    assert.equal(parent.parent_record_id,alias('old').record_id);assert.equal(parent.parent_version,1);
    assert.equal(db.prepare('SELECT declared_verification FROM memory_current_versions WHERE record_id=?').get(alias('new').record_id as string)!.declared_verification,'candidate');
    assert.equal(JSON.parse(String(db.prepare('SELECT details_json FROM memory_versions WHERE record_id=?').get(alias('new').record_id as string)!.details_json)).legacyVerifiedBy,'old model claim');
    assert.equal(db.prepare('SELECT injected_at_ms FROM memory_injections').get()!.injected_at_ms,Date.parse(at));
    assert.ok(db.prepare('SELECT 1 FROM memory_tombstones WHERE fingerprint=?').get(legacyFingerprint({kind:'task',taskId:7})));
    assert.ok(db.prepare('SELECT 1 FROM memory_blocked_versions WHERE record_id=?').get(alias('ep').record_id as string));
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  }finally{db.close();old.close();}
});
test('six-table v1 tombstones keep exact fingerprint, first UTC timestamp and orphan barriers',()=>{
  const old=legacyFixture('v2-six'),ref={kind:'message',sessionId:'ses',messageId:'m',logPath:'/old/log'};
  insertRow(old,'side_memory_source_tombstones',{side_id:'s',fingerprint:legacyFingerprint(ref),source_ref_json:JSON.stringify(ref),forgotten_at:at});
  note(old,'forgot',{status:'forgotten',source_refs_json:JSON.stringify([ref])});const {db,report}=convert(old);
  try{assert.equal(report.cutoverAllowed,true);const row=db.prepare('SELECT * FROM memory_tombstones WHERE fingerprint=?').get(legacyFingerprint(ref))!;
    assert.equal(row.fingerprint_version,1);assert.equal(row.forgotten_at_ms,Date.parse(at));assert.equal(row.target_record_id,null);
    assert.equal(JSON.parse(String(row.source_ref_json)).logPath,'/old/log');
  }finally{db.close();old.close();}
});
test('full ten-table payload mapping retains inputs/order, aliases, revisions, all cursors and non-authoritative job history',()=>{
  const old=legacyFixture('v2-ten');note(old,'a');
  insertRow(old,'side_memory_revisions',{side_id:'s',revision:23});
  const task={kind:'task',taskId:9},commit={kind:'commit',commitOid:'b'.repeat(40),taskId:9};
  const payloads=[{key:'task-feed:events:14',content:'event source body',sourceRefs:[task],milestone:true},{key:'task-feed:commits:15',content:'commit body',sourceRefs:[commit]}];
  for(const [id,status] of [['pending','pending'],['done','done'],['running','running']]){
    job(old,id,status);const list=payloads.map(p=>({...p,key:id==='pending'?p.key:p.key+':'+id}));
    for(const p of list)insertRow(old,'side_memory_evidence',{side_id:'s',source_key:p.key,payload_json:JSON.stringify(p),job_id:id,created_at:Date.parse(at)});
    insertRow(old,'memory_job_payloads',{job_id:id,payload_json:JSON.stringify(list),snapshot_revision:23,next_attempt_at:0});
  }
  insertRow(old,'context_source_cursors',{side_id:'s',session_id:'session',host_kind:'pi',log_path:'/logs/a',byte_offset:200,last_message_id:'m',updated_at:at});
  insertRow(old,'side_memory_collection',{side_id:'s',source_key:'host:pi:session:/logs/a',offset_value:200,identity:'inode-identity',gap:null,updated_at:at});
  insertRow(old,'side_memory_collection',{side_id:'other-side',source_key:'task-feed:events',offset_value:44,identity:'',gap:null,updated_at:at});
  insertRow(old,'side_memory_source_tombstones',{side_id:'s',fingerprint:legacyFingerprint(task),source_ref_json:JSON.stringify(task),forgotten_at:at});
  const {db,report}=convert(old);try{
    assert.equal(report.cutoverAllowed,true);assert.equal(report.sourceCounts.side_memory_evidence,6);assert.equal(count(db,'memory_job_inputs'),6);
    assert.equal(count(db,'memory_publications'),0);assert.equal(count(db,'memory_calls'),0);assert.equal(count(db,'memory_attempts'),0);
    assert.equal(db.prepare("SELECT state FROM memory_jobs WHERE legacy_state='done'").get()!.state,'legacy_done');
    assert.equal(db.prepare("SELECT state FROM memory_jobs WHERE legacy_state='running'").get()!.state,'quarantined');
    assert.equal(db.prepare("SELECT lease_owner FROM memory_jobs WHERE legacy_state='running'").get()!.lease_owner,null);
    const event=db.prepare("SELECT * FROM memory_sources WHERE kind='event'").get()!;
    assert.ok(db.prepare('SELECT 1 FROM source_barrier_aliases WHERE source_id=? AND fingerprint=?').get(event.source_id as string,legacyFingerprint(task)));
    assert.ok(db.prepare('SELECT 1 FROM memory_forbidden_sources WHERE source_id=?').get(event.source_id as string));
    assert.ok(db.prepare('SELECT 1 FROM source_barrier_aliases WHERE fingerprint=?').get(legacyFingerprint(commit)));
    assert.equal(db.prepare("SELECT position FROM source_streams WHERE source_kind='host_log'").get()!.position,200);
    assert.equal(db.prepare("SELECT gap_code FROM source_streams WHERE source_kind='host_log'").get()!.gap_code,'MIGRATED_BINDING_UNVERIFIED');
    assert.ok(db.prepare("SELECT 1 FROM evidence_snapshots WHERE payload_json LIKE '%side_memory_revisions%'").get());
    const inputs=db.prepare("SELECT i.input_index,e.payload_json FROM memory_job_inputs i JOIN memory_jobs j USING(side_id,job_id) JOIN evidence_snapshots e USING(side_id,evidence_id) WHERE j.legacy_state='pending' ORDER BY i.input_index").all();
    assert.deepEqual(inputs.map(r=>JSON.parse(String(r.payload_json)).content),payloads.map(p=>p.content));
  }finally{db.close();old.close();}
});
test('invalid time/refs/cycles, conflicting cursor and dual payloads are quarantined with lossless evidence',()=>{
  const old=legacyFixture('v2-ten');note(old,'invalid-date',{created_at:'2026-02-30T00:00:00.000Z'});
  note(old,'a',{source_refs_json:JSON.stringify([{kind:'note',id:'b'}])});note(old,'b',{source_refs_json:JSON.stringify([{kind:'note',id:'a'}])});
  note(old,'cross',{source_refs_json:JSON.stringify([{kind:'note',id:'elsewhere'}])});note(old,'elsewhere',{side_id:'elsewhere'});
  job(old,'conflict','running');const p={key:'source',content:'stored evidence',sourceRefs:[{kind:'task',taskId:3}]};
  insertRow(old,'side_memory_evidence',{side_id:'s',source_key:p.key,payload_json:JSON.stringify(p),job_id:'conflict',created_at:now});
  insertRow(old,'memory_job_payloads',{job_id:'conflict',payload_json:JSON.stringify([{...p,content:'different job evidence'}]),snapshot_revision:0,next_attempt_at:0});
  insertRow(old,'context_source_cursors',{side_id:'s',session_id:'ses',host_kind:'pi',log_path:'/a',byte_offset:100,last_message_id:null,updated_at:at});
  insertRow(old,'side_memory_collection',{side_id:'s',source_key:'host:pi:ses:/a',offset_value:101,identity:'inode',gap:null,updated_at:at});
  const {db,report}=convert(old);try{
    assert.equal(report.cutoverAllowed,false);assert.equal(report.quarantinedRecords,4);assert.equal(report.importedRecords,1);
    assert.equal(db.prepare('SELECT mode FROM db_meta').get()!.mode,'read_only');
    assert.equal(db.prepare("SELECT position FROM source_streams WHERE gap_code='MIGRATION_CURSOR_CONFLICT'").get()!.position,0);
    assert.equal(db.prepare('SELECT state FROM memory_jobs').get()!.state,'quarantined');
    const payloads=db.prepare("SELECT payload_json FROM evidence_snapshots WHERE json_extract(payload_json,'$.kind')='legacy_payload'").all();
    assert.deepEqual(payloads.map(r=>JSON.parse(String(r.payload_json)).content).sort(),['different job evidence','stored evidence']);
    assert.equal(count(db,'legacy_record_ids'),1);assert.ok(report.issues.some(i=>i.code==='INVALID_UTC_TIME'));
    const archives=db.prepare("SELECT payload_json FROM evidence_snapshots WHERE json_extract(payload_json,'$.table')='side_memory_notes'").all();
    assert.equal(archives.length,5);assert.ok(archives.some(r=>Buffer.from(JSON.parse(String(r.payload_json)).bytes,'base64').toString().includes('2026-02-30')));
  }finally{db.close();old.close();}
});
test('budget import preserves opening balances only and invalidates old leases without refunds',()=>{
  const old=oldBudget(':memory:');old.exec("INSERT INTO daily VALUES('2026-03-01',7,999); INSERT INTO leases VALUES('old-worker',123456)");
  const db=openVersionedDatabase(':memory:',{family:'cowork-memory-budget',version:1,initialize:db=>installSqlSchema(db,'budget')});
  try{db.exec('BEGIN');const report=importLegacyBudget(old,db,now);db.exec('COMMIT');assert.equal(report.cutoverAllowed,true);assert.equal(report.invalidatedLeases,1);
    assert.equal(count(db,'model_call_ledger'),0);assert.deepEqual({...db.prepare('SELECT * FROM daily_budget_usage').get()},{utc_day:'2026-03-01',calls:7,tokens:999});
    assert.equal(report.archive.leases[0].owner,'old-worker');
  }finally{db.close();old.close();}
});
test('invalid legacy tombstone timestamp and budget dates prohibit cutover rather than inventing times',()=>{
  const old=legacyFixture('v2-six');const ref={kind:'task',taskId:2};insertRow(old,'side_memory_source_tombstones',{side_id:'s',fingerprint:legacyFingerprint(ref),source_ref_json:JSON.stringify(ref),forgotten_at:'2026-02-30T00:00:00.000Z'});
  const converted=convert(old);assert.equal(converted.report.cutoverAllowed,false);converted.db.close();old.close();
  const budget=oldBudget(':memory:');budget.exec("INSERT INTO daily VALUES('2026-02-30',1,2)");
  const db=openVersionedDatabase(':memory:',{family:'cowork-memory-budget',version:1,initialize:db=>installSqlSchema(db,'budget')});
  try{db.exec('BEGIN');const report=importLegacyBudget(budget,db,now);db.exec('COMMIT');assert.equal(report.cutoverAllowed,false);assert.equal(count(db,'legacy_budget_balances'),0);assert.equal(report.archive.daily.length,1);}finally{budget.close();db.close();}
});
async function planned(t:any){const d=dir(t),memory=join(d,'memory.sqlite'),budget=join(d,'budget.sqlite');const a=oldMemory(memory);note(a,'a');a.close();const b=oldBudget(budget);b.exec("INSERT INTO daily VALUES('2026-03-01',5,123)");b.close();
  const m=prepareMaintenance({stateRoot:d,directory:join(d,'run'),databases:[{path:memory,family:'memory',channelId:'channel'},{path:budget,family:'budget'}]});return {d,m};}
test('offline proof validates explicit process identities and requires PID absence, full scope, fresh attestation',async t=>{
  const {m}=await planned(t);const p=proof(m);const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});await once(child,'spawn');const identity=captureProcessIdentity(child.pid!);
  t.after(()=>{try{child.kill('SIGKILL');}catch{}});p.processes=[identity];delete p.noWriterProcessesEverStarted;
  assert.throws(()=>verifyOfflineProof(m,p),/still exists/);const exited=once(child,'exit');child.kill('SIGTERM');await exited;verifyOfflineProof(m,p);
  assert.throws(()=>verifyOfflineProof(m,{...p,databasePaths:[]}),/proof/);assert.throws(()=>verifyOfflineProof(m,{...p,issuedAtMs:Date.now()-300001}),/proof/);
  assert.throws(()=>verifyOfflineProof(m,{...p,processes:[]}),/proof/);assert.throws(()=>verifyOfflineProof(m,{...p,processes:[{...identity,pid:-1}]}),/identity/);
});
test('multi-database maintenance requires explicit proof/confirmation and prohibits rollback after release/reopen',async t=>{
  const {m,d}=await planned(t),p=proof(m);assert.equal(existsSync(join(d,'.cowork-maintenance')),false);
  assert.throws(()=>acquireMaintenance(m.directory,{} as OfflineProof),/proof/);acquireMaintenance(m.directory,p);
  const other=prepareMaintenance({stateRoot:d,directory:join(d,'other-run'),databases:m.files.map(f=>({path:f.path,family:f.family,channelId:f.channelId}))});
  assert.throws(()=>acquireMaintenance(other.directory,proof(other)),/EEXIST/);
  await backupMaintenanceSet(m.directory,p);await buildMaintenanceShadows(m.directory,p);
  assert.equal(diagnoseDatabase(m.files[0].path).shape,'memory-v0-five');
  assert.throws(()=>cutoverMaintenanceSet(m.directory,p,'yes'),/confirmation/);
  const installed=cutoverMaintenanceSet(m.directory,p,`CUTOVER:${m.runId}`);assert.equal(installed.state,'installed');assert.equal(installed.files.every(f=>f.phase==='verified'),true);
  assert.equal(existsSync(join(d,'.cowork-maintenance')),true);
  releaseMaintenanceWriters(m.directory,p,`RELEASE:${m.runId}`);assert.equal(existsSync(join(d,'.cowork-maintenance')),false);
  const db=openVersionedDatabase(m.files[0].path,{family:'cowork-memory',version:3,channelId:'channel'});db.exec("UPDATE db_meta SET created_at_ms=created_at_ms+1");db.close();const newer=readFileSync(m.files[0].path);
  assert.throws(()=>cutoverMaintenanceSet(m.directory,p,`CUTOVER:${m.runId}`),/released|lock\/sentinel/);assert.throws(()=>recoverMaintenanceLock(m.directory,p),/released/);
  assert.deepEqual(readFileSync(m.files[0].path),newer);assert.equal(readMaintenanceManifest(m.directory).writersReleased,true);
});
test('durable per-file journal resumes crash gaps after either rename, with whole set fenced',async t=>{
  for(const step of ['0:original_renamed','0:replacement_renamed','0:verified']){
    const {m,d}=await planned(t),p=proof(m);acquireMaintenance(m.directory,p);await backupMaintenanceSet(m.directory,p);await buildMaintenanceShadows(m.directory,p);
    assert.throws(()=>cutoverMaintenanceSet(m.directory,p,`CUTOVER:${m.runId}`,{afterDurableStep:s=>{if(s===step)throw new Error('crash');}}),/crash/);
    assert.equal(existsSync(join(d,'.cowork-maintenance')),true);assert.equal(readMaintenanceManifest(m.directory).writersReleased,false);
    assert.equal(cutoverMaintenanceSet(m.directory,p,`CUTOVER:${m.runId}`).state,'installed');
  }
});
test('real process exit leaves operation lock; explicit dead-coordinator recovery resumes journal',async t=>{
  const {m,d}=await planned(t),p=proof(m);acquireMaintenance(m.directory,p);await backupMaintenanceSet(m.directory,p);await buildMaintenanceShadows(m.directory,p);
  const script=`import {cutoverMaintenanceSet} from ${JSON.stringify(new URL('../database-maintenance.ts',import.meta.url).href)};cutoverMaintenanceSet(${JSON.stringify(m.directory)},${JSON.stringify(p)},${JSON.stringify('CUTOVER:'+m.runId)},{afterDurableStep:s=>{if(s==='0:original_renamed')process.exit(71)}});`;
  const child=spawn(process.execPath,['--input-type=module','-e',script],{stdio:'pipe'});const [code]=await once(child,'exit');assert.equal(code,71);
  assert.equal(existsSync(join(m.directory,'operation.lock')),true);assert.equal(existsSync(join(d,'.cowork-maintenance')),true);
  recoverMaintenanceLock(m.directory,p);assert.equal(cutoverMaintenanceSet(m.directory,p,`CUTOVER:${m.runId}`).state,'installed');
});
test('source drift, blocking gaps and corrupted shadows fail closed before any live rename',async t=>{
  const {m}=await planned(t),p=proof(m);acquireMaintenance(m.directory,p);await backupMaintenanceSet(m.directory,p);await buildMaintenanceShadows(m.directory,p);
  const db=new DatabaseSync(m.files[0].path);note(db,'drift');db.close();
  assert.throws(()=>cutoverMaintenanceSet(m.directory,p,`CUTOVER:${m.runId}`),/Source changed/);assert.equal(existsSync(m.files[0].savedPath),false);
  writeFileSync(m.files[1].shadowPath,'corrupt');assert.throws(()=>cutoverMaintenanceSet(m.directory,p,`CUTOVER:${m.runId}`));
  assert.equal(diagnoseDatabase(m.files[0].path).shape,'memory-v0-five');
});

test('WAL diagnostics never create coordination files, even on a closed WAL database',t=>{
  const d=dir(t),path=join(d,'closed-wal.sqlite'),db=oldMemory(path);db.exec('PRAGMA journal_mode=WAL');note(db,'n');db.close();
  const before=readdirSync(d).sort(),body=readFileSync(path);const result=diagnoseDatabase(path);
  assert.equal(result.shape,'uninspected-wal');assert.equal(result.schema.length,0);
  assert.deepEqual(readdirSync(d).sort(),before);assert.deepEqual(readFileSync(path),body);
});
test('migrated disk shadow reopens through runtime MemoryStore with exact legacy fields and candidates',async t=>{
  const d=dir(t),channel=join(d,'channel'),handoff=join(channel,'pi-handoff');mkdirSync(handoff,{recursive:true});
  const path=join(handoff,'memory.sqlite'),old=oldMemory(path,'v2-ten');
  const refs=[{kind:'task',taskId:5}];
  note(old,'old-note',{source_refs_json:JSON.stringify(refs)});episode(old,'old-episode',{task_id:5,source_refs_json:JSON.stringify(refs)});
  for(const ref of [{kind:'task',taskId:55},{kind:'commit',commitOid:'c'.repeat(40)}])insertRow(old,'side_memory_source_tombstones',{
    side_id:'s',fingerprint:legacyFingerprint(ref),source_ref_json:JSON.stringify(ref),forgotten_at:at});old.close();
  const m=prepareMaintenance({stateRoot:d,directory:join(d,'run'),databases:[{path,family:'memory',channelId:'channel'}]}),p=proof(m);
  acquireMaintenance(m.directory,p);await backupMaintenanceSet(m.directory,p);await buildMaintenanceShadows(m.directory,p);
  cutoverMaintenanceSet(m.directory,p,`CUTOVER:${m.runId}`);releaseMaintenanceWriters(m.directory,p,`RELEASE:${m.runId}`);
  const store=new MemoryStore(channel,'s');try{
    const n=store.readNote('old-note'),e=store.readEpisode('old-episode');
    assert.equal(n.content,'content old-note');assert.equal(n.scope,'uninterpreted old scope');assert.equal(n.verifiedBy,'old model claim');
    assert.equal(n.verificationState,'candidate');assert.deepEqual(n.sourceRefs,refs);
    assert.equal(e.summaryShort,'episode old-episode');assert.equal(e.summaryDetail,'details');assert.equal(e.taskId,5);assert.equal(e.modelId,'old-model');
    assert.equal(e.verificationState,'candidate');assert.deepEqual(e.sourceRefs,refs);
    assert.equal(store.isSourceForgotten({kind:'event',taskId:55,eventSeq:99}),true);
    assert.equal(store.isSourceForgotten({kind:'commit',commitOid:'c'.repeat(40),ledgerId:'new-ledger-identity',taskId:77}),true);
    assert.throws(()=>store.createNote({kind:'decision',content:'replayed event',sourceRefs:[{kind:'event',taskId:55,eventSeq:99}]}),/forgotten/);
  }finally{store.close();}
});
test('later conflicting source revisions keep all v1 barrier aliases without task-based coalescing',()=>{
  const old=legacyFixture('v2-ten');job(old,'j');
  const p={key:'source-key',content:'original',sourceRefs:[{kind:'task',taskId:1}]};
  insertRow(old,'side_memory_evidence',{side_id:'s',source_key:p.key,payload_json:JSON.stringify(p),job_id:'j',created_at:now});
  insertRow(old,'memory_job_payloads',{job_id:'j',payload_json:JSON.stringify([{...p,content:'changed',sourceRefs:[{kind:'task',taskId:2}]}]),snapshot_revision:0,next_attempt_at:0});
  const {db,report}=convert(old);try{
    assert.equal(report.cutoverAllowed,false);assert.equal(count(db,'memory_job_inputs'),1);
    const source=db.prepare("SELECT source_id FROM memory_sources WHERE canonical_key='payload:source-key'").get()!;
    assert.equal(db.prepare('SELECT count(*) AS n FROM evidence_snapshots WHERE source_id=?').get(source.source_id as string)!.n,2);
    for(const taskId of [1,2])assert.ok(db.prepare('SELECT 1 FROM source_barrier_aliases WHERE source_id=? AND fingerprint=?').get(source.source_id as string,legacyFingerprint({kind:'task',taskId})));
  }finally{db.close();old.close();}
});
test('quarantine propagates through replacement chains and parent edges without partial trusted aliases',()=>{
  const old=legacyFixture();note(old,'invalid',{created_at:'2026-02-30T00:00:00.000Z'});
  note(old,'old',{status:'superseded',superseded_by:'invalid'});note(old,'child',{source_refs_json:JSON.stringify([{kind:'note',id:'old'}])});
  const {db,report}=convert(old);try{assert.equal(report.quarantinedRecords,3);assert.equal(count(db,'legacy_record_ids'),0);assert.equal(count(db,'source_streams'),3);}finally{db.close();old.close();}
});
test('cutover rejects a blocking report even when the shadow has valid SQLite integrity',async t=>{
  const d=dir(t),path=join(d,'memory.sqlite'),old=oldMemory(path);note(old,'invalid',{created_at:'2026-02-30T00:00:00.000Z'});old.close();
  const m=prepareMaintenance({stateRoot:d,directory:join(d,'run'),databases:[{path,family:'memory',channelId:'channel'}]}),p=proof(m);
  acquireMaintenance(m.directory,p);await backupMaintenanceSet(m.directory,p);await buildMaintenanceShadows(m.directory,p);
  assert.throws(()=>cutoverMaintenanceSet(m.directory,p,`CUTOVER:${m.runId}`),/blocking/);
  assert.equal(existsSync(m.files[0].savedPath),false);assert.equal(diagnoseDatabase(path).shape,'memory-v0-five');
});

test('real crash after irreversible release mark can only finish release, never restore old snapshots',async t=>{
  const {m,d}=await planned(t),p=proof(m);acquireMaintenance(m.directory,p);await backupMaintenanceSet(m.directory,p);await buildMaintenanceShadows(m.directory,p);
  cutoverMaintenanceSet(m.directory,p,`CUTOVER:${m.runId}`);
  const script=`import {releaseMaintenanceWriters} from ${JSON.stringify(new URL('../database-maintenance.ts',import.meta.url).href)};releaseMaintenanceWriters(${JSON.stringify(m.directory)},${JSON.stringify(p)},${JSON.stringify('RELEASE:'+m.runId)},{afterReleaseMarked:()=>process.exit(72)});`;
  const child=spawn(process.execPath,['--input-type=module','-e',script],{stdio:'pipe'});const [code]=await once(child,'exit');assert.equal(code,72);
  assert.equal(readMaintenanceManifest(m.directory).writersReleased,true);assert.equal(existsSync(join(m.directory,'operation.lock')),true);
  assert.throws(()=>recoverMaintenanceLock(m.directory,p),/released/);
  releaseMaintenanceWriters(m.directory,p,`RELEASE:${m.runId}`);assert.equal(existsSync(join(d,'.cowork-maintenance')),false);
  assert.throws(()=>cutoverMaintenanceSet(m.directory,p,`CUTOVER:${m.runId}`),/released/);
  assert.equal(diagnoseDatabase(m.files[0].path).shape,'cowork-memory:v3');
});

test('cursor-only legacy Desktop SSH import retains its real collector key and blocks replay from zero',t=>{
  const d=dir(t),channel=join(d,'channel'),handoff=join(channel,'pi-handoff');mkdirSync(handoff,{recursive:true});
  const old=oldMemory(join(d,'legacy.sqlite'));
  const session='desktop:ssh:old-session',logId='client-log',key=`host:desktop-ssh:${session}:${logId}`;
  insertRow(old,'context_source_cursors',{side_id:'s',session_id:session,host_kind:'desktop-ssh',log_path:`ssh-client:${logId}.jsonl`,byte_offset:123,last_message_id:'m',updated_at:at});
  const target=openVersionedDatabase(join(handoff,'memory.sqlite'),{family:'cowork-memory',version:3,channelId:'channel',initialize:db=>installSqlSchema(db,'memory')});
  try{target.exec('BEGIN IMMEDIATE');assert.equal(importLegacyMemory(old,target,now).cutoverAllowed,true);target.exec('COMMIT');}finally{target.close();old.close();}
  const store=new MemoryStore(channel,'s');try{
    const checkpoint=store.checkpoint(key);assert.equal(checkpoint.offset,123);assert.equal(checkpoint.gap,'MIGRATED_IDENTITY_UNVERIFIED');
    assert.equal(store.listCursors().items[0].sourceGap,'MIGRATED_IDENTITY_UNVERIFIED');
    for(const offset of [0,123])assert.throws(()=>store.ingestEvidence([],{key,expectedOffset:offset,offset:offset+10,identity:'new'}),/MIGRATED_STREAM_REQUIRES_REVIEW/);
    assert.equal(store.checkpoint(key).offset,123);
  }finally{store.close();}
});
