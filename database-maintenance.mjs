#!/usr/bin/env node
// Source-tree CLI for Node >=24. Packaging is a separate integration task.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { acquireMaintenance, backupDatabase, backupMaintenanceSet, buildMaintenanceShadows,
  captureProcessIdentity, cutoverMaintenanceSet, diagnoseDatabase, prepareMaintenance,
  readMaintenanceManifest, recoverMaintenanceLock, releaseMaintenanceWriters, renewProductionAuthorization } from './database-maintenance.ts';

export async function main(args=process.argv.slice(2)) {
  const [command,...values]=args;
  const json=path=>JSON.parse(readFileSync(path,'utf8'));
  const arity=n=>{if(values.length!==n)throw new Error(`Expected ${n} argument(s); use --help`);};
  let result;
  switch(command) {
    case '--help': case 'help':
      arity(0);
      return `Explicit OFFLINE database maintenance (Node >=24). No default paths, process stopping, or deployment.
Commands:
  diagnose ABSOLUTE_DATABASE
  backup ABSOLUTE_SOURCE ABSOLUTE_NEW_BACKUP
  capture PID                       # capture while writer/supervisor is STILL RUNNING
  prepare ABSOLUTE_SPEC_JSON         # {stateRoot,directory,databases:[{path,family,channelId?}]}
  status ABSOLUTE_RUN_DIRECTORY
  authorize ABSOLUTE_RUN_DIRECTORY ABSOLUTE_AUTHORIZATION_JSON # renew identical scope only
  acquire ABSOLUTE_RUN_DIRECTORY ABSOLUTE_PROOF_JSON
  backup-set ABSOLUTE_RUN_DIRECTORY ABSOLUTE_PROOF_JSON
  shadow ABSOLUTE_RUN_DIRECTORY ABSOLUTE_PROOF_JSON
  recover-lock ABSOLUTE_RUN_DIRECTORY ABSOLUTE_PROOF_JSON
  cutover ABSOLUTE_RUN_DIRECTORY ABSOLUTE_PROOF_JSON CUTOVER:RUN_ID
  release ABSOLUTE_RUN_DIRECTORY ABSOLUTE_PROOF_JSON RELEASE:RUN_ID
Stop before cutover unless separately authorized. See docs/database-maintenance.md for the offline proof contract.
No rollback command exists. After writer release, old snapshots must NEVER overwrite reopened databases.`;
    case 'diagnose': arity(1);result=diagnoseDatabase(values[0]);break;
    case 'backup': arity(2);result=await backupDatabase(values[0],values[1]);break;
    case 'capture': arity(1);if(!/^[1-9][0-9]*$/.test(values[0]))throw new Error('Positive PID required');result=captureProcessIdentity(Number(values[0]));break;
    case 'prepare': arity(1);result=prepareMaintenance(json(values[0]));break;
    case 'authorize': arity(2);result=renewProductionAuthorization(values[0],json(values[1]));break;
    case 'status': arity(1);result=readMaintenanceManifest(values[0]);break;
    case 'acquire': arity(2);result=acquireMaintenance(values[0],json(values[1]));break;
    case 'backup-set': arity(2);result=await backupMaintenanceSet(values[0],json(values[1]));break;
    case 'shadow': arity(2);result=await buildMaintenanceShadows(values[0],json(values[1]));break;
    case 'recover-lock': arity(2);result=recoverMaintenanceLock(values[0],json(values[1]));break;
    case 'cutover': arity(3);result=cutoverMaintenanceSet(values[0],json(values[1]),values[2]);break;
    case 'release': arity(3);result=releaseMaintenanceWriters(values[0],json(values[1]),values[2]);break;
    default: throw new Error('Unknown command; use --help. No implicit operation is performed.');
  }
  // Reports containing original evidence remain private artifacts, not printed to the terminal.
  return JSON.stringify(result,null,2);
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try { console.log(await main()); }
  catch(error) { console.error(`Maintenance refused: ${error instanceof Error?error.message:String(error)}`);process.exitCode=1; }
}
