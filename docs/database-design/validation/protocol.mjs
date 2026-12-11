// DESIGN VALIDATION ONLY. Not a production storage API or migration runner.
// No business-module imports, no host APIs, no model/network calls, no real-state paths.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const canonical = value => JSON.stringify(sort(value));
function sort(value) {
  if (Array.isArray(value)) return value.map(sort);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, sort(value[k])]));
  return value;
}
export const hash = value => createHash('sha256').update(typeof value === 'string' ? value : canonical(value)).digest('hex');
export function insert(db, table, row) {
  assert(/^[a-z_]+$/.test(table)); const names = Object.keys(row); assert(names.every(n => /^[a-z_]+$/.test(n)));
  return db.prepare(`INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...Object.values(row));
}
function initialize(db, kind) {
  const ddl = readFileSync(join(root, 'schema', `${kind}.sql`), 'utf8'); db.exec(ddl);
  insert(db, 'db_meta', { singleton: 1, family: kind === 'memory' ? 'cowork-memory' : 'cowork-memory-budget',
    store_id: `fixture-${randomUUID()}`, ...(kind === 'memory' ? { channel_id: 'fixture-channel' } : {}),
    schema_version: kind === 'memory' ? 3 : 1, min_reader: kind === 'memory' ? 3 : 1,
    min_writer: kind === 'memory' ? 3 : 1, mode: 'ready', created_at_ms: 0 });
  insert(db, 'schema_migrations', { version: kind === 'memory' ? 3 : 1, predecessor: 0,
    migration_key: 'reference-empty-initialization', checksum: hash(ddl), applied_at_ms: 0 });
}
export function fixture(kind = 'memory') {
  const db = new DatabaseSync(':memory:'); initialize(db, kind); return db;
}
export function pair(kind = 'memory') {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'cowork-db-design-validation-'));
  const path = join(dir, 'fixture.sqlite'); const a = new DatabaseSync(path);
  a.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=10; PRAGMA synchronous=FULL'); initialize(a, kind);
  const b = new DatabaseSync(path); b.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10; PRAGMA synchronous=FULL');
  return { a, b, path, close() { a.close(); b.close(); rmSync(dir, { recursive: true, force: true }); } };
}
export function tx(db, body) {
  // Guard against accidentally pointing this design helper at an existing state store.
  assert.match(db.prepare('SELECT store_id FROM db_meta WHERE singleton=1').get().store_id, /^fixture-/);
  db.exec('BEGIN IMMEDIATE');
  try { const result = body(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
export function check(db) {
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
}
export function requireCompatible(db, family, version) {
  const meta = db.prepare('SELECT * FROM db_meta WHERE singleton=1').get();
  if (!meta || meta.family !== family || meta.mode !== 'ready' || meta.schema_version !== version || meta.min_reader > version || meta.min_writer > version)
    throw new Error('incompatible store; do not migrate from a normal query');
}

export function createStream(db, side, key, options = {}) {
  const id = options.id || randomUUID();
  insert(db, 'source_streams', { side_id: side, stream_id: id, stream_key: key, generation: options.generation || 1,
    source_kind: options.kind || 'host_log', cursor_kind: options.cursorKind || 'byte', session_id: options.session || 'fixture-session',
    host_kind: 'pi', source_identity: options.identity || 'file-incarnation-1', locator_json: '{}', position: 0, revision: 0,
    state: 'ready', gap_code: null, updated_at_ms: 1000 }); return id;
}
// Caller owns the surrounding transaction. Snapshot revisions are not mutable contents.
export function evidence(db, side, key, text, options = {}) {
  const kind = options.kind || 'message', id = options.sourceId || `src-${hash([side, kind, key]).slice(0, 24)}`;
  let source = db.prepare('SELECT * FROM memory_sources WHERE side_id=? AND source_id=?').get(side, id);
  const payload = canonical({ text, ...(options.metadata || {}) });
  const contentHash = hash(payload);
  if (!source) {
    insert(db, 'memory_sources', { side_id: side, source_id: id, kind, canonical_key: key,
      fingerprint_version: options.fingerprintVersion || 2, fingerprint: options.fingerprint || hash(['memory-source-v2', kind, key]),
      source_ref_json: canonical(options.sourceRef || { kind, key }), current_revision: null, revision: 0, created_at_ms: options.now || 1000 });
    source = db.prepare('SELECT * FROM memory_sources WHERE side_id=? AND source_id=?').get(side, id);
  }
  for (const alias of options.barrierAliases || []) db.prepare('INSERT OR IGNORE INTO source_barrier_aliases VALUES(?,?,?,?,?)')
    .run(side, id, alias.version, alias.fingerprint, alias.reason || 'legacy_coverage');
  const old = db.prepare('SELECT * FROM evidence_snapshots WHERE side_id=? AND source_id=? AND source_revision=?')
    .get(side, id, source.current_revision);
  if (old?.content_hash === contentHash && old.redaction_version === (options.redactionVersion || 1) && old.task_id === (options.taskId ?? null)) return old.evidence_id;
  const revision = (source.current_revision || 0) + 1, evidenceId = options.evidenceId || `ev-${hash([side, id, revision]).slice(0, 24)}`;
  insert(db, 'evidence_snapshots', { side_id: side, evidence_id: evidenceId, source_id: id, source_revision: revision,
    task_id: options.taskId ?? null, stream_id: options.streamId || null, start_position: options.streamId ? options.start : null, end_position: options.streamId ? options.end : null,
    payload_version: 1, redaction_version: options.redactionVersion || 1, payload_json: payload, content_hash: contentHash,
    observed_at_ms: options.now || 1000 });
  assert.equal(db.prepare('UPDATE memory_sources SET current_revision=?,revision=revision+1 WHERE side_id=? AND source_id=? AND revision=?')
    .run(revision, side, id, source.revision).changes, 1);
  return evidenceId;
}
export function ingest(db, side, streamId, expected, end, messages, failAfterEvidence = false) {
  return tx(db, () => {
    const stream = db.prepare('SELECT * FROM source_streams WHERE side_id=? AND stream_id=?').get(side, streamId);
    if (!stream || stream.state !== 'ready') throw new Error('stream unavailable');
    if (end <= stream.position) return { duplicate: true, position: stream.position };
    if (stream.position !== expected.position || stream.revision !== expected.revision || stream.source_identity !== expected.identity || end < expected.position)
      throw new Error('cursor CAS conflict');
    for (const m of messages) evidence(db, side, m.key, m.text, { streamId, start: expected.position, end });
    if (failAfterEvidence) throw new Error('injected ingestion failure');
    assert.equal(db.prepare('UPDATE source_streams SET position=?,revision=revision+1,updated_at_ms=? WHERE side_id=? AND stream_id=? AND position=? AND revision=?')
      .run(end, 2000, side, streamId, expected.position, expected.revision).changes, 1);
    return { duplicate: false, position: end };
  });
}

export function version(db, side, recordId, text, edges, options = {}) {
  let record = db.prepare('SELECT * FROM memory_records WHERE side_id=? AND record_id=?').get(side, recordId);
  if (!record) {
    insert(db, 'memory_records', { side_id: side, record_id: recordId, record_type: options.type || 'knowledge',
      knowledge_kind: options.type === 'episode' ? null : (options.kind || 'fact'), topic_key: options.topic || null,
      lifecycle: 'draft', current_version: null, revision: 0, superseded_by: null, forgotten_at_ms: null, created_at_ms: options.createdAt || 1000 });
    record = db.prepare('SELECT * FROM memory_records WHERE side_id=? AND record_id=?').get(side, recordId);
  }
  if (options.expectedVersion !== undefined && record.current_version !== options.expectedVersion) throw new Error('version CAS conflict');
  if (options.expectedRevision !== undefined && record.revision !== options.expectedRevision) throw new Error('record CAS conflict');
  const next = (record.current_version || 0) + 1, conditions = options.conditions || {};
  const scopeHash = hash({ kind: options.scopeKind || 'side', key: options.scopeKey || 'this-side', conditions });
  insert(db, 'memory_versions', { side_id: side, record_id: recordId, version: next, content: text, payload_version: 1,
    details_json: canonical(options.details || {}), scope_kind: options.scopeKind || 'side', scope_key: options.scopeKey || 'this-side',
    conditions_json: canonical(conditions), scope_hash: scopeHash, content_hash: hash({ text, details: options.details || {}, scopeHash }),
    valid_from_ms: options.validFrom ?? 0, valid_until_ms: options.validUntil ?? null, origin: options.origin || 'manual',
    authored_by: options.author || 'fixture-author', model_profile: options.origin === 'model' ? 'fixture-model' : null,
    origin_job_id: options.jobId || null, output_index: options.outputIndex ?? null, created_at_ms: options.now || 1000 });
  for (const [index, edge] of edges.entries()) insert(db, 'memory_provenance', { side_id: side, record_id: recordId, version: next,
    edge_id: `edge-${index}`, evidence_id: edge.evidenceId || null, parent_record_id: edge.parent || null, parent_version: edge.parentVersion ?? null,
    edge_kind: edge.kind || 'supports', require_current: edge.current === false ? 0 : 1 });
  assert.equal(db.prepare("UPDATE memory_records SET lifecycle='active',current_version=?,revision=revision+1 WHERE side_id=? AND record_id=? AND revision=?")
    .run(next, side, recordId, record.revision).changes, 1);
  return { id: recordId, version: next, scopeHash };
}
export function dependencyDigest(db, side, recordId, versionNumber, options = {}) {
  const visited = new Set(), pins = [], requireFresh = options.requireFresh !== false;
  function visit(id, number, currentPath = true) {
    const key = `${id}:${number}:${Number(currentPath)}`; if (visited.has(key)) return; visited.add(key);
    if (visited.size > 1000) throw new Error('dependency traversal bound; no verified claim');
    if (db.prepare('SELECT 1 FROM memory_blocked_versions WHERE side_id=? AND record_id=? AND version=?').get(side, id, number)) {
      if (requireFresh) throw new Error('forgotten dependency');
      pins.push(['blocked', id, number]);
    }
    for (const p of db.prepare('SELECT * FROM memory_effective_provenance WHERE side_id=? AND record_id=? AND version=? ORDER BY edge_id').all(side, id, number)) {
      const current = currentPath && !!p.require_current;
      if (p.evidence_id) {
        const e = db.prepare('SELECT e.*,s.current_revision FROM evidence_snapshots e JOIN memory_sources s USING(side_id,source_id) WHERE e.side_id=? AND e.evidence_id=?').get(side, p.evidence_id);
        if (requireFresh && current && e.current_revision !== e.source_revision) throw new Error('stale evidence');
        pins.push(['e', id, number, e.evidence_id, e.content_hash, current ? e.current_revision : e.source_revision]);
      } else {
        const parent = db.prepare('SELECT * FROM memory_records WHERE side_id=? AND record_id=?').get(side, p.parent_record_id);
        if (requireFresh && current && (parent.lifecycle !== 'active' || parent.current_version !== p.parent_version)) throw new Error('stale parent version');
        const seq = db.prepare('SELECT coalesce(max(verification_seq),0) AS n FROM memory_verifications WHERE side_id=? AND record_id=? AND version=?').get(side, p.parent_record_id, p.parent_version).n;
        pins.push(['p', id, number, p.parent_record_id, p.parent_version, current ? seq : null]);
        visit(p.parent_record_id, p.parent_version, current);
      }
    }
  }
  visit(recordId, versionNumber);
  pins.sort((a,b)=>canonical(a)<canonical(b)?-1:canonical(a)>canonical(b)?1:0);
  const digest = hash(pins); return options.withPins ? { digest, pins } : digest;
}
export function verification(db, side, recordId, number, proof, options = {}) {
  const current = db.prepare('SELECT * FROM memory_versions WHERE side_id=? AND record_id=? AND version=?').get(side, recordId, number);
  const latest = db.prepare('SELECT coalesce(max(verification_seq),0) AS n FROM memory_verifications WHERE side_id=? AND record_id=? AND version=?').get(side, recordId, number).n;
  if (options.expectedSeq !== undefined && options.expectedSeq !== latest) throw new Error('verification CAS conflict');
  const basis = dependencyDigest(db, side, recordId, number, { requireFresh: (options.result || 'verified') === 'verified', withPins: true });
  return insert(db, 'memory_verifications', { side_id: side, verification_id: options.id || randomUUID(), record_id: recordId, version: number,
    scope_hash: options.scopeHash || current.scope_hash, result: options.result || 'verified', method: options.method || 'tool_check',
    verifier: 'fixture-checker', evidence_id: proof,
    basis_json: canonical({ dependencyDigest: basis.digest, dependencyPins: basis.pins, environment: options.environment || {} }),
    checked_at_ms: options.now || 2000, valid_until_ms: options.validUntil ?? null,
    origin_job_id: options.jobId || null, output_index: options.outputIndex ?? null }).lastInsertRowid;
}
export function effective(db, side, recordId, now = 3000, environment = {}) {
  const row = db.prepare('SELECT * FROM memory_current_versions WHERE side_id=? AND record_id=?').get(side, recordId);
  if (!row) return 'hidden';
  if (now < row.valid_from_ms || (row.valid_until_ms !== null && now >= row.valid_until_ms)) return 'stale';
  if (Object.entries(JSON.parse(row.conditions_json)).some(([k, v]) => environment[k] !== v)) return 'stale';
  if (row.declared_verification !== 'verified') return row.declared_verification;
  if (row.verification_valid_until_ms !== null && now >= row.verification_valid_until_ms) return 'stale';
  const proof = db.prepare(`SELECT e.source_revision,s.current_revision,t.source_id AS blocked_source FROM evidence_snapshots e JOIN memory_sources s USING(side_id,source_id)
    LEFT JOIN memory_forbidden_sources t ON t.side_id=s.side_id AND t.source_id=s.source_id
    WHERE e.side_id=? AND e.evidence_id=?`).get(side, row.verification_evidence_id);
  if (!proof || proof.blocked_source !== null || proof.current_revision !== proof.source_revision) return 'stale';
  const v = db.prepare('SELECT basis_json,origin_job_id FROM memory_verifications WHERE verification_seq=?').get(row.verification_seq);
  if (v.origin_job_id) {
    if (db.prepare('SELECT state FROM memory_jobs WHERE side_id=? AND job_id=?').get(side,v.origin_job_id)?.state !== 'succeeded') return 'stale';
    const changed = db.prepare(`SELECT 1 FROM memory_job_inputs i JOIN evidence_snapshots e USING(side_id,evidence_id) JOIN memory_sources s USING(side_id,source_id)
      LEFT JOIN memory_forbidden_sources f ON f.side_id=s.side_id AND f.source_id=s.source_id
      WHERE i.side_id=? AND i.job_id=? AND (f.source_id IS NOT NULL OR (i.require_current=1 AND s.current_revision IS NOT e.source_revision)) LIMIT 1`).get(side,v.origin_job_id);
    const staleTarget = db.prepare(`SELECT 1 FROM memory_job_targets t JOIN memory_records r USING(side_id,record_id)
      WHERE t.side_id=? AND t.job_id=? AND (r.lifecycle<>'active' OR r.current_version<>t.expected_version OR EXISTS(
        SELECT 1 FROM memory_blocked_versions b WHERE b.side_id=t.side_id AND b.record_id=t.record_id AND b.version=t.expected_version)) LIMIT 1`).get(side,v.origin_job_id);
    if (changed || staleTarget) return 'stale';
  }
  try { if (JSON.parse(v.basis_json).dependencyDigest !== dependencyDigest(db, side, recordId, row.version)) return 'stale'; }
  catch { return 'stale'; }
  return 'verified';
}
export function forget(db, side, recordId, now = 4000) {
  return tx(db, () => {
    const rootRecord = db.prepare('SELECT * FROM memory_records WHERE side_id=? AND record_id=?').get(side, recordId);
    if (!rootRecord) throw new Error('record not visible'); if (rootRecord.lifecycle === 'forgotten') return;
    const queue = [{ id: recordId, version: null }], visited = new Set();
    while (queue.length) {
      const item = queue.pop(), identity = `${item.id}:${item.version ?? '*'}`;
      if (visited.has(identity)) continue; visited.add(identity);
      if (visited.size > 1000) throw new Error('forget closure bound; entire transaction retained');
      const fp = hash(['record-source-v2', item.id, item.version]);
      db.prepare(`INSERT OR IGNORE INTO memory_tombstones VALUES(?,2,?,?,?,?,?,?)`).run(side, fp, canonical({ kind: 'record', id: item.id, version: item.version }), item.id, item.version, now, 'explicit_forget_closure');
      const edges = db.prepare('SELECT * FROM memory_effective_provenance WHERE side_id=? AND record_id=? AND (? IS NULL OR version=?)').all(side, item.id, item.version, item.version);
      for (const p of edges) {
        if (p.evidence_id) {
          const s = db.prepare('SELECT s.* FROM memory_sources s JOIN evidence_snapshots e USING(side_id,source_id) WHERE e.side_id=? AND e.evidence_id=?').get(side, p.evidence_id);
          db.prepare('INSERT OR IGNORE INTO memory_tombstones VALUES(?,?,?,?,NULL,NULL,?,?)')
            .run(side, s.fingerprint_version, s.fingerprint, s.source_ref_json, now, 'explicit_forget_closure');
        } else queue.push({ id: p.parent_record_id, version: p.parent_version });
      }
    }
    db.prepare("UPDATE memory_records SET lifecycle='forgotten',forgotten_at_ms=?,revision=revision+1 WHERE side_id=? AND record_id=?").run(now, side, recordId);
  });
}

export function makeJob(db, side, id, inputs, options = {}) {
  const policy = { promptVersion: 1, redactionVersion: 1 };
  insert(db, 'memory_jobs', { side_id: side, job_id: id, kind: options.kind || 'compress', idempotency_key: options.key || id,
    retry_of_job_id: options.retryOf || null, state: 'draft', input_hash: hash({ inputs, targets: options.targets || [] }),
    policy_json: canonical(policy), policy_hash: hash(policy), next_attempt_at_ms: options.due || 1000, max_attempts: options.maxAttempts || 3,
    legacy_attempts: options.legacyAttempts || 0, legacy_state: options.legacyState || null, fence: 0, lease_owner: null, lease_until_ms: null,
    error_code: null, created_at_ms: options.createdAt || 1000, updated_at_ms: options.createdAt || 1000 });
  inputs.forEach((item, i) => insert(db, 'memory_job_inputs', { side_id: side, job_id: id, input_index: i,
    evidence_id: typeof item === 'string' ? item : item.id, require_current: typeof item === 'string' || item.current !== false ? 1 : 0 }));
  for (const target of options.targets || []) {
    const r = db.prepare('SELECT * FROM memory_records WHERE side_id=? AND record_id=?').get(side, target);
    const k = db.prepare('SELECT coalesce(max(verification_seq),0) AS n FROM memory_verifications WHERE side_id=? AND record_id=? AND version=?').get(side, target, r.current_version);
    insert(db, 'memory_job_targets', { side_id: side, job_id: id, record_id: target, expected_version: r.current_version,
      expected_revision: r.revision, expected_verification_seq: k.n });
  }
  db.prepare('UPDATE memory_jobs SET state=? WHERE side_id=? AND job_id=?').run(options.state || 'queued', side, id);
}
export function claim(db, side, owner, now = 2000, duration = 1000) {
  return tx(db, () => {
    const expired = db.prepare("SELECT * FROM memory_jobs WHERE side_id=? AND state='running' AND lease_until_ms<=?").all(side, now);
    for (const job of expired) {
      const attempts = db.prepare("SELECT * FROM memory_attempts WHERE side_id=? AND job_id=? AND state='running'").all(side, job.job_id);
      for (const a of attempts) {
        db.prepare("UPDATE memory_calls SET state=CASE WHEN state='planned' THEN 'cancelled' ELSE 'unknown' END,completed_at_ms=? WHERE side_id=? AND attempt_id=? AND state IN ('planned','reserved','dispatching')").run(now, side, a.attempt_id);
        db.prepare("UPDATE memory_attempts SET state='expired',ended_at_ms=?,error_code='LEASE_EXPIRED' WHERE side_id=? AND attempt_id=?").run(now, side, a.attempt_id);
      }
      db.prepare("UPDATE memory_jobs SET state='retry',lease_owner=NULL,lease_until_ms=NULL,updated_at_ms=?,error_code='LEASE_EXPIRED' WHERE side_id=? AND job_id=?").run(now, side, job.job_id);
    }
    if (db.prepare("SELECT 1 FROM memory_jobs WHERE side_id=? AND state='running'").get(side)) return null;
    const candidates = db.prepare("SELECT * FROM memory_jobs WHERE side_id=? AND state IN ('queued','retry') AND next_attempt_at_ms<=? ORDER BY next_attempt_at_ms,created_at_ms,job_id LIMIT 100").all(side, now);
    for (const job of candidates) {
      const used = db.prepare(`SELECT count(DISTINCT a.attempt_id) AS n FROM memory_attempts a JOIN memory_calls c USING(side_id,attempt_id)
        WHERE a.side_id=? AND a.job_id=? AND c.state IN ('dispatching','succeeded','failed','unknown')`).get(side, job.job_id).n + job.legacy_attempts;
      if (used >= job.max_attempts) {
        db.prepare("UPDATE memory_jobs SET state='failed',error_code='ATTEMPTS_EXHAUSTED',updated_at_ms=? WHERE side_id=? AND job_id=?").run(now, side, job.job_id); continue;
      }
      const fence = job.fence + 1, attemptId = randomUUID();
      db.prepare("UPDATE memory_jobs SET state='running',fence=?,lease_owner=?,lease_until_ms=?,updated_at_ms=? WHERE side_id=? AND job_id=? AND fence=?")
        .run(fence, owner, now + duration, now, side, job.job_id, job.fence);
      insert(db, 'memory_attempts', { side_id: side, attempt_id: attemptId, job_id: job.job_id, fence, owner,
        session_id: 'fixture-session', binding_generation: 1, state: 'running', started_at_ms: now, ended_at_ms: null, error_code: null });
      return { side, jobId: job.job_id, fence, attemptId, owner };
    }
    return null;
  });
}
export function planCall(db, claim, callId, now = 2100, ordinal = 1) {
  insert(db, 'memory_calls', { side_id: claim.side, call_id: callId, attempt_id: claim.attemptId, ordinal,
    profile_id: `profile-${ordinal}`, config_hash: hash('config'), state: 'planned', request_deadline_ms: now + 500,
    created_at_ms: now, completed_at_ms: null });
}
export function callState(db, side, id, state, now = 2200, usage = null, errorCode = null) {
  const old = db.prepare('SELECT * FROM memory_calls WHERE side_id=? AND call_id=?').get(side,id);
  const known = usage || (old?.usage_source !== 'unknown' ? { input: old.actual_input_tokens, output: old.actual_output_tokens, source: old.usage_source } : null);
  db.prepare('UPDATE memory_calls SET state=?,completed_at_ms=?,actual_input_tokens=?,actual_output_tokens=?,usage_source=?,error_code=? WHERE side_id=? AND call_id=?')
    .run(state, ['succeeded', 'failed', 'unknown', 'cancelled'].includes(state) ? now : null, known?.input ?? null, known?.output ?? null,
      known ? (known.source || 'provider') : 'unknown', errorCode ?? old?.error_code ?? null, side, id);
}
export function publish(db, claim, callId, outputs, now = 2500, failAfterOutput = false) {
  return tx(db, () => {
    const digest = hash(outputs), existing = db.prepare('SELECT * FROM memory_publications WHERE side_id=? AND job_id=?').get(claim.side, claim.jobId);
    if (existing) {
      const state = db.prepare('SELECT state FROM memory_jobs WHERE side_id=? AND job_id=?').get(claim.side, claim.jobId).state;
      if (state !== 'succeeded' || existing.output_hash !== digest) throw new Error('publication idempotency conflict');
      return { duplicate: true };
    }
    insert(db, 'memory_publications', { side_id: claim.side, job_id: claim.jobId, fence: claim.fence, attempt_id: claim.attemptId,
      call_id: callId, output_hash: digest, version_count: outputs.length, verification_count: 0, published_at_ms: now });
    outputs.forEach((out, i) => version(db, claim.side, out.id || `out-${claim.jobId}-${i}`, out.text, out.edges,
      { ...out.options, origin: 'model', jobId: claim.jobId, outputIndex: i, now }));
    if (failAfterOutput) throw new Error('injected publication failure');
    db.prepare("UPDATE memory_jobs SET state='succeeded',lease_owner=NULL,lease_until_ms=NULL,updated_at_ms=? WHERE side_id=? AND job_id=? AND fence=?")
      .run(now, claim.side, claim.jobId, claim.fence);
    db.prepare("UPDATE memory_attempts SET state='succeeded',ended_at_ms=? WHERE side_id=? AND attempt_id=?").run(now, claim.side, claim.attemptId);
    return { duplicate: false };
  });
}

export function reserve(db, call, limits, now = 2100) {
  return tx(db, () => {
    const old = db.prepare('SELECT * FROM model_call_ledger WHERE call_id=?').get(call.id);
    if (old) {
      if (old.channel_id !== (call.channel || 'fixture-channel') || old.side_id !== call.side || old.job_id !== call.jobId || old.attempt_id !== call.attemptId
        || old.ordinal !== (call.ordinal || 1) || old.profile_id !== (call.profile || 'profile-1') || old.config_hash !== hash('config')
        || old.request_hash !== hash(call.request || 'request') || old.reserved_input_tokens !== (call.input || 100) || old.reserved_output_tokens !== (call.output || 50))
        throw new Error('reservation idempotency conflict');
      return { accepted: true, duplicate: true, state: old.state };
    }
    db.prepare("UPDATE model_call_ledger SET state='unknown',revision=revision+1,slot_owner=NULL,slot_until_ms=NULL,completed_at_ms=?,error_code='SLOT_EXPIRED' WHERE state IN ('reserved','dispatching') AND slot_until_ms<=?").run(now, now);
    const day = new Date(now).toISOString().slice(0, 10), usage = db.prepare('SELECT * FROM daily_budget_usage WHERE utc_day=?').get(day);
    const busy = db.prepare("SELECT count(*) AS n FROM model_call_ledger WHERE state IN ('reserved','dispatching') AND slot_until_ms>?").get(now).n;
    const cost = (call.input || 100) + (call.output || 50);
    if (busy >= limits.concurrency || (usage?.calls || 0) + 1 > limits.calls || (usage?.tokens || 0) + cost > limits.tokens) return { accepted: false, duplicate: false };
    insert(db, 'model_call_ledger', { call_id: call.id, channel_id: call.channel || 'fixture-channel', side_id: call.side,
      job_id: call.jobId, attempt_id: call.attemptId, ordinal: call.ordinal || 1, profile_id: call.profile || 'profile-1',
      runner: 'http', provider_model: 'fixture-model', config_hash: hash('config'), request_hash: hash(call.request || 'request'),
      reserved_input_tokens: call.input || 100, reserved_output_tokens: call.output || 50, actual_input_tokens: null, actual_output_tokens: null,
      usage_source: 'unknown', state: 'reserved', revision: 0, slot_owner: call.owner || 'fixture-owner', slot_until_ms: now + 500,
      request_deadline_ms: now + 500, reserved_at_ms: now, dispatch_at_ms: null, completed_at_ms: null, error_code: null });
    return { accepted: true, duplicate: false, state: 'reserved' };
  });
}
export function dispatch(db, callId, owner, now = 2200) {
  return tx(db, () => {
    const changed = db.prepare("UPDATE model_call_ledger SET state='dispatching',revision=revision+1,dispatch_at_ms=? WHERE call_id=? AND state='reserved' AND slot_owner=? AND slot_until_ms>? AND request_deadline_ms>?")
      .run(now, callId, owner, now, now).changes;
    if (changed !== 1) throw new Error('cannot dispatch reservation twice or after deadline');
  });
}
export function settle(db, callId, state = 'succeeded', now = 2400, usage = null) {
  return tx(db, () => {
    const old = db.prepare('SELECT * FROM model_call_ledger WHERE call_id=?').get(callId);
    if (old?.state === state) {
      if (old.actual_input_tokens !== (usage?.input ?? null) || old.actual_output_tokens !== (usage?.output ?? null)) throw new Error('settlement idempotency conflict');
      return { duplicate: true };
    }
    db.prepare('UPDATE model_call_ledger SET state=?,revision=revision+1,slot_owner=NULL,slot_until_ms=NULL,completed_at_ms=?,actual_input_tokens=?,actual_output_tokens=?,usage_source=? WHERE call_id=?')
      .run(state, now, usage?.input ?? null, usage?.output ?? null, usage ? (usage.source || 'provider') : 'unknown', callId);
    return { duplicate: false };
  });
}

export function settleFromMemory(memory, budget, side, callId, now = 2600) {
  const receipt = memory.prepare('SELECT * FROM memory_calls WHERE side_id=? AND call_id=?').get(side,callId);
  if (!receipt || !['succeeded','failed','unknown','cancelled'].includes(receipt.state)) throw new Error('no terminal call receipt');
  return settle(budget,callId,receipt.state,now,receipt.usage_source === 'unknown' ? null :
    { input: receipt.actual_input_tokens, output: receipt.actual_output_tokens, source: receipt.usage_source });
}
