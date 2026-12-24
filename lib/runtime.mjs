import { intake,fail } from './intake.mjs';
import { keys,journal } from './journal.mjs';
import { incidentSink } from './incidents.mjs';
import { approvedRoutes } from './approved-routes.mjs';
import { ready,queueNotice } from './health.mjs';

export async function serve(request,context,{env,send,loadStore,log}) {
  // Production routing requires deliberate configuration and the live canonical host.
  // Previews cannot contact Google, the journal, Salesforce or incident delivery.
  if (env.LEAD_PROTECTION_MODE!=='enabled' ||
      context?.deploy?.context!=='production' || context.deploy.published!==true ||
      !env.LEAD_SITE_ID || context?.site?.id!==env.LEAD_SITE_ID || !context.site.url)
    return fail(503,'disabled');
  try {
    if (new URL(request.url).origin!==new URL(context.site.url).origin) return fail(503,'disabled');
    const cfg={secret:env.RECAPTCHA_SECRET,org:env.LEAD_ORG,submissionField:env.LEAD_SUBMISSION_FIELD,
      routes:env.LEAD_ROUTE_PROFILE==='altamira-20261223' && !env.LEAD_ROUTES_JSON?
        approvedRoutes:JSON.parse(env.LEAD_ROUTES_JSON)};
    const derived=keys(env.LEAD_BACKUP_KEY);
    if(env.LEAD_ROUTE_PROFILE==='altamira-20261223'&&(!ready(env)||env.LEAD_ROUTES_JSON)) throw Error('CONFIG');
    const store=await loadStore({name:'lead-recovery-v1',consistency:'strong'});
    const signal=env.LEAD_ALERT_MODE==='pull'?queueNotice(store):incidentSink(env,send,log);
    return await intake({cfg,journal:journal(store,derived),send,signal})(request);
  } catch {
    log(JSON.stringify({service:'lead-intake',code:'intake_unavailable'}));
    return fail(503,'intake_unavailable');
  }
}
