// Isolated diagnostic only. Never bind a database, queue, or OAuth credentials.
import {parseNetworks,matchesNetworks} from "./transport.mjs";

export function classify(request,env) {
  if(env.PROBE_ENABLED!=="true" || env.PROBE_PROCESSOR_REVIEWED!=="true" ||
     env.PROBE_INGRESS_REVIEWED!=="true") return null;
  const networks=parseNetworks(env.PROBE_SOURCE_NETWORKS);
  const header=env.PROBE_CLIENT_HEADER;
  const expected=env.PROBE_CLIENT_ID;
  if(!networks || typeof header!=="string" || !/^(?:[a-z0-9]+-)+[a-z0-9]+$/.test(header) ||
     /^(?:cf-|x-forwarded-|x-real-|sec-)/.test(header) || header==="content-type" ||
     typeof expected!=="string" || !/^[A-Za-z0-9_-]{8,128}$/.test(expected)) return null;
  if(!request.cf || request.cf.worker || request.headers.has("CF-Worker") ||
     !matchesNetworks(request.headers.get("CF-Connecting-IP"),networks)) return null;
  const actual=request.headers.get(header);
  return actual===null ? "missing" : actual===expected ? "match" : "mismatch";
}

export default {
  async fetch(request,env) {
    const url=new URL(request.url);
    if(url.pathname!=="/probe" || url.search || request.method!=="POST")
      return new Response(null,{status:404});
    const outcome=classify(request,env);
    // Never read the body, acknowledge delivery, log identifiers, or retain data.
    // A non-200 intentionally leaves delivery unacknowledged.
    if(outcome!==null) console.log("AUTH_PROBE_HEADER",outcome);
    return new Response(null,{status:503,headers:{"cache-control":"no-store"}});
  }
};
