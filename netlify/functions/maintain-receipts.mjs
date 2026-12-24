import {ready,queueNotice} from '../../lib/health.mjs';
import {keys} from '../../lib/journal.mjs';
import {auditReceipts} from '../../lib/retention.mjs';
export const config={schedule:'*/10 * * * *'};
export default async function maintain(_req,c){
 const env=process.env;
 if(!ready(env)||env.LEAD_PROTECTION_MODE!=='enabled'||!env.LEAD_SITE_ID||env.LEAD_SITE_ID!==c.site?.id||
    c.deploy?.context!=='production'||c.deploy?.published!==true)return;
 const store=(await import('@netlify/blobs')).getStore({name:'lead-recovery-v1',consistency:'strong'});
 try{
   const stats=await auditReceipts(store,keys(env.LEAD_BACKUP_KEY),{now:Date.now(),mode:env.LEAD_RETENTION});
   if(stats.errors)throw Error('AUDIT');
   if(stats.restored)await queueNotice(store)({code:'receipt_review'});
 } catch {
   try{await queueNotice(store)({code:'maintenance_unavailable'})}catch{}
   throw Error('Recovery check requires attention');
 }
}
