// Altamira, build only. No Lead writes, email or disclosure of provider response bodies.
import {randomUUID, createHash} from 'node:crypto';
import {createReader} from './lib/salesforce-reader.mjs';
import {ready} from './lib/health.mjs';
import {validateConfig, SOURCES} from './lib/fields.mjs';
import {approvedRoutes} from './lib/approved-routes.mjs';
import {keys,sealRecord,openRecord} from './lib/journal.mjs';
// Pin the approved public deployment and app identity without embedding internal account IDs.
const pin=(...xs)=>createHash('sha256').update(xs.join('|')).digest('hex');
const target='f2c43308d9fd49364d932129df1e2eae81e153f0aab735b69f0bae238279464f';
const binding='5b6901525c69a70897d457506de498da33f09e2a686457c3081dcd1a2b8ddcd0';
const readerPin='e7c63f427b023e0c7f55ae46d116c3a84f59c314237a772d1fc946ff0254b0c8';
const names=['Id','CreatedDate','LeadSource','Web_Submission_ID__c'];
const ensure=(ok)=>{if(!ok)throw Error('Gate condition')};
function identity(env){
 ensure(pin(env.SF_READ_ORIGIN,env.SF_READ_USER,env.LEAD_ORG)===readerPin);
 ensure([env.SF_READ_CLIENT_ID,env.SF_READ_CLIENT_SECRET].every(s=>typeof s==='string'&&s.length>=20&&s===s.trim()));
}
export async function validateReader(env,send,prior) {
 identity(env);
 const origin=env.SF_READ_ORIGIN;
 const allowed=new Set([randomUUID()]);
 if(prior){ensure(/^[a-f0-9]{64}$/.test(prior));allowed.add(prior)}
 const requests = new Set([...allowed].map(id=>"SELECT "+names.join(',')+" FROM Lead WHERE Web_Submission_ID__c = '"+id+"' LIMIT 2"));
 let described=false;
 const look=createReader(env,async(url,opt)=>{
  const u=new URL(url);
  ensure(u.origin===origin&&opt.redirect==='error');
  if(opt.method==='POST'&&url===origin+'/services/oauth2/token')return send(url,opt);
  ensure(opt.method==='GET'&&u.pathname==='/services/data/v63.0/query'&&requests.has(u.searchParams.get('q')));
  if(!described){
   const r=await send(origin+'/services/data/v63.0/sobjects/Lead/describe',
     {method:'GET',headers:opt.headers,signal:AbortSignal.timeout(5000),redirect:'error',cache:'no-store'});
   ensure(r.ok);
   const meta=await r.json();
   const byName=new Map(meta.fields.map(x=>[x.name,x]));
   ensure(meta.queryable===true&&meta.createable===false&&meta.updateable===false&&meta.deletable===false);
   ensure(names.every(n=>byName.has(n))&&!byName.has('Email')&&!byName.has('Phone'));
   const receipt=byName.get('Web_Submission_ID__c');
   ensure(receipt.filterable===true&&receipt.length===64);
   described=true;
  }
  return send(url,{...opt,signal:AbortSignal.timeout(5000)});
 });
 const missing=await look([...allowed][0]);
 ensure(described&&missing.length===0);
 return prior?await look(prior):[];
}
export async function prepublish(env,send) {
 let phase='deployment context';
 try{
  ensure(pin(env.SITE_ID)===target&&env.LEAD_SITE_ID===env.SITE_ID&&env.CONTEXT==='production');
  phase='activation settings';
  ensure(env.LEAD_PROTECTION_MODE==='enabled'&&ready(env)&&!env.LEAD_ROUTES_JSON&&env.LEAD_ROUTE_PROFILE==='altamira-20261223');
  ensure(!/^(..)(?:\1){31}$/.test(env.LEAD_MONITOR_TOKEN));
  const field=env.LEAD_SUBMISSION_FIELD,org=env.LEAD_ORG;
  ensure(pin(field)===binding);
  identity(env);
  phase='routing and backup';
  const secret=env.RECAPTCHA_SECRET;
  ensure(typeof secret==='string'&&secret.trim()===secret&&secret.length>=20);
  validateConfig({secret,org,submissionField:field,routes:approvedRoutes});
  ensure(approvedRoutes.length===22&&SOURCES.every(s=>approvedRoutes.some(r=>r.source===s)));
  const derived=keys(env.LEAD_BACKUP_KEY);
  ensure(Buffer.from(env.LEAD_BACKUP_KEY,'base64').toString('hex')!==env.LEAD_MONITOR_TOKEN);
  const id=randomUUID(), sample={id,at:Date.now(),state:'saved',fields:{lead_source:'Release check'}};
  ensure(openRecord(derived,id,sealRecord(derived,id,sample)).fields.lead_source==='Release check');
  phase='Salesforce read-only connection';
  await validateReader(env,send);
  phase='Google negative control';
  // A deliberately invalid, non-customer response must fail verification. No website endpoint is invoked.
  const check=await send('https://www.google.com/recaptcha/api/siteverify',{
   method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),cache:'no-store',
   body:new URLSearchParams({secret,response:'not-a-challenge-'+randomUUID()})});
  ensure(check.ok);
  const result=await check.json();
  ensure(result.success===false&&Array.isArray(result['error-codes'])&&result['error-codes'].length===1
   &&result['error-codes'][0]==='invalid-input-response');
  return {ok:true};
 }catch{return {ok:false,phase}}
}
