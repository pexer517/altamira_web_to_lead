import {isId, journal, sealRecord} from './journal.mjs';
export const day=86_400_000, keep=30*day;
const lead=/^00Q[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/;
export function eligible(r,now) {
  const d=r?.delivery,at=d?.confirmedAt;
  return r?.redacted!==true && d?.status==='confirmed' && Number.isSafeInteger(at) &&
    Number.isSafeInteger(r.at) && r.at>0 && at>=r.at && Number.isSafeInteger(now) &&
    now-at>=keep && lead.test(d.leadId||'') && d.checks?.at(-1)?.result==='confirmed' &&
    d.checks.at(-1).at===at;
}
// Never delete the reservation. A minimal, sealed marker prevents subsequent replay.
// No original form values, Lead ID, history or source survive the conditional overwrite.
export async function minimize(store,derived,id,now,mode='report'){
  const book=journal(store,derived);
  const before=await book.read(id),r=before.record;
  if(!eligible(r,now))return 'retained';
  if(await store.getWithMetadata('pending/v1/'+id,{type:'json',consistency:'strong'}))return 'pending';
  if(mode!=='confirmed-30-days')return 'eligible';
  const marker={id,at:r.delivery.confirmedAt,state:'forwarded_unconfirmed',
    fields:{lead_source:'[removed]'},delivery:{status:'confirmed'},redacted:true};
  const result=await store.setJSON('v1/'+id,sealRecord(derived,id,marker),{onlyIfMatch:before.etag});
  if(result.modified!==true)return 'changed';
  const saved=await book.read(id);
  if(JSON.stringify(saved.record)!==JSON.stringify(marker))throw Error('CHECK_MARKER');
  return 'redacted';
}
export async function auditReceipts(store,derived,{now,mode,limit=80,clock=Date.now}){
  const book=journal(store,derived),stats={checked:0,redacted:0,restored:0,errors:0,more:false};
  const started=clock();
  const savedCursor=await store.getWithMetadata('ops/sweep',{type:'json',consistency:'strong'});
  const page=await store.list({prefix:'v1/'});
  if(!Array.isArray(page?.blobs)||page.cursor||page.next_cursor)throw Error('INCOMPLETE_LIST');
  const all=[...new Set(page.blobs.map(x=>x.key))].sort();
  const todo=all.filter(k=>k>(savedCursor?.data?.after||''));
  let after='';
  for(const key of todo){
    if(stats.checked>=limit||clock()-started>9500){stats.more=true;break}
    after=key;stats.checked++;
    try {
      const id=key.slice(3);
      if(!key.startsWith('v1/')||!isId(id))throw Error('BAD_LIST');
      const {record:r}=await book.read(id);
      if(r.redacted===true)continue;
      if(eligible(r,now)){
        const outcome=await minimize(store,derived,id,now,mode);
        if(outcome==='redacted')stats.redacted++;
        if(outcome==='changed'||outcome==='pending')stats.errors++;
      } else if(now-r.at>=120000 && r.delivery?.status!=='confirmed' &&
          !(r.delivery?.status==='review'&&r.delivery.alertedAt)){
        const pending=await store.getWithMetadata('pending/v1/'+id,{type:'json',consistency:'strong'});
        if(!pending){
          // Recreate a read-only lookup task, never a second Web-to-Lead call.
          await book.enqueue(id);stats.restored++;
        }
      }
    } catch {stats.errors++}
  }
  const result=await store.setJSON('ops/sweep',{after:stats.more?after:'',at:now,errors:stats.errors},
    savedCursor?.etag?{onlyIfMatch:savedCursor.etag}:{onlyIfNew:true});
  if(!result?.modified)stats.errors++;
  return stats;
}
