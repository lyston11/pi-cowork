import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { MemoryStore } from "../memory-store.ts";
import { MemoryBudget } from "../memory-budget.ts";
import { hash } from "../memory-validation.ts";
import type { ClaimedCompression, EpisodeInput, MemoryEvidence } from "../memory-types.ts";

const binding = { sessionId:"session-a",bindingGeneration:1 };
const limits = { maxConcurrency:10,maxCallsPerDay:100,maxTokensPerDay:1000000 };
function fixture(t: TestContext) {
  const now = Date.now(); t.mock.method(Date,"now",() => now);
  const root = mkdtempSync(join(tmpdir(),"memory-jobs-v3-")), channel = join(root,"channel");
  const memory = new MemoryStore(channel,"a",{ binding });
  const db = new DatabaseSync(memory.dbPath); db.exec("PRAGMA foreign_keys=ON");
  const budget = new MemoryBudget(join(root,"budget"));
  t.after(() => { budget.close(); db.close(); memory.close(); rmSync(root,{ recursive:true,force:true }); });
  return { root,channel,memory,db,budget };
}
function evidence(key = "one", taskId = 1): MemoryEvidence { return { key,content:`Evidence ${key}`,sourceRefs:[{ kind:"task",taskId }],milestone:true }; }
function output(): EpisodeInput { return { role:"historical",goal:"task",summaryShort:"result",sourceRefs:[{ kind:"task",taskId:1 }],modelId:"mock" }; }
function prepare(f: ReturnType<typeof fixture>, now = Date.now(), evidenceRows = [evidence()]) {
  f.memory.ingestEvidence(evidenceRows);
  const job = f.memory.prepareCompression("unconfigured",0,100000,now+1)!;
  assert(job);
  return f.memory.claimCompression("owner-1",3,1000,now+1)!;
}
function plan(f: ReturnType<typeof fixture>, claim: ClaimedCompression, now: number, extra = {}) {
  return f.memory.jobs.planCall(claim,{ profileId:"primary",runner:"http",model:"mock",configHash:hash("config"),requestHash:hash("request"),
    inputTokens:20,outputTokens:10,deadlineMs:now+500,...extra },now);
}
function dispatch(f: ReturnType<typeof fixture>, claim: ClaimedCompression, now: number, extra = {}) {
  const call = plan(f,claim,now,extra), reserved = f.budget.reserve(call,limits,claim.owner,now);
  assert(reserved.accepted); f.memory.jobs.confirmReservation(claim,reserved.receipt!,now);
  const receipt = f.budget.dispatch(call.callId,claim.owner,now);
  f.memory.jobs.markDispatching(claim,receipt,now);
  return { call,receipt };
}
function success(f: ReturnType<typeof fixture>, claim: ClaimedCompression, now: number) {
  const { call } = dispatch(f,claim,now);
  f.memory.jobs.completeCall(call.callId,{ state:"succeeded" },now);
  return call;
}
function evidenceIds(f: ReturnType<typeof fixture>): string[] { return f.db.prepare("SELECT evidence_id FROM evidence_snapshots WHERE side_id='a' AND json_type(payload_json,'$.content')='text' ORDER BY evidence_id").all().map(r=>String(r.evidence_id)); }

test("frozen manifests reject mutation, cross-side inputs, idempotency changes and unsafe old APIs", t => {
  const f = fixture(t); f.memory.ingestEvidence([evidence()]);
  const input = { evidenceIds:evidenceIds(f),modelProfile:"primary",idempotencyKey:"batch" };
  const j = f.memory.jobs.enqueueCompression(input);
  assert.equal(f.memory.jobs.enqueueCompression(input).id,j.id);
  assert.throws(() => f.memory.jobs.enqueueCompression({ ...input,modelProfile:"other" }),/conflict/);
  assert.throws(() => f.memory.listCompressionJobs({ sideId:"b" } as never),/fields/);
  assert.throws(() => f.memory.createCompressionJob({ modelProfile:"p",sourceRange:[],sideId:"b" } as never),/fields/);
  assert.throws(() => f.memory.jobs.enqueueCompression({ ...input,sideId:"b" } as never),/fields/);
  assert.throws(() => f.memory.updateCompressionJob(j.id,{ status:"done" }),/Immutable/);
  assert.throws(() => f.memory.deleteCompressionJob(j.id),/Immutable/);
  assert.throws(() => f.db.prepare("UPDATE memory_job_inputs SET require_current=1 WHERE job_id=?").run(j.id),/immutable/);
  assert.throws(() => f.db.prepare("DELETE FROM memory_job_inputs WHERE job_id=?").run(j.id),/immutable/);
  assert.throws(() => f.db.prepare("UPDATE memory_jobs SET input_hash=? WHERE job_id=?").run(hash("changed"),j.id),/identity/);
  const b = new MemoryStore(f.channel,"b",{ binding });
  try {
    assert.throws(() => b.readCompressionJob(j.id),/not found/);
    assert.throws(() => b.jobs.enqueueCompression(input),/not found/);
    assert.equal(b.listCompressionJobs().total,0);
  } finally { b.close(); }
});

