import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir, hostname } from 'node:os';
import { DatabaseSync, backup } from 'node:sqlite';
import { assertDatabaseVersion, installSqlSchema, migrateLegacyHandoff, migrateLegacyRegistry, openVersionedDatabase } from './database.ts';
import { canonical, importLegacyBudget, importLegacyMemory, legacyRows, recognizeLegacy, schemaObjects, sha256, validateMemoryImport } from './memory-migration.ts';
import type { ImportReport } from './memory-migration.ts';

export type MaintenanceFamily = 'memory' | 'budget' | 'registry' | 'handoff';
export interface DatabaseSpec { path: string; family: MaintenanceFamily; channelId?: string }
/** Explicit operator authorization, not a substitute for stopped-writer proof. */
export interface ProductionAuthorization {
  version: 1; stateRoot: string; directory: string; databases: DatabaseSpec[];
  host: string; uid: number; issuedAtMs: number; expiresAtMs: number;
  approvedBy: string; userRequest: string;
  acknowledgement: 'AUTHORIZE_EXACT_DATABASE_SET_CUTOVER_NO_POST_RELEASE_ROLLBACK';
}
export interface ProcessIdentity { pid: number; startTicks: string; bootId: string; uid: number }
export interface OfflineProof {
  version: 1; runId: string; host: string; bootId: string; issuedAtMs: number;
  /** Capture each writer/supervisor identity BEFORE stopping it. Every PID must now be absent. */
  processes: ProcessIdentity[];
  databasePaths: string[];
  attestor: string;
  attestation: 'ALL_WRITERS_STOPPED_SUPERVISORS_DISABLED_COMPATIBLE_ENTRYPOINTS_ONLY';
  /** Explicit declaration for a newly-created fixture/offline set that never had a writer process. */
  noWriterProcessesEverStarted?: true;
  externalRequests: 'NONE_OR_ACCOUNTED_WITHOUT_REFUND';
}
interface FileEntry extends DatabaseSpec {
  backupPath: string; shadowPath: string; savedPath: string; reportPath: string;
  backupHash?: string; sourceDigest?: string; shadowHash?: string; shadowDigest?: string; storeId?: string;
  phase: 'prepared' | 'backed_up' | 'shadow_validated' | 'checkpointed' | 'original_saved' | 'installed' | 'verified';
  originalHash?: string; reportHash?: string;
}
export interface MaintenanceManifest {
  format: 1; runId: string; stateRoot: string; directory: string; createdAtMs: number;
  state: 'prepared' | 'offline' | 'backed_up' | 'shadow_validated' | 'cutting_over' | 'installed' | 'writers_released';
  writersReleased: boolean; files: FileEntry[]; proof?: OfflineProof;
  toolHash: string;
  productionAuthorization?: ProductionAuthorization;
  authorizationHistory?: ProductionAuthorization[];
  limitations: string[];
}
const families = {memory:['cowork-memory',3],budget:['cowork-memory-budget',1],registry:['cowork-channels',1],handoff:['cowork-handoff',1]} as const;
const sourceFile = new URL('./database-maintenance.ts', import.meta.url);
const definitionHash = () => sha256(Buffer.concat([
  readFileSync(sourceFile),readFileSync(new URL('./memory-migration.ts',import.meta.url)),
  readFileSync(new URL('./memory-validation.ts',import.meta.url)),
  readFileSync(new URL('./schema/memory.sql',import.meta.url)),readFileSync(new URL('./schema/budget.sql',import.meta.url)),
  readFileSync(new URL('./database.ts',import.meta.url)),readFileSync(new URL('./store.ts',import.meta.url)),
  readFileSync(new URL('./database-legacy.ts',import.meta.url)),
  readFileSync(new URL('./channel.ts',import.meta.url)),readFileSync(new URL('./task-commits.ts',import.meta.url)),
]));
const fileHash = (path:string) => sha256(readFileSync(path));
const inside = (root:string,path:string) => path===root || (!relative(root,path).startsWith('..'+sep) && relative(root,path)!=='..' && !isAbsolute(relative(root,path)));
function explicitPath(path:string, existing=true):string {
  if(typeof path!=='string'||!isAbsolute(path)||path.includes('\0')||resolve(path)!==path)throw new Error('Canonical absolute paths required; no defaults');
  const parent=realpathSync(dirname(path));if(parent!==dirname(path))throw new Error('Symlink path refused');
  if(existing){const s=lstatSync(path);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1)throw new Error('Regular non-linked database file required');}
  else if(existsSync(path))throw new Error('Destination already exists');
  return path;
}
function authorizationScope(specs: DatabaseSpec[]): string {
  return canonical(specs.map(s=>({path:s.path,family:s.family,...(s.channelId?{channelId:s.channelId}:{})})).sort((a,b)=>a.path.localeCompare(b.path)));
}
function validateAuthorization(auth:ProductionAuthorization,root:string,directory:string,specs:DatabaseSpec[],fresh:boolean):void {
  if(!auth||auth.version!==1||auth.stateRoot!==root||auth.directory!==directory||auth.host!==hostname()||auth.uid!==process.getuid?.()
    ||!Array.isArray(auth.databases)||auth.databases.some(s=>!s||typeof s.path!=='string'||!families[s.family])
    ||authorizationScope(auth.databases)!==authorizationScope(specs)
    ||!Number.isSafeInteger(auth.issuedAtMs)||!Number.isSafeInteger(auth.expiresAtMs)||auth.issuedAtMs<0
    ||auth.expiresAtMs<=auth.issuedAtMs||auth.expiresAtMs-auth.issuedAtMs>86400000
    ||typeof auth.approvedBy!=='string'||!auth.approvedBy.trim()||auth.approvedBy.length>512
    ||typeof auth.userRequest!=='string'||!auth.userRequest.trim()||auth.userRequest.length>4000
    ||auth.acknowledgement!=='AUTHORIZE_EXACT_DATABASE_SET_CUTOVER_NO_POST_RELEASE_ROLLBACK')throw new Error('Invalid or wrong-scope production authorization');
  if(fresh&&(auth.issuedAtMs>Date.now()||auth.expiresAtMs<=Date.now()))throw new Error('Production authorization expired or not yet valid; explicitly renew the same scope');
}
function safeRoot(root:string,auth?:ProductionAuthorization,directory?:string,specs?:DatabaseSpec[],fresh=false):string {
  if(!isAbsolute(root)||realpathSync(root)!==root||!statSync(root).isDirectory())throw new Error('Explicit real state root required');
  const protectedRoots=[join(homedir(),'.pi'),join(homedir(),'.config','pi-cowork')];
  if(root==='/'||root===homedir()||protectedRoots.includes(root))throw new Error('Protected/default production root refused');
  if(auth)validateAuthorization(auth,root,directory!,specs!,fresh);
  else if(protectedRoots.some(p=>inside(p,root)))throw new Error('Protected/default production root refused: exact authorization required');
  return root;
}
function syncDirectory(path:string):void {const fd=openSync(path,'r');try{fsyncSync(fd);}finally{closeSync(fd);}}
function privateFile(path:string,body:string|Uint8Array):void {
  const fd=openSync(path,'wx',0o600);try{writeFileSync(fd,body);fsyncSync(fd);}finally{closeSync(fd);}syncDirectory(dirname(path));
}
function durableJSON(path:string,value:any):void {
  const temp=path+'.next-'+randomUUID();privateFile(temp,canonical(value)+'\n');renameSync(temp,path);syncDirectory(dirname(path));
}
function readJSON(path:string):any{return JSON.parse(readFileSync(path,'utf8'));}
function bootId():string {
  if(process.platform!=='linux')throw new Error('Offline process proof currently requires Linux /proc; no automatic cross-host proof');
  return readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
}
export function captureProcessIdentity(pid:number):ProcessIdentity {
  if(!Number.isSafeInteger(pid)||pid<1)throw new Error('Invalid PID');
  const stat=readFileSync(`/proc/${pid}/stat`,'utf8');
  const fields=stat.slice(stat.lastIndexOf(')')+2).split(' ');
  const uid=Number(/^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`,'utf8'))?.[1]);
  if(!Number.isSafeInteger(uid)||!/^\d+$/.test(fields[19]))throw new Error('Invalid /proc process identity');
  return {pid,startTicks:fields[19],bootId:bootId(),uid};
}
function absent(pid:number):void {
  try {process.kill(pid,0);}catch(e){if((e as NodeJS.ErrnoException).code==='ESRCH')return;throw new Error('PID absence cannot be verified');}
  throw new Error(`Writer/supervisor PID still exists: ${pid}`);
}
export function verifyOfflineProof(manifest:MaintenanceManifest,proof:OfflineProof):void {
  if(!proof||proof.version!==1||proof.runId!==manifest.runId||proof.host!==hostname()||proof.bootId!==bootId()
    ||!Number.isSafeInteger(proof.issuedAtMs)||proof.issuedAtMs>Date.now()||Date.now()-proof.issuedAtMs>300000
    ||typeof proof.attestor!=='string'||!proof.attestor.trim()
    ||proof.attestation!=='ALL_WRITERS_STOPPED_SUPERVISORS_DISABLED_COMPATIBLE_ENTRYPOINTS_ONLY'
    ||proof.externalRequests!=='NONE_OR_ACCOUNTED_WITHOUT_REFUND'
    ||canonical([...proof.databasePaths??[]].sort())!==canonical(manifest.files.map(f=>f.path).sort())
    ||!Array.isArray(proof.processes)||(!proof.processes.length&&proof.noWriterProcessesEverStarted!==true))throw new Error('Incomplete, stale or wrong-scope offline proof');
  const pids=new Set<number>();
  for(const p of proof.processes){
    if(!Number.isSafeInteger(p.pid)||p.pid<1||pids.has(p.pid)||!/^\d+$/.test(p.startTicks)||p.bootId!==proof.bootId
      ||!Number.isSafeInteger(p.uid)||p.uid<0)throw new Error('Invalid captured process identity');
    pids.add(p.pid);absent(p.pid);
  }
  // Completeness and remote supervisors are an operator attestation, NOT inferred by scanning process names.
}
/** Read-only connection. Does not instantiate any store, create a DB, change pragmas on disk, or migrate. */
export function diagnoseDatabase(path:string) {
  explicitPath(path);
  // SQLite readOnly connections can CREATE -wal/-shm for a closed WAL-mode file.
  // A racing WAL close could remove existing sidecars too. Do not open WAL files here.
  // Header-only inspection is honest and mutation-free;
  // the explicit backup stage can inspect its private, checkpointed snapshot later.
  const header=Buffer.alloc(100),fd=openSync(path,'r');try{readSync(fd,header,0,100,0);}finally{closeSync(fd);}
  if(header[18]===2)return {
    path,userVersion:header.length>=64?header.readUInt32BE(60):null,shape:'uninspected-wal',bytes:statSync(path).size,
    schema:[],counts:{},integrity:[],foreignKeyViolations:[],inspection:'header-only',reason:'WAL_REQUIRES_EXPLICIT_BACKUP_FOR_SQL_DIAGNOSTICS',
  };
  const db=new DatabaseSync(path,{readOnly:true});
  try{

    db.exec('PRAGMA query_only=ON; BEGIN');
    const schema=schemaObjects(db), version=db.prepare('PRAGMA user_version').get()!.user_version;
    let shape:string='unknown';try{shape=recognizeLegacy(db);}catch{if(schema.some(o=>o.name==='db_meta')){
      try{const m=db.prepare('SELECT * FROM db_meta').get();shape=`${m?.family??'unknown'}:v${m?.schema_version??'unknown'}`;}catch{shape='unknown';}
    }}
    return {path,userVersion:version,shape,bytes:statSync(path).size,
      schema:schema.map(r=>({type:r.type,name:r.name,checksum:sha256(String(r.sql))})),
      counts:Object.fromEntries(schema.filter(r=>r.type==='table').map(r=>[r.name,Number(db.prepare(`SELECT count(*) AS n FROM "${String(r.name).replaceAll('"','""')}"`).get()!.n)])),
      integrity:db.prepare('PRAGMA integrity_check').all(),foreignKeyViolations:db.prepare('PRAGMA foreign_key_check').all()};
  }finally{if(db.isTransaction)db.exec('ROLLBACK');db.close();}
}
function digest(db:DatabaseSync):string {return sha256(canonical({version:db.prepare('PRAGMA user_version').get(),schema:schemaObjects(db),rows:legacyRows(db)}));}
function diskDigest(path:string):string {const db=new DatabaseSync(path,{readOnly:true});try{db.exec('BEGIN');return digest(db);}finally{if(db.isTransaction)db.exec('ROLLBACK');db.close();}}
/** SQLite online backup captures committed WAL pages; copying only the main file is forbidden. */
export async function backupDatabase(sourcePath:string,destinationPath:string) {
  explicitPath(sourcePath);explicitPath(destinationPath,false);
  // Reserve the destination exclusively before handing it to node:sqlite backup.
  privateFile(destinationPath,'');const db=new DatabaseSync(sourcePath,{readOnly:true});
  try{await backup(db,destinationPath);}finally{db.close();}
  const fd=openSync(destinationPath,'r');try{fsyncSync(fd);}finally{closeSync(fd);}syncDirectory(dirname(destinationPath));
  // A private backup has no other connections: normalize to a standalone rollback-journal
  // artifact before checksumming it. Never change the source's journal mode here.
  const artifact=new DatabaseSync(destinationPath);try{artifact.exec('PRAGMA journal_mode=DELETE');}finally{artifact.close();}
  const sync=openSync(destinationPath,'r');try{fsyncSync(sync);}finally{closeSync(sync);}syncDirectory(dirname(destinationPath));
  const check=diagnoseDatabase(destinationPath);
  if(check.integrity.length!==1||check.integrity[0].integrity_check!=='ok')throw new Error('Backup integrity failure; artifact retained');
  return {path:destinationPath,sha256:fileHash(destinationPath),bytes:statSync(destinationPath).size,digest:diskDigest(destinationPath),diagnostic:check};
}
function journalPath(directory:string):string{return join(directory,'manifest.json');}
export function readMaintenanceManifest(directory:string):MaintenanceManifest {
  const m=readJSON(journalPath(directory)) as MaintenanceManifest;
  if(m.format!==1||m.directory!==directory||!m.runId||typeof m.writersReleased!=='boolean'||!Array.isArray(m.files)||!m.files.length
    ||!['prepared','offline','backed_up','shadow_validated','cutting_over','installed','writers_released'].includes(m.state)
    ||m.writersReleased!==(m.state==='writers_released'))throw new Error('Invalid journal; release history uncertain, fail closed');
  safeRoot(m.stateRoot,m.productionAuthorization,m.directory,m.files);if(!inside(m.stateRoot,directory)||realpathSync(directory)!==directory)throw new Error('Invalid journal directory');
  const paths=new Set<string>();
  for(const [i,f] of m.files.entries()){
    if(!families[f.family]||!inside(m.stateRoot,f.path)||!isAbsolute(f.path)||resolve(f.path)!==f.path||inside(directory,f.path)||paths.has(f.path))throw new Error('Invalid journal member');
    paths.add(f.path);
    const artifacts=[f.backupPath,f.shadowPath,f.savedPath,f.reportPath],names=[`${i}.backup.sqlite`,`${i}.shadow.sqlite`,`${i}.original.sqlite`,`${i}.report.json`];
    for(let n=0;n<artifacts.length;n++)if(artifacts[n]!==join(directory,names[n]))throw new Error('Invalid journal artifact path');
    for(const path of [f.path,...artifacts])if(existsSync(path))explicitPath(path);
  }
  return m;
}
function persist(m:MaintenanceManifest):void{durableJSON(journalPath(m.directory),m);}
function coordinator<T>(directory:string,fn:(m:MaintenanceManifest)=>T):T {
  const lock=join(directory,'operation.lock');
  // Never auto-remove a stale operation lock: recovery must verify its recorded PID is absent.
  privateFile(lock,canonical(captureProcessIdentity(process.pid)));
  try{return fn(readMaintenanceManifest(directory));}finally{unlinkSync(lock);syncDirectory(directory);}
}
async function asyncCoordinator<T>(directory:string,fn:(m:MaintenanceManifest)=>Promise<T>):Promise<T> {
  const lock=join(directory,'operation.lock');privateFile(lock,canonical(captureProcessIdentity(process.pid)));
  try{return await fn(readMaintenanceManifest(directory));}finally{unlinkSync(lock);syncDirectory(directory);}
}
function requireHeld(m:MaintenanceManifest,proof:OfflineProof):void {
  if(m.writersReleased||m.state==='writers_released')throw new Error('Writers released: snapshot overwrite/rollback prohibited');
  safeRoot(m.stateRoot,m.productionAuthorization,m.directory,m.files,true);
  verifyOfflineProof(m,proof);
  for(const path of [join(m.stateRoot,'.cowork-maintenance.lock'),join(m.stateRoot,'.cowork-maintenance')]){
    if(!existsSync(path)||readJSON(path).runId!==m.runId)throw new Error('Exclusive maintenance lock/sentinel missing or foreign');
  }
  if(m.writersReleased||m.state==='writers_released')throw new Error('Writers released: snapshot overwrite/rollback prohibited');
  if(m.toolHash!==definitionHash())throw new Error('Migration definition changed; review a new plan');
}
export function prepareMaintenance(options:{stateRoot:string;directory:string;databases:DatabaseSpec[];productionAuthorization?:ProductionAuthorization}):MaintenanceManifest {
  const root=safeRoot(options.stateRoot,options.productionAuthorization,options.directory,options.databases,true),directory=options.directory;
  explicitPath(directory,false);if(!inside(root,directory)||!Array.isArray(options.databases)||!options.databases.length)throw new Error('Run directory and database set required inside explicit root');
  const paths=new Set<string>();const specs=options.databases.map(s=>{
    explicitPath(s.path);if(!inside(root,s.path)||inside(directory,s.path)||paths.has(s.path)||!families[s.family])throw new Error('Invalid/duplicate set member');
    if((s.family==='memory'||s.family==='handoff')&&(!s.channelId||s.channelId.length>128))throw new Error('Explicit channel identity required');
    if(statSync(s.path).dev!==statSync(root).dev)throw new Error('Cross-filesystem cutover refused');
    paths.add(s.path);return {...s};
  });
  // Refuse unknown shapes now for memory/budget, before creating a run or taking a lock.
  for(const s of specs){const d=diagnoseDatabase(s.path);if(d.shape!=='uninspected-wal'&&((s.family==='memory'&&!d.shape.startsWith('memory-v'))||(s.family==='budget'&&d.shape!=='budget-v0')))throw new Error('Unsupported legacy family/shape');}
  mkdirSync(directory,{mode:0o700});syncDirectory(dirname(directory));
  const manifest:MaintenanceManifest={format:1,runId:randomUUID(),stateRoot:root,directory,createdAtMs:Date.now(),state:'prepared',writersReleased:false,toolHash:definitionHash(),
    files:specs.map((s,i)=>({...s,backupPath:join(directory,`${i}.backup.sqlite`),shadowPath:join(directory,`${i}.shadow.sqlite`),savedPath:join(directory,`${i}.original.sqlite`),reportPath:join(directory,`${i}.report.json`),phase:'prepared'})),
    ...(options.productionAuthorization?{productionAuthorization:JSON.parse(JSON.stringify(options.productionAuthorization)),authorizationHistory:[JSON.parse(JSON.stringify(options.productionAuthorization))]}:{}),
    limitations:['No automatic writer/supervisor discovery. Offline proof completeness is an operator attestation.',
      'Database snapshots do not back up Git objects or external logs. Revalidate bindings/watermarks before collection.',
      'No rollback API: recovery is forward-only while fenced; after release never overwrite an old snapshot.']};
  persist(manifest);return manifest;
}
export function acquireMaintenance(directory:string,proof:OfflineProof):MaintenanceManifest {
  return coordinator(directory,m=>{
    safeRoot(m.stateRoot,m.productionAuthorization,m.directory,m.files,true);
    verifyOfflineProof(m,proof);if(m.state!=='prepared')throw new Error('Maintenance already acquired');
    const record={runId:m.runId,directory:m.directory,coordinator:captureProcessIdentity(process.pid),acquiredAtMs:Date.now()};
    privateFile(join(m.stateRoot,'.cowork-maintenance.lock'),canonical(record));
    // If a crash/failure occurs between lock and sentinel, the lock remains. Explicit recovery may finish fencing.
    privateFile(join(m.stateRoot,'.cowork-maintenance'),canonical(record));
    m.proof=proof;m.state='offline';persist(m);return m;
  });
}
/** An expired authorization never expands scope or bypasses offline/recovery gates. */
export function renewProductionAuthorization(directory:string,auth:ProductionAuthorization):MaintenanceManifest {
  return coordinator(directory,m=>{
    if(!m.productionAuthorization||m.writersReleased)throw new Error('Only an existing unreleased production authorization can be renewed');
    validateAuthorization(auth,m.stateRoot,m.directory,m.files,true);
    if(auth.issuedAtMs<m.productionAuthorization.issuedAtMs)throw new Error('Authorization renewal cannot move backwards');
    m.productionAuthorization=JSON.parse(JSON.stringify(auth));
    m.authorizationHistory=[...(m.authorizationHistory??[]),m.productionAuthorization!];persist(m);return m;
  });
}
/** Explicitly recover a dead coordinator; never steal a lock from a live or inaccessible PID. */
export function recoverMaintenanceLock(directory:string,proof:OfflineProof):MaintenanceManifest {
  const m=readMaintenanceManifest(directory);
  safeRoot(m.stateRoot,m.productionAuthorization,m.directory,m.files,true);verifyOfflineProof(m,proof);
  if(m.writersReleased)throw new Error('Writers already released');
  const operation=join(directory,'operation.lock');
  if(existsSync(operation)){const owner=readJSON(operation);if(!Number.isSafeInteger(owner.pid)||owner.pid<1)throw new Error('Invalid lock owner');absent(owner.pid);unlinkSync(operation);syncDirectory(directory);}
  return coordinator(directory,live=>{
    const path=join(live.stateRoot,'.cowork-maintenance.lock');
    if(!existsSync(path)||readJSON(path).runId!==live.runId)throw new Error('Foreign or missing maintenance lock');
    const sentinel=join(live.stateRoot,'.cowork-maintenance');
    if(!existsSync(sentinel))privateFile(sentinel,canonical({runId:live.runId,directory}));
    requireHeld(live,proof);live.proof=proof;if(live.state==='prepared')live.state='offline';persist(live);return live;
  });
}
export async function backupMaintenanceSet(directory:string,proof:OfflineProof):Promise<MaintenanceManifest> {
  return asyncCoordinator(directory,async m=>{
    requireHeld(m,proof);if(!['offline','backed_up'].includes(m.state))throw new Error('Backup stage out of order');
    for(const f of m.files){
      verifyOfflineProof(m,proof);
      if(f.backupHash){if(fileHash(f.backupPath)!==f.backupHash)throw new Error('Backup checksum mismatch');continue;}
      // A partial backup has no journal checksum and is NEVER silently adopted.
      const receipt=await backupDatabase(f.path,f.backupPath);f.backupHash=receipt.sha256;f.sourceDigest=receipt.digest;f.phase='backed_up';persist(m);
    }
    m.state='backed_up';m.proof=proof;persist(m);return m;
  });
}
export async function buildMaintenanceShadows(directory:string,proof:OfflineProof):Promise<MaintenanceManifest> {
  return asyncCoordinator(directory,async m=>{
    requireHeld(m,proof);if(!['backed_up','shadow_validated'].includes(m.state))throw new Error('Shadow stage out of order');
    for(const f of m.files){
      verifyOfflineProof(m,proof);if(!f.backupHash||fileHash(f.backupPath)!==f.backupHash)throw new Error('Backup checksum mismatch');
      if(f.shadowHash){if(fileHash(f.shadowPath)!==f.shadowHash||fileHash(f.reportPath)!==f.reportHash)throw new Error('Shadow/report checksum mismatch');continue;}
      explicitPath(f.shadowPath,false);let report:any;
      if(f.family==='memory'||f.family==='budget') {
        const source=new DatabaseSync(f.backupPath,{readOnly:true});
        const [family,version]=families[f.family];
        const target=openVersionedDatabase(':memory:',{family,version,channelId:f.channelId,initialize:db=>installSqlSchema(db,f.family as 'memory'|'budget')});
        try{
          target.exec("BEGIN IMMEDIATE; UPDATE db_meta SET mode='migrating'");
          report=f.family==='memory'?importLegacyMemory(source,target,m.createdAtMs):importLegacyBudget(source,target,m.createdAtMs);
          if(f.family==='budget'&&report.cutoverAllowed)target.exec("UPDATE db_meta SET mode='ready'");
          if(target.prepare('PRAGMA foreign_key_check').get()||target.prepare('PRAGMA integrity_check').get()!.integrity_check!=='ok')throw new Error('Shadow integrity failure');
          target.exec('COMMIT');
          privateFile(f.shadowPath,'');await backup(target,f.shadowPath);
          const fd=openSync(f.shadowPath,'r');try{fsyncSync(fd);}finally{closeSync(fd);}syncDirectory(directory);
        }catch(e){if(target.isTransaction)target.exec('ROLLBACK');throw e;}finally{target.close();source.close();}
      }else{
        await backupDatabase(f.backupPath,f.shadowPath);
        if(f.family==='registry')migrateLegacyRegistry(f.shadowPath);else migrateLegacyHandoff(f.shadowPath,f.channelId);
        report={cutoverAllowed:true,issues:[],method:'explicit-hot-baseline-on-shadow'};
      }
      const db=new DatabaseSync(f.shadowPath,{readOnly:true});try{f.storeId=String(db.prepare('SELECT store_id FROM db_meta').get()!.store_id);}finally{db.close();}
      privateFile(f.reportPath,canonical(report)+'\n');f.reportHash=fileHash(f.reportPath);f.shadowHash=fileHash(f.shadowPath);f.shadowDigest=diskDigest(f.shadowPath);f.phase='shadow_validated';persist(m);
    }
    m.state='shadow_validated';m.proof=proof;persist(m);return m;
  });
}
function validateShadow(path:string,f:FileEntry):void {
  const db=new DatabaseSync(path,{readOnly:true});try{
    const [family,version]=families[f.family];assertDatabaseVersion(db,{family,version});
    if(db.prepare('PRAGMA integrity_check').get()!.integrity_check!=='ok'||db.prepare('PRAGMA foreign_key_check').get())throw new Error('Cutover shadow integrity failure');
    const meta=db.prepare('SELECT * FROM db_meta').get()!;
    if(meta.mode!=='ready'||meta.store_id!==f.storeId||(f.channelId&&meta.channel_id!==f.channelId))throw new Error('Shadow identity/mode mismatch');
    if(f.family==='memory')validateMemoryImport(db,readJSON(f.reportPath) as ImportReport);
  }finally{db.close();}
}
/** Explicit controlled cutover ONLY. Tests must use temporary fixtures. Never invoked by opens/status. */
export function cutoverMaintenanceSet(directory:string,proof:OfflineProof,confirmation:string,options:{afterDurableStep?:(step:string)=>void}={}):MaintenanceManifest {
  return coordinator(directory,m=>{
    requireHeld(m,proof);if(confirmation!==`CUTOVER:${m.runId}`)throw new Error('Explicit per-run cutover confirmation required');
    if(!['shadow_validated','cutting_over','installed'].includes(m.state))throw new Error('Cutover stage out of order');
    for(const f of m.files){
      if(!f.shadowHash||!f.backupHash||!f.reportHash||fileHash(f.backupPath)!==f.backupHash||fileHash(f.reportPath)!==f.reportHash||readJSON(f.reportPath).cutoverAllowed!==true)throw new Error('Incomplete or blocking conversion report');
      const installed=existsSync(f.savedPath)&&existsSync(f.path)&&!existsSync(f.shadowPath);
      const candidate=installed?f.path:f.shadowPath;
      if(!existsSync(candidate)||fileHash(candidate)!==f.shadowHash)throw new Error('Shadow checksum mismatch');
      if(diskDigest(candidate)!==f.shadowDigest)throw new Error('Shadow logical digest mismatch (including WAL)');
      validateShadow(candidate,f);
      if(!existsSync(f.savedPath)&&diskDigest(f.path)!==f.sourceDigest)throw new Error('Source changed since common offline backup');
    }
    m.state='cutting_over';m.proof=proof;persist(m);options.afterDurableStep?.('set:cutting_over');
    for(let i=0;i<m.files.length;i++){
      const f=m.files[i];verifyOfflineProof(m,proof);
      if(!existsSync(f.savedPath)){
        // Checkpoint only after the offline contract and explicit cutover confirmation, never in diagnostics/backups.
        const db=new DatabaseSync(f.path);try{
          const result=db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()!;
          if(Number(result.busy)!==0)throw new Error('Open writer/reader prevents checkpoint');
        }finally{db.close();}
        for(const suffix of ['-wal','-shm','-journal'])if(existsSync(f.path+suffix))throw new Error('SQLite sidecar still present; stop all handles before cutover');
        if(diskDigest(f.path)!==f.sourceDigest)throw new Error('Writer changed source during maintenance');
        f.originalHash=fileHash(f.path);f.phase='checkpointed';persist(m);options.afterDurableStep?.(`${i}:checkpointed`);
        renameSync(f.path,f.savedPath);syncDirectory(dirname(f.path));syncDirectory(directory);
        options.afterDurableStep?.(`${i}:original_renamed`);
        f.phase='original_saved';persist(m);
      }else if(!f.originalHash||fileHash(f.savedPath)!==f.originalHash)throw new Error('Original archive checksum mismatch');
      if(!existsSync(f.path)){
        if(fileHash(f.shadowPath)!==f.shadowHash)throw new Error('Replacement checksum mismatch');
        renameSync(f.shadowPath,f.path);syncDirectory(dirname(f.path));syncDirectory(directory);
        options.afterDurableStep?.(`${i}:replacement_renamed`);f.phase='installed';persist(m);
      }else if(existsSync(f.shadowPath)||fileHash(f.path)!==f.shadowHash)throw new Error('Ambiguous cutover files; keep fenced');
      validateShadow(f.path,f);f.phase='verified';persist(m);options.afterDurableStep?.(`${i}:verified`);
    }
    m.state='installed';persist(m);return m;
  });
}
/** Durable irreversible release mark comes BEFORE removing either gate. No rollback API exists. */
export function releaseMaintenanceWriters(directory:string,proof:OfflineProof,confirmation:string,options:{afterReleaseMarked?:()=>void}={}):MaintenanceManifest {
  const prior=readMaintenanceManifest(directory);
  if(confirmation!==`RELEASE:${prior.runId}`)throw new Error('Explicit writer release confirmation required');
  // A real crash after the release mark leaves an operation lock too. Only this
  // irreversible release path may reclaim it; it can never restore a snapshot.
  const operation=join(directory,'operation.lock');
  if(prior.writersReleased&&existsSync(operation)){
    const recovery=join(directory,'release-recovery.lock');privateFile(recovery,canonical(captureProcessIdentity(process.pid)));
    try{
      const owner=readJSON(operation);if(!Number.isSafeInteger(owner.pid)||owner.pid<1)throw new Error('Invalid lock owner');
      absent(owner.pid);unlinkSync(operation);syncDirectory(directory);
    }finally{unlinkSync(recovery);syncDirectory(directory);}
  }
  return coordinator(directory,m=>{
    if(confirmation!==`RELEASE:${m.runId}`)throw new Error('Explicit writer release confirmation required');
    if(m.writersReleased){
      // Crash after the irreversible mark: only finish releasing matching gates; never restore snapshots.
      for(const p of [join(m.stateRoot,'.cowork-maintenance'),join(m.stateRoot,'.cowork-maintenance.lock')])if(existsSync(p)){
        if(readJSON(p).runId!==m.runId)throw new Error('Foreign maintenance gate');unlinkSync(p);syncDirectory(m.stateRoot);
      }
      return m;
    }
    requireHeld(m,proof);if(m.state!=='installed'||m.files.some(f=>f.phase!=='verified'))throw new Error('Entire database set must be installed and verified');
    for(const f of m.files){if(fileHash(f.path)!==f.shadowHash||diskDigest(f.path)!==f.shadowDigest)throw new Error('Database changed before release');validateShadow(f.path,f);}
    m.writersReleased=true;m.state='writers_released';persist(m);options.afterReleaseMarked?.();
    unlinkSync(join(m.stateRoot,'.cowork-maintenance'));syncDirectory(m.stateRoot);
    unlinkSync(join(m.stateRoot,'.cowork-maintenance.lock'));syncDirectory(m.stateRoot);return m;
  });
}
