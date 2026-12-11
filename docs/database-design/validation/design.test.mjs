// Approved design-package validation. Synthetic memory/temp databases only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  fixture, pair, tx, check, hash, insert, requireCompatible, createStream, evidence, ingest,
  version, verification, effective, forget, makeJob, claim, planCall, callState, publish,
  reserve, dispatch, settle,
} from './protocol.mjs';

function mem(t) { const db = fixture(); t.after(() => db.close()); return db; }
function bud(t) { const db = fixture('budget'); t.after(() => db.close()); return db; }
function two(t, kind='memory') { const p=pair(kind); t.after(() => p.close()); return p; }
const limits={concurrency:1,calls:10,tokens:10000};
function ready(db, id='job', options={}) {
  const ev=tx(db,()=>evidence(db,'a',`message-${id}`,'visible evidence'));
  tx(db,()=>makeJob(db,'a',id,[ev],options));
  const c=claim(db,'a','owner',2000,1000), call=`call-${id}`;
  tx(db,()=>{planCall(db,c,call);callState(db,'a',call,'reserved');callState(db,'a',call,'dispatching');callState(db,'a',call,'succeeded',2300);});
  return {ev,c,call,outputs:[{id:`result-${id}`,text:'historical summary',edges:[{evidenceId:ev}]}]};
}

test('both reference schemas create with STRICT tables, expected versions and valid foreign keys', t=>{
  for(const kind of ['memory','budget']) {
    const db=fixture(kind); try{
      check(db); assert.equal(db.prepare('PRAGMA user_version').get().user_version,kind==='memory'?3:1);
      const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
      assert.equal(tables.length,kind==='memory'?19:4);
      assert(db.prepare("PRAGMA table_list").all().filter(r=>r.name!=='sqlite_schema'&&r.name!=='sqlite_temp_schema'&&r.name!=='sqlite_sequence'&&r.type==='table').every(r=>r.strict===1));
      requireCompatible(db,kind==='memory'?'cowork-memory':'cowork-memory-budget',kind==='memory'?3:1);
    }finally{db.close();}
  }
});

test('normal open rejects wrong family, version and migrating mode without auto-DDL', t=>{
  const db=mem(t);assert.throws(()=>requireCompatible(db,'other',3));assert.throws(()=>requireCompatible(db,'cowork-memory',2));
  db.exec("UPDATE db_meta SET mode='migrating'");assert.throws(()=>requireCompatible(db,'cowork-memory',3));
  const before=db.prepare('SELECT count(*) AS n FROM sqlite_master').get().n;
  assert.throws(()=>db.exec(readFileSync(new URL('../schema/memory.sql',import.meta.url),'utf8')),/already exists/);
  if(db.isTransaction)db.exec('ROLLBACK');assert.equal(db.prepare('SELECT count(*) AS n FROM sqlite_master').get().n,before);
});