test("manual placeholders and trusted verification reports are never queued", t => {
  const f = fixture(t);
  f.memory.createNote({ kind:"decision",content:"manual",sourceRefs:[{ kind:"task",taskId:5 }] });
  const target = f.memory.createNote({ kind:"fact",content:"assertion",claim:{ subject:"runtime.node",expected:process.version } });
  const v = f.memory.verificationTarget(target.id);
  f.memory.recordVerification({ recordId:target.recordId,version:target.version,expectedRevision:v.expectedRevision,expectedVerificationSeq:v.expectedVerificationSeq,
    result:"verified",method:"user_assertion",verifier:"user",report:{ key:"human",content:"confirmed",humanConfirmed:true },environment:{} });
  assert.equal(f.memory.pipelineStatus().unbatched,0);
  assert.equal(f.memory.prepareCompression("p",0,100000,Date.now()+600000),null);
  const ids = f.db.prepare("SELECT evidence_id FROM evidence_snapshots").all().map(r=>String(r.evidence_id));
  for (const id of ids) assert.throws(() => f.memory.jobs.enqueueCompression({ evidenceIds:[id],modelProfile:"p" }),/eligible/);
});

test("claims require binding; each recovery increments fence and invalidates previous session/owner", t => {
  const f = fixture(t), now = Date.now(), claim = prepare(f,now);
  const unbound = new MemoryStore(f.channel,"a"), other = new MemoryStore(f.channel,"a",{ binding:{ sessionId:"new-session",bindingGeneration:2 } });
  try {
    assert.throws(() => unbound.claimCompression("no-binding",3,1000,now+2),/binding/);
    assert.equal(other.claimCompression("owner-2",3,1000,now+2),null);
    assert.throws(() => other.jobs.assertClaim(claim,now+2),/Stale/);
    const next = other.claimCompression("owner-2",3,1000,now+1002)!;
    assert.equal(next.fence,claim.fence+1); assert.equal(next.job.attempts,0);
    assert.equal(f.memory.failCompression(claim.job.id,claim.owner,"OLD",now+1003),false);
    assert.throws(() => f.memory.jobs.planCall(claim,{ profileId:"p",runner:"http",model:"m",configHash:hash("c"),requestHash:hash("r"),inputTokens:1,outputTokens:1,deadlineMs:now+1500 },now+1003),/Stale/);
    assert.equal(other.failCompression(next.job.id,next.owner,"FAILED",now+1003),true);
    assert.throws(() => other.claimCompression("owner-2",3,1000,now+62000),/unique/);
  } finally { other.close(); unbound.close(); }
});

