import { monitor } from '../../lib/monitor.mjs';

// Candidate site only. Time thresholds are relative to each encrypted receipt.
// No public lookup route. Never return Lead details or service responses.
export const config={schedule:'* * * * *'};
export default async function checkDelivery(_request,context) {
  const result=await monitor(context,{
    env:process.env,send:fetch,log:message=>console.error(message),
    loadStore:async options=>(await import('@netlify/blobs')).getStore(options)
  });
  if (result.errors || result.backlog) throw Error('Private delivery check needs review');
}
