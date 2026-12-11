import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { assertDatabaseVersion } from "./database.ts";
import type { MemoryBudget, BudgetCall, BudgetReceipt, BudgetSettlement } from "./memory-budget.ts";
import { inspectGraph, resolveRecord, sourceBarrier } from "./memory-graph.ts";
import { canonical, hash, integer, iso, object, pageOptions, ranges, sha, sourceRefs, sourceFingerprint, text, transaction, episodeInput, noteInput, type Row } from "./memory-validation.ts";
import type { ClaimedCompression, CompressionJob, CompressionJobInput, CompressionJobPatch, EpisodeInput, MemoryEpisode, MemoryEvidence, MemoryNote, MemoryPage, MemoryPageOptions, MemorySourceRef, NoteInput } from "./memory-types.ts";

export interface MemoryJobContext { jobId: string; outputIndex: number; modelProfile: string }
export interface MemoryJobHooks {
  insertEpisode(input: EpisodeInput, context: MemoryJobContext): MemoryEpisode;
  insertNote(input: NoteInput, context: MemoryJobContext): MemoryNote;
  readEpisode(id: string): MemoryEpisode;
  isSourceForgotten(ref: MemorySourceRef): boolean;
}
export interface FrozenCompressionInput {
  evidenceIds: string[];
  targets?: Array<{ recordId: string; version?: number }>;
  modelProfile: string;
  idempotencyKey?: string;
  maxAttempts?: number;
  requireCurrent?: boolean;
}
export interface MemoryCallPlan {
  profileId: string; runner: "http" | "pi-cli"; model: string; configHash: string;
  requestHash: string; inputTokens: number; outputTokens: number; deadlineMs: number;
}
export interface MemoryCallReceipt {
  callId: string; attemptId: string; ordinal: number; profileId: string; configHash: string;
  state: string; deadlineMs: number; createdAtMs: number; completedAtMs: number | null;
  inputTokens: number | null; outputTokens: number | null; usageSource: "unknown" | "provider" | "cli"; errorCode: string | null;
}
export interface SettlementCursor { createdAtMs: number; callId: string }
const terminal = new Set(["succeeded", "failed", "unknown", "cancelled"]);
const status = (state: string): CompressionJob["status"] => state === "running" ? "running" : ["succeeded", "legacy_done"].includes(state) ? "done" : ["queued", "draft", "retry"].includes(state) ? "pending" : "failed";
const errorCode = (value: string) => /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : "COMPRESSION_FAILED";
// Bind fields absent from the local schema (runner/model/request hash/reservation) into the full call ID.
// Budget owns the complete descriptor; recovery verifies this commitment before trusting its receipt.
function callIdentity(c: Omit<BudgetCall, "callId">): string {
  return hash(["memory-call-v3", c.channelId, c.sideId, c.jobId, c.attemptId, c.ordinal, c.profileId,
    c.runner, c.model, c.configHash, c.requestHash, c.inputTokens, c.outputTokens, c.deadlineMs]);
}
function callReceipt(r: Row): MemoryCallReceipt {
  return { callId: String(r.call_id), attemptId: String(r.attempt_id), ordinal: Number(r.ordinal), profileId: String(r.profile_id),
    configHash: String(r.config_hash), state: String(r.state), deadlineMs: Number(r.request_deadline_ms), createdAtMs: Number(r.created_at_ms),
    completedAtMs: r.completed_at_ms === null ? null : Number(r.completed_at_ms), inputTokens: r.actual_input_tokens as number | null,
    outputTokens: r.actual_output_tokens as number | null, usageSource: r.usage_source as MemoryCallReceipt["usageSource"], errorCode: r.error_code as string | null };
}