test("publication needs a persisted successful call; receipt, outputs and done are atomic and exact retry is idempotent", t => {
  const f = fixture(t), now=Date.now(), claim=prepare(f,now), input=output();
  assert.throws(() => f.memory.publishCompression(claim,claim.owner,input,[],now+2),/persisted successful call/);
  const c=success(f,claim,now+2);
  f.db.exec("CREATE TRIGGER test_abort_note BEFORE INSERT ON memory_records WHEN NEW.record_type='knowledge' BEGIN SELECT RAISE(ABORT,'injected output failure'); END");
  assert.throws(() => f.memory.jobs.publishCompression(claim,claim.owner,input,[{ kind:"decision",content:"note",sourceRefs:input.sourceRefs }],now+3,c.callId),/injected output failure/);
  for (const table of ['memory_publications','memory_versions','memory_records']) assert.equal(f.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n,0);
  assert.equal(f.memory.readCompressionJob(claim.job.id).state,"running");
  f.db.exec("DROP TRIGGER test_abort_note");
  const published=f.memory.jobs.publishCompression(claim,claim.owner,input,[],now+4,c.callId);
  assert.deepEqual(f.memory.jobs.publishCompression(claim,claim.owner,input,[],now+5000,c.callId),published);
  assert.throws(() => f.memory.jobs.publishCompression(claim,claim.owner,{ ...input,summaryShort:"different" },[],now+5000,c.callId),/idempotency conflict/);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM memory_publications").get()!.n,1);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM memory_versions WHERE origin_job_id=?").get(claim.job.id)!.n,1);
  assert.equal(f.memory.readCompressionJob(claim.job.id).state,"succeeded");
});

test("forgetting ANY input hides derived output even when the model never cited it", t => {
  const f=fixture(t), now=Date.now(), claim=prepare(f,now,[evidence("cited",1),evidence("uncited",2)]);
  success(f,claim,now+2);
  const published=f.memory.publishCompression(claim,claim.owner,output(),[],now+3);
  assert.equal(published.sourceRefs.length,1);
  const barrier=f.memory.createNote({ kind:"pitfall",content:"forget second",sourceRefs:[{ kind:"task",taskId:2 }] });
  f.memory.forgetNote(barrier.id);
  assert.equal(f.memory.listEpisodes().total,0);
  assert.throws(() => f.memory.readEpisode(published.id),/forgotten|visible/);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM memory_job_inputs WHERE job_id=?").get(claim.job.id)!.n,2);
});

test("forgetting an uncited input before publication rejects the entire transaction", t => {
  const f=fixture(t), now=Date.now(), claim=prepare(f,now,[evidence("cited",1),evidence("uncited",2)]);
  success(f,claim,now+2);
  const barrier=f.memory.createNote({ kind:"pitfall",content:"forget second",sourceRefs:[{ kind:"task",taskId:2 }] });
  f.memory.forgetNote(barrier.id);
  assert.throws(() => f.memory.publishCompression(claim,claim.owner,output(),[],now+3),/forgotten/);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM memory_publications").get()!.n,0);
});

test("target revision CAS and transitive target graph changes block publication, unrelated edits do not", t => {
  const f=fixture(t); f.memory.ingestEvidence([evidence()]);
  const parent=f.memory.createNote({ kind:"decision",content:"parent" });
  const target=f.memory.createNote({ kind:"decision",content:"target",sourceRefs:[{ kind:"note",id:parent.id }] });
  f.memory.jobs.enqueueCompression({ evidenceIds:evidenceIds(f),modelProfile:"p",targets:[{ recordId:target.recordId }] });
  const now=Date.now(), claim=f.memory.claimCompression("owner",3,1000,now)!; success(f,claim,now+1);
  f.memory.createNote({ kind:"decision",content:"unrelated" });
  f.memory.jobs.assertClaim(claim,now+2);
  f.memory.updateNote(parent.id,{ content:"changed ancestor" });
  assert.throws(() => f.memory.publishCompression(claim,claim.owner,output(),[],now+3),/Stale.*target/);
  assert.equal(f.memory.listEpisodes().total,0);
});

test("require-current input pins reject a new source head without mutating the frozen snapshot", t => {
  const f=fixture(t); f.memory.ingestEvidence([evidence()]);
  const ids=evidenceIds(f), job=f.memory.jobs.enqueueCompression({ evidenceIds:ids,modelProfile:"p",requireCurrent:true });
  const now=Date.now(), claim=f.memory.claimCompression("owner",3,1000,now)!; success(f,claim,now+1);
  f.memory.ingestEvidence([{ ...evidence("updated"),content:"new source revision" }]);
  assert.throws(() => f.memory.publishCompression(claim,claim.owner,output(),[],now+2),/Stale job evidence/);
  assert.equal(f.db.prepare("SELECT evidence_id FROM memory_job_inputs WHERE job_id=?").get(job.id)!.evidence_id,ids[0]);
});

