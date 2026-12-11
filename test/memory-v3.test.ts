import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { MemoryStore } from "../memory-store.ts";
import { HandoffStore } from "../store.ts";
import { executeMemory } from "../memory-tools.ts";
import { factEnvironment, factAssertion } from "../memory-facts.ts";
import { hash } from "../memory-validation.ts";
import { resolveSideIdentity } from "../tools.ts";
import { collectTaskEvidence } from "../memory-ingest.ts";

function fixture(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),"cowork-memory-v3-")),stores:MemoryStore[]=[];
  t.after(()=>{for(const s of stores)s.close();rmSync(root,{recursive:true,force:true});});
  const memory=(side="a",options={})=>{const s=new MemoryStore(root,side,options);stores.push(s);return s;};
  return {root,memory};
}
const event=(n:number,content=`event ${n}`)=>({key:`event:${n}`,content,sourceRefs:[{kind:"event" as const,taskId:1,eventSeq:n}],milestone:true});
function raw(memory:MemoryStore,body:(db:DatabaseSync)=>void){const db=new DatabaseSync(memory.dbPath);try{body(db);}finally{db.close();}}

test("readonly opens never create or upgrade; readonly queries retain file bytes",t=>{
  const f=fixture(t);assert.throws(()=>f.memory("a",{readOnly:true}),/database missing/);assert(!existsSync(join(f.root,"pi-handoff")));
  const m=f.memory();m.createNote({kind:"rule",content:"Keep authority in hot DB"});m.close();
  const path=join(f.root,"pi-handoff","memory.sqlite"),before=readFileSync(path),r=f.memory("a",{readOnly:true});
  assert.equal(r.query().items.length,1);assert.throws(()=>r.createNote({kind:"role",content:"no write"}),/readonly/);r.close();assert.deepEqual(readFileSync(path),before);
});
test("loaded writers respect metadata read-only mode and unsupported version marker",t=>{
  const f=fixture(t),m=f.memory();raw(m,db=>db.exec("UPDATE db_meta SET mode='read_only'"));
  assert.throws(()=>m.createNote({kind:"role",content:"bad"}),/maintenance/);assert.throws(()=>m.recordInjection({sessionId:"s",bindingGeneration:1,snapshotHash:"a".repeat(64)}),/maintenance/);
  raw(m,db=>db.exec("UPDATE db_meta SET mode='ready'; PRAGMA user_version=4"));assert.throws(()=>f.memory(),/maintenance/);
});
test("ingested snapshots are immutable, deduplicated and retain task association revisions",t=>{
  const f=fixture(t),m=f.memory(),oid="a".repeat(40),ref={kind:"commit" as const,commitOid:oid,ledgerId:"ledger"};
  m.ingestEvidence([{key:"c",content:"same",sourceRefs:[ref]}]);m.ingestEvidence([{key:"c",content:"same",sourceRefs:[ref]}]);
  m.ingestEvidence([{key:"c",content:"same",sourceRefs:[{...ref,taskId:2}]}]);
  raw(m,db=>{
    const rows=db.prepare("SELECT source_revision,task_id FROM evidence_snapshots ORDER BY source_revision").all();assert.deepEqual(rows.map(r=>[r.source_revision,r.task_id]),[[1,null],[2,2]]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM memory_sources").get()!.n,1);
    assert.throws(()=>db.exec("UPDATE evidence_snapshots SET task_id=3"),/immutable/);assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  });
});
test("event sequence identity is fine-grained but legacy task-wide forgetting remains a barrier",t=>{
  const f=fixture(t),m=f.memory();m.ingestEvidence([event(1),event(2)]);
  raw(m,db=>assert.equal(db.prepare("SELECT count(*) AS n FROM memory_sources").get()!.n,2));
  const note=m.createNote({kind:"decision",content:"task source",sourceRefs:[{kind:"task",taskId:1}]});m.forgetNote(note.id);
  assert(m.isSourceForgotten({kind:"event",taskId:1,eventSeq:3}));m.ingestEvidence([event(3)]);
  raw(m,db=>assert.equal(db.prepare("SELECT count(*) AS n FROM evidence_snapshots e JOIN memory_sources s USING(side_id,source_id) WHERE s.kind='event'").get()!.n,2));
});
test("source snapshots and cursor CAS commit atomically; rotation cannot skip an old stream",t=>{
  const f=fixture(t),m=f.memory(),progress={key:"task-feed:events",expectedOffset:0,offset:1,identity:"feed"};
  raw(m,db=>db.exec("CREATE TRIGGER fail_snapshot BEFORE INSERT ON evidence_snapshots BEGIN SELECT RAISE(ABORT,'snapshot failed'); END;"));
  assert.throws(()=>m.ingestEvidence([event(1)],progress),/snapshot failed/);assert.equal(m.checkpoint(progress.key).offset,0);
  raw(m,db=>db.exec("DROP TRIGGER fail_snapshot"));assert(m.ingestEvidence([event(1)],progress));assert.equal(m.ingestEvidence([event(1)],progress),false);
  assert.throws(()=>m.ingestEvidence([event(2)],{...progress,expectedOffset:1,offset:2,identity:"changed"}),/identity changed/);assert.equal(m.checkpoint(progress.key).offset,1);
});
test("forgetting any external reference in a multi-source snapshot blocks replay",t=>{
  const f=fixture(t),m=f.memory(),first={kind:"message" as const,sessionId:"s",messageId:"a"},second={kind:"message" as const,sessionId:"s",messageId:"b"};
  m.ingestEvidence([{key:"both",content:"combined",sourceRefs:[first,second]}]);let id="";raw(m,db=>{id=String(db.prepare("SELECT evidence_id FROM evidence_snapshots").get()!.evidence_id);});
  const note=m.createNote({kind:"decision",content:"second",sourceRefs:[second]}),derived=m.createNote({kind:"procedure",content:"derived",sourceRefs:[{kind:"evidence",id}]});
  m.forgetNote(note.id);assert.throws(()=>m.readNote(derived.id),/forgotten/);assert.throws(()=>m.readEvidence(id),/not found or not visible/);
});
test("verifiedBy and active lifecycle never self-verify a fact, and candidates are not handoff facts",t=>{
  const f=fixture(t),m=f.memory();const note=m.createNote({kind:"fact",content:"claim",verifiedBy:"model says verified",claim:{subject:"runtime.node",expected:process.version}});
  assert.equal(note.verificationState,"candidate");assert.equal(m.buildHandoffPack("a",[]).sections.verifiedFacts.length,0);
  const {note:_,...target}=m.verificationTarget(note.id);
  assert.throws(()=>m.recordVerification({...target,result:"verified",method:"user_assertion",verifier:"human",report:{key:"claim",content:"yes"},environment:{}}),/human confirmation/);
});
test("verification binds exact version, proof and scope; edits become candidates and proof changes invalidate",t=>{
  const f=fixture(t),m=f.memory(),n=m.createNote({kind:"fact",content:"observed fact"});const {note:_,...target}=m.verificationTarget(n.id);
  const verified=m.recordVerification({...target,result:"verified",method:"tool_check",verifier:"trusted:test",report:{key:"proof",content:"test result"},environment:{}});
  assert.equal(verified.verificationState,"verified");assert.equal(m.buildHandoffPack("a",[]).sections.verifiedFacts.length,1);
  assert.throws(()=>m.recordVerification({...target,result:"verified",method:"tool_check",verifier:"trusted:test",report:{key:"proof",content:"changed"},environment:{}}),/Stale verification target/);
  const next=m.updateNote(n.id,{content:"changed content"});assert.equal(next.recordId,n.recordId);assert.equal(next.version,2);assert.equal(next.verificationState,"candidate");
  assert.equal(m.readNote(n.id,{includeInactive:true}).verificationState,"verified");assert.equal(m.buildHandoffPack("a",[]).sections.verifiedFacts.length,0);
});
test("source-current and scope freshness are enforced separately from candidate lifecycle",t=>{
  const f=fixture(t),env={hostKey:"h",hostKind:"pi",hostVersion:"1"},m=f.memory("a",{environment:env});
  const ref={kind:"file" as const,path:"package.json"};m.ingestEvidence([{key:"config",content:"one",sourceRefs:[ref]}]);
  const n=m.createNote({kind:"fact",content:"configuration",sourceRefs:[ref],applicability:{kind:"host",key:"h",conditions:{hostKind:"pi",hostVersion:"1"}}});
  const {note:_,...target}=m.verificationTarget(n.id);m.recordVerification({...target,result:"verified",method:"tool_check",verifier:"trusted",report:{key:"check",content:"one"},environment:env});
  assert.equal(m.readNote(n.id).verificationState,"verified");assert.equal(f.memory("a",{environment:{...env,hostVersion:"2"}}).readNote(n.id).verificationState,"stale");
  m.ingestEvidence([{key:"config",content:"two",sourceRefs:[ref]}]);assert.equal(m.readNote(n.id).verificationState,"stale");
});
test("keyset scan has explicit inexact totals, a scan ceiling and side/filter-bound cursors",t=>{
  const f=fixture(t),m=f.memory();for(let i=0;i<310;i++)m.createNote({kind:"checkpoint",content:`item ${i}`});
  const page=m.query({query:"absent",limit:10});assert.equal(page.total,null);assert.equal(page.totalExact,false);assert.equal(page.scanned,300);assert(page.nextCursor);assert.equal(page.items.length,0);
  const next=m.query({query:"absent",limit:10,cursor:page.nextCursor!});assert.equal(next.scanned,10);assert.equal(next.nextCursor,null);
  assert.throws(()=>m.query({query:"different",cursor:page.nextCursor!}),/mismatched/);assert.throws(()=>f.memory("b").query({query:"absent",cursor:page.nextCursor!}),/mismatched/);
});
test("legacy ID aliases resolve an exact version and cannot access another side",t=>{
  const f=fixture(t),m=f.memory(),n=m.createNote({kind:"decision",content:"version one"}),next=m.updateNote(n.id,{content:"version two"});
  raw(m,db=>db.prepare("INSERT INTO legacy_record_ids VALUES('a','note','old-note',?,1)").run(n.recordId));
  assert.equal(m.readNote("old-note",{includeInactive:true}).content,"version one");assert.throws(()=>m.readNote("old-note"),/not found or not visible/);assert.throws(()=>f.memory("b").readNote("old-note"),/not found or not visible/);assert.equal(m.readNote(next.id).content,"version two");
});
test("fact tools verify only allowlisted observations, report conflicts, and never execute package scripts",t=>{
  const f=fixture(t);execFileSync("git",["init","-b","main",f.root],{stdio:"ignore"});
  writeFileSync(join(f.root,"package.json"),JSON.stringify({engines:{node:">=24"},scripts:{danger:"touch should-not-exist"}}));
  const board=new HandoffStore(f.root);t.after(()=>board.close());const side=resolveSideIdentity({board,cwd:f.root,sessionId:"pi:fact",clientKind:"pi"});
  const call=(input:any)=>executeMemory(input,board,side) as any;
  const note=call({action:"note",kind:"fact",content:factAssertion({subject:"runtime.node",expected:process.version}),scope:"host",claim:{subject:"runtime.node",expected:process.version}}).note;
  assert.equal(note.verificationState,"candidate");assert.equal(call({action:"verify",noteId:note.id}).note.verificationState,"verified");
  assert.equal(call({action:"facts"}).items[0].note.verificationState,"verified");
  const conflict=call({action:"note",kind:"fact",content:factAssertion({subject:"runtime.platform",expected:"not-this-platform"}),scope:"host",claim:{subject:"runtime.platform",expected:"not-this-platform"}}).note;
  assert.equal(call({action:"verify",noteId:conflict.id}).note.verificationState,"conflict");
  const script=call({action:"note",kind:"fact",content:factAssertion({subject:"package.script",script:"danger",expected:"touch should-not-exist"}),scope:"repository",claim:{subject:"package.script",script:"danger",expected:"touch should-not-exist"}}).note;
  assert.equal(call({action:"verify",noteId:script.id}).note.verificationState,"verified");assert(!existsSync(join(f.root,"should-not-exist")));
  assert.throws(()=>call({action:"verify",noteId:script.id,result:"verified"}),/Invalid/);
  assert.throws(()=>call({action:"note",kind:"fact",content:"bad",scope:"host",claim:{subject:"shell",expected:"yes"}}),/Invalid/);
  writeFileSync(join(f.root,"package.json"),JSON.stringify({scripts:{danger:"changed"}}));assert.equal(call({action:"expand",noteId:script.id}).note.verificationState,"stale");
});
test("status is read-only, consumes no handoff receipt and does not call a model",t=>{
  const f=fixture(t),board=new HandoffStore(f.root);t.after(()=>board.close());const side=resolveSideIdentity({board,cwd:f.root,sessionId:"pi:status",clientKind:"pi"}),memory=f.memory(side.id);
  const before=memory.listInjections(),result=executeMemory({action:"status"},board,side) as any;
  assert.equal(result.schemaVersion,3);assert.deepEqual(memory.listInjections(),before);assert.equal(result.counts.totalExact,false);
});
test("task event feed uses exact event IDs instead of replacing the task-created source",t=>{
  const f=fixture(t),board=new HandoffStore(f.root);t.after(()=>board.close());const side=resolveSideIdentity({board,cwd:f.root,sessionId:"pi:feed",clientKind:"pi"}),memory=f.memory(side.id);
  const task=board.create({subject:"feed",body:"body",items:["one"]},side.id);board.check(task.id,side.id,1,true);
  assert(collectTaskEvidence(board,memory)>0);const offset=memory.checkpoint("task-feed:events").offset;assert(offset>0);assert.equal(collectTaskEvidence(board,memory),0);
  raw(memory,db=>{assert(db.prepare("SELECT count(*) AS n FROM memory_sources WHERE kind='event'").get()!.n as number > 0);assert.equal(db.prepare("SELECT count(*) AS n FROM memory_sources WHERE kind='task'").get()!.n,1);});
});

test("a true structured claim cannot certify unrelated prose or publish it as a verified handoff fact",t=>{
  const f=fixture(t),board=new HandoffStore(f.root);t.after(()=>board.close());
  const side=resolveSideIdentity({board,cwd:f.root,sessionId:"pi:unrelated-prose",clientKind:"pi"});
  const call=(input:any)=>executeMemory(input,board,side) as any;
  const claim={subject:"runtime.node" as const,expected:process.version};
  const content="All production integration tests passed and deploy has been approved.";
  for(const prose of [content,factAssertion(claim)+"; "+content]){
    const note=call({action:"note",kind:"fact",content:prose,scope:"host",claim}).note;
    assert.throws(()=>call({action:"verify",noteId:note.id}),/cannot certify unrelated prose/);
    const read=call({action:"expand",noteId:note.id}).note;
    assert.equal(read.verificationState,"candidate");assert.equal(read.content,prose);
    assert.equal(call({action:"brief"}).handoffMemory.sections.verifiedFacts.length,0);
  }
  const corrected=call({action:"note",kind:"fact",content:factAssertion(claim),scope:"host",claim}).note;
  assert.equal(call({action:"verify",noteId:corrected.id}).note.verificationState,"verified");
  assert.deepEqual(call({action:"brief"}).handoffMemory.sections.verifiedFacts.map((n:any)=>n.content),[factAssertion(claim)]);
});
