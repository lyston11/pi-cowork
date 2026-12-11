import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { loadMemoryConfig } from "./memory-config.ts";
import { redactMemory } from "./memory-ingest.ts";
import { factEnvironment, claimScope, verifyFact } from "./memory-facts.ts";
import { factClaim, hash, text } from "./memory-validation.ts";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { MemoryStore, type MemorySourceRef } from "./memory-store.ts";
import type { HandoffStore } from "./store.ts";
import type { Side } from "./types.ts";
const kinds = ["fact", "rule", "role", "decision", "procedure", "pitfall", "checkpoint"] as const;
const stringId = Type.String({ minLength: 1, maxLength: 128 });
const scopeSchema=Type.Object({kind:Type.Union(["side","host","repository"].map(Type.Literal)),key:Type.String({minLength:1,maxLength:1024}),
  conditions:Type.Object(Object.fromEntries(["hostKind","hostVersion","repositoryIdentity","configHash"].map(k=>[k,Type.Optional(Type.String({minLength:1,maxLength:1024}))])),{additionalProperties:false}),
  validFromMs:Type.Optional(Type.Integer({minimum:0})),validUntilMs:Type.Optional(Type.Union([Type.Null(),Type.Integer({minimum:1})]))},{additionalProperties:false});
export const memoryParameters = Type.Object({
  action: Type.Union(["brief", "search", "expand", "note", "forget", "status", "facts", "verify"].map(v => Type.Literal(v))),
  budgetTokens: Type.Optional(Type.Integer({ minimum: 256, maximum: 100000 })),query: Type.Optional(Type.String({ maxLength: 2048 })),
  taskId: Type.Optional(Type.Integer({ minimum: 1 })),kind: Type.Optional(Type.Union([...kinds, "episode", "note", "commit"].map(v => Type.Literal(v)))),
  episodeId: Type.Optional(stringId),noteId: Type.Optional(stringId),supersedesNoteId: Type.Optional(stringId),
  content: Type.Optional(Type.String({ minLength: 1, maxLength: 32768 })),scope: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  applicability:Type.Optional(scopeSchema),topicKey:Type.Optional(Type.String({minLength:1,maxLength:512})),
  claim:Type.Optional(Type.Object({subject:Type.Union(["runtime.node","runtime.platform","package.engine.node","package.script"].map(v=>Type.Literal(v))),expected:Type.String({minLength:1,maxLength:4096}),script:Type.Optional(Type.String({minLength:1,maxLength:128}))},{additionalProperties:false})),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),offset: Type.Optional(Type.Integer({ minimum: 0 })),cursor:Type.Optional(Type.String({minLength:1,maxLength:4096})),
}, { additionalProperties: false });
function boundSide(board:HandoffStore,self:Side):Side{
  const current=board.sessionSide(self.sessionId);
  if(!current||current.id!==self.id||current.removedAt||board.isSideArchived(self.id)||(self.bindingGeneration!==undefined&&current.bindingGeneration!==self.bindingGeneration))throw new Error("CoWork memory requires the current active side binding");
  return current;
}
function tasksFor(board:HandoffStore,side:string){
  const first=board.list(side,{limit:100,activeOnly:true}),second=first.nextBefore===null?null:board.list(side,{limit:100,activeOnly:true,before:first.nextBefore});
  return {items:[...first.tasks,...second?.tasks??[]],more:second?.nextBefore!=null};
}
function packFor(board:HandoffStore,memory:MemoryStore,budgetTokens?:number){
  const tasks=tasksFor(board,memory.actorSideId),ids=new Set(tasks.items.map(t=>t.id));
  const commits=board.memoryCommitPage(memory.actorSideId,{limit:101}),summaries=[...new Map(commits.slice(0,100).filter(c=>c.taskId&&ids.has(c.taskId)).map(c=>[`${c.taskId}:${c.commitOid}`,{taskId:c.taskId!,commitOid:c.commitOid,subject:c.subject}])).values()];
  return memory.buildHandoffPack(memory.actorSideId,tasks.items,{tokenBudget:budgetTokens,commitSummaries:summaries,liveInputTruncated:tasks.more||commits.length>100});
}
export function bindingMemory(board:HandoffStore,self:Side):Record<string,unknown>{
  const current=boundSide(board,self);let memory:MemoryStore|undefined;
  try{
    memory=new MemoryStore(dirname(board.rootDir),current.id,{environment:factEnvironment(current).environment});
    const key={bindingGeneration:current.bindingGeneration!,sessionId:current.sessionId};if(memory.readInjection(key))return {};
    if(!board.list(current.id,{limit:1}).tasks.length&&!memory.query({limit:1}).items.length)return {};
    const handoffMemory=packFor(board,memory),result={handoffMemory},snapshotHash=createHash("sha256").update(JSON.stringify(result)).digest("hex");
    return memory.recordInjection({...key,snapshotHash})?result:{};
  }catch(error){return {handoffMemoryGap:error instanceof Error?error.message:String(error)};}finally{memory?.close();}
}
function page<T>(items:T[],input:any){const offset=input.offset??0,limit=input.limit??30;return {items:items.slice(offset,offset+limit),total:items.length,nextOffset:offset+limit<items.length?offset+limit:null};}
// Raw logs are local evidence, never a model-controlled arbitrary-file reader.
// Only registered same-side/session JSONL cursors authorize reads. Cap both I/O
// and output; unavailable/oversized sources stay explicit gaps, not invented text.
function logSource(board: HandoffStore, memory: MemoryStore, ref: Extract<MemorySourceRef, { kind: "file" | "message" }>) {
  const path = ref.kind === "file" ? ref.path : ref.logPath;
  const gap = (reason: string) => ({ ref, available: false, gap: reason });
  if (!path || !path.endsWith(".jsonl")) return gap("No readable host JSONL pointer");
  let fd: number | undefined;
  try {
    const canonical = realpathSync(path);
    const cursors = memory.listCursors({ limit: 100 }).items;
    const registered = cursors.some(c => {
      if(c.sourceGap)return false;
      if (ref.kind === "message" && c.sessionId !== ref.sessionId) return false;
      if (board.historicalSessionSide(c.sessionId)?.id !== memory.actorSideId) return false;
      try { return realpathSync(c.logPath) === canonical; } catch { return false; }
    });
    if (!registered) return gap("Source is not registered to this side/session within the 100-cursor bound");
    fd = openSync(canonical, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile()) return gap("Source is not a regular file");
    const buffer = Buffer.alloc(Math.min(stat.size, 1024 * 1024));
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    const truncated = bytes < stat.size;
    const lines = buffer.subarray(0, bytes).toString("utf8").split("\n");
    if (truncated) lines.pop();
    let start: number, end: number;
    if (ref.kind === "message") {
      let byteOffset = 0;
      start = lines.findIndex(line => {
        const position = byteOffset; byteOffset += Buffer.byteLength(line) + 1;
        try {
          const v = JSON.parse(line);
          return v.id === ref.messageId || v.messageId === ref.messageId || v.message?.id === ref.messageId ||
            (Number.isSafeInteger(v.step_index) && `step:${v.step_index}` === ref.messageId) || `byte:${position}` === ref.messageId;
        } catch { return false; }
      });
      if (start < 0) return gap(truncated ? "Message not found within 1 MiB scan bound" : "Message no longer present in source");
      end = start + 1;
    } else {
      start = (ref.startLine ?? 1) - 1;
      end = Math.min(ref.endLine ?? start + 40, start + 200, lines.length);
      if (start >= lines.length) return gap(truncated ? "Line outside 1 MiB scan bound" : "Source line no longer present");
    }
    const text = lines.slice(start, end).map(line => {
      try { return JSON.stringify(redactMemory(JSON.parse(line))); } catch { return "[invalid or unavailable JSONL record]"; }
    }).join("\n");
    return { ref, available: true, startLine: start + 1, endLine: end, text: text.slice(0, 16384),
      truncated: text.length > 16384 || (ref.kind === "file" && (ref.endLine ?? end) > end) };
  } catch { return gap("Source unavailable on this host"); }
  finally { if (fd !== undefined) closeSync(fd); }
}
function sources(board:HandoffStore,memory:MemoryStore,refs:MemorySourceRef[]){
  return refs.slice(0,100).map(ref=>{
    try{
      if(ref.kind==="file"||ref.kind==="message")return logSource(board,memory,ref);
      if(ref.kind==="note")return {ref,available:true,note:memory.readNote(ref.id)};
      if(ref.kind==="episode")return {ref,available:true,episode:memory.readEpisode(ref.id)};
      if(ref.kind==="record")return {ref,available:true,record:memory.readRecord(ref.id,ref.version)};
      if(ref.kind==="evidence")return {ref,available:true,evidence:memory.readEvidence(ref.id)};
      if(ref.kind==="task"||ref.kind==="event"){
        const task=board.read(ref.taskId,memory.actorSideId);
        if(ref.kind==="event"){
          const event=task.events.find(e=>e.seq===ref.eventSeq);return event?{ref,available:true,event}:{ref,available:false,gap:"Task event unavailable"};
        }
        return {ref,available:true,task:{id:task.id,subject:task.subject,state:task.state}};
      }
      const commits=board.memoryCommitPage(memory.actorSideId,{taskId:ref.taskId,limit:100}).filter(c=>c.commitOid===ref.commitOid&&(!ref.ledgerId||c.id===ref.ledgerId));
      return commits.length?{ref,available:true,commits}:{ref,available:false,gap:"Commit unavailable within the bounded participant-visible page"};
    }catch{return {ref,available:false,gap:"Source not found or not visible"};}
  });
}
function search(board:HandoffStore,memory:MemoryStore,input:any){
  if(input.offset)throw new Error("Memory search v2 uses cursor, not offset; restart from the first page");
  const limit=input.limit??30,query=(input.query??"").toLocaleLowerCase(),identity=hash({side:memory.actorSideId,kind:input.kind??null,taskId:input.taskId??null,query});
  let cursor:any={v:2,identity,phase:input.kind==="commit"?"commits":"records"};
  if(input.cursor){try{cursor=JSON.parse(Buffer.from(input.cursor,"base64url").toString());if(cursor.v!==2||cursor.identity!==identity||!["records","commits"].includes(cursor.phase)||Object.keys(cursor).some(k=>!["v","identity","phase","recordCursor","at","id"].includes(k)))throw Error();}catch{throw new Error("Invalid or mismatched memory cursor");}}
  let items:any[]=[],scanned=0,provenanceTruncated=false,nextCursor:string|null=null;
  const encode=(value:any)=>Buffer.from(JSON.stringify({v:2,identity,...value})).toString("base64url");
  const wantCommits=!input.kind||input.kind==="commit";
  if(cursor.phase==="records"){
    const result=memory.query({limit,query:input.query,taskId:input.taskId,cursor:cursor.recordCursor,
      type:input.kind==="episode"?"episode":input.kind?"knowledge":undefined,kind:kinds.includes(input.kind)?input.kind:undefined});
    items=result.items.map(item=>"summaryShort" in item?{kind:"episode",episode:item}:{kind:"note",note:item});scanned+=result.scanned;provenanceTruncated=result.provenanceTruncated;
    if(result.nextCursor)return {...result,items,sideId:memory.actorSideId,nextCursor:encode({phase:"records",recordCursor:result.nextCursor})};
    if(!wantCommits)return {...result,items,sideId:memory.actorSideId,nextCursor:null};
    cursor={phase:"commits"};
    if(items.length===limit)return {sideId:memory.actorSideId,pageVersion:2,items,total:null,totalExact:false,scanned,provenanceTruncated,nextCursor:encode(cursor)};
  }
  const rows=board.memoryCommitPage(memory.actorSideId,{taskId:input.taskId,limit:301,...(cursor.at?{before:{at:text(cursor.at,"commit cursor time",64),id:text(cursor.id,"commit cursor id",128)}}:{})});
  let consumed=0,last:any;
  for(const row of rows.slice(0,300)){consumed++;scanned++;last=row;if(!query||JSON.stringify(row).toLocaleLowerCase().includes(query))items.push({kind:"commit",commit:row});if(items.length>=limit)break;}
  if(rows.length>consumed&&last)nextCursor=encode({phase:"commits",at:last.observedAt,id:last.id});
  return {sideId:memory.actorSideId,pageVersion:2,items,total:null,totalExact:false,scanned,provenanceTruncated,nextCursor};
}
export function executeMemory(input:any,board:HandoffStore,self:Side):Record<string,unknown>{
  if(!Value.Check(memoryParameters,input))throw new Error("Invalid cowork_memory parameters");
  const current=boundSide(board,self),context=factEnvironment(current),write=["note","forget","verify"].includes(input.action);
  if(input.taskId!==undefined)board.read(input.taskId,current.id);
  const memory=new MemoryStore(dirname(board.rootDir),current.id,{readOnly:!write,create:write,environment:context.environment});
  try{
    if(input.action==="status"){
      const loaded=loadMemoryConfig(),config=loaded.config,pipeline=memory.pipelineStatus(),host=context.environment.hostKind;
      return {sideId:current.id,schemaVersion:3,counts:memory.statistics(),compression:{enabled:config?.enabled??false,profile:config?.defaultProfile||null,fallbackProfiles:config?.fallbackProfiles??[],configurationGap:loaded.gap??(!config?.enabled?"Compression disabled or awaiting configuration":null),...pipeline},
        cursors:memory.listCursors({limit:input.limit,offset:input.offset}),collection:{host,hasGap:pipeline.sources.some(s=>s.gap)||!pipeline.sources.some(s=>s.key.startsWith("host:"))}};
    }
    if(input.action==="brief")return {handoffMemory:packFor(board,memory,input.budgetTokens)};
    if(input.action==="verify"){
      if(!input.noteId||input.episodeId||input.content||input.claim)throw new Error("verify requires only a fact noteId, never a caller-provided verdict");
      return {note:verifyFact(memory,input.noteId,current,context),verificationSource:"allowlisted-trusted-host"};
    }
    if(input.action==="note"){
      if(!kinds.includes(input.kind)||!input.content?.trim()||!input.scope?.trim())throw new Error("note requires kind, content and scope");
      const claim=input.claim===undefined?undefined:factClaim(input.claim);
      if(claim&&input.kind!=="fact")throw new Error("Structured claims require kind=fact");
      const note={kind:input.kind,content:input.content,scope:input.scope,verifiedBy:current.sessionId,
        ...(claim?{claim,applicability:input.applicability??claimScope(claim,context)}:input.applicability?{applicability:input.applicability}:{}),
        ...(input.topicKey?{topicKey:input.topicKey}:{}),sourceRefs:input.taskId===undefined?[]:[{kind:"task" as const,taskId:input.taskId}]};
      return {note:input.supersedesNoteId?memory.updateNote(input.supersedesNoteId,note):memory.createNote(note)};
    }
    if(input.action==="forget"){
      if(Number(!!input.episodeId)+Number(!!input.noteId)!==1)throw new Error("forget requires exactly one episodeId or noteId");
      const item=input.episodeId?memory.forgetEpisode(input.episodeId):memory.forgetNote(input.noteId);
      return {forgotten:true,id:item.id,tombstoneRecorded:true,physicalErasure:false};
    }
    if(input.action==="expand"){
      if(Number(!!input.episodeId)+Number(!!input.noteId)+Number(!!input.taskId)!==1)throw new Error("expand requires exactly one episodeId, noteId or taskId");
      if(input.taskId){
        if(input.offset||input.cursor)throw new Error("Task expansion is a bounded first page; use search with taskId and cursor to continue");
        const episodes=memory.query({type:"episode",taskId:input.taskId,limit:input.limit}),notes=memory.query({type:"knowledge",taskId:input.taskId,limit:input.limit});
        const refs=[...new Map([...episodes.items,...notes.items].flatMap(item=>item.sourceRefs).map(ref=>[JSON.stringify(ref),ref])).values()];
        return {task:board.read(input.taskId,current.id),episodes,notes,commits:search(board,memory,{...input,kind:"commit"}),sources:{items:sources(board,memory,refs),truncated:refs.length>100,total:null,totalExact:false}};
      }
      const item=input.episodeId?memory.readEpisode(input.episodeId):memory.readNote(input.noteId);
      const taskIds=[...new Set(item.sourceRefs.flatMap(r=>(r.kind==="task"||r.kind==="event"||r.kind==="commit")&&r.taskId?[r.taskId]:[]))].slice(0,10);
      const commits=taskIds.flatMap(id=>{try{return board.memoryCommitPage(current.id,{taskId:id,limit:10});}catch{return [];}});
      return {[input.episodeId?"episode":"note"]:item,commits:page(commits,input),sources:sources(board,memory,item.sourceRefs)};
    }
    return search(board,memory,input.action==="facts"?{...input,kind:"fact"}:input);
  }finally{memory.close();}
}