test("fallback calls have distinct IDs/ordinals and full budget identities; dispatch cannot be replayed", t => {
  const f=fixture(t), now=Date.now(), claim=prepare(f,now);
  const first=dispatch(f,claim,now+2);
  assert.throws(() => f.memory.jobs.markDispatching(claim,first.receipt,now+3),/never resend/);
  assert.throws(() => f.budget.dispatch(first.call.callId,claim.owner,now+3),/DISPATCH_REJECTED/);
  f.memory.jobs.completeCall(first.call.callId,{ state:"unknown",errorCode:"TIMEOUT" },now+3);
  f.memory.jobs.settleCall(f.budget,first.call.callId,now+3);
  const second=dispatch(f,claim,now+4,{ profileId:"fallback",runner:"pi-cli",model:"provider/other",requestHash:hash("second") });
  assert.notEqual(first.call.callId,second.call.callId); assert.equal(second.call.ordinal,2);
  assert.equal(second.call.configHash.length,64); assert.equal(second.call.requestHash.length,64);
  assert.equal(f.budget.read(second.call.callId)!.model,"provider/other");
  assert.equal(f.budget.read(second.call.callId)!.runner,"pi-cli");
  assert.equal(f.memory.jobs.readCall(first.call.callId).inputTokens,null);
  assert.equal(f.budget.usage(new Date(now).toISOString().slice(0,10)).tokens,60);
});

test("budget denial cancels call without spending a model attempt; immutable policy is not rewritten", t => {
  const f=fixture(t), now=Date.now(), claim=prepare(f,now), call=plan(f,claim,now+2);
  const original=f.db.prepare("SELECT policy_json FROM memory_jobs WHERE job_id=?").get(claim.job.id)!.policy_json;
  assert.equal(f.budget.reserve(call,{ ...limits,maxCallsPerDay:0 },claim.owner,now+2).accepted,false);
  f.memory.jobs.completeCall(call.callId,{ state:"cancelled",errorCode:"BUDGET_DENIED" },now+3);
  f.memory.deferCompression(claim.job.id,claim.owner,"BUDGET_DENIED",now+4);
  assert.equal(f.memory.readCompressionJob(claim.job.id).attempts,0);
  assert.equal(f.memory.readCompressionJob(claim.job.id).modelProfile,"primary");
  assert.equal(f.db.prepare("SELECT policy_json FROM memory_jobs WHERE job_id=?").get(claim.job.id)!.policy_json,original);
  assert.equal(f.memory.claimCompression("owner-2",1,1000,now+60005)!.fence,2);
});

test("local usage survives reopen and bounded settlement recovery preserves overrun without lost output invention", t => {
  const f=fixture(t), now=Date.now(), claim=prepare(f,now), call=success(f,claim,now+2);
  // Use a second fallback result with explicit usage; the first successful response was not published.
  const second=dispatch(f,claim,now+3);
  f.memory.jobs.completeCall(second.call.callId,{ state:"succeeded",inputTokens:90,outputTokens:40,usageSource:"provider" },now+4);
  assert.equal(f.budget.read(second.call.callId)!.state,"dispatching");
  const reopened=new MemoryStore(f.channel,"a",{ binding });
  try {
    reopened.jobs.recoverExpired(now+1002,3);
    assert.equal(reopened.readCompressionJob(claim.job.id).lastError,"RESULT_LOST_BEFORE_PUBLICATION");
    const firstPage=reopened.jobs.recoverSettlements(f.budget,{ limit:1,now:now+1003 });
    assert.equal(firstPage.scanned,1); assert(firstPage.next);
    const secondPage=reopened.jobs.recoverSettlements(f.budget,{ limit:1,after:firstPage.next,now:now+1003 });
    assert.equal(secondPage.gaps,0); assert.equal(secondPage.next,null);
    assert.equal(f.budget.read(call.callId)!.state,"succeeded");
    assert.equal(f.budget.read(second.call.callId)!.actualInputTokens,90);
    assert.equal(f.budget.read(second.call.callId)!.chargedTokens,130);
    assert.equal(reopened.listEpisodes().total,0);
    assert.equal(reopened.claimCompression("owner-2",3,1000,now+1004)!.fence,2);
  } finally { reopened.close(); }
});

