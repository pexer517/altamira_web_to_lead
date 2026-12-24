import { classify } from './salesforce-reader.mjs';

const minute=60_000;
const windows=[1,5,15].map(m=>m*minute);
const lease=5*minute;

// A worker can only read Leads, write to the private journal and raise an
// operations incident. It has no way to post a customer request to Web-to-Lead.
export async function checkPending({book,lookup,signal,submissionField,now=Date.now,clock=Date.now}) {
  const started=clock();
  const ids=await book.pendingIds();
  const stats={listed:ids.length,checked:0,confirmed:0,review:0,errors:0,backlog:false};
  async function alert(entry,at) {
    const {id,delivery}=entry.record;
    // Conditional claim prevents overlapping workers from notifying twice.
    // A receiver must deduplicate a lost webhook response by the event key.
    if (delivery.alertedAt) return book.retire(id);
    if (delivery.retryAt>at) return;
    const claim={...delivery,retryAt:at+lease};
    const won=await book.updateDelivery(entry,claim);
    if (!won) return;
    const sent=await signal({code:'delivery_'+delivery.reason,submissionId:id});
    if (sent!==true) { stats.errors++; return; }
    const marked=await book.updateDelivery(won,{...claim,alertedAt:at});
    if (marked) await book.retire(id);
  }
  async function processOne(id) {
    const entry=await book.read(id);
    const r=entry.record;
    if (r.submissionField!==submissionField) throw Error('FIELD_CHANGED');
    const d=r.delivery;
    const at=now();
    if (d?.status==='confirmed') return book.retire(id);
    if (d?.status==='review') return alert(entry,at);
    if (at<(d?.nextAt??r.at+windows[0])) return;
    let reason='lookup_unavailable',lead;
    try {
      const rows=await lookup(id);
      reason=classify(rows,r,at);
      if (reason==='confirmed') lead=rows[0].id;
    } catch { /* Incomplete reads, permission and network errors are never rejections. */ }
    stats.checked++;
    const checks=[...(d?.checks??[]),{at,result:reason}];
    // Missed runs use one current read. Never manufacture past results.
    const next=windows.find(offset=>r.at+offset>at);
    const delivery=lead?{status:'confirmed',checks,leadId:lead,confirmedAt:at}:
      next?{status:'waiting',checks,nextAt:r.at+next}:
      {status:'review',checks,reason,flaggedAt:at};
    const saved=await book.updateDelivery(entry,delivery);
    if (!saved) return;
    if (lead) { stats.confirmed++; await book.retire(id); }
    else if (!next) { stats.review++; await alert(saved,at); }
  }
  // Keep ample time for the last network call. Rotate work during a backlog.
  const offset=ids.length?Math.floor(started/minute)*4%ids.length:0;
  const ordered=[...ids.slice(offset),...ids.slice(0,offset)];
  for (let start=0;start<ordered.length;start+=4) {
    if (clock()-started>=16_000) { stats.backlog=true; break; }
    const group=await Promise.allSettled(ordered.slice(start,start+4).map(processOne));
    stats.errors+=group.filter(x=>x.status==='rejected').length;
  }
  return stats;
}
