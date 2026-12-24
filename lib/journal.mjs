import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';

const states = new Set(['saved','forwarded_unconfirmed','http_error','outcome_unknown','rejection_signal']);
const prefix = 'v1/';
export function keys(secret) {
  if (typeof secret !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(secret))
    throw Error('BAD_KEY');
  const b=Buffer.from(secret,'base64');
  if (b.length!==32 || b.toString('base64')!==secret) throw Error('BAD_KEY');
  const derive = purpose => Buffer.from(hkdfSync('sha256',b,'altamira-lead-v1',purpose,32));
  return { seal:derive('backup'), index:derive('index') };
}
export function receiptId(derived,fields,stamp) {
  // Collapse only exact form-instance resubmissions. No contact-only suppression.
  if (!stamp) return randomUUID();
  const ordered=Object.keys(fields).sort().map(k=>[k,fields[k]]);
  return createHmac('sha256',derived.index).update(JSON.stringify([stamp,ordered])).digest('hex');
}
export function isId(s) {
  return typeof s === 'string' && /^(?:[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/.test(s);
}
export function sealRecord(derived,id,record) {
  if (!isId(id) || id!==record.id || !states.has(record.state)) throw Error('BAD_RECORD');
  const nonce=randomBytes(12);
  const c=createCipheriv('aes-256-gcm',derived.seal,nonce);
  c.setAAD(Buffer.from(prefix+id));
  const encrypted=Buffer.concat([c.update(JSON.stringify(record),'utf8'),c.final()]);
  return { v:1, iv:nonce.toString('base64'), tag:c.getAuthTag().toString('base64'),
    data:encrypted.toString('base64') };
}
export function openRecord(derived,id,envelope) {
  if (!isId(id) || envelope?.v!==1 || typeof envelope.iv!=='string' ||
      typeof envelope.tag!=='string' || typeof envelope.data!=='string') throw Error('BAD_RECORD');
  const d=createDecipheriv('aes-256-gcm',derived.seal,Buffer.from(envelope.iv,'base64'),{authTagLength:16});
  d.setAAD(Buffer.from(prefix+id));
  d.setAuthTag(Buffer.from(envelope.tag,'base64'));
  const record=JSON.parse(Buffer.concat([d.update(Buffer.from(envelope.data,'base64')),d.final()]));
  if (record.id!==id || !states.has(record.state) || !Number.isFinite(record.at) ||
      !record.fields?.lead_source) throw Error('BAD_RECORD');
  return record;
}
export function journal(store,derived) {
  async function read(id) {
    if (!isId(id)) throw Error('BAD_ID');
    const item=await store.getWithMetadata(prefix+id,{type:'json',consistency:'strong'});
    if (!item?.etag) throw Error('UNVERIFIED_SAVE');
    return {record:openRecord(derived,id,item.data),etag:item.etag};
  }
  async function reserve(fields,stamp,at,submissionField) {
    const id=receiptId(derived,fields,stamp);
    const record={id,fields,at,state:'saved',submissionField};
    const envelope=sealRecord(derived,id,record);
    const put=await store.setJSON(prefix+id,envelope,{onlyIfNew:true});
    if (typeof put?.modified!=='boolean') throw Error('UNVERIFIED_SAVE');
    const saved=await read(id);
    if (put.modified && JSON.stringify(saved.record)!==JSON.stringify(record)) throw Error('UNVERIFIED_SAVE');
    return {...saved,created:put.modified};
  }
  async function finish(entry,state) {
    if (!entry.created || entry.record.state!=='saved' || !entry.etag) throw Error('BAD_TRANSITION');
    const {id}=entry.record;
    const put=await store.setJSON(prefix+id,sealRecord(derived,id,{...entry.record,state}),
      {onlyIfMatch:entry.etag});
    if (put?.modified!==true) throw Error('STALE_WRITE');
  }
  // Tiny pending markers keep the scheduler from decrypting historical leads.
  // The encrypted record remains recoverable even after a marker is removed.
  const pending='pending/v1/';
  async function enqueue(id) {
    if (!isId(id)) throw Error('BAD_ID');
    const put=await store.setJSON(pending+id,{v:1},{onlyIfNew:true});
    if (!put?.modified) throw Error('QUEUE_WRITE');
    const item=await store.getWithMetadata(pending+id,{type:'json',consistency:'strong'});
    if (!item?.etag || item.data?.v!==1) throw Error('QUEUE_READ');
  }
  async function pendingIds() {
    const page=await store.list({prefix:pending});
    if (!Array.isArray(page?.blobs) || page.cursor || page.next_cursor) throw Error('BAD_INDEX');
    return [...new Set(page.blobs.map(item=>{
      const id=item.key.slice(pending.length);
      if (!item.key.startsWith(pending) || !isId(id)) throw Error('BAD_INDEX');
      return id;
    }))];
  }
  async function updateDelivery(entry,delivery) {
    if (!entry.etag || !entry.record.submissionField) throw Error('BAD_TRANSITION');
    const {id}=entry.record;
    const next={...entry.record,delivery};
    const put=await store.setJSON(prefix+id,sealRecord(derived,id,next),{onlyIfMatch:entry.etag});
    if (put?.modified===false) return null; // a concurrent worker won
    if (put?.modified!==true) throw Error('INCOMPLETE_WRITE');
    const verified=await read(id);
    if (JSON.stringify(verified.record)!==JSON.stringify(next)) throw Error('INCOMPLETE_WRITE');
    return verified;
  }
  async function retire(id) {
    const {record:{delivery}}=await read(id);
    if (delivery?.status!=='confirmed' && !(delivery?.status==='review' && delivery.alertedAt))
      throw Error('NOT_RESOLVED');
    await store.delete(pending+id);
  }
  return {read,reserve,finish,enqueue,pendingIds,updateDelivery,retire};
}
