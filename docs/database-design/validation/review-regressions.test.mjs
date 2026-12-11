// Targeted regressions for the single independent design review. Synthetic DBs only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,tx,check,evidence,version,verification,effective,forget,makeJob,claim,planCall,callState,publish,reserve,dispatch,settleFromMemory,insert,hash} from './protocol.mjs';
import {legacyFixture,migrateFixture} from './legacy-mapping.mjs';
function opened(t){const m=fixture(),b=fixture('budget');t.after(()=>{m.close();b.close();});return {m,b};}
function running(m,id,inputs,targets=[]){tx(m,()=>makeJob(m,'a',id,inputs,{targets}));const c=claim(m,'a','owner');tx(m,()=>{planCall(m,c,`call-${id}`);callState(m,'a',`call-${id}`,'reserved');callState(m,'a',`call-${id}`,'dispatching');});return c;}

test('published model output is hidden when any supplied input is forgotten, even an uncited one',t=>{
  const {m}=opened(t),[one,two]=tx(m,()=>[evidence(m,'a','one','public fact'),evidence(m,'a','two','fact to forget')]);
  tx(m,()=>version(m,'a','source-two','source two',[{evidenceId:two}]));const c=running(m,'job',[one,two]);
  tx(m,()=>callState(m,'a','call-job','succeeded'));
  publish(m,c,'call-job',[{id:'out',text:'includes information from input two, but cites only one',edges:[{evidenceId:one}]}]);
  assert.equal(effective(m,'a','out'),'candidate');
  assert.equal(m.prepare("SELECT count(*) AS n FROM memory_provenance WHERE record_id='out'").get().n,1);
  assert.equal(m.prepare("SELECT count(*) AS n FROM memory_effective_provenance WHERE record_id='out'").get().n,2);
  forget(m,'a','source-two',2600);assert.equal(effective(m,'a','out'),'hidden');check(m);
});

test('published output also retains uncited parent-version inputs and does not mistake old self-version for current truth',t=>{
  const {m}=opened(t),ev=tx(m,()=>evidence(m,'a','one','evidence'));tx(m,()=>version(m,'a','parent','parent text',[{evidenceId:ev}]));
  const c=running(m,'job',[ev],['parent']);tx(m,()=>callState(m,'a','call-job','succeeded'));
  publish(m,c,'call-job',[{id:'out',text:'derived',edges:[{evidenceId:ev}]}]);
  assert(m.prepare("SELECT 1 FROM memory_effective_provenance WHERE record_id='out' AND parent_record_id='parent' AND parent_version=1").get());
  forget(m,'a','parent',2700);assert.equal(effective(m,'a','out'),'hidden');
});

test('known actual usage survives publication-before-settlement crash and is reconstructed only from durable rows',t=>{
  const {m,b}=opened(t),ev=tx(m,()=>evidence(m,'a','one','evidence')),c=running(m,'job',[ev]);
  reserve(b,{id:'call-job',side:'a',jobId:'job',attemptId:c.attemptId},{concurrency:1,calls:10,tokens:10000});dispatch(b,'call-job','fixture-owner');
  tx(m,()=>callState(m,'a','call-job','succeeded',2300,{input:120,output:90,source:'provider'}));
  publish(m,c,'call-job',[{id:'out',text:'result',edges:[{evidenceId:ev}]}]);
  // Recovery receives only database handles and call ID, not a retained model-response variable.
  settleFromMemory(m,b,'a','call-job');
  assert.equal(b.prepare('SELECT charged_tokens FROM model_call_ledger').get().charged_tokens,210);
  assert.equal(b.prepare('SELECT actual_input_tokens FROM model_call_ledger').get().actual_input_tokens,120);
  assert.equal(settleFromMemory(m,b,'a','call-job').duplicate,true);check(m);check(b);
});

test('response usage without published output is billable but cannot fabricate an output to resume',t=>{
  const {m,b}=opened(t),ev=tx(m,()=>evidence(m,'a','one','evidence')),c=running(m,'job',[ev]);
  reserve(b,{id:'call-job',side:'a',jobId:'job',attemptId:c.attemptId},{concurrency:1,calls:10,tokens:10000});dispatch(b,'call-job','fixture-owner');
  tx(m,()=>callState(m,'a','call-job','succeeded',2300,{input:120,output:90}));
  settleFromMemory(m,b,'a','call-job');assert.equal(b.prepare('SELECT charged_tokens FROM model_call_ledger').get().charged_tokens,210);
  assert.equal(m.prepare('SELECT count(*) AS n FROM memory_publications').get().n,0);
  const fresh=claim(m,'a','new-worker',3001);assert(fresh);assert.equal(fresh.fence,2);
  assert.equal(m.prepare('SELECT count(*) AS n FROM memory_versions').get().n,0);
});

test('unchanged evidence text with changed task association creates a new immutable snapshot',t=>{
  const {m}=opened(t),first=tx(m,()=>evidence(m,'a','commit-ledger-id','same metadata text',{kind:'commit',taskId:1}));
  const second=tx(m,()=>evidence(m,'a','commit-ledger-id','same metadata text',{kind:'commit',taskId:2}));assert.notEqual(first,second);
  assert.deepEqual(m.prepare('SELECT task_id FROM evidence_snapshots ORDER BY source_revision').all().map(r=>r.task_id),[1,2]);
  assert.equal(m.prepare('SELECT current_revision FROM memory_sources').get().current_revision,2);check(m);
});

