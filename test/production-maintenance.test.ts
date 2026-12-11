import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

// A subprocess isolates HOME so production-path tests can never touch the user's state.
test('production authorization is exact, time bounded, renewable, and never replaces offline proof',t=>{
  const home=mkdtempSync(join(tmpdir(),'cowork-production-auth-'));t.after(()=>rmSync(home,{recursive:true,force:true}));
  const script=`
    import assert from 'node:assert/strict';
    import {mkdirSync,existsSync,readFileSync} from 'node:fs';
    import {join} from 'node:path';import {homedir,hostname} from 'node:os';
    import {DatabaseSync} from 'node:sqlite';
    import {prepareMaintenance,readMaintenanceManifest,renewProductionAuthorization,acquireMaintenance,backupMaintenanceSet,buildMaintenanceShadows,cutoverMaintenanceSet,releaseMaintenanceWriters,captureProcessIdentity} from ${JSON.stringify(new URL('../database-maintenance.ts',import.meta.url).href)};
    const root=join(homedir(),'.pi','agent','state','pi-handoff');mkdirSync(root,{recursive:true});
    const path=join(root,'channels.sqlite'),db=new DatabaseSync(path);
    db.exec('CREATE TABLE project_bindings(project TEXT PRIMARY KEY,channel TEXT NOT NULL); CREATE TABLE remote_aliases(alias TEXT PRIMARY KEY,channel TEXT NOT NULL)');db.close();
    const directory=join(root,'run'),databases=[{path,family:'registry'}],now=Date.now();
    const auth={version:1,stateRoot:root,directory,databases,host:hostname(),uid:process.getuid(),issuedAtMs:now,expiresAtMs:now+60000,approvedBy:'test operator',userRequest:'migrate fixture',acknowledgement:'AUTHORIZE_EXACT_DATABASE_SET_CUTOVER_NO_POST_RELEASE_ROLLBACK'};
    assert.throws(()=>prepareMaintenance({stateRoot:root,directory,databases}),/Protected/);
    for(const change of [{stateRoot:homedir()},{directory:directory+'-other'},{databases:[]},{host:'other'},{uid:process.getuid()+1},{issuedAtMs:now+60000},{expiresAtMs:now},{expiresAtMs:now+86400001},{acknowledgement:'force'},{userRequest:''}]){
      assert.throws(()=>prepareMaintenance({stateRoot:root,directory,databases,productionAuthorization:{...auth,...change}}),/authorization/);
      assert.equal(existsSync(directory),false);
    }
    const manifest=prepareMaintenance({stateRoot:root,directory,databases,productionAuthorization:auth});
    const identity=captureProcessIdentity(process.pid);
    const proof={version:1,runId:manifest.runId,host:hostname(),bootId:identity.bootId,issuedAtMs:Date.now(),processes:[],databasePaths:[path],attestor:'fixture',attestation:'ALL_WRITERS_STOPPED_SUPERVISORS_DISABLED_COMPATIBLE_ENTRYPOINTS_ONLY',externalRequests:'NONE_OR_ACCOUNTED_WITHOUT_REFUND',noWriterProcessesEverStarted:true};
    assert.throws(()=>acquireMaintenance(directory,{...proof,noWriterProcessesEverStarted:false}),/offline proof/);
    assert.throws(()=>acquireMaintenance(directory,{...proof,processes:[identity]}),/still exists/);
    const realNow=Date.now;Date.now=()=>now+60001;
    assert.equal(readMaintenanceManifest(directory).state,'prepared');
    assert.throws(()=>acquireMaintenance(directory,{...proof,issuedAtMs:Date.now()}),/expired/);
    assert.throws(()=>renewProductionAuthorization(directory,{...auth,databases:[],issuedAtMs:Date.now(),expiresAtMs:Date.now()+60000}),/wrong-scope/);
    const next={...auth,issuedAtMs:Date.now(),expiresAtMs:Date.now()+60000};
    assert.equal(renewProductionAuthorization(directory,next).authorizationHistory.length,2);
    proof.issuedAtMs=Date.now();acquireMaintenance(directory,proof);
    await backupMaintenanceSet(directory,proof);await buildMaintenanceShadows(directory,proof);
    assert.throws(()=>cutoverMaintenanceSet(directory,proof,'force'),/confirmation/);
    cutoverMaintenanceSet(directory,proof,'CUTOVER:'+manifest.runId);
    releaseMaintenanceWriters(directory,proof,'RELEASE:'+manifest.runId);
    assert.equal(readMaintenanceManifest(directory).writersReleased,true);
    assert.throws(()=>renewProductionAuthorization(directory,next),/unreleased/);
    assert.throws(()=>cutoverMaintenanceSet(directory,proof,'CUTOVER:'+manifest.runId),/released/i);
    Date.now=realNow;
    const final=new DatabaseSync(path,{readOnly:true});assert.equal(final.prepare('SELECT family FROM db_meta').get().family,'cowork-channels');final.close();
    console.log('production authorization fixture passed');
  `;
  const output=execFileSync(process.execPath,['--input-type=module','-e',script],{env:{...process.env,HOME:home,USERPROFILE:home},encoding:'utf8'});
  assert.match(output,/fixture passed/);
});
