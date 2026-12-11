// Recovery-policy exercises on newly created temporary databases only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,statSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {DatabaseSync,backup} from 'node:sqlite';
import {pair,fixture,tx,check,evidence,version,createStream,makeJob,claim,planCall,callState,publish,reserve,dispatch,requireCompatible} from './protocol.mjs';

test('SQLite backup includes committed WAL content without copying only the main file',async t=>{
  const f=pair();t.after(()=>f.close());
  const ev=tx(f.a,()=>evidence(f.a,'a','wal-message','fixture data'));tx(f.a,()=>version(f.a,'a','r','committed in WAL',[{evidenceId:ev}]));
  assert(existsSync(f.path+'-wal'));assert(statSync(f.path+'-wal').size>0);
  const path=join(dirname(f.path),'backup.sqlite');await backup(f.a,path);
  const snapshot=new DatabaseSync(path,{readOnly:true});try{
    check(snapshot);assert.equal(snapshot.prepare('SELECT content FROM memory_versions').get().content,'committed in WAL');
    assert.equal(snapshot.prepare('SELECT store_id FROM db_meta').get().store_id,f.a.prepare('SELECT store_id FROM db_meta').get().store_id);
  }finally{snapshot.close();}
});

test('a memory-after/publication and budget-before/reservation snapshot pair exposes a missing call',async t=>{
  const m=pair(),b=pair('budget');t.after(()=>{m.close();b.close();});
  const budgetBefore=join(dirname(b.path),'budget-before.sqlite');await backup(b.a,budgetBefore);
  const ev=tx(m.a,()=>evidence(m.a,'a','m','visible'));tx(m.a,()=>makeJob(m.a,'a','j',[ev]));const c=claim(m.a,'a','owner');
  tx(m.a,()=>planCall(m.a,c,'call'));reserve(b.a,{id:'call',side:'a',jobId:'j',attemptId:c.attemptId},{concurrency:1,calls:10,tokens:10000});dispatch(b.a,'call','fixture-owner');
  tx(m.a,()=>{callState(m.a,'a','call','reserved');callState(m.a,'a','call','dispatching');callState(m.a,'a','call','succeeded',2300);});
  publish(m.a,c,'call',[{id:'r',text:'result',edges:[{evidenceId:ev}]}]);
  const memoryAfter=join(dirname(m.path),'memory-after.sqlite');await backup(m.a,memoryAfter);
  const rm=new DatabaseSync(memoryAfter,{readOnly:true}),rb=new DatabaseSync(budgetBefore,{readOnly:true});
  try{
    const missing=rm.prepare('SELECT call_id FROM memory_publications').all().filter(r=>!rb.prepare('SELECT 1 FROM model_call_ledger WHERE call_id=?').get(r.call_id));
    assert.deepEqual(missing.map(r=>r.call_id),['call']); // Must reject the set; do not repair by resetting budget.
  }finally{rm.close();rb.close();}
});

test('migrating stores refuse ordinary open until an explicit ready transition',()=>{
  const db=fixture();try{
    db.exec("UPDATE db_meta SET mode='migrating'");assert.throws(()=>requireCompatible(db,'cowork-memory',3),/incompatible/);
    db.exec("UPDATE db_meta SET mode='ready'");requireCompatible(db,'cowork-memory',3);
    const rollbackAllowed=manifest=>manifest.writers_released===false && manifest.bundle_verified===true;
    assert.equal(rollbackAllowed({writers_released:true,bundle_verified:true}),false);
    assert.equal(rollbackAllowed({bundle_verified:true}),false);
    assert.equal(rollbackAllowed({writers_released:false,bundle_verified:true}),true);
  }finally{db.close();}
});

test('logical page quota can roll back source growth without moving a stream cursor',()=>{
  const db=fixture();try{
    const stream=tx(db,()=>createStream(db,'a','quota-stream'));
    const before=db.prepare('PRAGMA page_count').get().page_count;
    assert.throws(()=>tx(db,()=>{evidence(db,'a','large','x'.repeat(50000),{streamId:stream,start:0,end:50000});
      db.prepare('UPDATE source_streams SET position=50000,revision=revision+1 WHERE side_id=? AND stream_id=?').run('a',stream);
      const after=db.prepare('PRAGMA page_count').get().page_count;assert(after>before);if(after>before)throw new Error('MEMORY_QUOTA_REACHED');}),/MEMORY_QUOTA_REACHED/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM evidence_snapshots').get().n,0);assert.equal(db.prepare('SELECT count(*) AS n FROM memory_sources').get().n,0);
    assert.equal(db.prepare('SELECT position FROM source_streams').get().position,0);check(db);
  }finally{db.close();}
});
