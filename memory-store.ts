import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, posix } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TaskSummary } from "./types.ts";

/** External task/log/commit references are evidence, not task state or cross-database FKs.
 * The trusted caller must supply participant-visible external evidence. Memory references
 * are checked against this capability's side, including on version replacement. */
export type MemorySourceRef =
  | { kind: "task"; taskId: number }
  | { kind: "commit"; commitOid: string; taskId?: number }
  | { kind: "message"; sessionId: string; messageId: string; logPath?: string }
  | { kind: "file"; path: string; startLine?: number; endLine?: number }
  | { kind: "episode" | "note"; id: string };
export interface FailedAttempt { approach: string; outcome: string }
export interface MemoryValidation { check: string; result: "passed" | "failed" | "skipped"; detail?: string }
export interface EpisodeInput {
  taskId?: number | null;
  role: string;
  goal: string;
  summaryShort: string;
  summaryDetail?: string;
  approach?: string;
  rationale?: string;
  failedAttempts?: FailedAttempt[];
  validation?: MemoryValidation[];
  scope?: string;
  nextStep?: string;
  sourceRefs?: MemorySourceRef[];
  modelId?: string | null;
}
export interface MemoryEpisode {
  id: string; sideId: string; taskId: number | null; role: string; goal: string;
  summaryShort: string; summaryDetail: string; approach: string; rationale: string;
  failedAttempts: FailedAttempt[]; validation: MemoryValidation[]; scope: string;
  nextStep: string; sourceRefs: MemorySourceRef[]; modelId: string | null;
  generation: number; supersededBy: string | null; forgottenAt: string | null;
  createdAt: string; updatedAt: string;
}
export type MemoryNoteKind = "role" | "decision" | "procedure" | "pitfall" | "checkpoint";
export interface NoteInput {
  kind: MemoryNoteKind; content: string; scope?: string;
  verifiedBy?: string | null; sourceRefs?: MemorySourceRef[];
}
export interface MemoryNote {
  id: string; sideId: string; kind: MemoryNoteKind; content: string; scope: string;
  status: "active" | "superseded" | "forgotten"; verifiedBy: string | null;
  sourceRefs: MemorySourceRef[]; supersededBy: string | null; createdAt: string; updatedAt: string;
}
export interface MemorySourceTombstone {
  sideId: string; fingerprint: string; sourceRef: MemorySourceRef; forgottenAt: string;
}
export interface MemoryPageOptions { limit?: number; offset?: number }
export interface MemoryListOptions extends MemoryPageOptions { includeInactive?: boolean }
export interface MemoryPage<T> { items: T[]; total: number; nextOffset: number | null }
export interface CursorKey { sessionId: string; hostKind: string; logPath: string }
export interface CursorInput extends CursorKey { byteOffset: number; lastMessageId?: string | null }
export interface ContextSourceCursor extends CursorInput { sideId: string; lastMessageId: string | null; updatedAt: string }
export interface ContextSourceRange extends CursorKey {
  startByte: number; endByte: number; firstMessageId?: string; lastMessageId?: string;
}
export type CompressionJobStatus = "pending" | "running" | "done" | "failed";
export interface CompressionJobInput { sourceRange: ContextSourceRange[]; modelProfile: string }
export interface CompressionJobPatch {
  status?: CompressionJobStatus; leaseOwner?: string | null; leaseUntil?: string | null;
  attempts?: number; lastError?: string | null;
}
export interface CompressionJob {
  id: string; sideId: string; status: CompressionJobStatus; sourceRange: ContextSourceRange[];
  modelProfile: string; leaseOwner: string | null; leaseUntil: string | null;
  attempts: number; lastError: string | null; createdAt: string; updatedAt: string;
}
export interface MemoryEvidence {
  key: string; content: string; sourceRefs: MemorySourceRef[]; milestone?: boolean;
  range?: ContextSourceRange;
}
export interface MemoryCheckpoint {
  key: string; offset: number; identity: string; gap: string | null; updatedAt: string;
}
export interface ClaimedCompression {
  job: CompressionJob; evidence: MemoryEvidence[]; revision: number;
}
export interface InjectionBinding { bindingGeneration: number; sessionId: string }
export interface InjectionKey extends InjectionBinding { snapshotHash: string }
export interface MemoryInjection extends InjectionKey { sideId: string; injectedAt: string }
/** Structurally accepts HandoffStore TaskSummary/HandoffTask; never infer these facts from episodes. */
export type MemoryLiveTask = Pick<TaskSummary, "id" | "creator" | "assignee" | "subject" | "state" | "priority" | "block" | "items" | "commit" | "summary" | "integration">;
export interface MemoryCommitSummary { taskId: number; commitOid: string; subject: string }
export interface HandoffPackOptions {
  tokenBudget?: number;
  commitSummaries?: MemoryCommitSummary[];
  /** Page through the omitted-item index, using the same input snapshot and budget. */
  indexOffset?: number;
  indexLimit?: number;
}
export interface MemoryPackTask {
  id: number; creatorSideId: string; assigneeSideId: string; subject: string;
  state: MemoryLiveTask["state"]; priority: MemoryLiveTask["priority"];
  block: MemoryLiveTask["block"]; items: MemoryLiveTask["items"];
  commit: string | null; summary: string | null; integration: MemoryLiveTask["integration"];
}
export interface HandoffPackSections {
  roleNotes: MemoryNote[]; liveTasks: MemoryPackTask[]; episodes: MemoryEpisode[];
  commits: MemoryCommitSummary[]; longTermNotes: MemoryNote[];
}
export type HandoffPackSection = keyof HandoffPackSections;
export interface HandoffPackIndexEntry { section: HandoffPackSection; id: string | number }
export interface HandoffPack {
  version: 1; sideId: string; taskStateSource: "liveTasks";
  budget: { tokenBudget: number; maxChars: number; serializedChars: number; approximateTokens: number };
  sections: HandoffPackSections;
  /** Counts omitted CONTENT records, including records named by the index. */
  omitted: Record<HandoffPackSection, number>;
  index: { entries: HandoffPackIndexEntry[]; offset: number; total: number; nextOffset: number | null; remaining: number };
}

