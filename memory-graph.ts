import type { DatabaseSync } from "node:sqlite";
import type { MemoryEnvironment, MemoryScope, VerificationState } from "./memory-types.ts";
import { canonical, hash, integer, text, type Row } from "./memory-validation.ts";

export const MAX_MEMORY_GRAPH_NODES = 1000;
export const MAX_MEMORY_GRAPH_EDGES = 4096;
export interface RecordVersion { record: Row; row: Row; recordId: string; version: number; token: string }
export interface SourceEdge { evidenceId?: string; parentId?: string; parentVersion?: number; current: boolean; kind: string }
export function versionToken(id: string, version: number): string { return `${id}@${version}`; }
/** Old external IDs resolve first, so a legacy spelling can never silently become a new ID. */
export function resolveRecord(db: DatabaseSync, side: string, id: string, type?: "episode" | "knowledge", explicitVersion?: number): RecordVersion {
  text(id, "memory id", 128);
  let recordId = id, version = explicitVersion;
  if (type) {
    const alias = db.prepare("SELECT record_id,version FROM legacy_record_ids WHERE side_id=? AND legacy_kind=? AND legacy_id=?")
      .get(side, type === "episode" ? "episode" : "note", id);
    if (alias) { recordId = String(alias.record_id); version = Number(alias.version); }
  }
  if (recordId === id && version === undefined) {
    const match = /^(.*)@([1-9]\d*)$/.exec(id);
    if (match) { recordId = match[1]; version = integer(Number(match[2]), "version", 1); }
  }
  const record = db.prepare("SELECT * FROM memory_records WHERE side_id=? AND record_id=?").get(side, recordId) as Row | undefined;
  if (!record || (type && record.record_type !== type) || record.current_version === null) throw new Error("Memory not found or not visible");
  version ??= Number(record.current_version);
  const row = db.prepare("SELECT * FROM memory_versions WHERE side_id=? AND record_id=? AND version=?").get(side, recordId, version) as Row | undefined;
  if (!row) throw new Error("Memory not found or not visible");
  return { record, row, recordId, version, token: versionToken(recordId, version) };
}
export function sourceBarrier(db: DatabaseSync, side: string, sourceId: string): number | null {
  const row = db.prepare(`SELECT min(forgotten_at_ms) AS at FROM (
    SELECT t.forgotten_at_ms FROM memory_sources s JOIN memory_tombstones t
      ON t.side_id=s.side_id AND t.fingerprint_version=s.fingerprint_version AND t.fingerprint=s.fingerprint
      WHERE s.side_id=? AND s.source_id=?
    UNION ALL
    SELECT t.forgotten_at_ms FROM source_barrier_aliases a JOIN memory_tombstones t
      ON t.side_id=a.side_id AND t.fingerprint_version=a.fingerprint_version AND t.fingerprint=a.fingerprint
      WHERE a.side_id=? AND a.source_id=?)`).get(side, sourceId, side, sourceId);
  return row?.at === null || row?.at === undefined ? null : Number(row.at);
}
export function recordBarrier(db: DatabaseSync, side: string, recordId: string, version: number): number | null {
  const row = db.prepare(`SELECT min(at) AS at FROM (
    SELECT forgotten_at_ms AS at FROM memory_tombstones WHERE side_id=? AND target_record_id=? AND (target_version IS NULL OR target_version=?)
    UNION ALL SELECT forgotten_at_ms AS at FROM memory_records WHERE side_id=? AND record_id=? AND lifecycle='forgotten')`)
    .get(side, recordId, version, side, recordId);
  return row?.at === null || row?.at === undefined ? null : Number(row.at);
}
/** Indexed, per-version expansion of the effective provenance view; never materializes the whole side. */
export function versionEdges(db: DatabaseSync, side: string, recordId: string, version: number): SourceEdge[] {
  const result = new Map<string, SourceEdge>();
  const add = (edge: SourceEdge) => {
    const key = edge.evidenceId ? `e:${edge.evidenceId}` : `p:${edge.parentId}:${edge.parentVersion}`;
    const prior = result.get(key); result.set(key, prior ? { ...prior, current: prior.current || edge.current } : edge);
    if (result.size > MAX_MEMORY_GRAPH_EDGES) throw new Error("MEMORY_PROVENANCE_LIMIT: use a smaller history scope");
  };
  const declared = db.prepare("SELECT * FROM memory_provenance WHERE side_id=? AND record_id=? AND version=? ORDER BY edge_id LIMIT ?")
    .all(side, recordId, version, MAX_MEMORY_GRAPH_EDGES + 1);
  for (const row of declared) add({ ...(row.evidence_id ? { evidenceId: String(row.evidence_id) } : { parentId: String(row.parent_record_id), parentVersion: Number(row.parent_version) }), current: !!row.require_current, kind: String(row.edge_kind) });
  const job = db.prepare("SELECT origin_job_id FROM memory_versions WHERE side_id=? AND record_id=? AND version=?").get(side, recordId, version)?.origin_job_id;
  if (job) {
    for (const row of db.prepare("SELECT evidence_id,require_current FROM memory_job_inputs WHERE side_id=? AND job_id=? ORDER BY input_index LIMIT ?")
      .all(side, String(job), MAX_MEMORY_GRAPH_EDGES + 1)) add({ evidenceId: String(row.evidence_id), current: !!row.require_current, kind: "context" });
    for (const row of db.prepare("SELECT record_id,expected_version FROM memory_job_targets WHERE side_id=? AND job_id=? ORDER BY record_id LIMIT ?")
      .all(side, String(job), MAX_MEMORY_GRAPH_EDGES + 1)) add({ parentId: String(row.record_id), parentVersion: Number(row.expected_version), current: row.record_id !== recordId, kind: "context" });
  }
  return [...result.values()];
}
export function readScope(row: Row): MemoryScope {
  return { kind: row.scope_kind as MemoryScope["kind"], key: String(row.scope_key), conditions: JSON.parse(String(row.conditions_json)),
    validFromMs: Number(row.valid_from_ms), validUntilMs: row.valid_until_ms === null ? null : Number(row.valid_until_ms) };
}
export function scopeApplies(scope: MemoryScope, environment: MemoryEnvironment = {}, now = Date.now()): boolean {
  if (scope.key === "legacy-uninterpreted" || now < (scope.validFromMs ?? 0) || (scope.validUntilMs != null && now >= scope.validUntilMs)) return false;
  if (scope.kind === "host" && environment.hostKey !== scope.key) return false;
  if (scope.kind === "repository" && environment.repositoryIdentity !== scope.key) return false;
  return Object.entries(scope.conditions).every(([key, value]) => (environment as Record<string, unknown>)[key] === value);
}
export interface GraphInspection {
  blockedAt: number | null; stale: boolean; reasons: string[]; pins: unknown[]; digest: string;
  evidenceIds: string[]; versions: Array<{ recordId: string; version: number }>;
}
export function inspectGraph(db: DatabaseSync, side: string, root: RecordVersion, options: { environment?: MemoryEnvironment; now?: number; checkFreshness?: boolean } = {}): GraphInspection {
  const pins: unknown[] = [], reasons = new Set<string>(), evidenceIds = new Set<string>(), versions = new Map<string, { recordId: string; version: number }>();
  const visited = new Set<string>(), pending = [{ node: root, current: true, root: true }];
  let blockedAt: number | null = null, edgeCount = 0, bytes = 0;
  const block = (at: number | null) => { if (at !== null) blockedAt = blockedAt === null ? at : Math.min(at, blockedAt); };
  while (pending.length) {
    const item = pending.pop()!, node = item.node, key = `${node.token}:${Number(item.current)}`;
    if (visited.has(key)) continue; visited.add(key); versions.set(node.token, { recordId: node.recordId, version: node.version });
    if (visited.size > MAX_MEMORY_GRAPH_NODES) throw new Error("MEMORY_PROVENANCE_LIMIT: graph traversal is bounded");
    block(recordBarrier(db, side, node.recordId, node.version));
    if (item.current && !scopeApplies(readScope(node.row), options.environment, options.now)) reasons.add("scope_changed");
    if (!item.root && item.current && (node.record.lifecycle !== "active" || Number(node.record.current_version) !== node.version)) reasons.add("parent_version_changed");
    if (node.row.origin_job_id && db.prepare("SELECT state FROM memory_jobs WHERE side_id=? AND job_id=?").get(side, String(node.row.origin_job_id))?.state !== "succeeded") reasons.add("publication_incomplete");
    for (const edge of versionEdges(db, side, node.recordId, node.version)) {
      if (++edgeCount > MAX_MEMORY_GRAPH_EDGES) throw new Error("MEMORY_PROVENANCE_LIMIT: graph edges are bounded");
      const current = item.current && edge.current;
      if (edge.evidenceId) {
        const row = db.prepare(`SELECT e.*,s.current_revision FROM evidence_snapshots e JOIN memory_sources s USING(side_id,source_id)
          WHERE e.side_id=? AND e.evidence_id=?`).get(side, edge.evidenceId) as Row | undefined;
        if (!row) throw new Error("Memory source not found or not visible");
        block(sourceBarrier(db, side, String(row.source_id))); evidenceIds.add(edge.evidenceId);
        if (current && row.current_revision !== row.source_revision) reasons.add("evidence_changed");
        pins.push(["e", node.token, edge.evidenceId, row.content_hash, current ? row.current_revision : row.source_revision]);
      } else {
        const parent = resolveRecord(db, side, edge.parentId!, undefined, edge.parentVersion);
        const seq = Number(db.prepare("SELECT coalesce(max(verification_seq),0) AS seq FROM memory_verifications WHERE side_id=? AND record_id=? AND version=?")
          .get(side, parent.recordId, parent.version)!.seq);
        pins.push(["p", node.token, parent.recordId, parent.version, current ? seq : null]);
        pending.push({ node: parent, current, root: false });
      }
      bytes += JSON.stringify(pins.at(-1)).length;
      if (bytes > 2 * 1024 * 1024) throw new Error("MEMORY_PROVENANCE_LIMIT: graph pin bytes are bounded");
    }
  }
  pins.sort((a,b) => canonical(a) < canonical(b) ? -1 : canonical(a) > canonical(b) ? 1 : 0);
  return { blockedAt, stale: reasons.size > 0, reasons: [...reasons], pins, digest: hash(pins), evidenceIds: [...evidenceIds], versions: [...versions.values()] };
}
export function verificationState(db: DatabaseSync, side: string, node: RecordVersion, environment: MemoryEnvironment = {}, now = Date.now()): { state: VerificationState; verification: Row | null; graph: GraphInspection } {
  const graph = inspectGraph(db, side, node, { environment, now });
  const v = db.prepare("SELECT * FROM memory_verifications WHERE side_id=? AND record_id=? AND version=? AND scope_hash=? ORDER BY verification_seq DESC LIMIT 1")
    .get(side, node.recordId, node.version, String(node.row.scope_hash)) as Row | undefined;
  if (!v) return { state: "candidate", verification: null, graph };
  const result = v.result as VerificationState;
  if (result !== "verified") return { state: result, verification: v, graph };
  if (graph.blockedAt !== null || graph.stale || now < Number(v.checked_at_ms) || (v.valid_until_ms !== null && now >= Number(v.valid_until_ms))) return { state: "stale", verification: v, graph };
  let basis: Row;
  try { basis = JSON.parse(String(v.basis_json)); } catch { return { state: "stale", verification: v, graph }; }
  if (basis.dependencyDigest !== graph.digest) return { state: "stale", verification: v, graph };
  const proof = db.prepare("SELECT e.*,s.current_revision FROM evidence_snapshots e JOIN memory_sources s USING(side_id,source_id) WHERE e.side_id=? AND e.evidence_id=?")
    .get(side, String(v.evidence_id));
  if (!proof || sourceBarrier(db, side, String(proof.source_id)) !== null || proof.current_revision !== proof.source_revision) return { state: "stale", verification: v, graph };
  if (v.origin_job_id) {
    const job = db.prepare("SELECT state FROM memory_jobs WHERE side_id=? AND job_id=?").get(side, String(v.origin_job_id));
    if (job?.state !== "succeeded") return { state: "stale", verification: v, graph };
    const inputs = db.prepare(`SELECT e.source_id,e.source_revision,s.current_revision,i.require_current FROM memory_job_inputs i
      JOIN evidence_snapshots e USING(side_id,evidence_id) JOIN memory_sources s USING(side_id,source_id)
      WHERE i.side_id=? AND i.job_id=? LIMIT ?`).all(side, String(v.origin_job_id), MAX_MEMORY_GRAPH_EDGES + 1);
    if (inputs.length > MAX_MEMORY_GRAPH_EDGES || inputs.some(e => sourceBarrier(db, side, String(e.source_id)) !== null || (e.require_current && e.source_revision !== e.current_revision))) return { state: "stale", verification: v, graph };
  }
  return { state: "verified", verification: v, graph };
}
