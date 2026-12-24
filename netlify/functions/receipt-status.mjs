import {status} from '../../lib/health.mjs';
export default async function receiptStatus(req,context){
 return status(req,context,{env:process.env,open:async options=>(await import('@netlify/blobs')).getStore(options)});
}
