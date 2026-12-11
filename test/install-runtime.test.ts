import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {createCoworkTools} from '../tools.ts';

test('CLI installer ships full relative runtime closure and both SQL schemas in an isolated HOME',t=>{
  const root=mkdtempSync(join(tmpdir(),'cowork-install-runtime-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const env={...process.env,HOME:root,USERPROFILE:root};
  const install=execFileSync(process.execPath,[new URL('../install.mjs',import.meta.url).pathname],{env,encoding:'utf8'});
  const receipt=JSON.parse(install),destination=receipt.destination;
  assert(destination.startsWith(root));assert.equal(receipt.ok,true);
  const visited=new Set<string>();
  function closure(file:string){
    if(visited.has(file))return;visited.add(file);assert(existsSync(file),file);
    for(const match of readFileSync(file,'utf8').matchAll(/(?:from\s*|import\s*\()?["'](\.\.?\/[^"']+\.(?:ts|mjs|cjs))["']/g)){
      closure(new URL(match[1],pathToFileURL(file)).pathname);
    }
  }
  closure(join(destination,'index.ts'));
  for(const schema of ['memory','budget'])assert(existsSync(join(destination,'schema',schema+'.sql')));
  const script=`import {MemoryStore} from ${JSON.stringify(pathToFileURL(join(destination,'memory-store.ts')).href)};
    import {MemoryBudget} from ${JSON.stringify(pathToFileURL(join(destination,'memory-budget.ts')).href)};
    import {createCoworkTools} from ${JSON.stringify(pathToFileURL(join(destination,'tools.ts')).href)};
    const store=new MemoryStore(${JSON.stringify(join(root,'fixture'))},'side');store.createNote({kind:'rule',content:'installed'});if(store.query().items.length!==1)throw Error('missing');store.close();
    const budget=new MemoryBudget(${JSON.stringify(join(root,'budget'))});budget.close();if(!createCoworkTools().some(t=>t.name==='cowork_memory'))throw Error('missing memory tool');`;
  execFileSync(process.execPath,['--input-type=module','-e',script],{env,encoding:'utf8'});
  const checked=JSON.parse(execFileSync(process.execPath,[new URL('../install.mjs',import.meta.url).pathname,'--check'],{env,encoding:'utf8'}));
  assert.equal(checked.ok,true);assert.deepEqual(checked.mismatches,[]);
});

test('unsupported extraChecks cannot be silently dropped by an older published integration API',async()=>{
  const tool=createCoworkTools().find(t=>t.name==='cowork_integrate')!;
  await assert.rejects(()=>tool.execute({extraChecks:[{command:'node',args:['required-check']}]} as never,{} as never),/does not support extraChecks/);
});