/** Side-scoped durable protocol. No provider I/O, hot database, output BLOB or automatic schema upgrade. */
export class MemoryJobs {
  private readonly db: DatabaseSync;
  private readonly side: string;
  private readonly hooks: MemoryJobHooks;
  private readonly binding?: { sessionId: string; bindingGeneration: number };
  constructor(db: DatabaseSync, side: string, hooks: MemoryJobHooks, binding?: { sessionId: string; bindingGeneration: number }) {
    this.db = db; this.side = text(side, "side", 256); this.hooks = hooks;
    if (binding !== undefined) object(binding,["sessionId","bindingGeneration"],"worker binding");
    this.binding = binding && { sessionId: text(binding.sessionId, "session", 256), bindingGeneration: integer(binding.bindingGeneration, "binding generation", 1) };
    this.check();
  }
  private check(write = false): void { assertDatabaseVersion(this.db, { family: "cowork-memory", version: 3, readOnly: !write }); }
  private tx<T>(body: () => T): T { this.check(true); return transaction(this.db, () => { this.check(true); return body(); }); }
  private row(id: string): Row {
    const row = this.db.prepare("SELECT * FROM memory_jobs WHERE side_id=? AND job_id=? AND kind='compress'").get(this.side, text(id, "job id", 128));
    if (!row) throw new Error("Job not found or not visible"); return row;
  }
  private sentAttempts(id: string): number {
    return Number(this.db.prepare(`SELECT count(*) AS n FROM memory_attempts a WHERE a.side_id=? AND a.job_id=? AND EXISTS
      (SELECT 1 FROM memory_calls c WHERE c.side_id=a.side_id AND c.attempt_id=a.attempt_id AND c.state IN ('dispatching','succeeded','failed','unknown'))`).get(this.side, id)!.n);
  }
  private decode(r: Row): CompressionJob {
    const policy = JSON.parse(String(r.policy_json));
    const latest = this.db.prepare(`SELECT c.profile_id FROM memory_calls c JOIN memory_attempts a USING(side_id,attempt_id)
      WHERE a.side_id=? AND a.job_id=? ORDER BY a.fence DESC,c.ordinal DESC LIMIT 1`).get(this.side, String(r.job_id));
    return { id: String(r.job_id), sideId: this.side, state: String(r.state), status: status(String(r.state)), fence: Number(r.fence),
      sourceRange: policy.sourceRange ?? [], modelProfile: String(latest?.profile_id ?? policy.modelProfile ?? "unconfigured"),
      leaseOwner: r.lease_owner as string | null, leaseUntil: r.lease_until_ms === null ? null : iso(r.lease_until_ms),
      attempts: Number(r.legacy_attempts) + this.sentAttempts(String(r.job_id)), lastError: r.error_code as string | null,
      createdAt: iso(r.created_at_ms), updatedAt: iso(r.updated_at_ms) };
  }
  readCompressionJob(id: string): CompressionJob { this.check(); return this.decode(this.row(id)); }
  listCompressionJobs(options: MemoryPageOptions = {}): MemoryPage<CompressionJob> {
    this.check(); object(options,["limit","offset"],"job list options"); const { limit, offset } = pageOptions(options);
    const total = Number(this.db.prepare("SELECT count(*) AS n FROM memory_jobs WHERE side_id=? AND kind='compress'").get(this.side)!.n);
    const items = this.db.prepare("SELECT * FROM memory_jobs WHERE side_id=? AND kind='compress' ORDER BY created_at_ms DESC,job_id DESC LIMIT ? OFFSET ?")
      .all(this.side, limit, offset).map(r => this.decode(r));
    return { items, total, nextOffset: offset + items.length < total ? offset + items.length : null };
  }
  updateCompressionJob(id: string, _patch: CompressionJobPatch): CompressionJob {
    this.readCompressionJob(id); throw new Error("Immutable job protocol: use fenced claim/defer/fail/publication operations");
  }
  deleteCompressionJob(id: string): void { this.readCompressionJob(id); throw new Error("Immutable job audit: deletion is not supported"); }
  createCompressionJob(input: CompressionJobInput): CompressionJob {
    object(input,["sourceRange","modelProfile"],"compression job");
    const wanted = ranges(input.sourceRange); text(input.modelProfile, "profile", 2048);
    return this.tx(() => {
      const rows = this.eligible().filter(r => !wanted.length || wanted.some(range => canonical(range) === canonical(this.evidence(r).range ?? null)));
      if (!rows.length) throw new Error("Compression requires ingested evidence; source ranges alone are not a frozen manifest");
      return this.enqueue({ evidenceIds: rows.map(r => String(r.evidence_id)), modelProfile: input.modelProfile }, Date.now());
    });
  }
  private evidence(row: Row): MemoryEvidence {
    const value = JSON.parse(String(row.payload_json));
    if (value.referenceOnly || typeof value.key !== "string" || typeof value.content !== "string") throw new Error("Evidence is not batch eligible");
    const refs = sourceRefs(value.sourceRefs); if (!refs.length) throw new Error("Evidence requires sources");
    return { key: text(value.key, "evidence key", 4096), content: text(value.content, "evidence content", 32768), sourceRefs: refs,
      milestone: value.milestone === true, evidenceId: String(row.evidence_id), ...(value.range ? { range: ranges([value.range])[0] } : {}),
      ...(row.task_id == null ? {} : { taskId: Number(row.task_id) }) };
  }
  private eligible(limit = 100): Row[] {
    return this.db.prepare(`SELECT e.* FROM evidence_snapshots e JOIN memory_sources s USING(side_id,source_id)
      WHERE e.side_id=? AND s.kind NOT IN ('verification_report','assertion','legacy_import')
      AND json_type(e.payload_json,'$.content')='text' AND json_type(e.payload_json,'$.key')='text'
      AND coalesce(json_extract(e.payload_json,'$.referenceOnly'),0)=0
      AND NOT EXISTS(SELECT 1 FROM memory_job_inputs i WHERE i.side_id=e.side_id AND i.evidence_id=e.evidence_id)
      AND NOT EXISTS(SELECT 1 FROM memory_forbidden_sources f WHERE f.side_id=e.side_id AND f.source_id=e.source_id)
      ORDER BY e.observed_at_ms,e.evidence_id LIMIT ?`).all(this.side, limit);
  }
  enqueueCompression(input: FrozenCompressionInput, now = Date.now()): CompressionJob { return this.tx(() => this.enqueue(input, now)); }
  private enqueue(input: FrozenCompressionInput, now: number): CompressionJob {
    integer(now, "time");
    object(input,["evidenceIds","targets","modelProfile","idempotencyKey","maxAttempts","requireCurrent"],"frozen compression");
    if (input.targets !== undefined && !Array.isArray(input.targets)) throw new Error("Invalid targets");
    if (!Array.isArray(input.evidenceIds) || !input.evidenceIds.length || input.evidenceIds.length > 100 || new Set(input.evidenceIds).size !== input.evidenceIds.length) throw new Error("Invalid frozen input manifest");
    if (input.requireCurrent !== undefined && typeof input.requireCurrent !== "boolean") throw new Error("Invalid freshness requirement");
    if ((input.targets?.length ?? 0) > 64) throw new Error("Too many targets");
    const inputs = input.evidenceIds.map(id => {
      const e = this.db.prepare(`SELECT e.*,s.current_revision,s.kind FROM evidence_snapshots e JOIN memory_sources s USING(side_id,source_id) WHERE e.side_id=? AND e.evidence_id=?`).get(this.side, text(id, "evidence id", 128));
      if (!e || ['verification_report','assertion','legacy_import'].includes(String(e.kind))) throw new Error("Evidence not found or not batch eligible");
      const value = this.evidence(e);
      if (sourceBarrier(this.db, this.side, String(e.source_id)) !== null || value.sourceRefs.some(r => this.hooks.isSourceForgotten(r))) throw new Error("Source forgotten");
      if (input.requireCurrent && e.source_revision !== e.current_revision) throw new Error("Stale job evidence");
      return { id, hash: String(e.content_hash), current: input.requireCurrent ? 1 : 0, value };
    });
    if (Buffer.byteLength(JSON.stringify(inputs.map(i => i.value))) > 128 * 1024) throw new Error("Frozen manifest exceeds byte limit");
    const targets = (input.targets ?? []).map(t => {
      object(t,["recordId","version"],"target");
      const node = resolveRecord(this.db, this.side, t.recordId, undefined, t.version), graph = inspectGraph(this.db, this.side, node, { now });
      if (node.record.lifecycle !== 'active' || node.record.current_version !== node.version || graph.blockedAt !== null || graph.stale) throw new Error("Stale publication target");
      const seq = Number(this.db.prepare("SELECT coalesce(max(verification_seq),0) AS n FROM memory_verifications WHERE side_id=? AND record_id=? AND version=?").get(this.side,node.recordId,node.version)!.n);
      return { id: node.recordId, version: node.version, revision: Number(node.record.revision), seq, graph: graph.digest };
    }).sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    if (new Set(targets.map(t => t.id)).size !== targets.length) throw new Error("Duplicate target");
    const manifest = { inputs: inputs.map(i => [i.id,i.hash,i.current]), targets };
    const inputHash = hash(manifest), policy = { format: 3, promptVersion: 1, modelProfile: text(input.modelProfile, "profile", 2048),
      sourceRange: inputs.flatMap(i => i.value.range ? [i.value.range] : []), targetGraphs: targets.map(t => [t.id,t.graph]) };
    const policyJson = canonical(policy), policyHash = hash(policyJson), maxAttempts = integer(input.maxAttempts ?? 100, "max attempts", 1, 100);
    const key = text(input.idempotencyKey ?? hash([inputHash,policyHash]), "idempotency key", 256);
    const old = this.db.prepare("SELECT * FROM memory_jobs WHERE side_id=? AND idempotency_key=?").get(this.side, key);
    if (old) {
      if (old.input_hash !== inputHash || old.policy_hash !== policyHash || old.max_attempts !== maxAttempts) throw new Error("Job idempotency conflict");
      return this.decode(old);
    }
    const id = randomUUID();
    this.db.prepare(`INSERT INTO memory_jobs(side_id,job_id,kind,idempotency_key,state,input_hash,policy_json,policy_hash,next_attempt_at_ms,max_attempts,created_at_ms,updated_at_ms)
      VALUES(?,?,'compress',?,'draft',?,?,?,?,?,?,?)`).run(this.side,id,key,inputHash,policyJson,policyHash,now,maxAttempts,now,now);
    inputs.forEach((e,index) => this.db.prepare("INSERT INTO memory_job_inputs VALUES(?,?,?,?,?)").run(this.side,id,index,e.id,e.current));
    targets.forEach(t => this.db.prepare("INSERT INTO memory_job_targets VALUES(?,?,?,?,?,?)").run(this.side,id,t.id,t.version,t.revision,t.seq));
    this.db.prepare("UPDATE memory_jobs SET state='queued' WHERE side_id=? AND job_id=?").run(this.side,id);
    return this.readCompressionJob(id);
  }
  prepareCompression(profile: string, debounceMs: number, maxBytes: number, now = Date.now()): CompressionJob | null {
    text(profile, "profile", 2048); integer(debounceMs,"debounce"); integer(maxBytes,"max bytes",1); integer(now,"time");
    return this.tx(() => {
      const rows = this.eligible(); if (!rows.length || now - Number(rows[0].observed_at_ms) < debounceMs) return null;
      const selected: Row[] = []; let size = 2;
      for (const r of rows) {
        const e = this.evidence(r); if (e.sourceRefs.some(ref => this.hooks.isSourceForgotten(ref))) continue;
        const cost = Buffer.byteLength(JSON.stringify(e)) + 1; if (size + cost > maxBytes || selected.length >= 64) break;
        selected.push(r); size += cost;
      }
      if (!selected.length || (!selected.some(r => this.evidence(r).milestone) && rows.length < 8 && now - Number(rows[0].observed_at_ms) < 300000)) return null;
      return this.enqueue({ evidenceIds: selected.map(r => String(r.evidence_id)), modelProfile: profile }, now);
    });
  }
  private manifest(id: string, now: number): MemoryEvidence[] {
    const job = this.row(id), policy = JSON.parse(String(job.policy_json));
    const rows = this.db.prepare(`SELECT e.*,s.current_revision,i.require_current FROM memory_job_inputs i JOIN evidence_snapshots e USING(side_id,evidence_id)
      JOIN memory_sources s USING(side_id,source_id) WHERE i.side_id=? AND i.job_id=? ORDER BY i.input_index LIMIT 101`).all(this.side,id);
    if (!rows.length || rows.length > 100) throw new Error("Invalid frozen manifest");
    const evidence = rows.map(r => {
      const e = this.evidence(r);
      if (sourceBarrier(this.db,this.side,String(r.source_id)) !== null || e.sourceRefs.some(ref => this.hooks.isSourceForgotten(ref))) throw new Error("Source forgotten");
      if (r.require_current && r.source_revision !== r.current_revision) throw new Error("Stale job evidence");
      return e;
    });
    const targets = this.db.prepare("SELECT * FROM memory_job_targets WHERE side_id=? AND job_id=? ORDER BY record_id LIMIT 65").all(this.side,id).map(t => {
      const node = resolveRecord(this.db,this.side,String(t.record_id),undefined,Number(t.expected_version));
      const seq = Number(this.db.prepare("SELECT coalesce(max(verification_seq),0) AS n FROM memory_verifications WHERE side_id=? AND record_id=? AND version=?").get(this.side,node.recordId,node.version)!.n);
      const graph = inspectGraph(this.db,this.side,node,{ now });
      if (node.record.lifecycle !== 'active' || node.record.current_version !== t.expected_version || node.record.revision !== t.expected_revision || seq !== t.expected_verification_seq || graph.blockedAt !== null || graph.stale) throw new Error("Stale publication target");
      const frozen = policy.targetGraphs?.find((p: string[]) => p[0] === node.recordId)?.[1];
      if (frozen !== graph.digest) throw new Error("Stale target dependency graph");
      return { id: node.recordId, version: node.version, revision: Number(t.expected_revision), seq, graph: frozen };
    });
    if (targets.length > 64 || hash({ inputs: rows.map(r => [r.evidence_id,r.content_hash,r.require_current]), targets }) !== job.input_hash || hash(String(job.policy_json)) !== job.policy_hash) throw new Error("Frozen manifest hash mismatch");
    return evidence;
  }
  private current(claim: ClaimedCompression, owner: string, now: number): Row {
    integer(now,"time"); const j = this.row(claim.job.id);
    const a = this.db.prepare("SELECT * FROM memory_attempts WHERE side_id=? AND attempt_id=?").get(this.side,claim.attemptId);
    if (!this.binding || claim.job.sideId !== this.side || claim.owner !== owner || claim.sessionId !== this.binding.sessionId || claim.bindingGeneration !== this.binding.bindingGeneration ||
      !a || a.job_id !== j.job_id || a.owner !== owner || a.fence !== claim.fence || a.session_id !== claim.sessionId || a.binding_generation !== claim.bindingGeneration || a.state !== 'running' ||
      j.state !== 'running' || j.fence !== claim.fence || j.lease_owner !== owner || Number(j.lease_until_ms) <= now || Number(a.started_at_ms) > now) throw new Error("Stale compression fence, binding or lease");
    return j;
  }
  assertClaim(claim: ClaimedCompression, now = Date.now()): void { this.check(); this.current(claim,claim.owner,now); this.manifest(claim.job.id,now); }
  private recover(now: number, maxAttempts: number): number {
    const expired = this.db.prepare("SELECT * FROM memory_jobs WHERE side_id=? AND kind='compress' AND state='running' AND lease_until_ms<=? LIMIT 1").get(this.side,now);
    if (!expired) return 0;
    const id = String(expired.job_id), a = this.db.prepare("SELECT * FROM memory_attempts WHERE side_id=? AND job_id=? AND fence=? AND state='running'").get(this.side,id,Number(expired.fence));
    if (a) {
      // No evidence of non-dispatch across databases: preserve uncertainty, never refund here.
      this.db.prepare("UPDATE memory_calls SET state='unknown',completed_at_ms=?,error_code='LEASE_EXPIRED' WHERE side_id=? AND attempt_id=? AND state='dispatching'").run(now,this.side,String(a.attempt_id));
      const lost = this.db.prepare("SELECT 1 FROM memory_calls WHERE side_id=? AND attempt_id=? AND state='succeeded'").get(this.side,String(a.attempt_id));
      this.db.prepare("UPDATE memory_attempts SET state='expired',ended_at_ms=?,error_code=? WHERE side_id=? AND attempt_id=?")
        .run(now,lost ? 'RESULT_LOST_BEFORE_PUBLICATION' : 'LEASE_EXPIRED',this.side,String(a.attempt_id));
    }
    const exhausted = Number(expired.legacy_attempts) + this.sentAttempts(id) >= Math.min(maxAttempts,Number(expired.max_attempts));
    this.db.prepare("UPDATE memory_jobs SET state=?,lease_owner=NULL,lease_until_ms=NULL,error_code=?,next_attempt_at_ms=?,updated_at_ms=? WHERE side_id=? AND job_id=?")
      .run(exhausted ? 'failed' : 'retry',a && this.db.prepare("SELECT 1 FROM memory_calls WHERE side_id=? AND attempt_id=? AND state='succeeded'").get(this.side,String(a.attempt_id)) ? 'RESULT_LOST_BEFORE_PUBLICATION' : 'LEASE_EXPIRED',now,now,this.side,id);
    return 1;
  }
  recoverExpired(now = Date.now(), maxAttempts = 100): number { integer(now,"time"); integer(maxAttempts,"max attempts",1,100); return this.tx(() => this.recover(now,maxAttempts)); }
  claimCompression(owner: string, maxAttempts: number, leaseMs: number, now = Date.now(), _modelProfile?: string): ClaimedCompression | null {
    text(owner,"owner",128); integer(maxAttempts,"max attempts",1,100); integer(leaseMs,"lease",1000,86400000); integer(now,"time");
    if (!this.binding) throw new Error("Worker binding required for compression claims");
    return this.tx(() => {
      this.recover(now,maxAttempts);
      if (this.db.prepare("SELECT 1 FROM memory_jobs WHERE side_id=? AND state='running'").get(this.side)) return null;
      if (this.db.prepare("SELECT 1 FROM memory_attempts WHERE side_id=? AND owner=?").get(this.side,owner)) throw new Error("Attempt owner must be unique; do not reuse old fencing capabilities");
      const rows = this.db.prepare("SELECT * FROM memory_jobs WHERE side_id=? AND kind='compress' AND state IN ('queued','retry') AND next_attempt_at_ms<=? ORDER BY created_at_ms,job_id LIMIT 100").all(this.side,now);
      for (const j of rows) {
        const id = String(j.job_id);
        if (this.db.prepare(`SELECT 1 FROM memory_calls c JOIN memory_attempts a USING(side_id,attempt_id)
          WHERE a.side_id=? AND a.job_id=? AND c.state IN ('planned','reserved','dispatching') LIMIT 1`).get(this.side,id)) continue;
        if (Number(j.legacy_attempts) + this.sentAttempts(id) >= Math.min(maxAttempts,Number(j.max_attempts))) {
          this.db.prepare("UPDATE memory_jobs SET state='failed',error_code='ATTEMPTS_EXHAUSTED',updated_at_ms=? WHERE side_id=? AND job_id=?").run(now,this.side,id); continue;
        }
        let evidence: MemoryEvidence[];
        try { evidence = this.manifest(id,now); } catch {
          this.db.prepare("UPDATE memory_jobs SET state='cancelled',error_code='INPUT_OR_TARGET_INVALID',updated_at_ms=? WHERE side_id=? AND job_id=?").run(now,this.side,id); continue;
        }
        const fence = Number(j.fence)+1, attemptId = randomUUID();
        this.db.prepare("UPDATE memory_jobs SET state='running',fence=?,lease_owner=?,lease_until_ms=?,updated_at_ms=? WHERE side_id=? AND job_id=? AND fence=? AND state IN ('queued','retry')")
          .run(fence,owner,now+leaseMs,now,this.side,id,Number(j.fence));
        this.db.prepare("INSERT INTO memory_attempts(side_id,attempt_id,job_id,fence,session_id,binding_generation,owner,state,started_at_ms) VALUES(?,?,?,?,?,?,?,'running',?)")
          .run(this.side,attemptId,id,fence,this.binding!.sessionId,this.binding!.bindingGeneration,owner,now);
        return { job: this.readCompressionJob(id), evidence, revision: 0, attemptId, fence, owner, ...this.binding! };
      }
      return null;
    });
  }
  private finish(id: string, owner: string, reason: string, defer: boolean, now: number): boolean {
    return this.tx(() => {
      const j = this.row(id), a = this.db.prepare("SELECT * FROM memory_attempts WHERE side_id=? AND job_id=? AND owner=?").get(this.side,id,owner);
      if (!a || !this.binding) return false;
      const claim = { job: this.decode(j), attemptId: String(a.attempt_id), fence: Number(a.fence), owner, sessionId: String(a.session_id), bindingGeneration: Number(a.binding_generation) } as ClaimedCompression;
      try { this.current(claim,owner,now); } catch { return false; }
      if (this.db.prepare("SELECT 1 FROM memory_calls WHERE side_id=? AND attempt_id=? AND state IN ('planned','reserved','dispatching')").get(this.side,claim.attemptId)) throw new Error("Unsettled call: persist a terminal call outcome before releasing the attempt");
      const attempts = Number(j.legacy_attempts)+this.sentAttempts(id), exhausted = attempts >= Number(j.max_attempts);
      this.db.prepare("UPDATE memory_attempts SET state=?,ended_at_ms=?,error_code=? WHERE side_id=? AND attempt_id=?").run(defer ? 'cancelled' : 'failed',now,errorCode(reason),this.side,claim.attemptId);
      this.db.prepare("UPDATE memory_jobs SET state=?,lease_owner=NULL,lease_until_ms=NULL,error_code=?,next_attempt_at_ms=?,updated_at_ms=? WHERE side_id=? AND job_id=?")
        .run(exhausted ? 'failed' : 'retry',errorCode(reason),now+(defer ? 60000 : Math.min(3600000,30000*2**Math.min(Math.max(0,attempts-1),7))),now,this.side,id);
      return true;
    });
  }
  deferCompression(id: string, owner: string, reason: string, now = Date.now()): boolean { return this.finish(id,owner,reason,true,now); }
  failCompression(id: string, owner: string, reason: string, now = Date.now()): boolean { return this.finish(id,owner,reason,false,now); }
  planCall(claim: ClaimedCompression, plan: MemoryCallPlan, now = Date.now()): BudgetCall {
    return this.tx(() => {
      object(plan,["profileId","runner","model","configHash","requestHash","inputTokens","outputTokens","deadlineMs"],"call plan");
      const j = this.current(claim,claim.owner,now); this.manifest(claim.job.id,now);
      if (this.db.prepare("SELECT 1 FROM memory_calls WHERE side_id=? AND attempt_id=? AND state IN ('planned','reserved','dispatching')").get(this.side,claim.attemptId)) throw new Error("Previous call is not terminal");
      const ordinal = Number(this.db.prepare("SELECT coalesce(max(ordinal),0)+1 AS n FROM memory_calls WHERE side_id=? AND attempt_id=?").get(this.side,claim.attemptId)!.n);
      if (ordinal > 65) throw new Error("Call ordinal limit exceeded");
      const deadlineMs = integer(plan.deadlineMs,"deadline",now+1,Math.min(now+86400000,Number(j.lease_until_ms)));
      if (!['http','pi-cli'].includes(plan.runner)) throw new Error("Invalid runner");
      const descriptor = { channelId: String(this.db.prepare("SELECT channel_id FROM db_meta WHERE singleton=1").get()!.channel_id), sideId: this.side,
        jobId: claim.job.id, attemptId: claim.attemptId, ordinal, profileId: text(plan.profileId,"profile",128), runner: plan.runner,
        model: text(plan.model,"model",512), configHash: sha(plan.configHash), requestHash: sha(plan.requestHash),
        inputTokens: integer(plan.inputTokens,"input tokens"), outputTokens: integer(plan.outputTokens,"output tokens",1), deadlineMs };
      const call = { callId: callIdentity(descriptor), ...descriptor };
      this.db.prepare("INSERT INTO memory_calls(side_id,call_id,attempt_id,ordinal,profile_id,config_hash,state,request_deadline_ms,created_at_ms) VALUES(?,?,?,?,?,?,'planned',?,?)")
        .run(this.side,call.callId,claim.attemptId,ordinal,call.profileId,call.configHash,deadlineMs,now);
      return call;
    });
  }
  readCall(id: string): MemoryCallReceipt {
    this.check(); const r = this.db.prepare("SELECT * FROM memory_calls WHERE side_id=? AND call_id=?").get(this.side,text(id,"call id",128));
    if (!r) throw new Error("Call not found or not visible"); return callReceipt(r);
  }
  private budgetMatches(c: MemoryCallReceipt, b: BudgetReceipt): void {
    const a = this.db.prepare("SELECT * FROM memory_attempts WHERE side_id=? AND attempt_id=?").get(this.side,c.attemptId)!;
    const channel = this.db.prepare("SELECT channel_id FROM db_meta WHERE singleton=1").get()!.channel_id;
    if (callIdentity(b) !== c.callId || b.callId !== c.callId || b.channelId !== channel || b.sideId !== this.side || b.jobId !== a.job_id || b.attemptId !== c.attemptId || b.ordinal !== c.ordinal || b.profileId !== c.profileId || b.configHash !== c.configHash || b.deadlineMs !== c.deadlineMs || b.owner !== a.owner) throw new Error("Budget receipt identity mismatch");
  }
  confirmReservation(claim: ClaimedCompression, receipt: BudgetReceipt, now = Date.now()): void {
    this.tx(() => {
      this.current(claim,claim.owner,now); const c = this.readCall(receipt.callId); this.budgetMatches(c,receipt);
      if (c.attemptId !== claim.attemptId || c.state !== 'planned' || receipt.state !== 'reserved' || receipt.deadlineMs <= now) throw new Error("Reservation confirmation rejected");
      this.db.prepare("UPDATE memory_calls SET state='reserved' WHERE side_id=? AND call_id=?").run(this.side,c.callId);
    });
  }
  markDispatching(claim: ClaimedCompression, receipt: BudgetReceipt, now = Date.now()): void {
    this.tx(() => {
      this.current(claim,claim.owner,now); this.manifest(claim.job.id,now);
      const c = this.readCall(receipt.callId); this.budgetMatches(c,receipt);
      if (c.attemptId !== claim.attemptId || c.state !== 'reserved' || receipt.state !== 'dispatching' || receipt.deadlineMs <= now) throw new Error("Dispatch rejected; never resend a call ID");
      this.db.prepare("UPDATE memory_calls SET state='dispatching' WHERE side_id=? AND call_id=?").run(this.side,c.callId);
    });
  }
  /** May accept late usage after lease loss, but confers no publication/dispatch authority. */
  completeCall(id: string, outcome: BudgetSettlement, now = Date.now(), lateReceipt?: BudgetReceipt): MemoryCallReceipt {
    return this.tx(() => {
      object(outcome,["state","inputTokens","outputTokens","usageSource","errorCode"],"call outcome");
      const c = this.readCall(id); integer(now,"time",c.createdAtMs);
      const state = outcome.state, input = outcome.inputTokens ?? null, output = outcome.outputTokens ?? null, usage = outcome.usageSource ?? 'unknown', error = outcome.errorCode ?? null;
      if (!terminal.has(state) || !['unknown','provider','cli'].includes(usage) || (usage === 'unknown') !== (input === null && output === null) || (state === 'cancelled' && usage !== 'unknown')) throw new Error("Invalid call outcome");
      if (input !== null) integer(input,"input usage"); if (output !== null) integer(output,"output usage");
      if (error !== null && errorCode(error) !== error) throw new Error("Invalid error code");
      if (c.state === state) {
        if (c.inputTokens !== input || c.outputTokens !== output || c.usageSource !== usage || c.errorCode !== error) throw new Error("Call settlement conflict"); return c;
      }
      if (c.state === 'unknown' && ['succeeded','failed'].includes(state)) {
        if (!lateReceipt || lateReceipt.dispatchAtMs === null) throw new Error("Late result requires a persisted dispatch receipt");
        this.budgetMatches(c,lateReceipt);
      }
      if ((c.inputTokens !== null && (input === null || input < c.inputTokens)) || (c.outputTokens !== null && (output === null || output < c.outputTokens)) || (c.usageSource !== 'unknown' && usage !== c.usageSource)) throw new Error("Usage regression");
      this.db.prepare("UPDATE memory_calls SET state=?,actual_input_tokens=?,actual_output_tokens=?,usage_source=?,error_code=?,completed_at_ms=? WHERE side_id=? AND call_id=?")
        .run(state,input,output,usage,error,now,this.side,id);
      return this.readCall(id);
    });
  }
  settleCall(budget: MemoryBudget, id: string, now = Date.now()): void {
    this.check(true); const c = this.readCall(id); if (!terminal.has(c.state)) throw new Error("Local usage must be persisted before budget settlement");
    const receipt = budget.read(id); if (!receipt) { if (c.state === 'cancelled') return; throw new Error("Budget receipt missing"); }
    this.budgetMatches(c,receipt);
    // A lost acknowledgement after expiration can turn a proven non-dispatch cancellation into unknown.
    if ((c.state === 'cancelled' || c.state === 'unknown' && c.usageSource === 'unknown') && receipt.state === 'unknown') return;
    if (c.state === 'cancelled' && (receipt.state === 'dispatching' || receipt.state === 'reserved' && now >= receipt.deadlineMs)) {
      budget.settle(id,{ state:'unknown',errorCode:'CANCELLED_AFTER_DEADLINE' },now); return;
    }
    budget.settle(id,{ state: c.state as BudgetSettlement['state'], inputTokens: c.inputTokens, outputTokens: c.outputTokens, usageSource: c.usageSource, errorCode: c.errorCode },now);
  }
  /** Bounded keyset sweep; caller carries next between idle ticks. Never sends or reconstructs output. */
  recoverSettlements(budget: MemoryBudget, options: { limit?: number; after?: SettlementCursor; now?: number } = {}) {
    this.check(true); object(options,["limit","after","now"],"recovery options"); const limit = integer(options.limit ?? 50,"limit",1,100), now = integer(options.now ?? Date.now(),"time"), after = options.after;
    if (after) { object(after,["createdAtMs","callId"],"recovery cursor"); integer(after.createdAtMs,"cursor time"); text(after.callId,"cursor id",128); }
    const rows = this.db.prepare(`SELECT c.* FROM memory_calls c WHERE c.side_id=? ${after ? 'AND (c.created_at_ms,c.call_id)>(?,?)' : ''} ORDER BY c.created_at_ms,c.call_id LIMIT ?`)
      .all(...(after ? [this.side,after.createdAtMs,after.callId,limit+1] : [this.side,limit+1]));
    let settled = 0, gaps = 0;
    for (const r of rows.slice(0,limit)) {
      try {
        let c = callReceipt(r); const b = budget.read(c.callId);
        if (b) this.budgetMatches(c,b);
        const a = this.db.prepare(`SELECT a.state,j.fence,j.lease_until_ms FROM memory_attempts a JOIN memory_jobs j USING(side_id,job_id) WHERE a.side_id=? AND a.attempt_id=?`).get(this.side,c.attemptId)!;
        const live = a.state === 'running' && Number(a.lease_until_ms) > now && c.deadlineMs > now;
        if (!terminal.has(c.state) && live) continue;
        if (!terminal.has(c.state)) {
          // Only reserved (never dispatch-CAS) can be cancelled and refunded.
          const cancelled = (!b || (b.state === 'reserved' && c.deadlineMs > now)) && c.state !== 'dispatching';
          c = this.completeCall(c.callId,{ state: cancelled ? 'cancelled' : 'unknown', errorCode: 'RECOVERY_ABANDONED' },now);
        }
        if (!b) { if (c.state !== 'cancelled') gaps++; continue; }
        if (c.state === 'unknown' && ['succeeded','failed'].includes(b.state)) {
          c = this.completeCall(c.callId,{ state: b.state as 'succeeded' | 'failed', inputTokens: b.actualInputTokens, outputTokens: b.actualOutputTokens, usageSource: b.usageSource, errorCode: b.errorCode },now,b);
        }
        this.settleCall(budget,c.callId,now); settled++;
      } catch { gaps++; }
    }
    const last = rows[Math.min(rows.length,limit)-1];
    return { scanned: Math.min(rows.length,limit), settled, gaps, next: rows.length > limit ? { createdAtMs: Number(last.created_at_ms), callId: String(last.call_id) } : null };
  }
  publishCompression(claim: ClaimedCompression, owner: string, input: EpisodeInput, notes: NoteInput[], now = Date.now(), callId?: string): MemoryEpisode {
    if (!Array.isArray(notes) || notes.length > 8) throw new Error("Invalid compression notes");
    episodeInput(input); notes.forEach(noteInput);
    if (notes.some(n => !['decision','procedure','pitfall','checkpoint'].includes(n.kind) || n.verifiedBy != null)) throw new Error("Compression may only publish candidate knowledge");
    const encoded = canonical({ episode: input, notes }); if (Buffer.byteLength(encoded) > 128*1024) throw new Error("Compression output too large");
    const outputHash = hash(encoded);
    return this.tx(() => {
      const previous = this.db.prepare("SELECT * FROM memory_publications WHERE side_id=? AND job_id=?").get(this.side,claim.job.id);
      if (previous) {
        if (previous.output_hash !== outputHash || previous.attempt_id !== claim.attemptId || previous.fence !== claim.fence || owner !== claim.owner || this.row(claim.job.id).state !== 'succeeded' || (callId && callId !== previous.call_id)) throw new Error("Publication idempotency conflict");
        const record = this.db.prepare("SELECT record_id,version FROM memory_versions WHERE side_id=? AND origin_job_id=? AND output_index=0").get(this.side,claim.job.id)!;
        return this.hooks.readEpisode(`${record.record_id}@${record.version}`);
      }
      this.current(claim,owner,now); const evidence = this.manifest(claim.job.id,now);
      const allowed = new Set(evidence.flatMap(e => [...e.sourceRefs.map(sourceFingerprint),sourceFingerprint({ kind:'evidence',id:e.evidenceId! })]));
      const permitted = (ref: MemorySourceRef): boolean => {
        if (allowed.has(sourceFingerprint(ref))) return true;
        if (!['record','episode','note'].includes(ref.kind)) return false;
        try {
          const node = ref.kind === 'record' ? resolveRecord(this.db,this.side,ref.id,undefined,ref.version)
            : ref.kind === 'episode' || ref.kind === 'note' ? resolveRecord(this.db,this.side,ref.id,ref.kind === 'episode' ? 'episode' : 'knowledge') : null;
          return !!node && !!this.db.prepare("SELECT 1 FROM memory_job_targets WHERE side_id=? AND job_id=? AND record_id=? AND expected_version=?").get(this.side,claim.job.id,node.recordId,node.version);
        } catch { return false; }
      };
      for (const r of [input,...notes]) {
        const refs = sourceRefs(r.sourceRefs);
        if (!refs.length || refs.some(ref => !permitted(ref))) throw new Error("Compression source outside claimed evidence");
      }
      const c = callId ? this.readCall(callId) : (() => {
        const row = this.db.prepare("SELECT * FROM memory_calls WHERE side_id=? AND attempt_id=? AND state='succeeded' ORDER BY ordinal DESC LIMIT 1").get(this.side,claim.attemptId);
        if (!row) throw new Error("Publication requires a persisted successful call"); return callReceipt(row);
      })();
      if (c.attemptId !== claim.attemptId || c.state !== 'succeeded') throw new Error("Publication requires a persisted successful call");
      this.db.prepare("INSERT INTO memory_publications VALUES(?,?,?,?,?,?,?,?,?)").run(this.side,claim.job.id,claim.fence,claim.attemptId,c.callId,outputHash,1+notes.length,0,now);
      const context = { jobId: claim.job.id, modelProfile: c.profileId };
      const episode = this.hooks.insertEpisode(input,{ ...context,outputIndex:0 });
      notes.forEach((note,index) => this.hooks.insertNote(note,{ ...context,outputIndex:index+1 }));
      this.db.prepare("UPDATE memory_jobs SET state='succeeded',lease_owner=NULL,lease_until_ms=NULL,error_code=NULL,updated_at_ms=? WHERE side_id=? AND job_id=?").run(now,this.side,claim.job.id);
      this.db.prepare("UPDATE memory_attempts SET state='succeeded',ended_at_ms=? WHERE side_id=? AND attempt_id=?").run(now,this.side,claim.attemptId);
      return this.hooks.readEpisode(episode.id);
    });
  }
  pipelineStatus() {
    this.check(); const counts = { pending:0,running:0,done:0,failed:0 };
    for (const r of this.db.prepare("SELECT state,count(*) AS n FROM memory_jobs WHERE side_id=? GROUP BY state").all(this.side)) counts[status(String(r.state))] += Number(r.n);
    const jobs = this.db.prepare("SELECT * FROM memory_jobs WHERE side_id=? AND state NOT IN ('succeeded','legacy_done') ORDER BY created_at_ms,job_id LIMIT 30").all(this.side)
      .map(r => ({ ...this.decode(r), next_attempt_at: Number(r.next_attempt_at_ms), last_error: r.error_code }));
    const sources = this.db.prepare("SELECT * FROM source_streams WHERE side_id=? ORDER BY stream_key LIMIT 100").all(this.side)
      .map(r => ({ key:String(r.stream_key),offset:Number(r.position),identity:String(r.source_identity),gap:r.gap_code as string|null,updatedAt:iso(r.updated_at_ms) }));
    const unbatched = Number(this.db.prepare(`SELECT count(*) AS n FROM evidence_snapshots e JOIN memory_sources s USING(side_id,source_id)
      WHERE e.side_id=? AND s.kind NOT IN ('verification_report','assertion','legacy_import') AND json_type(e.payload_json,'$.content')='text'
      AND coalesce(json_extract(e.payload_json,'$.referenceOnly'),0)=0 AND NOT EXISTS(SELECT 1 FROM memory_job_inputs i WHERE i.side_id=e.side_id AND i.evidence_id=e.evidence_id)
      AND NOT EXISTS(SELECT 1 FROM memory_forbidden_sources f WHERE f.side_id=e.side_id AND f.source_id=e.source_id)`).get(this.side)!.n);
    return { counts,jobs,sources,unbatched };
  }
}