type Row = Record<string, unknown>;
const episodeKeys = ["taskId", "role", "goal", "summaryShort", "summaryDetail", "approach", "rationale", "failedAttempts", "validation", "scope", "nextStep", "sourceRefs", "modelId"];
const noteKeys = ["kind", "content", "scope", "verifiedBy", "sourceRefs"];
const noteKinds = ["role", "decision", "procedure", "pitfall", "checkpoint"] as const;
const jobStatuses = ["pending", "running", "done", "failed"] as const;
function object(value: unknown, keys: readonly string[], name: string): asserts value is Row {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype
      || Object.keys(value).some(key => !keys.includes(key))) throw new Error(`Invalid ${name} fields`);
}
function text(value: unknown, name: string, max = 32768, allowEmpty = false): string {
  if (typeof value !== "string" || value.length > max || (!allowEmpty && !value.trim()) || value.includes("\0")) throw new Error(`Invalid ${name}`);
  return value;
}
function integer(value: unknown, name: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
  return value;
}
function choice<T extends string>(value: unknown, choices: readonly T[], name: string): T {
  if (!choices.includes(value as T)) throw new Error(`Invalid ${name}`);
  return value as T;
}
function nullableText(value: unknown, name: string, max: number): string | null {
  return value === undefined || value === null ? null : text(value, name, max);
}
function boundedArray<T>(value: unknown, name: string, validate: (entry: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > 64) throw new Error(`Invalid ${name}: maximum 64 entries`);
  const result = Array.from(value, validate);
  if (JSON.stringify(result).length > 32768) throw new Error(`${name} exceeds 32768 serialized characters`);
  return result;
}
function sourceRefs(value: unknown): MemorySourceRef[] {
  return boundedArray<MemorySourceRef>(value, "sourceRefs", entry => {
    object(entry, ["kind", "taskId", "commitOid", "sessionId", "messageId", "logPath", "path", "startLine", "endLine", "id"], "sourceRef");
    switch (entry.kind) {
      case "task":
        object(entry, ["kind", "taskId"], "task sourceRef");
        return { kind: "task", taskId: integer(entry.taskId, "taskId", 1) };
      case "commit": {
        object(entry, ["kind", "commitOid", "taskId"], "commit sourceRef");
        const commitOid = text(entry.commitOid, "commitOid", 64);
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commitOid)) throw new Error("Invalid full commitOid");
        return { kind: "commit", commitOid, ...(entry.taskId === undefined ? {} : { taskId: integer(entry.taskId, "taskId", 1) }) };
      }
      case "message":
        object(entry, ["kind", "sessionId", "messageId", "logPath"], "message sourceRef");
        return { kind: "message", sessionId: text(entry.sessionId, "sessionId", 256), messageId: text(entry.messageId, "messageId", 256),
          ...(entry.logPath === undefined ? {} : { logPath: text(entry.logPath, "logPath", 4096) }) };
      case "file": {
        object(entry, ["kind", "path", "startLine", "endLine"], "file sourceRef");
        const startLine = entry.startLine === undefined ? undefined : integer(entry.startLine, "startLine", 1);
        const endLine = entry.endLine === undefined ? undefined : integer(entry.endLine, "endLine", startLine ?? 1);
        if (endLine !== undefined && startLine === undefined) throw new Error("endLine requires startLine");
        return { kind: "file", path: text(entry.path, "path", 4096), ...(startLine === undefined ? {} : { startLine }), ...(endLine === undefined ? {} : { endLine }) };
      }
      case "episode": case "note":
        object(entry, ["kind", "id"], "memory sourceRef");
        return { kind: entry.kind, id: text(entry.id, "sourceRef id", 128) };
      default: throw new Error("Invalid sourceRef kind");
    }
  });
}
/** Identity, not evidence metadata: log relocation and commit task association do not
 * change a source. File paths are normalized lexically (POSIX), without cwd/symlink
 * resolution or case folding; line bounds remain part of the identity. */
function canonicalSource(ref: MemorySourceRef): MemorySourceRef {
  switch (ref.kind) {
    case "task": return { kind: "task", taskId: ref.taskId };
    case "commit": return { kind: "commit", commitOid: ref.commitOid };
    case "message": return { kind: "message", sessionId: ref.sessionId, messageId: ref.messageId };
    case "file": return { kind: "file", path: posix.normalize(ref.path),
      ...(ref.startLine === undefined ? {} : { startLine: ref.startLine }), ...(ref.endLine === undefined ? {} : { endLine: ref.endLine }) };
    case "episode": case "note": return { kind: ref.kind, id: ref.id };
  }
}
function sourceFingerprint(ref: MemorySourceRef): string {
  return createHash("sha256").update(JSON.stringify(["memory-source-v1", canonicalSource(ref)])).digest("hex");
}
function mergeSources(oldRefs: MemorySourceRef[], newRefs: MemorySourceRef[]): MemorySourceRef[] {
  return sourceRefs([...new Map([...oldRefs, ...newRefs].map(ref => [JSON.stringify(ref), ref])).values()]);
}
function episodeInput(input: EpisodeInput): Omit<MemoryEpisode, "id" | "sideId" | "generation" | "supersededBy" | "forgottenAt" | "createdAt" | "updatedAt"> {
  object(input, episodeKeys, "episode");
  return {
    taskId: input.taskId == null ? null : integer(input.taskId, "taskId", 1),
    role: text(input.role, "role", 2048), goal: text(input.goal, "goal", 8192), summaryShort: text(input.summaryShort, "summaryShort", 2048),
    summaryDetail: text(input.summaryDetail ?? "", "summaryDetail", 32768, true), approach: text(input.approach ?? "", "approach", 8192, true),
    rationale: text(input.rationale ?? "", "rationale", 8192, true), scope: text(input.scope ?? "", "scope", 2048, true), nextStep: text(input.nextStep ?? "", "nextStep", 8192, true),
    modelId: nullableText(input.modelId, "modelId", 256), sourceRefs: sourceRefs(input.sourceRefs === undefined ? [] : input.sourceRefs),
    failedAttempts: boundedArray(input.failedAttempts === undefined ? [] : input.failedAttempts, "failedAttempts", entry => {
      object(entry, ["approach", "outcome"], "failedAttempt");
      return { approach: text(entry.approach, "attempt approach", 8192), outcome: text(entry.outcome, "attempt outcome", 8192) };
    }),
    validation: boundedArray(input.validation === undefined ? [] : input.validation, "validation", entry => {
      object(entry, ["check", "result", "detail"], "validation");
      return { check: text(entry.check, "check", 4096), result: choice(entry.result, ["passed", "failed", "skipped"], "result"),
        ...(entry.detail === undefined ? {} : { detail: text(entry.detail, "detail", 8192) }) };
    }),
  };
}
function noteInput(input: NoteInput): Pick<MemoryNote, "kind" | "content" | "scope" | "verifiedBy" | "sourceRefs"> {
  object(input, noteKeys, "note");
  return { kind: choice(input.kind, noteKinds, "note kind"), content: text(input.content, "content"), scope: text(input.scope ?? "", "scope", 2048, true),
    verifiedBy: nullableText(input.verifiedBy, "verifiedBy", 512), sourceRefs: sourceRefs(input.sourceRefs === undefined ? [] : input.sourceRefs) };
}
function cursorKey(input: CursorKey): CursorKey {
  return { sessionId: text(input.sessionId, "sessionId", 256), hostKind: text(input.hostKind, "hostKind", 128), logPath: text(input.logPath, "logPath", 4096) };
}
function ranges(input: unknown): ContextSourceRange[] {
  return boundedArray(input, "sourceRange", entry => {
    object(entry, ["sessionId", "hostKind", "logPath", "startByte", "endByte", "firstMessageId", "lastMessageId"], "sourceRange");
    const startByte = integer(entry.startByte, "startByte");
    return { ...cursorKey(entry as unknown as CursorKey), startByte, endByte: integer(entry.endByte, "endByte", startByte),
      ...(entry.firstMessageId === undefined ? {} : { firstMessageId: text(entry.firstMessageId, "firstMessageId", 256) }),
      ...(entry.lastMessageId === undefined ? {} : { lastMessageId: text(entry.lastMessageId, "lastMessageId", 256) }) };
  });
}
function injectionKey(input: InjectionKey): InjectionKey {
  object(input, ["bindingGeneration", "sessionId", "snapshotHash"], "injection");
  const snapshotHash = text(input.snapshotHash, "snapshotHash", 64);
  if (!/^[a-f0-9]{64}$/.test(snapshotHash)) throw new Error("snapshotHash must be a SHA-256 hex digest");
  return { bindingGeneration: integer(input.bindingGeneration, "bindingGeneration"), sessionId: text(input.sessionId, "sessionId", 256), snapshotHash };
}
function pageOptions(options: MemoryPageOptions): { limit: number; offset: number } {
  return { limit: integer(options.limit ?? 30, "limit", 1, 100), offset: integer(options.offset ?? 0, "offset") };
}
function inactiveOption(options: { includeInactive?: boolean }): boolean {
  object(options, ["includeInactive"], "read options");
  if (options.includeInactive !== undefined && typeof options.includeInactive !== "boolean") throw new Error("Invalid includeInactive");
  return options.includeInactive ?? false;
}
function episode(row: Row): MemoryEpisode {
  return { id: String(row.id), sideId: String(row.side_id), taskId: row.task_id === null ? null : Number(row.task_id), role: String(row.role), goal: String(row.goal),
    summaryShort: String(row.summary_short), summaryDetail: String(row.summary_detail), approach: String(row.approach), rationale: String(row.rationale),
    failedAttempts: JSON.parse(String(row.failed_attempts_json)), validation: JSON.parse(String(row.validation_json)), scope: String(row.scope), nextStep: String(row.next_step),
    sourceRefs: JSON.parse(String(row.source_refs_json)), modelId: row.model_id as string | null, generation: Number(row.generation),
    supersededBy: row.superseded_by as string | null, forgottenAt: row.forgotten_at as string | null, createdAt: String(row.created_at), updatedAt: String(row.updated_at) };
}
function note(row: Row): MemoryNote {
  return { id: String(row.id), sideId: String(row.side_id), kind: row.kind as MemoryNoteKind, content: String(row.content), scope: String(row.scope),
    status: row.status as MemoryNote["status"], verifiedBy: row.verified_by as string | null, sourceRefs: JSON.parse(String(row.source_refs_json)),
    supersededBy: row.superseded_by as string | null, createdAt: String(row.created_at), updatedAt: String(row.updated_at) };
}
function cursor(row: Row): ContextSourceCursor {
  return { sideId: String(row.side_id), sessionId: String(row.session_id), hostKind: String(row.host_kind), logPath: String(row.log_path),
    byteOffset: Number(row.byte_offset), lastMessageId: row.last_message_id as string | null, updatedAt: String(row.updated_at) };
}
function job(row: Row): CompressionJob {
  return { id: String(row.id), sideId: String(row.side_id), status: row.status as CompressionJobStatus, sourceRange: JSON.parse(String(row.source_range_json)),
    modelProfile: String(row.model_profile), leaseOwner: row.lease_owner as string | null, leaseUntil: row.lease_until as string | null,
    attempts: Number(row.attempts), lastError: row.last_error as string | null, createdAt: String(row.created_at), updatedAt: String(row.updated_at) };
}
function injection(row: Row): MemoryInjection {
  return { sideId: String(row.side_id), bindingGeneration: Number(row.binding_generation), sessionId: String(row.session_id), snapshotHash: String(row.snapshot_hash), injectedAt: String(row.injected_at) };
}

