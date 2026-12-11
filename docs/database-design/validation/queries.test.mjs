import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fixture,tx,evidence,version,claim,makeJob,hash} from './protocol.mjs';
const text=readFileSync(new URL('../schema/queries.sql',import.meta.url),'utf8');
const markers=[...text.matchAll(/^-- @query (memory|budget) ([a-z_]+)\n/gm)];
export const queries=Object.fromEntries(markers.map((m,i)=>[m[2],{database:m[1],sql:text.slice(m.index+m[0].length,markers[i+1]?.index??text.length).trim()}]));

test('all 18 documented queries compile against the reference schemas',()=>{
  const memory=fixture(),budget=fixture('budget');try{
    assert.equal(Object.keys(queries).length,18);
    for(const [name,q]of Object.entries(queries))assert.doesNotThrow(()=>({memory,budget}[q.database].prepare(q.sql)),name);
  }finally{memory.close();budget.close();}
});

test('keyset search does not skip matches beyond the return limit or stall on empty scan pages',()=>{
  const db=fixture();try{
    const ev=tx(db,()=>evidence(db,'a','m','visible'));
    tx(db,()=>{for(const id of ['a','b','c','d','e'])version(db,'a',id,['a','c','e'].includes(id)?'wanted':'other',[{evidenceId:ev}]);});
    const list=db.prepare(queries.list_candidates.sql),tail=db.prepare(queries.scanned_tail.sql);
    let beforeTime=Number.MAX_SAFE_INTEGER,beforeId='~';const found=[];
    for(let page=0;page<4;page++){
      const base={$side:'a',$record_type:'knowledge',$before_time:beforeTime,$before_id:beforeId,$scan_limit:4};
      const rows=list.all({...base,$query:'wanted',$limit:2});found.push(...rows.map(r=>r.record_id));
      const next=rows.length===2?rows.at(-1):tail.get(base);if(!next)break;
      beforeTime=next.created_at_ms;beforeId=next.record_id;
    }
    assert.deepEqual(found,['e','c','a']);
    const base={$side:'a',$record_type:'knowledge',$before_time:Number.MAX_SAFE_INTEGER,$before_id:'~',$scan_limit:2};
    assert.equal(list.all({...base,$query:'missing',$limit:2}).length,0);assert.equal(tail.get(base).record_id,'d');
  }finally{db.close();}
});

test('task expansion follows normalized task evidence through parent versions and stays side-scoped',()=>{
  const db=fixture();try{
    const a=tx(db,()=>evidence(db,'a','task:9:event:1','event',{kind:'event',taskId:9}));
    const b=tx(db,()=>evidence(db,'b','task:9:event:1','foreign event',{kind:'event',taskId:9}));
    tx(db,()=>{version(db,'a','episode','history',[{evidenceId:a}],{type:'episode'});version(db,'a','knowledge','lesson',[{parent:'episode',parentVersion:1}]);version(db,'b','foreign','not visible',[{evidenceId:b}]);});
    const rows=db.prepare(queries.task_provenance_walk.sql).all({$side:'a',$task_id:9,$walk_limit:1001});
    assert.deepEqual(rows.map(r=>r.record_id).sort(),['episode','knowledge']);assert(rows.every(r=>r.side_id==='a'));
    const limited=db.prepare(queries.task_provenance_walk.sql).all({$side:'a',$task_id:9,$walk_limit:1});assert.equal(limited.length,1);
    const plan=db.prepare('EXPLAIN QUERY PLAN '+queries.task_provenance_walk.sql).all({$side:'a',$task_id:9,$walk_limit:1001});
    assert(plan.some(r=>r.detail.includes('evidence_task_lookup')));
  }finally{db.close();}
});

test('attempt binding snapshot cannot be edited after claim',()=>{
  const db=fixture();try{
    const ev=tx(db,()=>evidence(db,'a','m','visible'));tx(db,()=>makeJob(db,'a','j',[ev]));const c=claim(db,'a','worker');
    const a=db.prepare('SELECT * FROM memory_attempts WHERE attempt_id=?').get(c.attemptId);assert.equal(a.binding_generation,1);assert.equal(a.session_id,'fixture-session');
    assert.throws(()=>db.prepare("UPDATE memory_attempts SET session_id='other',state='failed',ended_at_ms=2500 WHERE attempt_id=?").run(c.attemptId),/identity/);
  }finally{db.close();}
});

test('representative SQL invariants reject bad hashes, negative counters, backward fences and empty manifests',()=>{
  const db=fixture();try{
    const ev=tx(db,()=>evidence(db,'a','m','visible'));
    assert.throws(()=>tx(db,()=>makeJob(db,'a','empty',[])),/empty job input/);
    tx(db,()=>makeJob(db,'a','j',[ev]));const c=claim(db,'a','worker');
    assert.throws(()=>db.prepare("UPDATE memory_jobs SET fence=0 WHERE side_id='a' AND job_id='j'").run(),/fence/);
    assert.throws(()=>db.prepare('INSERT INTO memory_injections VALUES(?,?,?,?,?)').run('a',1,'s','not-a-sha256',1000),/CHECK/);
    const budget=fixture('budget');try{assert.throws(()=>budget.prepare('INSERT INTO legacy_budget_balances VALUES(?,?,?,?,?)').run('2026-12-10',-1,0,'fixture',1000),/CHECK/);}finally{budget.close();}
  }finally{db.close();}
});