test("recovery after budget dispatch before local dispatch preserves unknown and never resends same ID", t => {
  const f=fixture(t), now=Date.now(), claim=prepare(f,now), call=plan(f,claim,now+2);
  const reservation=f.budget.reserve(call,limits,claim.owner,now+2); f.memory.jobs.confirmReservation(claim,reservation.receipt!,now+2);
  f.budget.dispatch(call.callId,claim.owner,now+2); // Simulated crash before local markDispatching and provider call.
  f.memory.jobs.recoverExpired(now+1002,1);
  assert.equal(f.memory.claimCompression("premature",1,1000,now+1003),null);
  const sweep=f.memory.jobs.recoverSettlements(f.budget,{ now:now+1003 }); assert.equal(sweep.gaps,0);
  assert.equal(f.memory.jobs.readCall(call.callId).state,"unknown"); assert.equal(f.budget.read(call.callId)!.state,"unknown");
  assert.equal(f.budget.read(call.callId)!.chargedTokens,30);
  assert.equal(f.memory.claimCompression("owner-2",1,1000,now+1004),null);
  assert.equal(f.memory.readCompressionJob(claim.job.id).state,"failed");
});

test("orphan planned call with no budget row is cancelled after expiry without charging attempts", t => {
  const f=fixture(t), now=Date.now(), claim=prepare(f,now), call=plan(f,claim,now+2);
  f.memory.jobs.recoverExpired(now+1002,1);
  assert.equal(f.memory.jobs.recoverSettlements(f.budget,{ now:now+1003 }).gaps,0);
  assert.equal(f.memory.jobs.readCall(call.callId).state,"cancelled");
  assert.equal(f.memory.readCompressionJob(claim.job.id).attempts,0);
  assert.equal(f.memory.claimCompression("owner-2",1,1000,now+1004)!.fence,2);
});

test("expired successful response loses publication authority; late exact usage only updates audit and budget", t => {
  const f=fixture(t), now=Date.now(), claim=prepare(f,now), { call,receipt }=dispatch(f,claim,now+2);
  f.memory.jobs.recoverExpired(now+1002,3);
  const next=f.memory.claimCompression("owner-2",3,1000,now+1003)!;
  assert.throws(() => f.memory.jobs.completeCall(call.callId,{ state:"succeeded",inputTokens:6,outputTokens:4,usageSource:"provider" },now+1004),/dispatch receipt/);
  f.memory.jobs.completeCall(call.callId,{ state:"succeeded",inputTokens:6,outputTokens:4,usageSource:"provider" },now+1004,receipt);
  f.memory.jobs.settleCall(f.budget,call.callId,now+1004);
  assert.equal(f.budget.read(call.callId)!.actualInputTokens,6);
  assert.throws(() => f.memory.publishCompression(claim,claim.owner,output(),[],now+1005),/Stale/);
  assert.equal(f.memory.readCompressionJob(next.job.id).fence,2);
  assert.equal(f.memory.listEpisodes().total,0);
});

test("publication can complete before cross-db settlement; recovery settles only, never republishes", t => {
  const f=fixture(t), now=Date.now(), claim=prepare(f,now), call=success(f,claim,now+2);
  f.memory.publishCompression(claim,claim.owner,output(),[],now+3);
  assert.equal(f.budget.read(call.callId)!.state,"dispatching");
  assert.equal(f.memory.jobs.recoverSettlements(f.budget,{ now:now+4 }).gaps,0);
  assert.equal(f.budget.read(call.callId)!.state,"succeeded");
  assert.equal(f.memory.jobs.recoverSettlements(f.budget,{ now:now+5 }).gaps,0);
  assert.equal(f.memory.listEpisodes().total,1); assert.equal(f.memory.claimCompression("owner-2",3,1000,now+6),null);
});


test("budget reservation acknowledgement lost before local confirmation is reconciled conservatively", t => {
  const f=fixture(t), now=Date.now(), claim=prepare(f,now), call=plan(f,claim,now+2);
  f.budget.reserve(call,limits,claim.owner,now+2); // Local call is still planned.
  f.memory.jobs.recoverExpired(now+1002,3);
  const page=f.memory.jobs.recoverSettlements(f.budget,{ now:now+1003 });
  assert.equal(page.gaps,0); assert.equal(f.memory.jobs.readCall(call.callId).state,"unknown");
  assert.equal(f.budget.read(call.callId)!.state,"unknown");
  assert.equal(f.budget.read(call.callId)!.chargedCalls,1);
});

