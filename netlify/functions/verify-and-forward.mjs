import { serve } from '../../lib/runtime.mjs';

// This entry point lives in an isolated candidate directory. Nothing here is auto-enabled.
export default async function handler(request,context) {
  return serve(request,context,{
    env:process.env,send:fetch,log:entry=>console.error(entry),
    loadStore:async options=>(await import('@netlify/blobs')).getStore(options)
  });
}
