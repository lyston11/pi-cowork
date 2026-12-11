import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { EpisodeInput, NoteInput, MemoryEpisode, MemoryNote, MemorySourceRef, MemoryListOptions, MemoryPage, MemoryQuery, MemoryQueryPage, MemoryEnvironment, VerificationInput, MemorySourceTombstone, MemoryPageOptions } from "./memory-types.ts";
import { canonical, hash, text, integer, object, episodeInput, noteInput, episodeKeys, noteKeys, sourceRefs, sourceFingerprint, canonicalSource, mergeSources, pageOptions, inactiveOption, iso, choice, type Row } from "./memory-validation.ts";
import { resolveRecord, inspectGraph, verificationState, readScope, versionToken, scopeApplies, type RecordVersion } from "./memory-graph.ts";
import { MemorySources } from "./memory-sources.ts";
export interface ModelOrigin { jobId: string; outputIndex: number; modelProfile: string }

export class MemoryRecords {
  readonly db: DatabaseSync; readonly side: string; readonly sources: MemorySources; readonly environment: MemoryEnvironment;
  constructor(db: DatabaseSync, side: string, sources: MemorySources, environment: MemoryEnvironment = {}) { this.db=db; this.side=side; this.sources=sources; this.environment=environment; }
  private node(id: string, type?: "episode" | "knowledge", inactive = false): RecordVersion {
    const node=resolveRecord(this.db,this.side,id,type);
    if(!inactive){
      if(node.record.lifecycle!=="active" || node.record.current_version!==node.version)throw new Error("Memory not found or not visible");
      const graph=inspectGraph(this.db,this.side,node,{environment:this.environment});
      if(graph.blockedAt!==null || graph.reasons.includes("publication_incomplete"))throw new Error("Memory not found or not visible: forgotten or unpublished");
    }
    return node;
  }
  private hydrated(node:RecordVersion):MemoryEpisode|MemoryNote{
    const {record,row,recordId,version,token}=node,details=JSON.parse(String(row.details_json));
    details.scope ??= details.legacyScope; details.verifiedBy ??= details.legacyVerifiedBy; details.taskId ??= details.legacyTaskId;
    let checked:ReturnType<typeof verificationState>;
    let gap:string|undefined=details.detailsInArchive?"Legacy details retained in archive; explicit review required":undefined;
    try{checked=verificationState(this.db,this.side,node,this.environment);}catch(error){gap=error instanceof Error?error.message:"Memory provenance unavailable";checked={state:"stale",verification:null,graph:{blockedAt:null} as any};}
    const historical=version<Number(record.current_version);
    const superseded=historical?versionToken(recordId,version+1):record.superseded_by?versionToken(String(record.superseded_by),Number(this.db.prepare("SELECT current_version FROM memory_records WHERE side_id=? AND record_id=?").get(this.side,String(record.superseded_by))?.current_version ?? 1)):null;
    const blocked=checked.graph.blockedAt;
    const base={id:token,recordId,version,sideId:this.side,verificationState:checked.state,applicability:readScope(row),topicKey:record.topic_key as string|null,
      recordedBy:String(row.authored_by),...(details.claim?{claim:details.claim}:{}),...(gap?{sourceGap:gap}:{}),sourceRefs:details.sourceRefs ?? [],supersededBy:superseded,createdAt:iso(row.created_at_ms),updatedAt:iso(row.created_at_ms)};
    if(record.record_type==="episode")return {...base,taskId:details.taskId??null,role:details.role??"legacy",goal:details.goal??"Historical evidence",summaryShort:String(row.content),summaryDetail:details.summaryDetail??"",
      approach:details.approach??"",rationale:details.rationale??"",failedAttempts:details.failedAttempts??[],validation:details.validation??[],scope:details.scope??"",nextStep:details.nextStep??"",modelId:details.modelId??row.model_profile??null,
      generation:version,forgottenAt:blocked===null?null:iso(blocked)} as MemoryEpisode;
    return {...base,kind:record.knowledge_kind,content:String(row.content),scope:details.scope??"",verifiedBy:details.verifiedBy??null,status:blocked!==null?"forgotten":historical||record.lifecycle==="superseded"?"superseded":"active"} as MemoryNote;
  }
  readEpisode(id:string,options:{includeInactive?:boolean}={}):MemoryEpisode{return this.hydrated(this.node(id,"episode",inactiveOption(options))) as MemoryEpisode;}
  readNote(id:string,options:{includeInactive?:boolean}={}):MemoryNote{return this.hydrated(this.node(id,"knowledge",inactiveOption(options))) as MemoryNote;}
  readRecord(id:string,version?:number):MemoryEpisode|MemoryNote{return this.hydrated(this.node(version===undefined?id:versionToken(id,version)));}
  private edges(recordId:string,version:number,refs:MemorySourceRef[],origin?:ModelOrigin,previous?:RecordVersion):void{
    const add=(evidenceId:string|null,parentId:string|null,parentVersion:number|null,current:boolean,kind="supports")=>{
      const edgeId=hash([evidenceId,parentId,parentVersion]);
      this.db.prepare(`INSERT INTO memory_provenance(side_id,record_id,version,edge_id,evidence_id,parent_record_id,parent_version,edge_kind,require_current)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`).run(this.side,recordId,version,edgeId,evidenceId,parentId,parentVersion,kind,current?1:0);
    };
    for(const ref of refs){
      if(this.sources.isForgotten(ref))throw new Error("Memory source was forgotten; replay blocked");
      if(ref.kind==="record"||ref.kind==="episode"||ref.kind==="note"){
        const parent=this.node(ref.kind==="record"?versionToken(ref.id,ref.version):ref.id,ref.kind==="record"?undefined:ref.kind==="episode"?"episode":"knowledge");
        add(null,parent.recordId,parent.version,true);
      }else if(ref.kind==="evidence"){
        this.sources.readEvidence(ref.id);add(ref.id,null,null,true);
      }else if(origin){
        const inputs=this.db.prepare(`SELECT e.evidence_id,e.payload_json FROM memory_job_inputs i JOIN evidence_snapshots e USING(side_id,evidence_id)
          WHERE i.side_id=? AND i.job_id=? ORDER BY i.input_index DESC LIMIT 101`).all(this.side,origin.jobId);
        if(inputs.length>100)throw new Error("Compression input manifest limit");
        const matching=inputs.filter(r=>JSON.parse(String(r.payload_json)).sourceRefs?.some((x:MemorySourceRef)=>sourceFingerprint(x)===sourceFingerprint(ref)));
        if(!matching.length)throw new Error("Compression source outside claimed evidence");
        for(const input of matching)add(String(input.evidence_id),null,null,false);
      }else add(this.sources.external(ref),null,null,ref.kind!=="event"&&ref.kind!=="message");
    }
    if(previous)add(null,previous.recordId,previous.version,false,"context");
    if(!refs.length&&!previous){
      if(origin)throw new Error("Compression requires source references");
      const proof=this.sources.snapshot("assertion",`record:${recordId}:${version}`,{kind:"assertion",recordId,version},{referenceOnly:true,recordId,version,recordedBy:this.side});
      add(proof,null,null,false,"context");
    }
  }
  private insert(type:"episode"|"knowledge",input:EpisodeInput|NoteInput,origin?:ModelOrigin,previous?:RecordVersion):MemoryEpisode|MemoryNote{
    if(!this.db.isTransaction)throw new Error("Record insertion requires a transaction");
    const clean=type==="episode"?episodeInput(input as EpisodeInput):noteInput(input as NoteInput);
    const recordId=previous?.recordId??randomUUID(),version=(previous?.version??0)+1,now=Date.now();
    const details=JSON.parse(JSON.stringify(clean)),scope=clean.applicability;
    const content=type==="episode"?(clean as any).summaryShort:(clean as any).content;
    if(!previous)this.db.prepare(`INSERT INTO memory_records(side_id,record_id,record_type,knowledge_kind,topic_key,lifecycle,current_version,revision,created_at_ms)
      VALUES(?,?,?,?,?,'draft',NULL,0,?)`).run(this.side,recordId,type,type==="knowledge"?(clean as any).kind:null,type==="knowledge"?(clean as any).topicKey:null,now);
    this.db.prepare(`INSERT INTO memory_versions(side_id,record_id,version,content,payload_version,details_json,scope_kind,scope_key,conditions_json,scope_hash,content_hash,valid_from_ms,valid_until_ms,origin,authored_by,model_profile,origin_job_id,output_index,created_at_ms)
      VALUES(?,?,?,?,1,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(this.side,recordId,version,content,canonical(details),scope.kind,scope.key,canonical(scope.conditions),hash(scope),hash({content,details}),scope.validFromMs??0,scope.validUntilMs??null,
      origin?"model":"manual",this.side,origin?.modelProfile??null,origin?.jobId??null,origin?.outputIndex??null,now);
    this.edges(recordId,version,clean.sourceRefs,origin,previous);
    this.db.prepare("UPDATE memory_records SET lifecycle='active',current_version=?,revision=revision+1 WHERE side_id=? AND record_id=?").run(version,this.side,recordId);
    return this.hydrated(resolveRecord(this.db,this.side,recordId,undefined,version));
  }
  insertEpisode(input:EpisodeInput,origin?:ModelOrigin):MemoryEpisode{return this.insert("episode",input,origin) as MemoryEpisode;}
  insertNote(input:NoteInput,origin?:ModelOrigin):MemoryNote{return this.insert("knowledge",input,origin) as MemoryNote;}
  createEpisode(input:EpisodeInput):MemoryEpisode{return this.sources.atomic(()=>this.insertEpisode(input));}
  createNote(input:NoteInput):MemoryNote{return this.sources.atomic(()=>this.insertNote(input));}
  private update(id:string,type:"episode"|"knowledge",patch:Partial<EpisodeInput>|Partial<NoteInput>):MemoryEpisode|MemoryNote{
    object(patch,type==="episode"?episodeKeys:noteKeys,"memory patch");
    return this.sources.atomic(()=>{
      const old=this.node(id,type),stored=JSON.parse(String(old.row.details_json));
      if(stored.detailsInArchive)throw new Error("Legacy details require explicit archive review before editing");
      const details=Object.fromEntries(Object.entries(stored).filter(([key])=>(type==="episode"?episodeKeys:noteKeys).includes(key)));
      details.applicability=readScope(old.row);
      if(type==="knowledge" && ((patch as Partial<NoteInput>).kind!==undefined && (patch as Partial<NoteInput>).kind!==old.record.knowledge_kind ||
        (patch as Partial<NoteInput>).topicKey!==undefined && (patch as Partial<NoteInput>).topicKey!==old.record.topic_key))throw new Error("Knowledge kind/topic is immutable; create a new record and supersede");
      const supplied=patch.sourceRefs===undefined?[]:sourceRefs(patch.sourceRefs);
      const merged={...details,...patch,sourceRefs:mergeSources(details.sourceRefs??[],supplied)};
      return this.insert(type,merged,undefined,old);
    });
  }
  updateEpisode(id:string,patch:Partial<EpisodeInput>):MemoryEpisode{return this.update(id,"episode",patch) as MemoryEpisode;}
  updateNote(id:string,patch:Partial<NoteInput>):MemoryNote{return this.update(id,"knowledge",patch) as MemoryNote;}
  private supersede(id:string,replacementId:string,type:"episode"|"knowledge"):MemoryEpisode|MemoryNote{
    return this.sources.atomic(()=>{
      if(id===replacementId)throw new Error("Cannot supersede a record with itself");
      const old=this.node(id,type),replacement=this.node(replacementId,type);
      if(old.recordId===replacement.recordId)throw new Error("Cannot supersede a record with itself");
      this.db.prepare("UPDATE memory_records SET lifecycle='superseded',superseded_by=?,revision=revision+1 WHERE side_id=? AND record_id=?").run(replacement.recordId,this.side,old.recordId);
      return this.hydrated(this.node(id,type,true));
    });
  }
  supersedeEpisode(id:string,replacementId:string):MemoryEpisode{return this.supersede(id,replacementId,"episode") as MemoryEpisode;}
  supersedeNote(id:string,replacementId:string):MemoryNote{return this.supersede(id,replacementId,"knowledge") as MemoryNote;}
  private tombstone(version:number,fingerprint:string,ref:Row,at:number,recordId:string|null=null,recordVersion:number|null=null):void{
    if(this.db.prepare("SELECT 1 FROM memory_tombstones WHERE side_id=? AND fingerprint_version=? AND fingerprint=?").get(this.side,version,fingerprint))return;
    if(version===1 && ["task","event","commit","message","file","episode","note","record","evidence"].includes(String(ref.kind)))ref=canonicalSource(ref as unknown as MemorySourceRef) as unknown as Row;
    this.db.prepare(`INSERT INTO memory_tombstones(side_id,fingerprint_version,fingerprint,source_ref_json,target_record_id,target_version,forgotten_at_ms,reason_code)
      VALUES(?,?,?,?,?,?,?,'explicit_forget') ON CONFLICT DO NOTHING`).run(this.side,version,fingerprint,canonical(ref),recordId,recordVersion,at);
  }
  private forget(id:string,type:"episode"|"knowledge"):MemoryEpisode|MemoryNote{
    return this.sources.atomic(()=>{
      const node=this.node(id,type,true),graph=inspectGraph(this.db,this.side,node,{environment:this.environment}),at=graph.blockedAt??Date.now();
      for(const ev of graph.evidenceIds){
        const source=this.db.prepare("SELECT s.* FROM evidence_snapshots e JOIN memory_sources s USING(side_id,source_id) WHERE e.side_id=? AND e.evidence_id=?").get(this.side,ev)!;
        this.tombstone(Number(source.fingerprint_version),String(source.fingerprint),JSON.parse(String(source.source_ref_json)),at);
        for(const alias of this.db.prepare("SELECT * FROM source_barrier_aliases WHERE side_id=? AND source_id=?").all(this.side,String(source.source_id)))
          this.tombstone(Number(alias.fingerprint_version),String(alias.fingerprint),JSON.parse(String(source.source_ref_json)),at);
      }
      for(const parent of graph.versions){
        const ref={kind:"record",id:parent.recordId,version:parent.version};
        this.tombstone(2,hash(["memory-record-version",parent.recordId,parent.version]),ref,at,parent.recordId,parent.version);
      }
      // Forgetting the current version also closes the logical record to future updates.
      if(node.record.current_version===node.version){
        this.tombstone(2,hash(["memory-record",node.recordId]),{kind:"record",id:node.recordId},at,node.recordId);
        if(node.record.lifecycle!=="forgotten")this.db.prepare("UPDATE memory_records SET lifecycle='forgotten',forgotten_at_ms=?,revision=revision+1 WHERE side_id=? AND record_id=?").run(at,this.side,node.recordId);
      }
      this.tombstone(1,sourceFingerprint({kind:type==="episode"?"episode":"note",id}),{kind:type==="episode"?"episode":"note",id},at);
      return this.hydrated(this.node(id,type,true));
    });
  }
  forgetEpisode(id:string):MemoryEpisode{return this.forget(id,"episode") as MemoryEpisode;}
  forgetNote(id:string):MemoryNote{return this.forget(id,"knowledge") as MemoryNote;}
  listSourceTombstones(options:MemoryPageOptions={}):MemoryPage<MemorySourceTombstone>{
    object(options,["limit","offset"],"tombstone list options");const {limit,offset}=pageOptions(options);
    const total=Number(this.db.prepare("SELECT count(*) AS n FROM memory_tombstones WHERE side_id=?").get(this.side)!.n);
    const rows=this.db.prepare("SELECT * FROM memory_tombstones WHERE side_id=? ORDER BY forgotten_at_ms,fingerprint LIMIT ? OFFSET ?").all(this.side,limit,offset);
    return {items:rows.map(r=>({sideId:this.side,fingerprint:String(r.fingerprint),fingerprintVersion:Number(r.fingerprint_version),sourceRef:JSON.parse(String(r.source_ref_json)),forgottenAt:iso(r.forgotten_at_ms)})),total,nextOffset:offset+rows.length<total?offset+rows.length:null};
  }
  /** Legacy offsets remain bounded. New consumers use query() keyset pages with inexact totals. */
  private list(type:"episode"|"knowledge",options:MemoryListOptions):MemoryPage<any>{
    object(options,["limit","offset","includeInactive"],"memory list options");
    const {limit,offset}=pageOptions(options),inactive=inactiveOption({includeInactive:options.includeInactive});
    if(offset>1000)throw new Error("Legacy memory offset exceeds bounded scan; use keyset query");
    const rows=this.db.prepare(`SELECT r.record_id,v.version FROM memory_records r JOIN memory_versions v USING(side_id,record_id)
      WHERE r.side_id=? AND r.record_type=? ${inactive?"":"AND r.lifecycle='active' AND r.current_version=v.version"}
      ORDER BY v.created_at_ms DESC,r.record_id DESC,v.version DESC LIMIT 1001`).all(this.side,type);
    const more=rows.length>1000,items=[];
    for(const row of rows.slice(0,1000))try{items.push(this.hydrated(this.node(versionToken(String(row.record_id),Number(row.version)),type,inactive)));}catch(error){if(!String(error).includes("not found or not visible")&&!String(error).includes("MEMORY_PROVENANCE_LIMIT"))throw error;}
    const result=items.slice(offset,offset+limit);
    return {items:result,total:more?null:items.length,totalExact:!more,nextOffset:offset+result.length<items.length?offset+result.length:null};
  }
  listEpisodes(options:MemoryListOptions={}):MemoryPage<MemoryEpisode>{return this.list("episode",options);}
  listNotes(options:MemoryListOptions={}):MemoryPage<MemoryNote>{return this.list("knowledge",options);}
  query(input:MemoryQuery={}):MemoryQueryPage{
    object(input,["type","kind","taskId","query","limit","cursor","environment"],"memory query");
    const limit=integer(input.limit??30,"limit",1,100),query=text(input.query??"","query",2048,true).toLocaleLowerCase();
    if(input.type)choice(input.type,["episode","knowledge"],"type");
    const identity=hash({side:this.side,type:input.type??null,kind:input.kind??null,taskId:input.taskId??null,query,environment:input.environment??this.environment});
    let position:{at:number;id:string}|undefined;
    if(input.cursor){
      try{const cursor=JSON.parse(Buffer.from(text(input.cursor,"cursor",2048),"base64url").toString());object(cursor,["v","identity","at","id"],"cursor");if(cursor.v!==2||cursor.identity!==identity)throw Error();position={at:integer(cursor.at,"cursor time"),id:text(cursor.id,"cursor id",128)};}catch{throw new Error("Invalid or mismatched memory cursor");}
    }
    const filter=["r.side_id=?","r.lifecycle='active'"],args:(string|number)[]=[this.side];
    if(input.type){filter.push("r.record_type=?");args.push(input.type);}
    if(input.kind){filter.push("r.knowledge_kind=?");args.push(text(input.kind,"kind",64));}
    if(position){filter.push("(r.created_at_ms<? OR (r.created_at_ms=? AND r.record_id<?))");args.push(position.at,position.at,position.id);}
    const rows=this.db.prepare(`SELECT r.record_id,r.current_version,r.created_at_ms FROM memory_records r WHERE ${filter.join(" AND ")}
      ORDER BY r.created_at_ms DESC,r.record_id DESC LIMIT 301`).all(...args);
    const items:Array<MemoryEpisode|MemoryNote>=[];let scanned=0,truncated=false,last:Row|undefined;
    for(const row of rows.slice(0,300)){
      scanned++;last=row;
      try{
        const node=this.node(String(row.record_id));const state=verificationState(this.db,this.side,node,input.environment??this.environment);
        if(state.graph.blockedAt!==null)continue;
        const value=this.hydrated(node);
        if(input.taskId!==undefined){integer(input.taskId,"taskId",1);if(!(("taskId" in value&&value.taskId===input.taskId)||value.sourceRefs.some(r=>(r.kind==="task"||r.kind==="event"||r.kind==="commit")&&r.taskId===input.taskId)))continue;}
        if(query&&!JSON.stringify(value).toLocaleLowerCase().includes(query))continue;
        items.push({...value,verificationState:state.state});if(items.length>=limit)break;
      }catch(error){if(String(error).includes("MEMORY_PROVENANCE_LIMIT")){truncated=true;continue;}if(!String(error).includes("not found or not visible"))throw error;}
    }
    const hasMore=rows.length>scanned;
    return {pageVersion:2,items,total:null,totalExact:false,scanned,provenanceTruncated:truncated,
      nextCursor:hasMore&&last?Buffer.from(canonical({v:2,identity,at:Number(last.created_at_ms),id:String(last.record_id)})).toString("base64url"):null};
  }
  verificationTarget(id:string){
    const node=this.node(id,"knowledge"),verificationSeq=Number(this.db.prepare("SELECT coalesce(max(verification_seq),0) AS n FROM memory_verifications WHERE side_id=? AND record_id=? AND version=?").get(this.side,node.recordId,node.version)!.n);
    return {recordId:node.recordId,version:node.version,expectedRevision:Number(node.record.revision),expectedVerificationSeq:verificationSeq,note:this.hydrated(node) as MemoryNote};
  }
  /** Trusted-host API, not a model-supplied verification verdict. Tool layer performs only allowlisted checks. */
  recordVerification(input:VerificationInput):MemoryNote{
    object(input,["recordId","version","expectedRevision","expectedVerificationSeq","result","method","verifier","report","environment","checkedAtMs","validUntilMs"],"verification");
    choice(input.result,["verified","stale","conflict","rejected"],"verification result");choice(input.method,["user_assertion","source_check","tool_check","invalidation","conflict_review"],"verification method");
    text(input.verifier,"verifier",256);object(input.report,["key","content","claimHash","humanConfirmed"],"verification report");text(input.report.key,"report key",4096);text(input.report.content,"report content",32768);
    if(input.result==="verified"&&input.method==="user_assertion"&&input.report.humanConfirmed!==true)throw new Error("User assertion requires explicit human confirmation");
    return this.sources.atomic(()=>{
      const node=this.node(versionToken(input.recordId,integer(input.version,"version",1)),"knowledge"),target=this.verificationTarget(node.token);
      if(target.expectedRevision!==integer(input.expectedRevision,"expected revision")||target.expectedVerificationSeq!==integer(input.expectedVerificationSeq,"expected verification seq"))throw new Error("Stale verification target");
      const at=integer(input.checkedAtMs??Date.now(),"checked time",0,Date.now()+5000),until=input.validUntilMs==null?null:integer(input.validUntilMs,"verification expiry",at+1);
      const graph=inspectGraph(this.db,this.side,node,{environment:input.environment,now:at});
      if(graph.blockedAt!==null||input.result==="verified"&&graph.stale)throw new Error("Stale verification dependencies or applicability");
      const kind=input.method==="user_assertion"?"assertion":"verification_report";
      const evidenceId=this.sources.snapshot(kind,input.report.key,{kind,key:input.report.key},{...input.report,referenceOnly:true,method:input.method,verifier:input.verifier,environment:input.environment});
      this.db.prepare(`INSERT INTO memory_verifications(side_id,verification_id,record_id,version,scope_hash,result,method,verifier,evidence_id,basis_json,checked_at_ms,valid_until_ms)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(this.side,randomUUID(),node.recordId,node.version,String(node.row.scope_hash),input.result,input.method,input.verifier,evidenceId,
          canonical({dependencyDigest:graph.digest,environment:input.environment,claimHash:input.report.claimHash??null}),at,until);
      return this.hydrated(node) as MemoryNote;
    });
  }
}
