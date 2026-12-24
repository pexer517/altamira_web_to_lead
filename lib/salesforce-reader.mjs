import { isId } from './journal.mjs';

// Fixed SOQL, no arbitrary fields or search strings. A Lead's owner/status may
// have changed before this read. Do not filter to a particular queue.
const column='Web_Submission_ID__c';
const myDomain=/^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.sandbox)?\.my\.salesforce\.com$/;
const orgId=/^00D[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/;
const userId=/^005[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/;
const leadId=/^00Q[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/;

export function createReader(env, send) {
  const {SF_READ_ORIGIN:origin,LEAD_ORG:org,SF_READ_USER:user,SF_READ_CLIENT_ID:client,
    SF_READ_CLIENT_SECRET:secret}=env;
  if (typeof origin!=='string' || !myDomain.test(origin) ||
      !orgId.test(org) || !userId.test(user) ||
      ![client,secret].every(s=>typeof s==='string' && s.trim())) throw Error('READER_CONFIG');

  // Client credentials are restricted to the configured My Domain. The sole
  // POST is to OAuth, never to a Salesforce data endpoint. One session per sweep.
  async function authenticate() {
    const auth=await send(origin+'/services/oauth2/token',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(3500),cache:'no-store',
      headers:{'Content-Type':'application/x-www-form-urlencoded'},
      body:new URLSearchParams({grant_type:'client_credentials',client_id:client,client_secret:secret}).toString()
    });
    if (!auth.ok) throw Error('AUTH_UNAVAILABLE');
    const token=await auth.json();
    const who=new URL(token.id);
    const [,scope,actualOrg,actualUser,...extra]=who.pathname.split('/');
    if (token.instance_url!==origin || who.protocol!=='https:' || scope!=='id' || extra.length ||
        !orgId.test(actualOrg) || !userId.test(actualUser) ||
        actualOrg.slice(0,15)!==org.slice(0,15) || actualUser.slice(0,15)!==user.slice(0,15) ||
        token.token_type!=='Bearer' || typeof token.access_token!=='string' || !token.access_token)
      throw Error('IDENTITY_MISMATCH');
    return token.access_token;
  }
  let session;
  return async function lookup(id) {
    if (!isId(id)) throw Error('BAD_ID');
    const token=await (session??=authenticate());
    const q=`SELECT Id,CreatedDate,LeadSource,${column} FROM Lead WHERE ${column} = '${id}' LIMIT 2`;
    const url=new URL('/services/data/v63.0/query',origin);
    url.searchParams.set('q',q);
    const response=await send(url.href,{
      method:'GET',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(3500),
      headers:{Accept:'application/json',Authorization:'Bearer '+token}
    });
    if (!response.ok) throw Error('LOOKUP_UNAVAILABLE');
    const result=await response.json();
    if (result?.done!==true || !Array.isArray(result.records) || result.nextRecordsUrl ||
        result.totalSize!==result.records.length || result.totalSize>2) throw Error('INCOMPLETE_READ');
    return result.records.map(row=>({
      id:row.Id,receipt:row[column],createdAt:row.CreatedDate,source:row.LeadSource
    }));
  };
}

// An unguessable receipt ID plus the expected source and creation time
// corroborate creation. Email delivery, owner and ad processing need separate QA.
export function classify(rows,record,at) {
  if (!Array.isArray(rows)) throw Error('INCOMPLETE_READ');
  if (!rows.length) return 'no_visible_match';
  if (rows.length>1) return 'ambiguous_id';
  const [row]=rows;
  const created=Date.parse(row.createdAt);
  if (typeof row.id!=='string' || !leadId.test(row.id) ||
      row.receipt!==record.id || row.source!==record.fields.lead_source ||
      !Number.isFinite(created) || !/(?:Z|[+-]\d\d:?\d\d)$/.test(row.createdAt) ||
      created<record.at-60000 || created>at+60000)
    return 'conflicting_id';
  return 'confirmed';
}