test('invalidation records observed stale pins instead of requiring freshness to report staleness',t=>{
  const {m}=opened(t),ev=tx(m,()=>evidence(m,'a','configuration','old')),proof=tx(m,()=>evidence(m,'a','report','check',{kind:'verification_report'}));
  tx(m,()=>{version(m,'a','r','old conclusion',[{evidenceId:ev}]);verification(m,'a','r',1,proof);});
  tx(m,()=>evidence(m,'a','configuration','changed'));assert.equal(effective(m,'a','r'),'stale');
  tx(m,()=>verification(m,'a','r',1,proof,{result:'stale',method:'invalidation',now:3000}));
  const row=m.prepare('SELECT * FROM memory_verifications ORDER BY verification_seq DESC LIMIT 1').get();
  assert.equal(row.result,'stale');assert(JSON.parse(row.basis_json).dependencyPins.length>0);
  assert.throws(()=>tx(m,()=>verification(m,'a','r',1,proof)),/stale evidence/);check(m);
});

test('invalid calendar dates and timezone-free legacy timestamps abort import without rewriting history',t=>{
  for(const value of ['2026-02-30T10:00:00.000Z','2026-12-09T10:00:00.000']){
    const old=legacyFixture(),m=fixture();try{
      insert(old,'side_memory_notes',{id:'bad-date',side_id:'a',kind:'procedure',content:'old note',scope:'scope',status:'active',verified_by:null,source_refs_json:'[]',superseded_by:null,created_at:value,updated_at:'2026-12-09T10:00:00.000Z'});
      assert.throws(()=>migrateFixture(old,m),/invalid legacy time/);assert.equal(m.prepare('SELECT count(*) AS n FROM memory_records').get().n,0);
      assert.equal(m.prepare('SELECT import_manifest_hash FROM db_meta').get().import_manifest_hash,null);
      assert.equal(old.prepare('SELECT created_at FROM side_memory_notes').get().created_at,value);
    }finally{old.close();m.close();}
  }
});

test('quarantined empty manifests cannot bypass the queue admission guard',t=>{
  const {m}=opened(t);tx(m,()=>makeJob(m,'a','missing',[],{state:'quarantined'}));
  assert.throws(()=>m.exec("UPDATE memory_jobs SET state='queued' WHERE job_id='missing'"),/empty job input/);
  assert.equal(m.prepare('SELECT state FROM memory_jobs').get().state,'quarantined');
});

test('verification-only publication loses verified status when any uncited job input is forgotten',t=>{
  const {m}=opened(t),[one,two]=tx(m,()=>[evidence(m,'a','one','first'),evidence(m,'a','two','second')]);
  const proof=tx(m,()=>evidence(m,'a','proof','trusted check report',{kind:'verification_report'}));
  tx(m,()=>{version(m,'a','target','fact',[{evidenceId:one}]);version(m,'a','source-two','source two',[{evidenceId:two}]);makeJob(m,'a','verify',[one,two],{kind:'verify',targets:['target']});});
  const c=claim(m,'a','owner');tx(m,()=>{planCall(m,c,'verify-call');callState(m,'a','verify-call','reserved');callState(m,'a','verify-call','dispatching');callState(m,'a','verify-call','succeeded',2300);});
  tx(m,()=>{
    insert(m,'memory_publications',{side_id:'a',job_id:'verify',fence:c.fence,attempt_id:c.attemptId,call_id:'verify-call',output_hash:hash('verification'),version_count:0,verification_count:1,published_at_ms:2500});
    verification(m,'a','target',1,proof,{jobId:'verify',outputIndex:0,now:2500});
    m.prepare("UPDATE memory_jobs SET state='succeeded',lease_owner=NULL,lease_until_ms=NULL,updated_at_ms=2500 WHERE job_id='verify'").run();
    m.prepare("UPDATE memory_attempts SET state='succeeded',ended_at_ms=2500 WHERE attempt_id=?").run(c.attemptId);
  });
  assert.equal(effective(m,'a','target',2600),'verified');forget(m,'a','source-two',2700);
  assert.equal(effective(m,'a','target',2800),'stale');check(m);
});

test('model versions remain invisible until the publication job reaches succeeded',t=>{
  const {m}=opened(t),ev=tx(m,()=>evidence(m,'a','one','visible')),c=running(m,'job',[ev]);tx(m,()=>callState(m,'a','call-job','succeeded',2300));
  tx(m,()=>{
    insert(m,'memory_publications',{side_id:'a',job_id:'job',fence:c.fence,attempt_id:c.attemptId,call_id:'call-job',output_hash:hash('partial'),version_count:1,verification_count:0,published_at_ms:2500});
    version(m,'a','partial','staged output',[{evidenceId:ev}],{origin:'model',jobId:'job',outputIndex:0});
    // Deliberately faulty writer: commits before done. Ordinary reads still fail closed.
  });
  assert.equal(effective(m,'a','partial'),'hidden');
  assert.equal(m.prepare('SELECT count(*) AS n FROM memory_versions').get().n,1);
});

test('pinned replacement preserves its old self-version as history without an impossible current-parent requirement',t=>{
  const {m}=opened(t),ev=tx(m,()=>evidence(m,'a','one','visible'));tx(m,()=>version(m,'a','r','old',[{evidenceId:ev}]));
  const c=running(m,'job',[ev],['r']);tx(m,()=>callState(m,'a','call-job','succeeded',2300));
  publish(m,c,'call-job',[{id:'r',text:'corrected',edges:[{evidenceId:ev}]}]);
  const parent=m.prepare("SELECT * FROM memory_effective_provenance WHERE record_id='r' AND version=2 AND parent_record_id='r'").get();assert.equal(parent.require_current,0);
  const proof=tx(m,()=>evidence(m,'a','proof','new check',{kind:'verification_report'}));tx(m,()=>verification(m,'a','r',2,proof,{now:2600}));
  assert.equal(effective(m,'a','r',2700),'verified');check(m);
});
