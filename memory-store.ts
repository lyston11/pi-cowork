import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openVersionedDatabase, installSqlSchema } from "./database.ts";
import { MemorySources } from "./memory-sources.ts";
import { MemoryRecords } from "./memory-records.ts";
import { MemoryJobs } from "./memory-jobs.ts";
import { text, integer, object, choice, sourceRefs, injectionKey, pageOptions, iso } from "./memory-validation.ts";
import type * as T from "./memory-types.ts";
import type { HandoffPack, HandoffPackOptions, HandoffPackSections, HandoffPackSection, HandoffPackIndexEntry, MemoryLiveTask, MemoryPackTask, MemoryNote, MemoryEpisode } from "./memory-types.ts";
export type * from "./memory-types.ts";

export interface MemoryStoreOptions { readOnly?: boolean; create?: boolean; channelId?: string; environment?: T.MemoryEnvironment; binding?: { sessionId: string; bindingGeneration: number } }
/** Capability is fixed to channel + side. No session/display-name ownership and no hot DB writes. */
export class MemoryStore {
  readonly dbPath: string;
  #db: DatabaseSync;
  #actorSideId: string;
  #closed = false;
  #sources: MemorySources;
  #records: MemoryRecords;
  readonly jobs: MemoryJobs;
  get actorSideId(): string { return this.#actorSideId; }
  get channelId(): string { return String(this.#db.prepare("SELECT channel_id FROM db_meta WHERE singleton=1").get()!.channel_id); }
  constructor(channelRootDir: string, actorSideId: string, options: MemoryStoreOptions = {}) {
    this.#actorSideId = text(actorSideId, "actorSideId", 256);
    this.dbPath = join(channelRootDir, "pi-handoff", "memory.sqlite");
    this.#db = openVersionedDatabase(this.dbPath, { family: "cowork-memory", version: 3, channelId: options.channelId ?? basename(channelRootDir),
      readOnly: options.readOnly, create: options.create, initialize: db => installSqlSchema(db, "memory") });
    this.#sources = new MemorySources(this.#db, this.#actorSideId);
    this.#records = new MemoryRecords(this.#db, this.#actorSideId, this.#sources, options.environment);
    this.jobs = new MemoryJobs(this.#db, this.#actorSideId, {
      insertEpisode: (input, origin) => this.#records.insertEpisode(input, origin),
      insertNote: (input, origin) => this.#records.insertNote(input, origin),
      readEpisode: id => this.#records.readEpisode(id),
      isSourceForgotten: ref => this.#sources.isForgotten(ref),
    }, options.binding);
  }
  statistics() {
    const rows=this.#db.prepare("SELECT record_type,count(*) AS n FROM memory_records WHERE side_id=? GROUP BY record_type").all(this.#actorSideId);
    return { storedRecords: Object.fromEntries(rows.map(r=>[String(r.record_type),Number(r.n)])), visibleTotal: null, totalExact: false };
  }
  close(): void { if (!this.#closed) { this.#db.close(); this.#closed = true; } }
  createEpisode(input: T.EpisodeInput) { return this.#records.createEpisode(input); }
  readEpisode(id: string, options: { includeInactive?: boolean } = {}) { return this.#records.readEpisode(id, options); }
  updateEpisode(id: string, patch: Partial<T.EpisodeInput>) { return this.#records.updateEpisode(id, patch); }
  supersedeEpisode(id: string, replacementId: string) { return this.#records.supersedeEpisode(id, replacementId); }
  forgetEpisode(id: string) { return this.#records.forgetEpisode(id); }
  listEpisodes(options: T.MemoryListOptions = {}) { return this.#records.listEpisodes(options); }
  createNote(input: T.NoteInput) { return this.#records.createNote(input); }
  readNote(id: string, options: { includeInactive?: boolean } = {}) { return this.#records.readNote(id, options); }
  updateNote(id: string, patch: Partial<T.NoteInput>) { return this.#records.updateNote(id, patch); }
  supersedeNote(id: string, replacementId: string) { return this.#records.supersedeNote(id, replacementId); }
  forgetNote(id: string) { return this.#records.forgetNote(id); }
  listNotes(options: T.MemoryListOptions = {}) { return this.#records.listNotes(options); }
  query(input: T.MemoryQuery = {}) { return this.#records.query(input); }
  recordVerification(input: T.VerificationInput) { return this.#records.recordVerification(input); }
  verificationTarget(id: string) { return this.#records.verificationTarget(id); }
  readRecord(id: string, version?: number) { return this.#records.readRecord(id, version); }
  listSourceTombstones(options: T.MemoryPageOptions = {}) { return this.#records.listSourceTombstones(options); }
  putCursor(input: T.CursorInput) { return this.#sources.putCursor(input); }
  readCursor(input: T.CursorKey) { return this.#sources.readCursor(input); }
  listCursors(options: T.MemoryPageOptions = {}) { return this.#sources.listCursors(options); }
  deleteCursor(input: T.CursorKey) { return this.#sources.deleteCursor(input); }
  checkpoint(key: string) { return this.#sources.checkpoint(key); }
  collectionGap(key: string, gap: string | null) { return this.#sources.collectionGap(key, gap); }
  readEvidence(id: string) { return this.#sources.readEvidence(id); }
  ingestEvidence(records: T.MemoryEvidence[], progress?: { key: string; expectedOffset: number; offset: number; identity?: string }, cursorInput?: T.CursorInput) { return this.#sources.ingestEvidence(records, progress, cursorInput); }
  isSourceForgotten(ref: T.MemorySourceRef): boolean { return this.#sources.isForgotten(ref); }
  createCompressionJob(input: T.CompressionJobInput) { return this.jobs.createCompressionJob(input); }
  readCompressionJob(id: string) { return this.jobs.readCompressionJob(id); }
  listCompressionJobs(options: T.MemoryPageOptions = {}) { return this.jobs.listCompressionJobs(options); }
  updateCompressionJob(id: string, patch: T.CompressionJobPatch) { return this.jobs.updateCompressionJob(id, patch); }
  deleteCompressionJob(id: string) { return this.jobs.deleteCompressionJob(id); }
  prepareCompression(profile: string, debounceMs: number, maxBytes: number, now = Date.now()) { return this.jobs.prepareCompression(profile, debounceMs, maxBytes, now); }
  claimCompression(owner: string, maxAttempts: number, leaseMs: number, now = Date.now(), modelProfile?: string) { return this.jobs.claimCompression(owner, maxAttempts, leaseMs, now, modelProfile); }
  deferCompression(id: string, owner: string, reason: string, now = Date.now()) { return this.jobs.deferCompression(id, owner, reason, now); }
  failCompression(id: string, owner: string, error: string, now = Date.now()) { return this.jobs.failCompression(id, owner, error, now); }
  publishCompression(claim: T.ClaimedCompression, owner: string, input: T.EpisodeInput, notes: T.NoteInput[], now = Date.now()) { return this.jobs.publishCompression(claim, owner, input, notes, now); }
  pipelineStatus() { return this.jobs.pipelineStatus(); }
  /** Compatibility diagnostic only; publication uses targeted manifest CAS, never this aggregate. */
  memoryRevision(): number { return Number(this.#db.prepare("SELECT coalesce(sum(revision),0) AS n FROM memory_records WHERE side_id=?").get(this.#actorSideId)!.n); }
  recordInjection(input: T.InjectionKey): boolean {
    const key = injectionKey(input);
    return this.#sources.atomic(() => this.#db.prepare("INSERT INTO memory_injections VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING")
      .run(this.#actorSideId, key.bindingGeneration, key.sessionId, key.snapshotHash, Date.now()).changes > 0);
  }
  readInjection(input: T.InjectionBinding): T.MemoryInjection | null {
    object(input, ["bindingGeneration", "sessionId"], "injection binding");
    const row = this.#db.prepare("SELECT * FROM memory_injections WHERE side_id=? AND binding_generation=? AND session_id=?")
      .get(this.#actorSideId, integer(input.bindingGeneration, "bindingGeneration"), text(input.sessionId, "sessionId", 256));
    return row ? { sideId: this.#actorSideId, bindingGeneration: Number(row.binding_generation), sessionId: String(row.session_id), snapshotHash: String(row.snapshot_hash), injectedAt: iso(row.injected_at_ms) } : null;
  }
  listInjections(options: T.MemoryPageOptions = {}): T.MemoryPage<T.MemoryInjection> {
    object(options, ["limit", "offset"], "injection list options"); const { limit, offset } = pageOptions(options);
    const total = Number(this.#db.prepare("SELECT count(*) AS n FROM memory_injections WHERE side_id=?").get(this.#actorSideId)!.n);
    const rows = this.#db.prepare("SELECT * FROM memory_injections WHERE side_id=? ORDER BY injected_at_ms,binding_generation,session_id LIMIT ? OFFSET ?").all(this.#actorSideId, limit, offset);
    return { items: rows.map(row => ({ sideId: this.#actorSideId, bindingGeneration: Number(row.binding_generation), sessionId: String(row.session_id), snapshotHash: String(row.snapshot_hash), injectedAt: iso(row.injected_at_ms) })), total, nextOffset: offset + rows.length < total ? offset + rows.length : null };
  }
  /** Deterministic JSON pack. Budget covers JSON.stringify(pack), including metadata and index;
   * four UTF-16 characters/token is an estimate, NOT a tokenizer guarantee. Oversized records
   * are omitted whole and can be expanded by ID. Index pages require an unchanged snapshot. */
  buildHandoffPack(sideId: string, liveTasks: readonly MemoryLiveTask[], options: HandoffPackOptions = {}): HandoffPack {
    if (sideId !== this.#actorSideId) throw new Error("Pack sideId does not match bound actor side");
    object(options, ["tokenBudget", "commitSummaries", "indexOffset", "indexLimit", "liveInputTruncated"], "pack options");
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
    const notePage = this.query({ type: "knowledge", limit: 100 });
    const episodePage = this.query({ type: "episode", limit: 100 });
    const notes = notePage.items as MemoryNote[], episodes = episodePage.items as MemoryEpisode[];
    const sections: HandoffPackSections = { roleNotes: notes.filter(n => n.kind === "role"), liveTasks: tasks, episodes, commits,
      longTermNotes: notes.filter(n => n.kind !== "role" && n.kind !== "fact"), verifiedFacts: notes.filter(n => n.kind === "fact" && n.verificationState === "verified") };
    const names = Object.keys(sections) as HandoffPackSection[];
    const candidates = names.flatMap(section => sections[section].map(value => ({ section, value, id: "id" in value ? value.id : `${value.taskId}:${value.commitOid}` })));
    const pack: HandoffPack = {
      version: 1, sideId, taskStateSource: "liveTasks", coverage: { complete: !notePage.nextCursor && !episodePage.nextCursor && !options.liveInputTruncated, candidateLimit: 200, moreRecords: !!notePage.nextCursor || !!episodePage.nextCursor, liveInputTruncated: options.liveInputTruncated ?? false }, budget: { tokenBudget, maxChars, serializedChars: 0, approximateTokens: 0 },
      sections: { roleNotes: [], liveTasks: [], episodes: [], commits: [], longTermNotes: [], verifiedFacts: [] },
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
