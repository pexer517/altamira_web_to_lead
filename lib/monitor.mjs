import { keys,journal } from './journal.mjs';
import { incidentSink } from './incidents.mjs';
import { createReader } from './salesforce-reader.mjs';
import { validateSubmissionField } from './fields.mjs';
import { checkPending } from './delivery.mjs';
import { ready,queueNotice,tick } from './health.mjs';

export async function monitor(context,{env,loadStore,send,log,now}) {
  if (env.LEAD_PROTECTION_MODE!=='enabled' || env.LEAD_CONFIRMATION_MODE!=='enabled' ||
      context?.deploy?.context!=='production' || context.deploy.published!==true ||
      !env.LEAD_SITE_ID || context?.site?.id!==env.LEAD_SITE_ID) return {disabled:true};
  let signal;
  try {
    // A working technical incident destination is required before enabling.
    const pull=env.LEAD_ALERT_MODE==='pull';
    if(pull?!ready(env):(!env.INCIDENT_WEBHOOK || !env.INCIDENT_AUTH)) throw Error('MISSING_INCIDENT_ROUTE');
    if(!pull)signal=incidentSink(env,send,log);
    const submissionField=validateSubmissionField(env.LEAD_SUBMISSION_FIELD);
    const lookup=createReader(env,send);
    const derived=keys(env.LEAD_BACKUP_KEY);
    const store=await loadStore({name:'lead-recovery-v1',consistency:'strong'});
    if(pull)signal=queueNotice(store,now);
    const result=await checkPending({book:journal(store,derived),lookup,signal,submissionField,now});
    if(pull)await tick(store,result,now?.()??Date.now());
    if (result.errors || result.backlog) log(JSON.stringify({service:'lead-check',code:'attention_required',...result}));
    return result;
  } catch {
    if (signal) {try {await signal({code:'monitor_unavailable'})}catch{log('monitor_unavailable')}}
    else log(JSON.stringify({service:'lead-check',code:'monitor_unavailable'}));
    return {errors:1};
  }
}
