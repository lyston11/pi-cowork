// Synthetic size sample, not a production benchmark. In-memory SQLite only.
import {writeFileSync} from 'node:fs';
import {fixture,tx,evidence,version,check} from './protocol.mjs';
const db=fixture();
try{
  const pageSize=db.prepare('PRAGMA page_size').get().page_size;
  const before=db.prepare('PRAGMA page_count').get().page_count;
  tx(db,()=>{
    for(let i=0;i<1000;i++){
      const side=`side-${i%5}`,ev=evidence(db,side,`message-${i}`,'x'.repeat(1024));
      if(i%10===0)version(db,side,`record-${i}`,'fixture knowledge '.repeat(16),[{evidenceId:ev}]);
    }
  });
  check(db);
  const after=db.prepare('PRAGMA page_count').get().page_count;
  const result={label:'synthetic in-memory size sample; NOT production measurement',node:process.version,sqlite:db.prepare('SELECT sqlite_version() AS v').get().v,
    assumptions:{sides:5,sources:1000,snapshots:1000,sourceTextBytes:1024,records:100,versions:100},pageSize,beforePages:before,afterPages:after,
    growthBytes:(after-before)*pageSize,totalLogicalBytes:after*pageSize,
    storedPayloadBytes:db.prepare('SELECT sum(length(CAST(payload_json AS BLOB))) AS n FROM evidence_snapshots').get().n,
    excludes:['WAL peak','raw host logs','Git objects','production task data','all historical jobs/calls','large recursive graphs','encryption/backup overhead']};
  if(process.argv.includes('--write'))writeFileSync(new URL('./capacity-result.json',import.meta.url),JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result,null,2));
}finally{db.close();}
