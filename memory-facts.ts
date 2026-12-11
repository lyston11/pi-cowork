import { closeSync, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { gitCommonDir } from "./repository.ts";
import { hash } from "./memory-validation.ts";
import type { MemoryEnvironment, MemoryScope, FactClaim } from "./memory-types.ts";
import type { MemoryStore } from "./memory-store.ts";
import type { Side } from "./types.ts";

export interface FactEnvironment { environment: MemoryEnvironment; packageData?: Record<string, any>; packageGap?: string }
/** No model-selected path, subprocess command, script evaluation, or provider access. */
export function factEnvironment(side: Side): FactEnvironment {
  const environment: MemoryEnvironment = {hostKey:hash([hostname(),process.platform]),hostKind:side.sessionId.startsWith("desktop:ssh:")?"desktop-ssh":side.clientKind??"pi",hostVersion:process.version};
  let fd:number|undefined;
  try {
    const root=realpathSync(side.worktree),common=gitCommonDir(root);
    environment.repositoryIdentity=hash(["local-git-common-directory",common]);
    const file=realpathSync(join(root,"package.json")),rel=relative(root,file);
    if(rel.startsWith("..")||isAbsolute(rel))throw new Error("Package source escapes the bound worktree");
    fd=openSync(file,"r");const stat=fstatSync(fd);
    if(!stat.isFile()||stat.size>1024*1024)throw new Error("Package source unavailable or exceeds 1 MiB");
    const body=readFileSync(fd,"utf8"),data=JSON.parse(body);
    if(!data||typeof data!=="object"||Array.isArray(data))throw new Error("Invalid package source");
    environment.configHash=hash(body);return {environment,packageData:data};
  }catch{return {environment,packageGap:"Trusted repository package source unavailable"};}
  finally{if(fd!==undefined)closeSync(fd);}
}
export function claimScope(claim:FactClaim,context:FactEnvironment):MemoryScope{
  const env=context.environment;
  if(claim.subject.startsWith("runtime."))return {kind:"host",key:env.hostKey!,conditions:{hostKind:env.hostKind!,hostVersion:env.hostVersion!}};
  if(!env.repositoryIdentity||!env.configHash)throw new Error(context.packageGap??"Repository configuration unavailable");
  return {kind:"repository",key:env.repositoryIdentity,conditions:{repositoryIdentity:env.repositoryIdentity,configHash:env.configHash}};
}
/** Only this assertion is established by an allowlisted check, never arbitrary note prose. */
export function factAssertion(claim: FactClaim): string {
  const subject=claim.subject === "package.script" ? `package.script[${JSON.stringify(claim.script)}]` : claim.subject;
  return `${subject} = ${JSON.stringify(claim.expected)}`;
}
export function verifyFact(memory:MemoryStore,id:string,side:Side,context:FactEnvironment){
  const {note,...target}=memory.verificationTarget(id),claim=note.claim;
  if(note.kind!=="fact"||!claim)throw new Error(`verify requires a fact with a structured allowlisted claim`);
  if(note.content!==factAssertion(claim))throw new Error(`Allowlisted verification cannot certify unrelated prose; create a corrected version with content: ${factAssertion(claim)}`);
  let observed:unknown;
  switch(claim.subject){
    case "runtime.node":observed=process.version;break;
    case "runtime.platform":observed=process.platform;break;
    case "package.engine.node":observed=context.packageData?.engines?.node;break;
    case "package.script":observed=context.packageData?.scripts?.[claim.script!];break;
  }
  if(typeof observed!=="string")throw new Error(context.packageGap??"Allowed source does not contain the claimed string value");
  if(observed.length>4096)throw new Error("Allowed source value exceeds verification bound");
  const expectedScope=claimScope(claim,context);
  // A local observation cannot establish a host-independent or repository-independent fact.
  if(note.applicability.kind!==expectedScope.kind||note.applicability.key!==expectedScope.key||
    Object.entries(expectedScope.conditions).some(([k,v])=>note.applicability.conditions[k as keyof typeof expectedScope.conditions]!==v))throw new Error("Fact applicability does not match this trusted host/repository; create a corrected version");
  const result=observed===claim.expected?"verified":"conflict";
  return memory.recordVerification({...target,result,method:"tool_check",verifier:`allowlisted-host:${side.clientKind??"pi"}`,
    report:{key:`fact-check:${target.recordId}:${target.version}`,content:JSON.stringify({subject:claim.subject,script:claim.script??null,expected:claim.expected,observed}),claimHash:hash(claim)},environment:context.environment});
}