/** Server-owned capability: choose actorSideId from authenticated binding, never from model input.
 * No hot-store connection, model calls, hooks, workers, or task-state mutations. */
export class MemoryStore {
  readonly rootDir: string;
  readonly dbPath: string;
  #actorSideId: string;
  #db: DatabaseSync;
  #closed = false;
  get actorSideId(): string { return this.#actorSideId; }

  constructor(channelRootDir: string, actorSideId: string) {
    this.#actorSideId = text(actorSideId, "actorSideId", 256);
    this.rootDir = join(channelRootDir, "pi-handoff");
    this.dbPath = join(this.rootDir, "memory.sqlite");
    mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(this.dbPath);
    try {
      this.#db.exec("PRAGMA busy_timeout=30000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
      this.#transaction(() => {
        this.#db.exec(`
        CREATE TABLE IF NOT EXISTS side_memory_episodes (
          id TEXT PRIMARY KEY, side_id TEXT NOT NULL, task_id INTEGER,
          role TEXT NOT NULL, goal TEXT NOT NULL, summary_short TEXT NOT NULL, summary_detail TEXT NOT NULL,
          approach TEXT NOT NULL, rationale TEXT NOT NULL, failed_attempts_json TEXT NOT NULL CHECK(json_valid(failed_attempts_json)),
          validation_json TEXT NOT NULL CHECK(json_valid(validation_json)), scope TEXT NOT NULL, next_step TEXT NOT NULL,
          source_refs_json TEXT NOT NULL CHECK(json_valid(source_refs_json)), model_id TEXT,
          generation INTEGER NOT NULL CHECK(generation>=1), superseded_by TEXT, forgotten_at TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(side_id,id),
          FOREIGN KEY(side_id,superseded_by) REFERENCES side_memory_episodes(side_id,id), CHECK(superseded_by IS NULL OR superseded_by<>id)
        );
        CREATE INDEX IF NOT EXISTS side_memory_episodes_recent ON side_memory_episodes(side_id,created_at DESC,id DESC);
        CREATE TABLE IF NOT EXISTS side_memory_notes (
          id TEXT PRIMARY KEY, side_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('role','decision','procedure','pitfall','checkpoint')),
          content TEXT NOT NULL, scope TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','superseded','forgotten')),
          verified_by TEXT, source_refs_json TEXT NOT NULL CHECK(json_valid(source_refs_json)), superseded_by TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(side_id,id),
          FOREIGN KEY(side_id,superseded_by) REFERENCES side_memory_notes(side_id,id),
          CHECK(superseded_by IS NULL OR superseded_by<>id), CHECK(status<>'superseded' OR superseded_by IS NOT NULL), CHECK(status<>'active' OR superseded_by IS NULL)
        );
        CREATE INDEX IF NOT EXISTS side_memory_notes_recent ON side_memory_notes(side_id,status,created_at DESC,id DESC);
        CREATE TABLE IF NOT EXISTS context_source_cursors (
          side_id TEXT NOT NULL, session_id TEXT NOT NULL, host_kind TEXT NOT NULL, log_path TEXT NOT NULL,
          byte_offset INTEGER NOT NULL CHECK(byte_offset>=0), last_message_id TEXT, updated_at TEXT NOT NULL,
          PRIMARY KEY(side_id,session_id,host_kind,log_path)
        );
        CREATE TABLE IF NOT EXISTS compression_jobs (
          id TEXT PRIMARY KEY, side_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','running','done','failed')),
          source_range_json TEXT NOT NULL CHECK(json_valid(source_range_json)), model_profile TEXT NOT NULL,
          lease_owner TEXT, lease_until TEXT, attempts INTEGER NOT NULL CHECK(attempts>=0), last_error TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS compression_jobs_side ON compression_jobs(side_id,created_at DESC,id DESC);
        CREATE TABLE IF NOT EXISTS side_memory_injections (
          side_id TEXT NOT NULL, binding_generation INTEGER NOT NULL CHECK(binding_generation>=0), session_id TEXT NOT NULL,
          snapshot_hash TEXT NOT NULL, injected_at TEXT NOT NULL,
          PRIMARY KEY(side_id,binding_generation,session_id)
        );
        CREATE TABLE IF NOT EXISTS side_memory_source_tombstones (
          id INTEGER PRIMARY KEY, side_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
          source_ref_json TEXT NOT NULL CHECK(json_valid(source_ref_json)), forgotten_at TEXT NOT NULL,
          UNIQUE(side_id,fingerprint)
        );
        CREATE INDEX IF NOT EXISTS side_memory_source_tombstones_side ON side_memory_source_tombstones(side_id,id);
        `);
        this.#db.exec(`
          CREATE TABLE IF NOT EXISTS side_memory_revisions (side_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0);
          CREATE TABLE IF NOT EXISTS side_memory_evidence (
            side_id TEXT NOT NULL, source_key TEXT NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
            job_id TEXT REFERENCES compression_jobs(id), created_at INTEGER NOT NULL,
            PRIMARY KEY(side_id,source_key)
          );
          CREATE INDEX IF NOT EXISTS side_memory_evidence_queue ON side_memory_evidence(side_id,job_id,created_at);
          CREATE TABLE IF NOT EXISTS side_memory_collection (
            side_id TEXT NOT NULL, source_key TEXT NOT NULL, offset_value INTEGER NOT NULL DEFAULT 0,
            identity TEXT NOT NULL DEFAULT '', gap TEXT, updated_at TEXT NOT NULL,
            PRIMARY KEY(side_id,source_key)
          );
          CREATE TABLE IF NOT EXISTS memory_job_payloads (
            job_id TEXT PRIMARY KEY REFERENCES compression_jobs(id), payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
            snapshot_revision INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0
          );
        `);
        for (const table of ["side_memory_episodes", "side_memory_notes", "side_memory_source_tombstones"]) {
          for (const operation of ["INSERT", "UPDATE"]) this.#db.exec(`
            CREATE TRIGGER IF NOT EXISTS ${table}_revision_${operation} AFTER ${operation} ON ${table}
            BEGIN INSERT INTO side_memory_revisions(side_id,revision) VALUES(NEW.side_id,1)
              ON CONFLICT(side_id) DO UPDATE SET revision=revision+1; END;
          `);
        }
        // Phase 1 used user_version 0. Backfill all sides once, atomically with the marker.
        if (Number(this.#db.prepare("PRAGMA user_version").get()!.user_version) < 2) {
          const forgotten = this.#db.prepare(`
            SELECT side_id,id,'episode' AS kind,forgotten_at FROM side_memory_episodes WHERE forgotten_at IS NOT NULL
            UNION ALL
            SELECT side_id,id,'note' AS kind,updated_at AS forgotten_at FROM side_memory_notes WHERE status='forgotten'
            ORDER BY forgotten_at,side_id,kind,id
          `).all();
          for (const row of forgotten) this.#forgetSources([{ kind: row.kind as "episode" | "note", id: String(row.id) }], String(row.forgotten_at), String(row.side_id));
          this.#db.exec("PRAGMA user_version=2");
        }
      });
    } catch (error) { this.#db.close(); throw error; }
  }

  close(): void { if (!this.#closed) { this.#db.close(); this.#closed = true; } }
  #transaction<T>(fn: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); this.#db.exec("COMMIT"); return result; }
    catch (error) { this.#db.exec("ROLLBACK"); throw error; }
  }
  /** Iterative and cycle-safe, including inactive evidence; never traverse another side.
   * The explicit side is private and used only by the all-side legacy backfill. */
  #sourceClosure(refs: MemorySourceRef[], sideId = this.#actorSideId): Map<string, MemorySourceRef> {
    const sources = new Map<string, MemorySourceRef>(), pending = [...refs];
    while (pending.length) {
      const ref = canonicalSource(pending.pop()!), fingerprint = sourceFingerprint(ref);
      if (sources.has(fingerprint)) continue;
      sources.set(fingerprint, ref);
      if (ref.kind === "episode" || ref.kind === "note") {
        const table = ref.kind === "episode" ? "side_memory_episodes" : "side_memory_notes";
        const row = this.#db.prepare(`SELECT source_refs_json FROM ${table} WHERE side_id=? AND id=?`).get(sideId, ref.id);
        if (!row) throw new Error("Source memory not found or not visible");
        pending.push(...sourceRefs(JSON.parse(String(row.source_refs_json))));
      }
    }
    return sources;
  }
  #hasForgottenSource(sources: Map<string, MemorySourceRef>): boolean {
    const query = this.#db.prepare("SELECT 1 FROM side_memory_source_tombstones WHERE side_id=? AND fingerprint=?");
    return [...sources.keys()].some(fingerprint => query.get(this.#actorSideId, fingerprint) !== undefined);
  }
  #assertSourcesAllowed(refs: MemorySourceRef[]): void {
    if (this.#hasForgottenSource(this.#sourceClosure(refs))) throw new Error("Source has been forgotten");
  }
  #forgetSources(refs: MemorySourceRef[], forgottenAt: string, sideId = this.#actorSideId): void {
    const sources = this.#sourceClosure(refs, sideId);
    const insert = this.#db.prepare(`INSERT INTO side_memory_source_tombstones(side_id,fingerprint,source_ref_json,forgotten_at)
      VALUES(?,?,?,?) ON CONFLICT(side_id,fingerprint) DO NOTHING`);
    for (const [fingerprint, ref] of sources) insert.run(sideId, fingerprint, JSON.stringify(ref), forgottenAt);
  }
  /** Advisory worker query; every memory write rechecks under its own write transaction.
   * Missing/cross-side internal references throw, rather than revealing another side. */
  isSourceForgotten(ref: MemorySourceRef): boolean {
    return this.#hasForgottenSource(this.#sourceClosure(sourceRefs([ref])));
  }
  /** Append-order pagination; repeated forgetting never moves or rewrites a tombstone. */
  listSourceTombstones(options: MemoryPageOptions = {}): MemoryPage<MemorySourceTombstone> {
    object(options, ["limit", "offset"], "tombstone list options");
    return this.#page("side_memory_source_tombstones", "", options, row => ({
      sideId: String(row.side_id), fingerprint: String(row.fingerprint),
      sourceRef: JSON.parse(String(row.source_ref_json)), forgottenAt: String(row.forgotten_at),
    }));
  }
  #insertEpisode(input: EpisodeInput, generation = 1): MemoryEpisode {
    const e = episodeInput(input); this.#assertSourcesAllowed(e.sourceRefs);
    const id = randomUUID(), now = new Date().toISOString();
    this.#db.prepare(`INSERT INTO side_memory_episodes(id,side_id,task_id,role,goal,summary_short,summary_detail,approach,rationale,failed_attempts_json,
      validation_json,scope,next_step,source_refs_json,model_id,generation,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, this.#actorSideId, e.taskId, e.role, e.goal, e.summaryShort, e.summaryDetail, e.approach, e.rationale, JSON.stringify(e.failedAttempts),
        JSON.stringify(e.validation), e.scope, e.nextStep, JSON.stringify(e.sourceRefs), e.modelId, generation, now, now);
    return this.readEpisode(id);
  }
  createEpisode(input: EpisodeInput): MemoryEpisode { return this.#transaction(() => this.#insertEpisode(input)); }
  readEpisode(id: string, options: { includeInactive?: boolean } = {}): MemoryEpisode {
    const includeInactive = inactiveOption(options);
    const row = this.#db.prepare(`SELECT * FROM side_memory_episodes WHERE side_id=? AND id=? ${includeInactive ? "" : "AND superseded_by IS NULL AND forgotten_at IS NULL"}`)
      .get(this.#actorSideId, text(id, "episode id", 128));
    if (!row) throw new Error("Episode not found or not visible");
    return episode(row);
  }
  listEpisodes(options: MemoryListOptions = {}): MemoryPage<MemoryEpisode> {
    object(options, ["limit", "offset", "includeInactive"], "list options");
    const inactive = inactiveOption({ includeInactive: options.includeInactive });
    return this.#page("side_memory_episodes", inactive ? "" : "AND superseded_by IS NULL AND forgotten_at IS NULL", options, episode);
  }
  /** Returns a NEW version/id. Previous content and sources remain readable with includeInactive. */
  updateEpisode(id: string, patch: Partial<EpisodeInput>): MemoryEpisode {
    object(patch, episodeKeys, "episode patch");
    return this.#transaction(() => {
      const old = this.readEpisode(id);
      this.#assertSourcesAllowed([{ kind: "episode", id: old.id }]);
      const input = Object.fromEntries(episodeKeys.map(key => [key, old[key as keyof MemoryEpisode]])) as unknown as EpisodeInput;
      const next = this.#insertEpisode({ ...input, ...patch, sourceRefs: mergeSources(old.sourceRefs, sourceRefs(patch.sourceRefs === undefined ? [] : patch.sourceRefs)) }, old.generation + 1);
      this.#db.prepare("UPDATE side_memory_episodes SET superseded_by=?,updated_at=? WHERE side_id=? AND id=? AND superseded_by IS NULL AND forgotten_at IS NULL")
        .run(next.id, next.updatedAt, this.#actorSideId, old.id);
      return next;
    });
  }
  supersedeEpisode(id: string, replacementId: string): MemoryEpisode {
    return this.#transaction(() => {
      const old = this.readEpisode(id), replacement = this.readEpisode(replacementId);
      if (old.id === replacement.id) throw new Error("Cannot supersede an episode with itself");
      this.#assertSourcesAllowed([{ kind: "episode", id: old.id }, { kind: "episode", id: replacement.id }]);
      this.#db.prepare("UPDATE side_memory_episodes SET superseded_by=?,updated_at=? WHERE side_id=? AND id=? AND superseded_by IS NULL AND forgotten_at IS NULL")
        .run(replacement.id, new Date().toISOString(), this.#actorSideId, old.id);
      return this.readEpisode(old.id, { includeInactive: true });
    });
  }
  /** Soft forget and permanent source replay barrier in the same transaction. */
  forgetEpisode(id: string): MemoryEpisode {
    return this.#transaction(() => {
      const old = this.readEpisode(id, { includeInactive: true });
      if (old.forgottenAt !== null) return old;
      const now = new Date().toISOString();
      this.#forgetSources([{ kind: "episode", id: old.id }], now);
      this.#db.prepare("UPDATE side_memory_episodes SET forgotten_at=?,updated_at=? WHERE side_id=? AND id=?").run(now, now, this.#actorSideId, old.id);
      return this.readEpisode(id, { includeInactive: true });
    });
  }
  #insertNote(input: NoteInput): MemoryNote {
    const n = noteInput(input); this.#assertSourcesAllowed(n.sourceRefs);
    const id = randomUUID(), now = new Date().toISOString();
    this.#db.prepare("INSERT INTO side_memory_notes(id,side_id,kind,content,scope,status,verified_by,source_refs_json,created_at,updated_at) VALUES(?,?,?,?,?,'active',?,?,?,?)")
      .run(id, this.#actorSideId, n.kind, n.content, n.scope, n.verifiedBy, JSON.stringify(n.sourceRefs), now, now);
    return this.readNote(id);
  }
  createNote(input: NoteInput): MemoryNote { return this.#transaction(() => this.#insertNote(input)); }
  readNote(id: string, options: { includeInactive?: boolean } = {}): MemoryNote {
    const includeInactive = inactiveOption(options);
    const row = this.#db.prepare(`SELECT * FROM side_memory_notes WHERE side_id=? AND id=? ${includeInactive ? "" : "AND status='active'"}`)
      .get(this.#actorSideId, text(id, "note id", 128));
    if (!row) throw new Error("Note not found or not visible");
    return note(row);
  }
  listNotes(options: MemoryListOptions = {}): MemoryPage<MemoryNote> {
    object(options, ["limit", "offset", "includeInactive"], "list options");
    const inactive = inactiveOption({ includeInactive: options.includeInactive });
    return this.#page("side_memory_notes", inactive ? "" : "AND status='active'", options, note);
  }
  updateNote(id: string, patch: Partial<NoteInput>): MemoryNote {
    object(patch, noteKeys, "note patch");
    return this.#transaction(() => {
      const old = this.readNote(id);
      this.#assertSourcesAllowed([{ kind: "note", id: old.id }]);
      const input: NoteInput = { kind: old.kind, content: old.content, scope: old.scope, verifiedBy: old.verifiedBy, sourceRefs: old.sourceRefs };
      const next = this.#insertNote({ ...input, ...patch, sourceRefs: mergeSources(old.sourceRefs, sourceRefs(patch.sourceRefs === undefined ? [] : patch.sourceRefs)) });
      this.#db.prepare("UPDATE side_memory_notes SET status='superseded',superseded_by=?,updated_at=? WHERE side_id=? AND id=? AND status='active'")
        .run(next.id, next.updatedAt, this.#actorSideId, old.id);
      return next;
    });
  }
  supersedeNote(id: string, replacementId: string): MemoryNote {
    return this.#transaction(() => {
      const old = this.readNote(id), replacement = this.readNote(replacementId);
      if (old.id === replacement.id) throw new Error("Cannot supersede a note with itself");
      this.#assertSourcesAllowed([{ kind: "note", id: old.id }, { kind: "note", id: replacement.id }]);
      this.#db.prepare("UPDATE side_memory_notes SET status='superseded',superseded_by=?,updated_at=? WHERE side_id=? AND id=? AND status='active'")
        .run(replacement.id, new Date().toISOString(), this.#actorSideId, old.id);
      return this.readNote(old.id, { includeInactive: true });
    });
  }
  forgetNote(id: string): MemoryNote {
    return this.#transaction(() => {
      const old = this.readNote(id, { includeInactive: true });
      if (old.status === "forgotten") return old;
      const now = new Date().toISOString();
      this.#forgetSources([{ kind: "note", id: old.id }], now);
      // Retain version links and evidence even when forgetting a superseded record.
      this.#db.prepare("UPDATE side_memory_notes SET status='forgotten',updated_at=? WHERE side_id=? AND id=?")
        .run(now, this.#actorSideId, old.id);
      return this.readNote(id, { includeInactive: true });
    });
  }
  #page<T>(table: "side_memory_episodes" | "side_memory_notes" | "context_source_cursors" | "compression_jobs" | "side_memory_injections" | "side_memory_source_tombstones", filter: string, options: MemoryPageOptions, decode: (row: Row) => T): MemoryPage<T> {
    const { limit, offset } = pageOptions(options);
    const order = table === "side_memory_source_tombstones" ? "id" : table === "context_source_cursors" ? "session_id,host_kind,log_path" : table === "side_memory_injections" ? "binding_generation,session_id,snapshot_hash" : "created_at DESC,id DESC";
    const total = Number(this.#db.prepare(`SELECT count(*) AS n FROM ${table} WHERE side_id=? ${filter}`).get(this.#actorSideId)!.n);
    const items = this.#db.prepare(`SELECT * FROM ${table} WHERE side_id=? ${filter} ORDER BY ${order} LIMIT ? OFFSET ?`).all(this.#actorSideId, limit, offset).map(decode);
    return { items, total, nextOffset: offset + items.length < total ? offset + items.length : null };
  }

  putCursor(input: CursorInput): ContextSourceCursor {
    object(input, ["sessionId", "hostKind", "logPath", "byteOffset", "lastMessageId"], "cursor");
    const key = cursorKey(input), byteOffset = integer(input.byteOffset, "byteOffset"), lastMessageId = nullableText(input.lastMessageId, "lastMessageId", 256);
    this.#db.prepare(`INSERT INTO context_source_cursors(side_id,session_id,host_kind,log_path,byte_offset,last_message_id,updated_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(side_id,session_id,host_kind,log_path) DO UPDATE SET byte_offset=excluded.byte_offset,last_message_id=excluded.last_message_id,updated_at=excluded.updated_at
      WHERE context_source_cursors.side_id=?`).run(this.#actorSideId, key.sessionId, key.hostKind, key.logPath, byteOffset, lastMessageId, new Date().toISOString(), this.#actorSideId);
    return this.readCursor(key);
  }
  readCursor(input: CursorKey): ContextSourceCursor {
    object(input, ["sessionId", "hostKind", "logPath"], "cursor key");
    const key = cursorKey(input);
    const row = this.#db.prepare("SELECT * FROM context_source_cursors WHERE side_id=? AND session_id=? AND host_kind=? AND log_path=?")
      .get(this.#actorSideId, key.sessionId, key.hostKind, key.logPath);
    if (!row) throw new Error("Cursor not found or not visible");
    return cursor(row);
  }
  listCursors(options: MemoryPageOptions = {}): MemoryPage<ContextSourceCursor> {
    object(options, ["limit", "offset"], "cursor list options");
    return this.#page("context_source_cursors", "", options, cursor);
  }
  deleteCursor(input: CursorKey): void {
    object(input, ["sessionId", "hostKind", "logPath"], "cursor key");
    const key = cursorKey(input);
    if (!this.#db.prepare("DELETE FROM context_source_cursors WHERE side_id=? AND session_id=? AND host_kind=? AND log_path=?")
      .run(this.#actorSideId, key.sessionId, key.hostKind, key.logPath).changes) throw new Error("Cursor not found or not visible");
  }
  createCompressionJob(input: CompressionJobInput): CompressionJob {
    object(input, ["sourceRange", "modelProfile"], "compression job");
    const sourceRange = ranges(input.sourceRange), modelProfile = text(input.modelProfile, "modelProfile", 2048);
    const id = randomUUID(), now = new Date().toISOString();
    this.#db.prepare("INSERT INTO compression_jobs(id,side_id,status,source_range_json,model_profile,attempts,created_at,updated_at) VALUES(?,?,'pending',?,?,0,?,?)")
      .run(id, this.#actorSideId, JSON.stringify(sourceRange), modelProfile, now, now);
    return this.readCompressionJob(id);
  }
  readCompressionJob(id: string): CompressionJob {
    const row = this.#db.prepare("SELECT * FROM compression_jobs WHERE side_id=? AND id=?").get(this.#actorSideId, text(id, "job id", 128));
    if (!row) throw new Error("Job not found or not visible");
    return job(row);
  }
  listCompressionJobs(options: MemoryPageOptions = {}): MemoryPage<CompressionJob> {
    object(options, ["limit", "offset"], "job list options");
    return this.#page("compression_jobs", "", options, job);
  }
  /** Basic storage only: lease claiming, retries, and worker policy belong to later stages. */
  updateCompressionJob(id: string, patch: CompressionJobPatch): CompressionJob {
    object(patch, ["status", "leaseOwner", "leaseUntil", "attempts", "lastError"], "job patch");
    return this.#transaction(() => {
      const old = this.readCompressionJob(id), next = { ...old, ...patch };
      const status = choice(next.status, jobStatuses, "job status"), attempts = integer(next.attempts, "attempts");
      const owner = nullableText(next.leaseOwner, "leaseOwner", 256), until = nullableText(next.leaseUntil, "leaseUntil", 32);
      if ((owner === null) !== (until === null) || (until !== null && (!Number.isFinite(Date.parse(until)) || new Date(until).toISOString() !== until))) throw new Error("Lease requires owner and ISO leaseUntil together");
      this.#db.prepare("UPDATE compression_jobs SET status=?,lease_owner=?,lease_until=?,attempts=?,last_error=?,updated_at=? WHERE side_id=? AND id=?")
        .run(status, owner, until, attempts, nullableText(next.lastError, "lastError", 8192), new Date().toISOString(), this.#actorSideId, old.id);
      return this.readCompressionJob(id);
    });
  }
  deleteCompressionJob(id: string): void {
    if (!this.#db.prepare("DELETE FROM compression_jobs WHERE side_id=? AND id=?").run(this.#actorSideId, text(id, "job id", 128)).changes) throw new Error("Job not found or not visible");
  }
  memoryRevision(): number {
    return Number(this.#db.prepare("SELECT revision FROM side_memory_revisions WHERE side_id=?").get(this.#actorSideId)?.revision ?? 0);
  }
  checkpoint(key: string): MemoryCheckpoint {
    const row = this.#db.prepare("SELECT * FROM side_memory_collection WHERE side_id=? AND source_key=?").get(this.#actorSideId, text(key, "source key", 4096));
    return { key, offset: Number(row?.offset_value ?? 0), identity: String(row?.identity ?? ""), gap: row?.gap as string ?? null, updatedAt: String(row?.updated_at ?? "") };
  }
  collectionGap(key: string, gap: string | null): void {
    this.#db.prepare(`INSERT INTO side_memory_collection(side_id,source_key,offset_value,identity,gap,updated_at) VALUES(?,?,0,'',?,?)
      ON CONFLICT(side_id,source_key) DO UPDATE SET gap=excluded.gap,updated_at=excluded.updated_at`)
      .run(this.#actorSideId, text(key, "source key", 4096), nullableText(gap, "source gap", 1024), new Date().toISOString());
  }
  /** Durable, side-scoped evidence and offset CAS commit together. Lost acknowledgements are safe to retry. */
  ingestEvidence(records: MemoryEvidence[], progress?: { key: string; expectedOffset: number; offset: number; identity?: string }, cursorInput?: CursorInput): boolean {
    if (!Array.isArray(records) || records.length > 100) throw new Error("Invalid evidence batch");
    const clean = records.map(record => {
      object(record, ["key", "content", "sourceRefs", "milestone", "range"], "evidence");
      const refs = sourceRefs(record.sourceRefs);
      if (!refs.length) throw new Error("Evidence requires sources");
      return { key: text(record.key, "evidence key", 4096), content: text(record.content, "evidence content", 8192), sourceRefs: refs,
        milestone: record.milestone === true, ...(record.range ? { range: ranges([record.range])[0] } : {}) };
    });
    if (Buffer.byteLength(JSON.stringify(clean)) > 96 * 1024) throw new Error("Evidence batch too large");
    return this.#transaction(() => {
      if (progress) {
        const previous = this.checkpoint(progress.key);
        integer(progress.expectedOffset, "expected offset"); integer(progress.offset, "offset", progress.expectedOffset);
        if (previous.offset !== progress.expectedOffset) return false;
        if (previous.identity && previous.identity !== (progress.identity ?? "")) throw new Error("Source identity changed; retained cursor requires review");
      }
      for (const record of clean) {
        // Forget is a durable consumption barrier, not a retryable queue failure.
        if (record.sourceRefs.some(ref => this.isSourceForgotten(ref))) continue;
        this.#assertSourcesAllowed(record.sourceRefs);
        this.#db.prepare("INSERT OR IGNORE INTO side_memory_evidence(side_id,source_key,payload_json,created_at) VALUES(?,?,?,?)")
          .run(this.#actorSideId, record.key, JSON.stringify(record), Date.now());
      }
      if (progress) this.#db.prepare(`INSERT INTO side_memory_collection(side_id,source_key,offset_value,identity,gap,updated_at) VALUES(?,?,?,?,NULL,?)
        ON CONFLICT(side_id,source_key) DO UPDATE SET offset_value=excluded.offset_value,identity=excluded.identity,gap=NULL,updated_at=excluded.updated_at`)
        .run(this.#actorSideId, progress.key, progress.offset, progress.identity ?? "", new Date().toISOString());
      if (cursorInput) this.putCursor(cursorInput);
      return true;
    });
  }
  /** Immutable batches; small changes wait for a milestone, eight events, or five minutes. */
  prepareCompression(profile: string, debounceMs: number, maxBytes: number, now = Date.now()): CompressionJob | null {
    return this.#transaction(() => {
      const rows = this.#db.prepare("SELECT source_key,payload_json,created_at FROM side_memory_evidence WHERE side_id=? AND job_id IS NULL ORDER BY created_at,rowid LIMIT 100")
        .all(this.#actorSideId);
      if (!rows.length || now - Number(rows[0].created_at) < debounceMs) return null;
      const selected: typeof rows = []; let size = 2;
      for (const row of rows) {
        const cost = Buffer.byteLength(String(row.payload_json)) + 1;
        if (size + cost > maxBytes) break;
        selected.push(row); size += cost;
      }
      if (!selected.length) return null;
      const evidence: MemoryEvidence[] = selected.map(row => JSON.parse(String(row.payload_json)));
      if (!evidence.some(e => e.milestone) && rows.length < 8 && now - Number(rows[0].created_at) < 300_000) return null;
      const id = randomUUID(), at = new Date(now).toISOString();
      const sourceRange = evidence.flatMap(e => e.range ? [e.range] : []);
      this.#db.prepare("INSERT INTO compression_jobs(id,side_id,status,source_range_json,model_profile,attempts,created_at,updated_at) VALUES(?,?,'pending',?,?,0,?,?)")
        .run(id, this.#actorSideId, JSON.stringify(sourceRange), text(profile, "profile", 2048), at, at);
      this.#db.prepare("INSERT INTO memory_job_payloads(job_id,payload_json) VALUES(?,?)").run(id, JSON.stringify(evidence));
      for (const row of selected) this.#db.prepare("UPDATE side_memory_evidence SET job_id=? WHERE side_id=? AND source_key=? AND job_id IS NULL")
        .run(id, this.#actorSideId, String(row.source_key));
      return this.readCompressionJob(id);
    });
  }
  claimCompression(owner: string, maxAttempts: number, leaseMs: number, now = Date.now(), modelProfile?: string): ClaimedCompression | null {
    return this.#transaction(() => {
      this.#db.prepare("UPDATE compression_jobs SET status='failed',lease_owner=NULL,lease_until=NULL,last_error='Final attempt lease expired; sources retained' WHERE side_id=? AND status='running' AND lease_until<=? AND attempts>=?")
        .run(this.#actorSideId, new Date(now).toISOString(), maxAttempts);
      if (this.#db.prepare("SELECT 1 FROM compression_jobs WHERE side_id=? AND status='running' AND lease_until>? LIMIT 1")
        .get(this.#actorSideId, new Date(now).toISOString())) return null;
      const row = this.#db.prepare(`SELECT j.*,p.payload_json FROM compression_jobs j JOIN memory_job_payloads p ON p.job_id=j.id
        WHERE j.side_id=? AND j.status<>'done' AND j.attempts<? AND p.next_attempt_at<=?
          AND (j.status<>'running' OR j.lease_until<=?) ORDER BY j.created_at,j.id LIMIT 1`)
        .get(this.#actorSideId, integer(maxAttempts, "max attempts", 1, 100), now, new Date(now).toISOString());
      if (!row) return null;
      const revision = this.memoryRevision();
      this.#db.prepare("UPDATE compression_jobs SET status='running',lease_owner=?,lease_until=?,attempts=attempts+1,model_profile=?,updated_at=? WHERE id=? AND side_id=?")
        .run(text(owner, "lease owner", 256), new Date(now + integer(leaseMs, "lease ms", 1000)).toISOString(), text(modelProfile ?? row.model_profile, "profile", 2048), new Date(now).toISOString(), String(row.id), this.#actorSideId);
      this.#db.prepare("UPDATE memory_job_payloads SET snapshot_revision=? WHERE job_id=?").run(revision, String(row.id));
      return { job: this.readCompressionJob(String(row.id)), evidence: JSON.parse(String(row.payload_json)), revision };
    });
  }
  deferCompression(id: string, owner: string, reason: string, now = Date.now()): boolean {
    return this.#transaction(() => {
      const old = this.readCompressionJob(id);
      if (old.status !== "running" || old.leaseOwner !== owner) return false;
      this.#db.prepare("UPDATE compression_jobs SET status='pending',lease_owner=NULL,lease_until=NULL,attempts=max(0,attempts-1),last_error=?,updated_at=? WHERE side_id=? AND id=?")
        .run(text(reason, "compression delay", 8192), new Date(now).toISOString(), this.#actorSideId, id);
      this.#db.prepare("UPDATE memory_job_payloads SET next_attempt_at=? WHERE job_id=?").run(now + 60_000, id);
      return true;
    });
  }
  failCompression(id: string, owner: string, error: string, now = Date.now()): boolean {
    return this.#transaction(() => {
      const old = this.readCompressionJob(id);
      if (old.status !== "running" || old.leaseOwner !== owner) return false;
      this.#db.prepare("UPDATE compression_jobs SET status='failed',lease_owner=NULL,lease_until=NULL,last_error=?,updated_at=? WHERE side_id=? AND id=?")
        .run(text(error, "compression error", 8192), new Date(now).toISOString(), this.#actorSideId, id);
      this.#db.prepare("UPDATE memory_job_payloads SET next_attempt_at=? WHERE job_id=?")
        .run(now + Math.min(3_600_000, 30_000 * 2 ** Math.min(old.attempts - 1, 7)), id);
      return true;
    });
  }
  /** No hot DB access: publishing cannot enqueue a main-agent wakeup. */
  publishCompression(claim: ClaimedCompression, owner: string, input: EpisodeInput, notes: NoteInput[], now = Date.now()): MemoryEpisode {
    return this.#transaction(() => {
      const current = this.readCompressionJob(claim.job.id);
      const payload = this.#db.prepare("SELECT snapshot_revision,payload_json FROM memory_job_payloads WHERE job_id=?").get(current.id);
      if (current.status !== "running" || current.leaseOwner !== owner || !current.leaseUntil || Date.parse(current.leaseUntil) <= now ||
          Number(payload?.snapshot_revision) !== claim.revision || this.memoryRevision() !== claim.revision) throw new Error("Stale compression lease or memory revision");
      const evidence: MemoryEvidence[] = JSON.parse(String(payload!.payload_json));
      const allowed = new Set(evidence.flatMap(e => e.sourceRefs.map(sourceFingerprint)));
      for (const record of [input, ...notes]) {
        const refs = sourceRefs(record.sourceRefs);
        if (!refs.length || refs.some(ref => !allowed.has(sourceFingerprint(ref)))) throw new Error("Compression source outside claimed evidence");
        this.#assertSourcesAllowed(refs);
      }
      // Check ALL request evidence, not just citations selected by an untrusted model.
      this.#assertSourcesAllowed(evidence.flatMap(e => e.sourceRefs));
      const episode = this.#insertEpisode(input, 1);
      for (const note of notes) this.#insertNote(note);
      this.#db.prepare("UPDATE compression_jobs SET status='done',lease_owner=NULL,lease_until=NULL,last_error=NULL,updated_at=? WHERE side_id=? AND id=?")
        .run(new Date(now).toISOString(), this.#actorSideId, current.id);
      return episode;
    });
  }
  pipelineStatus() {
    const counts = Object.fromEntries(this.#db.prepare("SELECT status,count(*) AS n FROM compression_jobs WHERE side_id=? GROUP BY status")
      .all(this.#actorSideId).map(row => [String(row.status), Number(row.n)]));
    const sources = this.#db.prepare("SELECT * FROM side_memory_collection WHERE side_id=? ORDER BY source_key LIMIT 100").all(this.#actorSideId)
      .map(row => this.checkpoint(String(row.source_key)));
    const jobs = this.#db.prepare(`SELECT j.id,j.status,j.model_profile,j.attempts,j.last_error,j.lease_until,p.next_attempt_at
      FROM compression_jobs j LEFT JOIN memory_job_payloads p ON p.job_id=j.id WHERE j.side_id=? AND j.status<>'done' ORDER BY j.created_at LIMIT 30`)
      .all(this.#actorSideId);
    return { counts: { pending: 0, running: 0, done: 0, failed: 0, ...counts }, jobs, sources,
      unbatched: Number(this.#db.prepare("SELECT count(*) AS n FROM side_memory_evidence WHERE side_id=? AND job_id IS NULL").get(this.#actorSideId)!.n) };
  }
  /** One receipt per binding, regardless of later summary changes; keeps the first hash/time. */
  recordInjection(input: InjectionKey): boolean {
    const key = injectionKey(input);
    return this.#db.prepare("INSERT INTO side_memory_injections(side_id,binding_generation,session_id,snapshot_hash,injected_at) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING")
      .run(this.#actorSideId, key.bindingGeneration, key.sessionId, key.snapshotHash, new Date().toISOString()).changes > 0;
  }
  readInjection(input: InjectionBinding): MemoryInjection | null {
    object(input, ["bindingGeneration", "sessionId"], "injection binding");
    const generation = integer(input.bindingGeneration, "bindingGeneration"), session = text(input.sessionId, "sessionId", 256);
    const row = this.#db.prepare("SELECT * FROM side_memory_injections WHERE side_id=? AND binding_generation=? AND session_id=?")
      .get(this.#actorSideId, generation, session);
    return row ? injection(row) : null;
  }
  listInjections(options: MemoryPageOptions = {}): MemoryPage<MemoryInjection> {
    object(options, ["limit", "offset"], "injection list options");
    return this.#page("side_memory_injections", "", options, injection);
  }

  /** Deterministic JSON pack. Budget covers JSON.stringify(pack), including metadata and index;
   * four UTF-16 characters/token is an estimate, NOT a tokenizer guarantee. Oversized records
   * are omitted whole and can be expanded by ID. Index pages require an unchanged snapshot. */
  buildHandoffPack(sideId: string, liveTasks: readonly MemoryLiveTask[], options: HandoffPackOptions = {}): HandoffPack {
    if (sideId !== this.#actorSideId) throw new Error("Pack sideId does not match bound actor side");
    object(options, ["tokenBudget", "commitSummaries", "indexOffset", "indexLimit"], "pack options");
    const tokenBudget = integer(options.tokenBudget ?? 2500, "tokenBudget", 256, 100000), maxChars = tokenBudget * 4;
    const indexOffset = integer(options.indexOffset ?? 0, "indexOffset"), indexLimit = integer(options.indexLimit ?? 50, "indexLimit", 1, 100);
    if (!Array.isArray(liveTasks)) throw new Error("liveTasks must come from the trusted HandoffStore");
    const taskIds = new Set<number>();
    const tasks: MemoryPackTask[] = [];
    for (const task of liveTasks) {
      integer(task.id, "live task id", 1);
      if (taskIds.has(task.id)) throw new Error("Duplicate live task id");
      if (task.creator?.id !== sideId && task.assignee?.id !== sideId) throw new Error("Live task not visible to bound actor side");
      taskIds.add(task.id);
      choice(task.state, ["open", "completed", "closed", "cancelled"], "live task state");
      if (task.state === "closed" || task.state === "cancelled") continue;
      tasks.push({ id: task.id, creatorSideId: task.creator.id, assigneeSideId: task.assignee.id, subject: task.subject, state: task.state,
        priority: task.priority, block: task.block, items: task.items, commit: task.commit, summary: task.summary, integration: task.integration });
    }
    tasks.sort((a, b) => a.id - b.id);
    if (options.commitSummaries !== undefined && !Array.isArray(options.commitSummaries)) throw new Error("Invalid commitSummaries");
    const commitKeys = new Set<string>();
    const commits = (options.commitSummaries ?? []).map(entry => {
      object(entry, ["taskId", "commitOid", "subject"], "commit summary");
      const taskId = integer(entry.taskId, "commit taskId", 1);
      if (!taskIds.has(taskId)) throw new Error("Commit task must be in the participant-visible liveTasks input");
      sourceRefs([{ kind: "commit", taskId, commitOid: entry.commitOid }]);
      const key = `${taskId}:${entry.commitOid}`;
      if (commitKeys.has(key)) throw new Error("Duplicate commit summary");
      commitKeys.add(key);
      return { taskId, commitOid: entry.commitOid, subject: text(entry.subject, "commit subject", 8192) };
    }).sort((a, b) => a.taskId - b.taskId || compare(a.commitOid, b.commitOid));
    const notes = this.#db.prepare("SELECT * FROM side_memory_notes WHERE side_id=? AND status='active' ORDER BY created_at DESC,id DESC").all(this.#actorSideId).map(note);
    const episodes = this.#db.prepare("SELECT * FROM side_memory_episodes WHERE side_id=? AND superseded_by IS NULL AND forgotten_at IS NULL ORDER BY created_at DESC,id DESC").all(this.#actorSideId).map(episode);
    const sections: HandoffPackSections = { roleNotes: notes.filter(n => n.kind === "role"), liveTasks: tasks, episodes, commits, longTermNotes: notes.filter(n => n.kind !== "role") };
    const names = Object.keys(sections) as HandoffPackSection[];
    const candidates = names.flatMap(section => sections[section].map(value => ({ section, value, id: "id" in value ? value.id : `${value.taskId}:${value.commitOid}` })));
    const pack: HandoffPack = {
      version: 1, sideId, taskStateSource: "liveTasks", budget: { tokenBudget, maxChars, serializedChars: 0, approximateTokens: 0 },
      sections: { roleNotes: [], liveTasks: [], episodes: [], commits: [], longTermNotes: [] },
      omitted: Object.fromEntries(names.map(name => [name, sections[name].length])) as HandoffPack["omitted"],
      // Worst-case pagination metadata makes content selection independent of index page/limit.
      index: { entries: [], offset: Number.MAX_SAFE_INTEGER, total: candidates.length, nextOffset: Number.MAX_SAFE_INTEGER, remaining: candidates.length },
    };
    const size = (): number => {
      // Reach the fixed point, since the character count itself is serialized.
      for (;;) {
        const chars = JSON.stringify(pack).length, approximateTokens = Math.ceil(chars / 4);
        if (chars === pack.budget.serializedChars && approximateTokens === pack.budget.approximateTokens) return chars;
        pack.budget.serializedChars = chars; pack.budget.approximateTokens = approximateTokens;
      }
    };
    const contentLimit = maxChars - Math.min(2048, Math.floor(maxChars / 4));
    const omitted: HandoffPackIndexEntry[] = [];
    for (const candidate of candidates) {
      const bucket = pack.sections[candidate.section] as unknown[];
      bucket.push(candidate.value); pack.omitted[candidate.section]--;
      pack.index.total--; pack.index.remaining--;
      if (size() > contentLimit) {
        bucket.pop(); pack.omitted[candidate.section]++;
        pack.index.total++; pack.index.remaining++;
        omitted.push({ section: candidate.section, id: candidate.id });
      }
    }
    if (indexOffset > omitted.length) throw new Error("indexOffset exceeds omitted index total");
    pack.index = { entries: [], offset: indexOffset, total: omitted.length, nextOffset: indexOffset < omitted.length ? indexOffset : null, remaining: omitted.length - indexOffset };
    for (const entry of omitted.slice(indexOffset, indexOffset + indexLimit)) {
      pack.index.entries.push(entry);
      pack.index.remaining--; pack.index.nextOffset = pack.index.remaining ? indexOffset + pack.index.entries.length : null;
      if (size() > maxChars) {
        pack.index.entries.pop(); pack.index.remaining++;
        pack.index.nextOffset = indexOffset + pack.index.entries.length;
        break;
      }
    }
    if (size() > maxChars || (pack.index.remaining > 0 && pack.index.entries.length === 0)) throw new Error("tokenBudget too small for metadata and one index entry");
    // Do not expose references into the caller's trusted live snapshot.
    return JSON.parse(JSON.stringify(pack)) as HandoffPack;
  }
}
function compare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