test("full call commitment rejects altered runner, model, hashes and budget identities", t => {
  const f=fixture(t), now=Date.now(), claim=prepare(f,now), call=plan(f,claim,now+2);
  const reservation=f.budget.reserve(call,limits,claim.owner,now+2).receipt!;
  for (const patch of [{ model:"other" },{ runner:"pi-cli" },{ requestHash:hash("changed") },{ configHash:hash("changed") },{ channelId:"other" },{ owner:"other" }]) {
    assert.throws(() => f.memory.jobs.confirmReservation(claim,{ ...reservation,...patch } as typeof reservation,now+3),/identity mismatch/);
  }
  assert.equal(f.memory.jobs.readCall(call.callId).state,"planned");
  f.memory.jobs.confirmReservation(claim,reservation,now+3);
});

test("target version and verification-sequence CAS are both checked at publication", t => {
  for (const change of ["version","verification"] as const) {
    const f=fixture(t); f.memory.ingestEvidence([evidence()]);
    const target=f.memory.createNote({ kind:"decision",content:"target" });
    f.memory.jobs.enqueueCompression({ evidenceIds:evidenceIds(f),modelProfile:"p",targets:[{ recordId:target.recordId }] });
    const now=Date.now(), claim=f.memory.claimCompression("owner",3,1000,now)!; success(f,claim,now+1);
    if (change === "version") f.memory.updateNote(target.id,{ content:"changed target" });
    else {
      const v=f.memory.verificationTarget(target.id);
      f.memory.recordVerification({ recordId:target.recordId,version:target.version,expectedRevision:v.expectedRevision,expectedVerificationSeq:v.expectedVerificationSeq,
        result:"verified",method:"user_assertion",verifier:"user",report:{ key:"human",content:"confirmed",humanConfirmed:true },environment:{} });
    }
    assert.throws(() => f.memory.publishCompression(claim,claim.owner,output(),[],now+2),/Stale publication target/);
  }
});

test("budget expiry before settlement retains unknown charge and permits late successful usage reconciliation", t => {
  const f=fixture(t), now=Date.now(), claim=prepare(f,now), { call,receipt }=dispatch(f,claim,now+2);
  f.budget.expire(now+503);
  f.memory.jobs.completeCall(call.callId,{ state:"unknown",errorCode:"NETWORK_UNKNOWN" },now+504);
  assert.equal(f.memory.jobs.recoverSettlements(f.budget,{ now:now+505 }).gaps,0);
  assert.equal(f.budget.read(call.callId)!.chargedTokens,30);
  f.memory.jobs.completeCall(call.callId,{ state:"succeeded",inputTokens:100,outputTokens:null,usageSource:"provider" },now+506,receipt);
  assert.equal(f.memory.jobs.recoverSettlements(f.budget,{ now:now+507 }).gaps,0);
  assert.equal(f.budget.read(call.callId)!.chargedTokens,110); // Missing output retains its own reservation allowance.
  assert.equal(f.budget.read(call.callId)!.actualOutputTokens,null);
});

test("secondary event retains task-wide barriers after publication even if the output cites only the primary message",t=>{
  const f=fixture(t),now=Date.now(),message={kind:"message" as const,sessionId:"s",messageId:"one"},event={kind:"event" as const,taskId:2,eventSeq:7};
  const claim=prepare(f,now,[{key:"multi",content:"Contains task 2-derived material",sourceRefs:[message,event],milestone:true}]);
  success(f,claim,now+2);
  const published=f.memory.publishCompression(claim,claim.owner,{...output(),sourceRefs:[message]},[],now+3);
  assert.equal(f.memory.readEpisode(published.id).id,published.id);
  const barrier=f.memory.createNote({kind:"decision",content:"forget task 2",sourceRefs:[{kind:"task",taskId:2}]});
  f.memory.forgetNote(barrier.id);
  assert.equal(f.memory.isSourceForgotten(event),true);
  assert.throws(()=>f.memory.readEpisode(published.id),/forgotten|visible/);
  assert.equal(f.memory.query({type:"episode"}).items.length,0);
  assert.equal(f.memory.buildHandoffPack("a",[]).sections.episodes.length,0);
});
