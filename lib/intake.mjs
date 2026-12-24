import { SITE, parseForm, validateConfig } from './fields.mjs';

const headers={
  'access-control-allow-origin': SITE, 'access-control-allow-methods':'POST, OPTIONS',
  'access-control-allow-headers':'Content-Type', 'access-control-max-age':'86400',
  'cache-control':'no-store', 'content-type':'application/json; charset=utf-8', 'vary':'Origin'
};
const help = 'Please call Altamira at 800-343-1066.';
const messages = {
  captcha_missing:'Please complete the verification.',
  verification:'Please repeat the verification.',
  verification_unavailable:'Verification is temporarily unavailable. ' + help,
  last_name:'Please enter your last name.',
  contact_method:'Please enter a phone number or email address.',
  contact_consent:'Please confirm permission to contact you.',
  phone:'Please check your phone number.',
  email:'Please check your email address.',
  storage:'We could not verify that your request was saved. ' + help,
  pending:'Your request was saved. Please do not submit it again. ' + help
};
export function fail(status,code,id) {
  return new Response(JSON.stringify({success:false,code,
    error:messages[code] || ('We could not process this request. '+help),
    ...(id?{submissionId:id,received:true,retry:false,salesforceConfirmed:false}:{})}),
    {status,headers});
}
function received(id) {
  // Retain the site's success flag for a durable receipt with transport acknowledgment only.
  return new Response(JSON.stringify({success:true,received:true,submissionId:id,
    status:'forwarded_unconfirmed',salesforceConfirmed:false}),{status:200,headers});
}
async function bodyText(request,limit=65536) {
  if (!request.body) return '';
  if (Number(request.headers.get('content-length'))>limit) throw Error('SIZE');
  const reader=request.body.getReader();
  let n=0;
  const parts=[];
  try {
    for (;;) {
      const {value,done}=await reader.read();
      if (done) break;
      n+=value.length;
      if (n>limit) { await reader.cancel(); throw Error('SIZE'); }
      parts.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(parts).toString('utf8');
}
export function intake({cfg, journal, send, signal, now=Date.now, timeout=AbortSignal.timeout}) {
  validateConfig(cfg);
  // This is the only incident payload. Include neither form fields nor upstream error text.
  const report=async(code,id)=>{
    try { await signal({code,...(id?{submissionId:id}:{})}); }
    catch { /* the encrypted entry stays available for reconciliation */ }
  };
  return async function handle(request) {
    if (request.headers.get('origin')!==SITE) return fail(403,'origin');
    if (request.method==='OPTIONS') return new Response(null,{status:204,headers});
    if (request.method!=='POST') return fail(405,'method');
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!==
        'application/x-www-form-urlencoded') return fail(415,'format');
    let body;
    try { body=await bodyText(request); } catch { return fail(413,'size'); }
    const form=parseForm(body,cfg);
    if (form.error) {
      if (['routing','mapping','repeated_field','invalid_start'].includes(form.error))
        await report('form_configuration');
      return fail(form.error==='size'?413:400,form.error);
    }
    const post = {'Content-Type':'application/x-www-form-urlencoded'};
    let checked;
    try {
      const result=await send('https://www.google.com/recaptcha/api/siteverify',{
        method:'POST',headers:post,redirect:'error',signal:timeout(3500),
        body:new URLSearchParams({secret:cfg.secret,response:form.captcha}).toString()
      });
      if (!result.ok) throw Error('GOOGLE');
      checked=await result.json();
      if (typeof checked?.success!=='boolean' || checked['error-codes']?.some(
        x=>x==='invalid-input-secret'||x==='missing-input-secret')) throw Error('GOOGLE');
    } catch {
      await report('verification_unavailable');
      return fail(503,'verification_unavailable');
    }
    if (!checked.success || checked.hostname!==new URL(SITE).hostname)
      return fail(400,'verification');

    let saved;
    try { saved=await journal.reserve(form.fields,form.stamp,now(),cfg.submissionField); }
    catch { await report('backup_unverified'); return fail(503,'storage'); }
    const {id,state:previous}=saved.record;
    if (!saved.created) {
      // Even on timeout, never retry the Salesforce POST for an existing receipt.
      if (saved.record.delivery?.status==='review') return fail(409,'pending',id);
      return previous==='forwarded_unconfirmed'?received(id):fail(409,'pending',id);
    }
    // Require a durable work item before the only Web-to-Lead call. Never accept
    // a correlation field in the browser body or expose a Salesforce record ID.
    try { await journal.enqueue(id); }
    catch { await report('delivery_queue_unavailable',id); return fail(503,'pending',id); }
    const outgoing=new URLSearchParams(form.encoded);
    outgoing.append(cfg.submissionField,id);
    let state='outcome_unknown';
    try {
      const sf=await send('https://webto.salesforce.com/servlet/servlet.WebToLead?encoding=UTF-8&orgId='+cfg.org,{
        method:'POST',headers:post,body:outgoing.toString(),signal:timeout(5500),redirect:'manual'
      });
      // Never follow a browser-supplied destination or depend on thank-you page availability.
      const expectedReturn = [302,303].includes(sf.status) &&
        sf.headers.get('location')===form.fields.retURL;
      if (expectedReturn) state='forwarded_unconfirmed';
      else if (sf.ok) {
        // These are negative signals only. A clean, empty or ambiguous body never
        // proves creation. Neither a Salesforce response nor its text gets logged.
        const text=await bodyText(sf,32768);
        const rejection=/(?:could not create (?:this |the )?lead|DUPLICATES_DETECTED|FIELD_CUSTOM_VALIDATION_EXCEPTION|REQUIRED_FIELD_MISSING|use one of these records\?)/i;
        state=rejection.test(text)?'rejection_signal':'forwarded_unconfirmed';
      } else if (sf.status>=400) state='http_error';
      if (sf.body && !sf.bodyUsed) void sf.body.cancel().catch(()=>{});
    } catch { /* timeout or lost response can still mean Salesforce received the lead */ }
    try { await journal.finish(saved,state); }
    catch { await report('receipt_status_unknown',id); }
    if (state==='forwarded_unconfirmed') return received(id);
    await report(state,id);
    return fail(502,'pending',id);
  };
}