test('composite ownership prevents cross-side evidence and internal version references', t=>{
  const db=mem(t), ev=tx(db,()=>evidence(db,'a','m1','A only'));
  assert.throws(()=>tx(db,()=>version(db,'b','b-record','not allowed',[{evidenceId:ev}])) ,/FOREIGN KEY/);
  tx(db,()=>version(db,'a','a-record','A note',[{evidenceId:ev}]));
  assert.throws(()=>tx(db,()=>version(db,'b','b-record','not allowed',[{parent:'a-record',parentVersion:1}])),/parent|FOREIGN KEY/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM memory_records WHERE side_id='b'").get().n,0);check(db);
});

test('streams have one live incarnation, monotonic positions and CAS revisions', t=>{
  const db=mem(t);const s=tx(db,()=>createStream(db,'a','host:session'));
  assert.throws(()=>tx(db,()=>createStream(db,'a','host:session',{generation:2})),/UNIQUE/);
  tx(db,()=>db.prepare("UPDATE source_streams SET position=12,revision=revision+1 WHERE side_id='a' AND stream_id=?").run(s));
  assert.throws(()=>db.prepare("UPDATE source_streams SET position=1,revision=revision+1 WHERE side_id='a' AND stream_id=?").run(s),/position/);
  assert.throws(()=>db.prepare("UPDATE source_streams SET source_identity='rotated',revision=revision+1 WHERE side_id='a' AND stream_id=?").run(s),/identity/);
  tx(db,()=>db.prepare("UPDATE source_streams SET state='retired',revision=revision+1 WHERE side_id='a' AND stream_id=?").run(s));
  tx(db,()=>createStream(db,'a','host:session',{generation:2,identity:'file-incarnation-2'}));check(db);
});

test('evidence insertion and cursor advance roll back together; retries do not duplicate', t=>{
  const db=mem(t),s=tx(db,()=>createStream(db,'a','host:session'));
  const expected={position:0,revision:0,identity:'file-incarnation-1'}, messages=[{key:'m1',text:'visible'}];
  assert.throws(()=>ingest(db,'a',s,expected,100,messages,true),/injected/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM evidence_snapshots').get().n,0);
  assert.equal(db.prepare('SELECT position FROM source_streams').get().position,0);
  assert.equal(ingest(db,'a',s,expected,100,messages).position,100);
  assert.equal(ingest(db,'a',s,expected,100,messages).duplicate,true);
  assert.throws(()=>ingest(db,'a',s,expected,150,messages),/CAS/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM evidence_snapshots').get().n,1);check(db);
});

test('snapshot bodies are immutable, no-op observations deduplicate and changes create new revisions', t=>{
  const db=mem(t),first=tx(db,()=>evidence(db,'a','commit-1','task=1 superseded=false',{kind:'commit'}));
  assert.equal(tx(db,()=>evidence(db,'a','commit-1','task=1 superseded=false',{kind:'commit'})),first);
  const second=tx(db,()=>evidence(db,'a','commit-1','task=2 superseded=true',{kind:'commit'}));assert.notEqual(first,second);
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_sources').get().n,1);
  assert.equal(db.prepare('SELECT current_revision FROM memory_sources').get().current_revision,2);
  assert.throws(()=>db.exec("UPDATE evidence_snapshots SET payload_json='{}'"),/immutable/);
  assert.throws(()=>db.exec('DELETE FROM evidence_snapshots'),/retention/);check(db);
});

test('published content and its provenance cannot be mutated or extended later', t=>{
  const db=mem(t),ev=tx(db,()=>evidence(db,'a','m','visible'));
  tx(db,()=>version(db,'a','r','first',[{evidenceId:ev}]));
  assert.throws(()=>db.exec("UPDATE memory_versions SET content='rewritten'"),/immutable/);
  assert.throws(()=>insert(db,'memory_provenance',{side_id:'a',record_id:'r',version:1,edge_id:'extra',evidence_id:ev,parent_record_id:null,parent_version:null,edge_kind:'supports',require_current:1}),/immutable/);
  const next=tx(db,()=>version(db,'a','r','second',[{evidenceId:ev}],{expectedVersion:1,expectedRevision:1}));assert.equal(next.version,2);
  assert.equal(db.prepare('SELECT content FROM memory_versions WHERE version=1').get().content,'first');
  assert.throws(()=>tx(db,()=>version(db,'a','r','stale',[{evidenceId:ev}],{expectedVersion:1})),/CAS/);check(db);
});

test('empty-source versions cannot publish, and draft parents cannot form a provenance cycle', t=>{
  const db=mem(t);assert.throws(()=>tx(db,()=>version(db,'a','empty','no evidence',[])),/provenance/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_records').get().n,0);
  const ev=tx(db,()=>evidence(db,'a','m','evidence'));
  tx(db,()=>version(db,'a','r','first',[{evidenceId:ev}]));
  assert.throws(()=>tx(db,()=>version(db,'a','r','cycle',[{parent:'r',parentVersion:2}])),/parent|CHECK/);
  assert.equal(db.prepare('SELECT current_version FROM memory_records').get().current_version,1);
});

test('manual and model notes remain candidates until a typed report verifies their exact version/scope', t=>{
  const db=mem(t),ev=tx(db,()=>evidence(db,'a','m','observed capability'));
  tx(db,()=>version(db,'a','r','capability',[{evidenceId:ev}],{scopeKind:'host',scopeKey:'pi@1',conditions:{hostKind:'pi',hostVersion:'1'}}));
  assert.equal(effective(db,'a','r',3000,{hostKind:'pi',hostVersion:'1'}),'candidate');
  assert.throws(()=>tx(db,()=>verification(db,'a','r',1,ev)),/typed trusted report/);
  const proof=tx(db,()=>evidence(db,'a','check-1','command exit=0',{kind:'verification_report'}));
  assert.throws(()=>tx(db,()=>verification(db,'a','r',1,proof,{scopeHash:hash('wrong')})),/scope/);
  tx(db,()=>verification(db,'a','r',1,proof,{expectedSeq:0}));
  assert.equal(effective(db,'a','r',3000,{hostKind:'pi',hostVersion:'1'}),'verified');
  assert.equal(effective(db,'a','r',3000,{hostKind:'desktop',hostVersion:'1'}),'stale');
});

test('evidence changes, expiry and content versions invalidate verification without fabricating confidence', t=>{
  const db=mem(t),ev=tx(db,()=>evidence(db,'a','config','old config'));
  const proof=tx(db,()=>evidence(db,'a','proof','tested',{kind:'verification_report'}));
  tx(db,()=>version(db,'a','r','old statement',[{evidenceId:ev}]));
  tx(db,()=>verification(db,'a','r',1,proof,{validUntil:4000}));
  assert.equal(effective(db,'a','r',3500),'verified');assert.equal(effective(db,'a','r',4000),'stale');
  tx(db,()=>evidence(db,'a','config','new config'));assert.equal(effective(db,'a','r',3500),'stale');
  const fresh=db.prepare('SELECT evidence_id FROM evidence_snapshots WHERE source_revision=2').get().evidence_id;
  tx(db,()=>version(db,'a','r','new statement',[{evidenceId:fresh}],{expectedVersion:1}));
  assert.equal(effective(db,'a','r',3500),'candidate');check(db);
});

test('conflict and stale decisions are append-only; duplicate topics are not silently overwritten', t=>{
  const db=mem(t),ev=tx(db,()=>evidence(db,'a','m','evidence')),proof=tx(db,()=>evidence(db,'a','proof','report',{kind:'verification_report'}));
  tx(db,()=>{version(db,'a','r1','value A',[{evidenceId:ev}],{topic:'setting'});version(db,'a','r2','value B',[{evidenceId:ev}],{topic:'setting'});});
  tx(db,()=>verification(db,'a','r1',1,proof,{result:'conflict',method:'conflict_review'}));
  assert.equal(effective(db,'a','r1'),'conflict');assert.equal(effective(db,'a','r2'),'candidate');
  assert.throws(()=>db.exec("UPDATE memory_verifications SET result='verified'"),/append-only/);
  assert.throws(()=>tx(db,()=>verification(db,'a','r1',1,proof,{expectedSeq:0})),/CAS/);
});

test('forget preserves bodies but hides transitive dependents and blocks re-learning', t=>{
  const db=mem(t),ev=tx(db,()=>evidence(db,'a','m','visible evidence'));
  tx(db,()=>{version(db,'a','root','root fact',[{evidenceId:ev}]);version(db,'a','derived','derived fact',[{parent:'root',parentVersion:1}]);});
  forget(db,'a','root',4000);assert.equal(effective(db,'a','root'),'hidden');assert.equal(effective(db,'a','derived'),'hidden');
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_versions').get().n,2);
  const first=db.prepare('SELECT min(forgotten_at_ms) AS n FROM memory_tombstones').get().n;
  forget(db,'a','root',8000);assert.equal(db.prepare('SELECT min(forgotten_at_ms) AS n FROM memory_tombstones').get().n,first);
  assert.throws(()=>tx(db,()=>version(db,'a','resurrect','bad',[{evidenceId:ev}])),/forgotten/);
  assert.throws(()=>tx(db,()=>evidence(db,'a','m','replayed with new content')),/forgotten/);
  assert.throws(()=>db.exec('DELETE FROM memory_tombstones'),/permanent/);check(db);
});

test('forget rollback keeps both the active record and the absence of tombstones', t=>{
  const db=mem(t),ev=tx(db,()=>evidence(db,'a','m','visible'));tx(db,()=>version(db,'a','r','fact',[{evidenceId:ev}]));
  db.exec("CREATE TRIGGER injected_forget_failure BEFORE UPDATE ON memory_records WHEN NEW.lifecycle='forgotten' BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  assert.throws(()=>forget(db,'a','r'),/fixture failure/);
  assert.equal(effective(db,'a','r'),'candidate');assert.equal(db.prepare('SELECT count(*) AS n FROM memory_tombstones').get().n,0);check(db);
});

test('two connections enforce one running job per side and do not hold a writer lock during model wait', t=>{
  const {a,b}=two(t),ev=tx(a,()=>evidence(a,'a','m','visible'));
  tx(a,()=>{makeJob(a,'a','one',[ev]);makeJob(a,'a','two',[ev]);});
  const first=claim(a,'a','first',2000,1000);assert(first);
  assert.equal(claim(b,'a','second',2100,1000),null);
  b.exec('BEGIN IMMEDIATE; COMMIT'); // Simulated network wait: no open write transaction.
  const refreshed=claim(b,'a','second',3001,1000);assert(refreshed);assert.equal(refreshed.fence,2);
  assert.throws(()=>tx(a,()=>planCall(a,first,'late-old-call',3100)),/current live attempt/);check(a);
});

test('a simultaneous writer is busy instead of causing a lost claim; input manifest stays frozen', t=>{
  const {a,b}=two(t),ev=tx(a,()=>evidence(a,'a','m','visible'));tx(a,()=>makeJob(a,'a','job',[ev]));
  a.exec('BEGIN IMMEDIATE');try{assert.throws(()=>b.exec('BEGIN IMMEDIATE'),/locked|busy/);}finally{a.exec('ROLLBACK');}
  assert(claim(b,'a','owner'));
  assert.throws(()=>insert(a,'memory_job_inputs',{side_id:'a',job_id:'job',input_index:1,evidence_id:ev,require_current:1}),/frozen/);
  assert.throws(()=>a.exec("UPDATE memory_job_inputs SET require_current=0"),/immutable/);check(a);
});

test('expired final attempt becomes terminal failed; no-send claims do not consume model attempt cap', t=>{
  const db=mem(t),ev=tx(db,()=>evidence(db,'a','m','visible'));tx(db,()=>makeJob(db,'a','job',[ev],{maxAttempts:1}));
  const first=claim(db,'a','one');const second=claim(db,'a','two',3001);assert(second);assert.equal(second.fence,2);
  tx(db,()=>{planCall(db,second,'sent',3100);callState(db,'a','sent','reserved');callState(db,'a','sent','dispatching');});
  assert.equal(claim(db,'a','three',4102),null);
  assert.equal(db.prepare("SELECT state FROM memory_jobs WHERE job_id='job'").get().state,'failed');
  assert.equal(db.prepare("SELECT state FROM memory_calls WHERE call_id='sent'").get().state,'unknown');
});

test('publication is atomic, idempotent and produces no handoff resume tables/events', t=>{
  const db=mem(t),r=ready(db);
  assert.throws(()=>publish(db,r.c,r.call,r.outputs,2500,true),/injected/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_publications').get().n,0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_records').get().n,0);
  assert.equal(publish(db,r.c,r.call,r.outputs).duplicate,false);assert.equal(publish(db,r.c,r.call,r.outputs).duplicate,true);
  assert.throws(()=>publish(db,r.c,r.call,[{...r.outputs[0],text:'different'}]),/idempotency/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'handoff_%'").get().n,0);
  assert.equal(db.prepare("SELECT state FROM memory_jobs").get().state,'succeeded');check(db);
});

test('expired worker cannot publish after a newer fencing generation claims the job', t=>{
  const {a,b}=two(t),r=ready(a);const newer=claim(b,'a','new-owner',3001,2000);assert.equal(newer.fence,2);
  assert.throws(()=>publish(a,r.c,r.call,r.outputs,3100),/stale/);
  assert.equal(a.prepare('SELECT count(*) AS n FROM memory_publications').get().n,0);check(a);
});

test('publication checks every input, including an input not cited by the model', t=>{
  const db=mem(t);const [one,two]=tx(db,()=>[evidence(db,'a','m1','first'),evidence(db,'a','m2','second')]);
  tx(db,()=>{version(db,'a','forgotten','forget source two',[{evidenceId:two}]);makeJob(db,'a','job',[one,two]);});
  const c=claim(db,'a','owner');tx(db,()=>{planCall(db,c,'call');callState(db,'a','call','reserved');callState(db,'a','call','dispatching');callState(db,'a','call','succeeded');});
  forget(db,'a','forgotten',2300);
  assert.throws(()=>publish(db,c,'call',[{text:'omits source two',edges:[{evidenceId:one}]}],2500),/forgotten/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_publications').get().n,0);
});

test('freshness rejects changed input but unrelated side notes do not invalidate a batch', t=>{
  const db=mem(t),r=ready(db,'first');const unrelated=tx(db,()=>evidence(db,'a','other','unrelated'));
  tx(db,()=>version(db,'a','unrelated','unrelated note',[{evidenceId:unrelated}]));
  assert.equal(publish(db,r.c,r.call,r.outputs).duplicate,false);
  const second=ready(db,'second');tx(db,()=>evidence(db,'a','message-second','changed after request'));
  assert.throws(()=>publish(db,second.c,second.call,second.outputs),/stale job evidence/);
});

test('invented citations and unpinned replacement targets are rejected inside publication transaction', t=>{
  const db=mem(t),r=ready(db),outside=tx(db,()=>evidence(db,'a','outside','outside'));
  assert.throws(()=>publish(db,r.c,r.call,[{text:'invented citation',edges:[{evidenceId:outside}]}]),/outside frozen/);
  tx(db,()=>version(db,'a','existing','original',[{evidenceId:r.ev}]));
  assert.throws(()=>publish(db,r.c,r.call,[{id:'existing',text:'overwrite',edges:[{evidenceId:r.ev}]}]),/pinned target/);
  assert.equal(db.prepare("SELECT current_version FROM memory_records WHERE record_id='existing'").get().current_version,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_publications').get().n,0);
});

test('target version and verification changes reject a stale publication, not all side writes', t=>{
  const db=mem(t),ev=tx(db,()=>evidence(db,'a','m','evidence')),proof=tx(db,()=>evidence(db,'a','check','report',{kind:'verification_report'}));
  tx(db,()=>{version(db,'a','target','original',[{evidenceId:ev}]);makeJob(db,'a','job',[ev],{targets:['target']});});
  const c=claim(db,'a','owner');tx(db,()=>{planCall(db,c,'call');callState(db,'a','call','reserved');callState(db,'a','call','dispatching');callState(db,'a','call','succeeded');});
  tx(db,()=>verification(db,'a','target',1,proof));
  assert.throws(()=>publish(db,c,'call',[{text:'old view',edges:[{evidenceId:ev}]}]),/stale publication target/);
});

test('binding receipt preserves one-shot triple and never changes its first hash/time', t=>{
  const db=mem(t);insert(db,'memory_injections',{side_id:'a',binding_generation:1,session_id:'s',snapshot_hash:hash('one'),injected_at_ms:1000});
  assert.throws(()=>insert(db,'memory_injections',{side_id:'a',binding_generation:1,session_id:'s',snapshot_hash:hash('two'),injected_at_ms:2000}),/UNIQUE/);
  assert.throws(()=>db.exec('UPDATE memory_injections SET injected_at_ms=2000'),/immutable/);
  insert(db,'memory_injections',{side_id:'a',binding_generation:2,session_id:'s2',snapshot_hash:hash('two'),injected_at_ms:2000});
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_injections').get().n,2);check(db);
});

test('stable keyset paging handles equal timestamps and topic query uses an ownership-first index', t=>{
  const db=mem(t),ev=tx(db,()=>evidence(db,'a','m','visible'));
  tx(db,()=>{for(const id of ['a','b','c','d','e'])version(db,'a',id,`text ${id}`,[{evidenceId:ev}],{topic:'build'});});
  const stmt=db.prepare("SELECT record_id,created_at_ms FROM memory_records WHERE side_id=? AND lifecycle='active' AND record_type='knowledge' AND (created_at_ms,record_id)<(?,?) ORDER BY created_at_ms DESC,record_id DESC LIMIT 2");
  const one=stmt.all('a',999999,'~'),twoPage=stmt.all('a',one.at(-1).created_at_ms,one.at(-1).record_id),three=stmt.all('a',twoPage.at(-1).created_at_ms,twoPage.at(-1).record_id);
  assert.deepEqual([...one,...twoPage,...three].map(r=>r.record_id),['e','d','c','b','a']);
  const plan=db.prepare("EXPLAIN QUERY PLAN SELECT record_id FROM memory_records WHERE side_id=? AND topic_key=? AND knowledge_kind=? AND lifecycle=?").all('a','build','fact','active');
  assert(plan.some(r=>r.detail.includes('memory_records_topic')));
});

test('budget reservation is idempotent and reused IDs cannot change the charge identity', t=>{
  const db=bud(t),call={id:'c',side:'a',jobId:'j',attemptId:'a1'};
  assert.equal(reserve(db,call,limits).accepted,true);assert.equal(reserve(db,call,limits).duplicate,true);
  assert.throws(()=>reserve(db,{...call,input:999},limits),/idempotency/);
  assert.equal(db.prepare('SELECT calls FROM daily_budget_usage').get().calls,1);
  assert.equal(db.prepare('SELECT tokens FROM daily_budget_usage').get().tokens,150);
});

test('global budget concurrency and daily limits span channels and survive a second connection', t=>{
  const {a,b}=two(t,'budget');const c={id:'c',side:'a',jobId:'j',attemptId:'a1',channel:'project-one'};
  assert(reserve(a,c,{...limits,calls:1}).accepted);
  assert.equal(reserve(b,{...c,id:'d',channel:'project-two'},limits).accepted,false);
  dispatch(a,'c','fixture-owner');settle(b,'c');
  assert.equal(reserve(a,{...c,id:'d',channel:'project-two'},{...limits,calls:1}).accepted,false);
  assert.equal(reserve(a,{...c,id:'d',channel:'project-two'},{...limits,tokens:200}).accepted,false);
  assert(reserve(b,{...c,id:'d',channel:'project-two'},limits).accepted);check(a);
});

test('reservation deadline blocks late or repeated dispatch; unknown results retain the charge', t=>{
  const db=bud(t),call={id:'c',side:'a',jobId:'j',attemptId:'a1'};reserve(db,call,limits);
  assert.throws(()=>dispatch(db,'c','wrong'),/cannot dispatch/);dispatch(db,'c','fixture-owner');
  assert.throws(()=>dispatch(db,'c','fixture-owner'),/twice/);settle(db,'c','unknown');
  assert.equal(db.prepare('SELECT tokens FROM daily_budget_usage').get().tokens,150);
  assert.equal(db.prepare('SELECT slot_owner FROM model_call_ledger').get().slot_owner,null);
  assert.throws(()=>settle(db,'c','cancelled'),/state/);
  reserve(db,{...call,id:'d',ordinal:2},limits,3000);assert.throws(()=>dispatch(db,'d','fixture-owner',3500),/deadline/);
});

test('known pre-dispatch cancellation can release a reservation; a sent request cannot be refunded', t=>{
  const db=bud(t),call={id:'c',side:'a',jobId:'j',attemptId:'a1'};reserve(db,call,limits);
  settle(db,'c','cancelled');assert.equal(db.prepare('SELECT tokens FROM daily_budget_usage').get().tokens,0);
  reserve(db,{...call,id:'d',ordinal:2},limits);dispatch(db,'d','fixture-owner');
  assert.throws(()=>settle(db,'d','cancelled'),/state|CHECK/);
  settle(db,'d','failed');assert.equal(db.prepare('SELECT tokens FROM daily_budget_usage').get().tokens,150);
});

test('settlement is idempotent, missing usage stays NULL, and actual overage is not hidden', t=>{
  const db=bud(t),call={id:'c',side:'a',jobId:'j',attemptId:'a1'};reserve(db,call,limits);dispatch(db,'c','fixture-owner');
  settle(db,'c','unknown');assert.equal(db.prepare('SELECT actual_input_tokens FROM model_call_ledger').get().actual_input_tokens,null);
  settle(db,'c','succeeded',2500,{input:120,output:90});assert.equal(settle(db,'c','succeeded',2600,{input:120,output:90}).duplicate,true);
  assert.equal(db.prepare('SELECT tokens FROM daily_budget_usage').get().tokens,210);
  assert.throws(()=>settle(db,'c','succeeded',2700,{input:100,output:40}),/idempotency/);check(db);
});

test('fallback calls use distinct ordinals and UTC admission-day accounting', t=>{
  const db=bud(t),start=Date.UTC(2026,11,10,23,59,59),call={id:'first',side:'a',jobId:'j',attemptId:'a1'};
  reserve(db,call,limits,start);dispatch(db,'first','fixture-owner',start+1);settle(db,'first','failed',start+2);
  reserve(db,{...call,id:'fallback',ordinal:2,profile:'explicit-fallback'},limits,start+1001);
  const rows=db.prepare('SELECT utc_day,calls FROM daily_budget_usage ORDER BY utc_day').all();
  assert.deepEqual(rows.map(r=>[r.utc_day,r.calls]),[['2026-12-10',1],['2026-12-11',1]]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM model_call_ledger').get().n,2);
});

test('cross-store crash after reservation is reconciled without a second charge or automatic resend', t=>{
  const m=mem(t),b=bud(t),ev=tx(m,()=>evidence(m,'a','m','visible'));tx(m,()=>makeJob(m,'a','j',[ev]));
  const c=claim(m,'a','owner');tx(m,()=>planCall(m,c,'c'));
  const call={id:'c',side:'a',jobId:'j',attemptId:c.attemptId};reserve(b,call,limits);
  // Crash before the memory-side receipt: same call ID must be queried, not minted again.
  assert.equal(m.prepare('SELECT state FROM memory_calls').get().state,'planned');
  assert.equal(reserve(b,call,limits).duplicate,true);assert.equal(b.prepare('SELECT calls FROM daily_budget_usage').get().calls,1);
  tx(m,()=>callState(m,'a','c','reserved'));dispatch(b,'c','fixture-owner');tx(m,()=>callState(m,'a','c','dispatching'));
  // Crash after durable dispatch: a restart cannot send this call again.
  assert.throws(()=>dispatch(b,'c','fixture-owner'),/twice/);settle(b,'c','unknown');
  tx(m,()=>callState(m,'a','c','unknown'));assert.equal(b.prepare('SELECT tokens FROM daily_budget_usage').get().tokens,150);
});

test('cross-store crash after memory publication settles budget from receipt without republishing', t=>{
  const m=mem(t),b=bud(t),r=ready(m);const call={id:r.call,side:'a',jobId:r.c.jobId,attemptId:r.c.attemptId};
  reserve(b,call,limits);dispatch(b,r.call,'fixture-owner');publish(m,r.c,r.call,r.outputs);
  assert.equal(b.prepare('SELECT state FROM model_call_ledger').get().state,'dispatching');
  // Durable memory receipt authorizes reconciliation of the already completed call, not another inference.
  assert(m.prepare('SELECT 1 FROM memory_publications WHERE job_id=?').get(r.c.jobId));settle(b,r.call);
  assert.equal(publish(m,r.c,r.call,r.outputs).duplicate,true);
  assert.equal(b.prepare('SELECT calls FROM daily_budget_usage').get().calls,1);check(m);check(b);
});

test('legacy task-wide tombstone still blocks a finer-grained new event identity', t=>{
  const db=mem(t),fp=hash(['memory-source-v1',{kind:'task',taskId:9}]);
  insert(db,'memory_tombstones',{side_id:'a',fingerprint_version:1,fingerprint:fp,source_ref_json:JSON.stringify({kind:'task',taskId:9}),target_record_id:null,target_version:null,forgotten_at_ms:1000,reason_code:'legacy_import'});
  assert.throws(()=>tx(db,()=>evidence(db,'a','task:9:event:101','new event',{kind:'event',barrierAliases:[{version:1,fingerprint:fp}]})),/forgotten evidence/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM evidence_snapshots').get().n,0);check(db);
});

test('late legacy coverage tombstone hides already-published event-derived memory', t=>{
  const db=mem(t),fp=hash(['memory-source-v1',{kind:'task',taskId:9}]);
  const ev=tx(db,()=>evidence(db,'a','task:9:event:101','event',{kind:'event',barrierAliases:[{version:1,fingerprint:fp}]}));
  tx(db,()=>version(db,'a','r','derived from task event',[{evidenceId:ev}]));assert.equal(effective(db,'a','r'),'candidate');
  insert(db,'memory_tombstones',{side_id:'a',fingerprint_version:1,fingerprint:fp,source_ref_json:JSON.stringify({kind:'task',taskId:9}),target_record_id:null,target_version:null,forgotten_at_ms:2000,reason_code:'legacy_import'});
  assert.equal(effective(db,'a','r'),'hidden');
  assert.throws(()=>db.exec('DELETE FROM source_barrier_aliases'),/permanent/);check(db);
});
