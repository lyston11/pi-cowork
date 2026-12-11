// Checks only this design package. Does not open any real database or business module.
import assert from 'node:assert/strict';
import {readFileSync,readdirSync,existsSync,statSync} from 'node:fs';
import {dirname,join,resolve,relative,extname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const required=['README.md','01-current-state.md','02-target-model.md','03-transactions-and-queries.md','04-migration-and-recovery.md','05-validation-and-rollout.md','schema/memory.sql','schema/budget.sql','schema/data-dictionary.md','schema/catalog.json','schema/queries.sql','overview.md','overview.html','validation/review-notes.md','validation/capacity-result.json','validation/test-output.tap'];
for(const name of required)assert(existsSync(join(root,name))&&statSync(join(root,name)).isFile(),`missing ${name}`);
const files=[];function walk(dir){for(const entry of readdirSync(dir,{withFileTypes:true})){assert(!entry.isSymbolicLink(),'deliverable must not redirect outside package');const p=join(dir,entry.name);if(entry.isDirectory())walk(p);else if(entry.isFile())files.push(p);}}walk(root);
let links=0;
for(const path of files.filter(p=>extname(p)==='.md')){
  const text=readFileSync(path,'utf8');assert(!text.includes('evidence_placeholder'),'unfinished diagram placeholder');
  for(const m of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)){
    const target=m[1].trim().replace(/^<|>$/g,'').split('#')[0];if(!target||/^[a-z]+:\/\//i.test(target))continue;
    const absolute=resolve(dirname(path),target);assert(!relative(root,absolute).startsWith('..'),'package link escapes allowed deliverable root');
    assert(existsSync(absolute),`broken link ${relative(root,path)} -> ${target}`);links++;
  }
}
const catalog=JSON.parse(readFileSync(join(root,'schema/catalog.json'),'utf8'));
for(const kind of ['memory','budget']){
  const ddl=readFileSync(join(root,`schema/${kind}.sql`));assert.equal(createHash('sha256').update(ddl).digest('hex'),catalog[kind].ddlSha256);
  assert(ddl.toString().includes('禁止对生产数据库直接执行'));
}
assert.equal(Object.keys(catalog.memory.tables).length,19);assert.equal(Object.keys(catalog.budget.tables).length,4);
const tap=readFileSync(join(root,'validation/test-output.tap'),'utf8');
const tests=Number(/^# tests (\d+)$/m.exec(tap)?.[1]),passed=Number(/^# pass (\d+)$/m.exec(tap)?.[1]);
assert.equal(tests,65);assert.equal(passed,tests);assert.match(tap,/^# fail 0$/m);assert.match(tap,/^# skipped 0$/m);
assert(readFileSync(join(root,'README.md'),'utf8').includes(`${tests}/${tests}`));
const html=readFileSync(join(root,'overview.html'),'utf8');assert.equal((html.match(/<h2\b/g)||[]).length,7);assert((html.match(/<svg\b/g)||[]).length>=4);
assert(html.includes('未改业务')&&html.includes('65/65'));
console.log(JSON.stringify({files:files.length,localLinks:links,tests,passed,schemas:'hash-matched',htmlPanels:7,scope:'design package only'}));
