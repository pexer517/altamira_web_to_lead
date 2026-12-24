import {timingSafeEqual} from 'node:crypto';
import {isId} from './journal.mjs';
const opts={type:'json',consistency:'strong'};
const codes=new Set(['delivery_no_visible_match','delivery_ambiguous_id','delivery_conflicting_id',
  'delivery_lookup_unavailable','http_error','rejection_signal','outcome_unknown','receipt_status_unknown',
  'delivery_queue_unavailable','monitor_unavailable','form_configuration','backup_unverified',
  'verification_unavailable','receipt_review','maintenance_unavailable']);
export function ready(env){
 return /^[a-f0-9]{64}$/.test(env.LEAD_MONITOR_TOKEN||'')&&env.LEAD_CONFIRMATION_MODE==='enabled'&&
   env.LEAD_RETENTION==='confirmed-30-days'&&env.LEAD_ALERT_MODE==='pull'&&
   !env.INCIDENT_WEBHOOK&&!env.INCIDENT_AUTH;
}
export function queueNotice(store,clock=Date.now){
 return async ({code,submissionId})=>{
  if(!codes.has(code)||submissionId!==undefined&&!isId(submissionId))return false;
  const at=clock(),bucket=Math.floor(at/900000);
  const slot='ops/events/'+code+'/'+(submissionId||bucket);
  const value={code,at,...(submissionId?{ref:submissionId}:{})};
  const write=await store.setJSON(slot,value,{onlyIfNew:true});
  if(typeof write.modified!=='boolean')return false;
  const saved=(await store.getWithMetadata(slot,opts))?.data;
  return saved?.code===code&&saved.ref===submissionId&&Number.isSafeInteger(saved.at);
 };
}
export async function tick(store,result,now=Date.now()){
 const existing=await store.getWithMetadata('ops/worker',opts);
 if(existing?.data?.at>=now)return;
 const write=await store.setJSON('ops/worker',{at:now,problem:!!(result.errors||result.backlog)},
   existing?.etag?{onlyIfMatch:existing.etag}:{onlyIfNew:true});
 if(!write?.modified)throw Error('WORKER_WRITE');
}
export async function recent(store,now){
 const worker=(await store.getWithMetadata('ops/worker',opts))?.data;
 const sweep=(await store.getWithMetadata('ops/sweep',opts))?.data;
 const page=await store.list({prefix:'ops/events/'});
 if(!Array.isArray(page?.blobs)||page.cursor||page.next_cursor)throw Error('EVENT_LIST');
 const events=[];
 for(let i=0;i<page.blobs.length;i+=8){
  const part=await Promise.all(page.blobs.slice(i,i+8).map(async({key})=>{
    if(!key.startsWith('ops/events/'))throw Error('EVENT_KEY');
    const row=(await store.getWithMetadata(key,opts))?.data;
    if(!codes.has(row?.code)||!Number.isSafeInteger(row.at)||row.at>now+60000||
        row.ref!==undefined&&!isId(row.ref))throw Error('EVENT_CORRUPT');
    if(now-row.at>7*86400000)return;
    return {code:row.code,at:row.at,...(row.ref?{ref:row.ref}:{})};
  }));
  events.push(...part.filter(Boolean));
 }
 events.sort((a,b)=>b.at-a.at);
 return {v:1,at:now,worker:worker?.at||0,fault:worker?.problem===true,maintenance:sweep?.at||0,
    auditFault:!!sweep?.errors,overflow:events.length>80,events:events.slice(0,80)};
}
export async function status(request,c,{env,open,now=Date.now}){
 const respond=(s,data)=>new Response(data?JSON.stringify(data):null,{status:s,headers:{
   'Content-Type':'application/json','Cache-Control':'no-store, private','X-Robots-Tag':'noindex'}});
 if(!ready(env)||env.LEAD_PROTECTION_MODE!=='enabled'||request.method!=='GET'||
    !env.LEAD_SITE_ID||env.LEAD_SITE_ID!==c.site?.id||!c.site.url||
    c.deploy?.context!=='production'||c.deploy?.published!==true||
    request.url!==new URL('/.netlify/functions/receipt-status',c.site.url).href)return respond(404);
 const header=Buffer.from(request.headers.get('authorization')||''), expected=Buffer.from('Bearer '+env.LEAD_MONITOR_TOKEN);
 if(header.length!==expected.length||!timingSafeEqual(header,expected))return respond(401);
 try {
   const store=await open({name:'lead-recovery-v1',consistency:'strong'});
   return respond(200,await recent(store,now()));
 }catch{return respond(503)}
}
