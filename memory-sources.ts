import { randomUUID } from "node:crypto";
import { assertDatabaseVersion } from "./database.ts";
import type { DatabaseSync } from "node:sqlite";
import type { MemorySourceRef, MemoryEvidence, MemoryCheckpoint, CursorInput, CursorKey, ContextSourceCursor, MemoryPageOptions, MemoryPage } from "./memory-types.ts";
import { canonical, hash, sourceFingerprint, canonicalSource, barrierAliases, legacyHostCollectionKeys, sourceRefs, text, integer, object, ranges, cursorKey, pageOptions, iso, type Row } from "./memory-validation.ts";
import { sourceBarrier, resolveRecord, inspectGraph, recordBarrier } from "./memory-graph.ts";

export class MemorySources {
  readonly db: DatabaseSync; readonly side: string;
  constructor(db: DatabaseSync, side: string) { this.db=db; this.side=side; }
  atomic<T>(body: () => T): T {
    assertDatabaseVersion(this.db,{family:"cowork-memory",version:3});
    if (this.db.isTransaction) return body();
    this.db.exec("BEGIN IMMEDIATE"); try { assertDatabaseVersion(this.db,{family:"cowork-memory",version:3}); const result = body(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  isForgotten(ref: MemorySourceRef): boolean {
    const checked = sourceRefs([ref])[0];
    if (this.db.prepare("SELECT 1 FROM memory_tombstones WHERE side_id=? AND fingerprint_version=1 AND fingerprint=?").get(this.side, sourceFingerprint(checked))) return true;
    if (checked.kind === "event" && this.db.prepare("SELECT 1 FROM memory_tombstones WHERE side_id=? AND fingerprint_version=1 AND fingerprint=?")
      .get(this.side, sourceFingerprint({ kind: "task", taskId: checked.taskId }))) return true;
    if (checked.kind === "record" || checked.kind === "episode" || checked.kind === "note") {
      const node = resolveRecord(this.db, this.side, checked.id, checked.kind === "record" ? undefined : checked.kind === "note" ? "knowledge" : "episode", checked.kind === "record" ? checked.version : undefined);
      return inspectGraph(this.db, this.side, node).blockedAt !== null;
    }
    if (checked.kind === "evidence") {
      const row = this.db.prepare("SELECT source_id FROM evidence_snapshots WHERE side_id=? AND evidence_id=?").get(this.side, checked.id);
      if (!row) throw new Error("Memory source not found or not visible");
      return sourceBarrier(this.db, this.side, String(row.source_id)) !== null;
    }
    const row = this.db.prepare(`SELECT source_id FROM memory_sources WHERE side_id=? AND fingerprint_version=1 AND fingerprint=?
      UNION SELECT source_id FROM source_barrier_aliases WHERE side_id=? AND fingerprint_version=1 AND fingerprint=? LIMIT 1`)
      .get(this.side, sourceFingerprint(checked), this.side, sourceFingerprint(checked));
    return !!row && sourceBarrier(this.db, this.side, String(row.source_id)) !== null;
  }
  /** Trusted host snapshot insertion. Never reads external paths or infers authorization. */
  snapshot(kind: string, key: string, ref: Row, payload: Row, options: { taskId?: number; streamId?: string; start?: number; end?: number; aliases?: MemorySourceRef[]; referenceOnly?: boolean } = {}): string {
    if (!this.db.isTransaction) throw new Error("Source snapshot requires a transaction");
    text(key, "source key", 8192);
    const serialized = canonical(payload);
    if (Buffer.byteLength(serialized) > 65536) throw new Error("Evidence payload too large");
    const fingerprint = hash(["memory-source-v2", kind, key]);
    let row = this.db.prepare("SELECT * FROM memory_sources WHERE side_id=? AND kind=? AND canonical_key=?").get(this.side, kind, key) as Row | undefined;
    if (!row) {
      const id = randomUUID();
      this.db.prepare(`INSERT INTO memory_sources(side_id,source_id,kind,canonical_key,fingerprint_version,fingerprint,source_ref_json,created_at_ms)
        VALUES(?,?,?,?,2,?,?,?)`).run(this.side, id, kind, key, fingerprint, canonical(ref), Date.now());
      row = this.db.prepare("SELECT * FROM memory_sources WHERE side_id=? AND source_id=?").get(this.side, id) as Row;
    }
    const sourceId = String(row.source_id);
    for (const alias of options.aliases ?? []) this.db.prepare(`INSERT INTO source_barrier_aliases(side_id,source_id,fingerprint_version,fingerprint,reason)
      VALUES(?,?,1,?,'legacy_coverage') ON CONFLICT DO NOTHING`).run(this.side, sourceId, sourceFingerprint(alias));
    if (sourceBarrier(this.db, this.side, sourceId) !== null) throw new Error("Memory source was forgotten; replay blocked");
    const current = this.db.prepare("SELECT * FROM evidence_snapshots WHERE side_id=? AND source_id=? AND source_revision=?")
      .get(this.side, sourceId, row.current_revision ?? 0);
    // Reference-only manual citations must not overwrite an observed source with a placeholder.
    if (current && options.referenceOnly) return String(current.evidence_id);
    const taskId = options.taskId ?? null;
    const contentHash = hash({ payload, taskId });
    if (current?.content_hash === contentHash) return String(current.evidence_id);
    const revision = Number(row.current_revision ?? 0) + 1, evidenceId = randomUUID();
    this.db.prepare(`INSERT INTO evidence_snapshots(side_id,evidence_id,source_id,source_revision,task_id,stream_id,start_position,end_position,payload_version,redaction_version,payload_json,content_hash,observed_at_ms)
      VALUES(?,?,?,?,?,?,?,?,1,1,?,?,?)`).run(this.side, evidenceId, sourceId, revision, taskId, options.streamId ?? null, options.streamId ? options.start ?? 0 : null,
        options.streamId ? options.end ?? 0 : null, serialized, contentHash, Date.now());
    this.db.prepare("UPDATE memory_sources SET current_revision=?,revision=revision+1 WHERE side_id=? AND source_id=?").run(revision, this.side, sourceId);
    return evidenceId;
  }
  external(ref: MemorySourceRef, payload?: Row, stream?: { streamId: string; start: number; end: number; identity: string }): string {
    if (["record", "episode", "note", "evidence"].includes(ref.kind)) throw new Error("External source required");
    const external = ref as Exclude<MemorySourceRef, {kind:"record"|"episode"|"note"|"evidence"}>;
    if (this.isForgotten(external)) throw new Error("Memory source was forgotten; replay blocked");
    let identity: unknown = canonicalSource(external);
    if (external.kind === "commit" && external.ledgerId) identity = { kind: "commit", ledgerId: external.ledgerId, commitOid: external.commitOid };
    if (external.kind === "message" && external.messageId.startsWith("byte:") && stream) identity = { ...canonicalSource(external), streamIdentity: stream.identity };
    const aliases = barrierAliases(external);
    const taskId = (external.kind === "task" || external.kind === "event" || external.kind === "commit") ? external.taskId : undefined;
    return this.snapshot(external.kind, canonical(identity), external as unknown as Row, payload ?? { referenceOnly: true, sourceRefs: [external] },
      { aliases, referenceOnly: payload === undefined, taskId, ...(stream ?? {}) });
  }
  readEvidence(id: string): MemoryEvidence {
    const row = this.db.prepare("SELECT * FROM evidence_snapshots WHERE side_id=? AND evidence_id=?").get(this.side, text(id, "evidence id", 128));
    if (!row || sourceBarrier(this.db, this.side, String(row.source_id)) !== null) throw new Error("Memory source not found or not visible");
    return { ...JSON.parse(String(row.payload_json)), evidenceId: id };
  }
  private legacyCheckpoint(key: string): Row | undefined {
    const direct=this.db.prepare("SELECT * FROM source_streams WHERE side_id=? AND stream_key=? AND state='gap'").get(this.side,`legacy:collection:${key}`) as Row|undefined;
    if(direct)return direct;
    if(!key.startsWith("host:"))return undefined;
    const rows=this.db.prepare("SELECT * FROM source_streams WHERE side_id=? AND source_kind='host_log' AND state='gap' AND stream_key LIKE 'legacy:%' ORDER BY stream_key LIMIT 101").all(this.side) as Row[];
    const match=rows.find(row=>{
      const locator=JSON.parse(String(row.locator_json)),c=locator.cursor;
      return locator.collection?.some((v:Row)=>v.source_key===key) || c && legacyHostCollectionKeys(c.host_kind,c.session_id,c.log_path).includes(key);
    });
    if(!match && rows.length>100)throw new Error("MIGRATED_STREAM_REQUIRES_REVIEW: legacy cursor lookup bound reached; collection is not authorized");
    return match;
  }
  checkpoint(key: string): MemoryCheckpoint {
    text(key, "source key", 4096);
    const row = this.db.prepare("SELECT * FROM source_streams WHERE side_id=? AND stream_key=? AND state<>'retired'").get(this.side, key) ?? this.legacyCheckpoint(key);
    return { key, offset: Number(row?.position ?? 0), identity: String(row?.source_identity ?? ""), gap: row?.gap_code as string ?? null, updatedAt: row ? iso(row.updated_at_ms) : "" };
  }
  private stream(key: string, identity: string, cursor?: CursorInput): Row {
    let row = this.db.prepare("SELECT * FROM source_streams WHERE side_id=? AND stream_key=? AND state<>'retired'").get(this.side, key) as Row | undefined;
    if (row && row.source_identity !== identity) {
      if (row.source_identity !== "" || Number(row.position) !== 0) throw new Error("Source identity changed; retained cursor requires review");
      this.db.prepare("UPDATE source_streams SET state='retired',gap_code=NULL,revision=revision+1,updated_at_ms=? WHERE side_id=? AND stream_id=?").run(Date.now(), this.side, String(row.stream_id));
      row = undefined;
    }
    if (row) return row;
    const id = randomUUID(), generation = Number(this.db.prepare("SELECT coalesce(max(generation),0)+1 AS n FROM source_streams WHERE side_id=? AND stream_key=?").get(this.side, key)!.n);
    const sourceKind = cursor ? "host_log" : key === "task-feed:tasks" ? "task_created" : key === "task-feed:events" ? "task_events" : key === "task-feed:commits" ? "commit_changes" : "manual";
    this.db.prepare(`INSERT INTO source_streams(side_id,stream_id,stream_key,generation,source_kind,cursor_kind,session_id,host_kind,source_identity,locator_json,state,updated_at_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?,'ready',?)`).run(this.side,id,key,generation,sourceKind,cursor ? "byte" : "sequence",cursor?.sessionId ?? null,cursor?.hostKind ?? null,identity,
      canonical(cursor ? {logPath:cursor.logPath,lastMessageId:cursor.lastMessageId ?? null,cursor:true} : {}),Date.now());
    return this.db.prepare("SELECT * FROM source_streams WHERE side_id=? AND stream_id=?").get(this.side,id) as Row;
  }
  collectionGap(key: string, gap: string | null): void {
    text(key,"source key",4096); if (gap !== null) text(gap,"source gap",1024);
    this.atomic(() => {
      const prior=this.checkpoint(key), row=this.stream(key,prior.identity);
      this.db.prepare("UPDATE source_streams SET state=?,gap_code=?,revision=revision+1,updated_at_ms=? WHERE side_id=? AND stream_id=?")
        .run(gap === null ? "ready" : "gap",gap,Date.now(),this.side,String(row.stream_id));
    });
  }
  ingestEvidence(records: MemoryEvidence[], progress?: {key:string;expectedOffset:number;offset:number;identity?:string}, cursorInput?: CursorInput): boolean {
    if (!Array.isArray(records) || records.length>100) throw new Error("Invalid evidence batch");
    const clean = records.map(record => {
      object(record,["key","content","sourceRefs","milestone","range","taskId"],"evidence");
      const refs=sourceRefs(record.sourceRefs);
      if (!refs.length || refs.some(r => ["record","episode","note","evidence"].includes(r.kind))) throw new Error("Evidence requires external sources");
      return {key:text(record.key,"evidence key",4096),content:text(record.content,"evidence content",8192),sourceRefs:refs,milestone:record.milestone===true,
        ...(record.range ? {range:ranges([record.range])[0]} : {}), ...(record.taskId === undefined ? {} : {taskId:integer(record.taskId,"taskId",1)})};
    });
    if(Buffer.byteLength(JSON.stringify(clean))>96*1024) throw new Error("Evidence batch too large");
    return this.atomic(() => {
      let stream: Row | undefined;
      if(progress){
        object(progress,["key","expectedOffset","offset","identity"],"progress");
        text(progress.key,"source key",4096); integer(progress.expectedOffset,"expected offset");integer(progress.offset,"offset",progress.expectedOffset);
        if(this.legacyCheckpoint(progress.key))throw new Error("MIGRATED_STREAM_REQUIRES_REVIEW: retained legacy watermark must be explicitly reconciled before collection");
        const previous=this.checkpoint(progress.key);
        if(previous.offset!==progress.expectedOffset)return false;
        stream=this.stream(progress.key,text(progress.identity ?? "","source identity",4096,true),cursorInput);
      }
      for(const record of clean){
        if(record.sourceRefs.some(ref=>this.isForgotten(ref)))continue;
        const span=stream ? {streamId:String(stream.stream_id),identity:String(stream.source_identity),start:progress!.expectedOffset,end:progress!.offset}:undefined;
        // Each external identity receives the complete input snapshot, retaining every forget dependency.
        const evidenceId=this.external(record.sourceRefs[0],record,span);
        const sourceId=String(this.db.prepare("SELECT source_id FROM evidence_snapshots WHERE side_id=? AND evidence_id=?").get(this.side,evidenceId)!.source_id);
        for(const ref of record.sourceRefs.slice(1).flatMap(barrierAliases))this.db.prepare("INSERT INTO source_barrier_aliases VALUES(?,?,1,?,'legacy_coverage') ON CONFLICT DO NOTHING").run(this.side,sourceId,sourceFingerprint(ref));
      }
      if(stream)this.db.prepare("UPDATE source_streams SET position=?,revision=revision+1,state='ready',gap_code=NULL,updated_at_ms=? WHERE side_id=? AND stream_id=?")
        .run(progress!.offset,Date.now(),this.side,String(stream.stream_id));
      if(cursorInput)this.putCursor(cursorInput);
      return true;
    });
  }
  putCursor(input: CursorInput): ContextSourceCursor {
    object(input,["sessionId","hostKind","logPath","byteOffset","lastMessageId"],"cursor");
    const clean={...cursorKey(input),byteOffset:integer(input.byteOffset,"byteOffset"),lastMessageId:input.lastMessageId==null?null:text(input.lastMessageId,"lastMessageId",256)};
    if(!["pi","desktop","desktop-ssh","antigravity"].includes(clean.hostKind))throw new Error("Invalid hostKind");
    return this.atomic(()=>{
      const key=`cursor:${hash(cursorKey(clean))}`,row=this.stream(key,"registered-cursor",clean);
      if(clean.byteOffset<Number(row.position))throw new Error("Cursor position cannot move backwards");
      this.db.prepare("UPDATE source_streams SET position=?,locator_json=?,revision=revision+1,updated_at_ms=? WHERE side_id=? AND stream_id=?")
        .run(clean.byteOffset,canonical({logPath:clean.logPath,lastMessageId:clean.lastMessageId,cursor:true}),Date.now(),this.side,String(row.stream_id));
      return this.readCursor(clean);
    });
  }
  private cursor(row: Row):ContextSourceCursor{
    const locator=JSON.parse(String(row.locator_json)),legacy=locator.cursor && typeof locator.cursor==='object' ? locator.cursor : undefined;
    return {sideId:this.side,sessionId:String(row.session_id),hostKind:String(row.host_kind),logPath:locator.logPath ?? legacy?.log_path,byteOffset:Number(row.position),lastMessageId:locator.lastMessageId ?? legacy?.last_message_id ?? null,updatedAt:iso(row.updated_at_ms),...(legacy?{sourceGap:String(row.gap_code??"MIGRATED_STREAM_REQUIRES_REVIEW")}:{} )};
  }
  readCursor(input:CursorKey):ContextSourceCursor{
    object(input,["sessionId","hostKind","logPath","byteOffset","lastMessageId"],"cursor key");
    const row=this.db.prepare("SELECT * FROM source_streams WHERE side_id=? AND stream_key=? AND state<>'retired'").get(this.side,`cursor:${hash(cursorKey(input))}`) as Row|undefined;
    if(!row)throw new Error("Cursor not found or not visible");return this.cursor(row);
  }
  listCursors(options:MemoryPageOptions={}):MemoryPage<ContextSourceCursor>{
    object(options,["limit","offset"],"cursor list options");const {limit,offset}=pageOptions(options);
    const total=Number(this.db.prepare("SELECT count(*) AS n FROM source_streams WHERE side_id=? AND (stream_key LIKE 'cursor:%' OR (stream_key LIKE 'legacy:cursor:%' AND source_kind='host_log')) AND state<>'retired'").get(this.side)!.n);
    const rows=this.db.prepare("SELECT * FROM source_streams WHERE side_id=? AND (stream_key LIKE 'cursor:%' OR (stream_key LIKE 'legacy:cursor:%' AND source_kind='host_log')) AND state<>'retired' ORDER BY stream_key LIMIT ? OFFSET ?").all(this.side,limit,offset) as Row[];
    return {items:rows.map(r=>this.cursor(r)),total,nextOffset:offset+rows.length<total?offset+rows.length:null};
  }
  deleteCursor(input:CursorKey):void{
    this.readCursor(input);
    this.db.prepare("UPDATE source_streams SET state='retired',gap_code=NULL,revision=revision+1,updated_at_ms=? WHERE side_id=? AND stream_key=? AND state<>'retired'")
      .run(Date.now(),this.side,`cursor:${hash(cursorKey(input))}`);
  }
}
