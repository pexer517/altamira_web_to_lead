// Optional machine-to-machine operations sink. No customer, staff or manager mail.
export function incidentSink(env, send, log) {
  let target;
  if (env.INCIDENT_WEBHOOK || env.INCIDENT_AUTH) {
    target=new URL(env.INCIDENT_WEBHOOK);
    if (target.protocol!=='https:' || target.username || target.password || target.search ||
        target.hash || !env.INCIDENT_AUTH) throw Error('INCIDENT_CONFIG');
  }
  return async ({code,submissionId})=>{
    const event={service:'lead-intake',code,...(submissionId?{submissionId}:{})};
    log(JSON.stringify(event));
    if (!target) return false;
    try {
      const res=await send(target.href,{
        method:'POST',body:JSON.stringify(event),redirect:'error',signal:AbortSignal.timeout(1500),
        headers:{'content-type':'application/json',authorization:'Bearer '+env.INCIDENT_AUTH,
          ...(submissionId?{'idempotency-key':code+'-'+submissionId}:{})}
      });
      if (!res.ok) throw Error('DELIVERY');
      return true;
    } catch {
      log(JSON.stringify({...event,code:'incident_delivery_failed'}));
      return false;
    }
  };
}
