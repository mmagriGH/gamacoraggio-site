// Generic, configurable delivery transport. No vendor network ranges, credentials,
// restricted specifications, or real notification examples belong in this file.
import {PublicError,json,handleError,seal,unseal,currentSeconds,sha256,retentionPolicy,wellnessRetentionPolicy,productionAccessSettings,requireProductionAccount} from "../../functions/_lib/garmin-core.js";
import {activityMetricsMapping} from "../../functions/_lib/garmin-activity-metrics.mjs";
import {authenticate,readiness,validate,ingest} from "./index.mjs";

function ipv4(value) {
  if(typeof value!=="string") return null;
  const parts=value.split(".");
  if(parts.length!==4||parts.some(x=>! /^(0|[1-9][0-9]{0,2})$/.test(x)||Number(x)>255)) return null;
  return parts.reduce((a,x)=>(a*256+Number(x))>>>0,0);
}
export function parseNetworks(value) {
  if(typeof value!=="string"||!value.trim()) return null;
  const entries=value.split(",").map(x=>x.trim());
  if(entries.length>64) return null;
  const result=[];
  for(const entry of entries) {
    const [address,bits,...extra]=entry.split("/");
    const ip=ipv4(address);
    if(extra.length||ip===null||! /^(?:[1-9]|[12][0-9]|3[0-2])$/.test(bits||"")) return null;
    const mask=(0xffffffff<<(32-Number(bits)))>>>0;
    if(((ip&mask)>>>0)!==ip) return null;
    result.push({ip,mask});
  }
  return result;
}
export function matchesNetworks(address,networks) {
  const ip=ipv4(address);
  return ip!==null&&Array.isArray(networks)&&networks.some(n=>((ip&n.mask)>>>0)===n.ip);
}
function sourceSettings(env) {
  const networks=parseNetworks(env.GARMIN_SOURCE_NETWORKS);
  // Explicit network-only candidate; never silently downgrade header mode.
  if(env.GARMIN_AUTH_MODE==="source_network_only") {
    if(!networks||env.GARMIN_NETWORK_ONLY_REVIEWED!=="true") return null;
    return {networks,header:null,client:null};
  }
  const header=env.GARMIN_SOURCE_CLIENT_HEADER;
  const client=env.GARMIN_SOURCE_CLIENT_ID;
  // Prevent use of headers reserved for routing, identity or authentication.
  if(!networks||typeof header!=="string"||! /^(?:[a-z0-9]+-)+[a-z0-9]+$/.test(header)||
    /^(?:cf-|x-forwarded-|x-real-|sec-)/.test(header)||header==="content-type"||
    typeof client!=="string"||! /^[A-Za-z0-9_-]{8,128}$/.test(client)) return null;
  return {networks,header,client};
}
export async function verifySource(request,env) {
  if(env.GARMIN_AUTH_MODE==="bearer") return authenticate(request,env);
  const settings=sourceSettings(env);
  // Only trust this platform-provided address on direct public ingress.
  // Verify platform routing, same-zone subrequests and alternate entrypoints
  // independently before setting the ingress review gate.
  if(!["source_network","source_network_only"].includes(env.GARMIN_AUTH_MODE)||!settings||
    !request.cf||request.cf.worker||request.headers.has("CF-Worker")||
    !matchesNetworks(request.headers.get("CF-Connecting-IP"),settings.networks)||
    (settings.header!==null&&request.headers.get(settings.header)!==settings.client)) throw new PublicError("Unauthorized",401);
}
export function configuredHRVMapping(env) {
  if(env.GARMIN_HRV_PAYLOAD_REVIEWED!=="true") return null;
  const group=env.GARMIN_HRV_GROUP,averageField=env.GARMIN_HRV_AVERAGE_FIELD;
  const identifier=v=>typeof v==="string"&&/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(v);
  if(!identifier(group)||!identifier(averageField)||
    ["activities","dailies","sleeps","deregistrations","userPermissionsChange","normalizedHRV","constructor","prototype"].includes(group)||
    ["userId","calendarDate","constructor","prototype"].includes(averageField)) return null;
  return {group,averageField};
}
function permissions(env) {
  const activity=env.GARMIN_ACTIVITY_PERMISSION,health=env.GARMIN_HEALTH_PERMISSION;
  if(!/^[A-Z0-9_]{1,80}$/.test(activity||"")||! /^(?:[A-Z0-9_]{1,80})$/.test(health||"")||activity===health) return null;
  return {activities:activity,dailies:health,sleeps:health,...(configuredHRVMapping(env)?{normalizedHRV:health}:{})};
}
// Network-only authentication remains a bounded single-account preview
// candidate. A pilot limits impact; it does not authenticate the sender.
function pilotSettings(env,now=currentSeconds()) {
  if(env.GARMIN_AUTH_MODE!=="source_network_only"&&env.GARMIN_PILOT_STAGE===undefined) return null;
  const stage=env.GARMIN_PILOT_STAGE, digest=env.GARMIN_PILOT_ACCOUNT_SHA256;
  const expires=Number(env.GARMIN_PILOT_EXPIRES_AT);
  if(!["controls","activities","wellness"].includes(stage)||
    !/^[a-f0-9]{64}$/.test(digest||"")||
    !Number.isSafeInteger(expires)||expires<=now||expires-now>86400||
    env.GARMIN_DEPLOYMENT_ENVIRONMENT!=="preview") return null;
  return {stage,digest,expires};
}
async function checkPilot(payload,env) {
  if(env.GARMIN_AUTH_MODE!=="source_network_only"&&env.GARMIN_PILOT_STAGE===undefined) return;
  const pilot=pilotSettings(env);
  if(!pilot) throw new PublicError("Pilot unavailable",503);
  const events=validate(payload,configuredHRVMapping(env));
  if(!events.controls.length&&!events.data.length) throw new PublicError("Empty pilot delivery",422);
  for(const event of [...events.controls,...events.data]) {
    const digest=Array.from(await sha256(event.id),b=>b.toString(16).padStart(2,"0")).join("");
    if(digest!==pilot.digest) throw new PublicError("Outside pilot account",403);
  }
  if(events.data.some(e=>pilot.stage==="controls"||
    (pilot.stage==="activities"&&e.kind!=="activities"))) throw new PublicError("Outside pilot stage",422);
  return events;
}
async function checkDeliveryScope(payload,env) {
  const pilot=await checkPilot(payload,env);
  if(env.GARMIN_DEPLOYMENT_ENVIRONMENT!=="production") return pilot;
  const policy=productionAccessSettings(env);
  if(!policy) throw new PublicError("Production access unavailable",503);
  if(policy.mode!=="verification") return pilot;
  const events=validate(payload,configuredHRVMapping(env));
  if(!events.controls.length&&!events.data.length) throw new PublicError("Empty verification delivery",422);
  for(const event of [...events.controls,...events.data]) await requireProductionAccount(env,event.id);
  return events;
}
export function transportState(env) {
  if(env.GARMIN_PUSH_ENABLED!=="true") return "disabled";
  if(env.GARMIN_DEPLOYMENT_ENVIRONMENT==="production"&&
    (env.GARMIN_PRODUCTION_INGRESS_REVIEWED!=="true"||
      env.GARMIN_RETENTION_REVIEWED!=="true"||env.GARMIN_QUEUE_RETENTION_REVIEWED!=="true"||
      env.GARMIN_RECOVERY_REVIEWED!=="true"||
      !["bearer","source_network"].includes(env.GARMIN_AUTH_MODE)||
      env.GARMIN_PILOT_STAGE!==undefined||!productionAccessSettings(env))) return "not_configured";
  try { retentionPolicy(env); } catch { return "not_configured"; }
  const auth=env.GARMIN_AUTH_MODE==="bearer"?readiness(env)==="ready":
    ["source_network","source_network_only"].includes(env.GARMIN_AUTH_MODE)&&!!sourceSettings(env);
  if(!auth||((env.GARMIN_AUTH_MODE==="source_network_only"||env.GARMIN_PILOT_STAGE!==undefined)&&!pilotSettings(env))||env.GARMIN_SECURITY_REVIEWED!=="true"||env.GARMIN_PAYLOAD_REVIEWED!=="true"||
    env.GARMIN_INGRESS_REVIEWED!=="true"||env.GARMIN_COMPLIANCE_REVIEWED!=="true"||
    env.GARMIN_PROCESSOR_REVIEWED!=="true"||!permissions(env)||!env.GARMIN_DB||
    !env.GARMIN_DELIVERY_QUEUE||! /^[A-Za-z0-9_-]{43}$/.test(env.GARMIN_QUEUE_KEY_B64||"")||
    (env.GARMIN_HRV_PAYLOAD_REVIEWED==="true"&&!configuredHRVMapping(env))) return "not_configured";
  return "ready";
}
const queueCrypto=env=>({GARMIN_ENCRYPTION_KEY_B64:env.GARMIN_QUEUE_KEY_B64});
// Separate ingress and queue limits. Daily-only deliveries can contain large
// unused measurement arrays. Permit a bounded larger request in the
// single-account wellness pilot or independently reviewed production daily
// transport; retain only the validated normalized fields.
const MAX_BODY=80*1024;
const MAX_DAILY_BODY=2*1024*1024;
const dailyPilot=env=>pilotSettings(env)?.stage==="wellness";
const productionDaily=env=>env.GARMIN_DEPLOYMENT_ENVIRONMENT==="production" &&
  env.GARMIN_PRODUCTION_DAILY_PAYLOAD_REVIEWED==="true" &&
  transportState(env)==="ready";
const allowDailyProjection=env=>dailyPilot(env)||productionDaily(env);
async function readBounded(request,maxBytes=MAX_BODY) {
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type")||"")) throw new PublicError("JSON required",415);
  const len=request.headers.get("content-length");
  if(len!==null&&(!/^\d+$/.test(len)||Number(len)>maxBytes)) throw new PublicError("Payload too large",413);
  const reader=request.body?.getReader();
  if(!reader) throw new PublicError("Missing body",400);
  const decoder=new TextDecoder("utf-8",{fatal:true});
  let bytes=0,body="";
  try {
    while(true) {
      const {done,value}=await reader.read();
      if(done) break;
      bytes+=value.byteLength;
      if(bytes>maxBytes) {await reader.cancel();throw new PublicError("Payload too large",413);}
      body+=decoder.decode(value,{stream:true});
    }
    body+=decoder.decode();
    return body;
  } finally {reader.releaseLock();}
}
// Explicitly reviewed storage retention, independent of display window and
// ingress readiness. Deletion remains possible while ingestion is disabled.
// Do not infer approval from the examples or from the presence of a cron.
export async function pruneExpiredGarminRecords(env,now=currentSeconds()) {
  const policy=retentionPolicy(env,now);
  if(!policy) return {enabled:false};
  if(!env.GARMIN_DB) throw new PublicError("Garmin retention configuration is invalid",503);
  const {cutoff}=policy;
  const wellness=wellnessRetentionPolicy(env,now);
  const results=await env.GARMIN_DB.batch([
    env.GARMIN_DB.prepare("DELETE FROM garmin_oauth_flows WHERE expires_at<=?").bind(now),
    env.GARMIN_DB.prepare("DELETE FROM garmin_activities WHERE started_at<? OR received_at<?").bind(cutoff,cutoff),
    env.GARMIN_DB.prepare("DELETE FROM garmin_health WHERE observed_date<? OR received_at<?").bind(wellness.day,wellness.cutoff)
  ]);
  if(results.some(r=>r.success===false)) throw new Error("Garmin retention cleanup failed");
  return {enabled:true};
}

// Prevent delayed or freshly replayed old measurements from reappearing
// after retention deletion. Consent notices are never filtered by this rule.
export function retainedGarminEvents(events,env,receivedAt,now=currentSeconds()) {
  const policy=retentionPolicy(env,now);
  if(!policy) return events;
  const data=receivedAt<policy.cutoff?[]:events.data.filter(({kind,item})=>
    kind==="activities"?Number.isSafeInteger(item.stamp)&&item.stamp>=policy.cutoff:
    typeof item.day==="string"&&item.day>=policy.day);
  return {controls:events.controls,data};
}

// Only bounded counts and fixed labels are logged. No identifiers, URLs,
// timestamps from payloads, measurements, raw payloads or exception text.
const diagnosticKinds=["activities","dailies","sleeps","normalizedHRV","deregistrations","userPermissionsChange","other"];
const diagnosticKind=kind=>diagnosticKinds.includes(kind)?kind:"other";
function countEvents(events) {
  const counts={};
  for(const {kind} of [...events.controls,...events.data]) {
    const key=diagnosticKind(kind);
    counts[key]=(counts[key]??0)+1;
  }
  return counts;
}
function countEnvelope(payload,env) {
  const counts={};
  const hrv=configuredHRVMapping(env);
  for(const [kind,items] of Object.entries(payload)) {
    const key=diagnosticKind(hrv&&kind===hrv.group?"normalizedHRV":kind);
    if(Array.isArray(items)) counts[key]=(counts[key]??0)+items.length;
  }
  return counts;
}
function deliveryLog(fields) {
  // Logging must never affect acknowledgement, retry or storage decisions.
  try { console.info(JSON.stringify({event:"garmin_ingestion",...fields})); } catch {}
}

import strava41 from "./strava41.mjs";

export default {
  async scheduled(_controller,env) {
    if (env.STRAVA_INVITES) {
      try { await strava41.scheduled(_controller,env); }
      catch { console.warn("Strava cleanup failed"); }
    }
    await pruneExpiredGarminRecords(env);
  },
  async fetch(request,env) {
    if (new URL(request.url).pathname.startsWith("/endurostrength/api/strava/")) {
      return strava41.fetch(request,env);
    }
    let stage="route", authenticated=false, counts;
    try {
      const url=new URL(request.url);
      if(url.search||url.hash) throw new PublicError("Unauthorized",401);
      if(url.pathname==="/healthcheck"&&request.method==="GET") return json({service:"garmin-ingestion",state:transportState(env)});
      if(url.pathname!=="/endurostrength/api/garmin/push") throw new PublicError("Not found",404);
      if(request.method!=="POST") throw new PublicError("Method not allowed",405);
      // Fence against consent changes during authentication or a slow upload.
      const receivedAt=currentSeconds();
      stage="source_authentication";
      await verifySource(request,env);
      authenticated=true;
      stage="readiness";
      if(transportState(env)!=="ready") throw new PublicError("Ingestion disabled",503);
      stage="read_body";
      let body;
      const allowLargeDaily=allowDailyProjection(env);
      try {body=await readBounded(request,allowLargeDaily?MAX_DAILY_BODY:MAX_BODY);} catch(e) {if(e instanceof PublicError) throw e; throw new PublicError("Invalid request body",400);}
      stage="parse_envelope";
      let parsed;
      try {parsed=JSON.parse(body);} catch {throw new PublicError("Malformed JSON",400);}
      if(!parsed||typeof parsed!=="object"||Array.isArray(parsed)||!Object.keys(parsed).length||
        Object.values(parsed).some(x=>!Array.isArray(x))) throw new PublicError("Invalid envelope",400);
      counts=countEnvelope(parsed,env);
      stage="payload_validation";
      const dailyOnly=Object.keys(parsed).length===1&&Array.isArray(parsed.dailies);
      if(new TextEncoder().encode(body).byteLength>MAX_BODY&&!(allowLargeDaily&&dailyOnly))
        throw new PublicError("Payload too large",413);
      // Validate the entire delivery and enforce account and category scope
      // before discarding fields. No partial acknowledgement of foreign or
      // malformed events. The original payload is never persisted for dailies.
      stage="delivery_scope";
      const events=await checkDeliveryScope(parsed,env);
      if(allowLargeDaily&&dailyOnly) {
        // Production has no single-account pilot allowlist. Validate the
        // entire daily-only delivery before projection; consumer still
        // performs account and permission checks on each normalized event.
        const dailyEvents=events??(productionDaily(env)?validate(parsed,configuredHRVMapping(env)):null);
        if(!dailyEvents) throw new PublicError("Daily projection unavailable",503);
        parsed={dailies:dailyEvents.data.map(({id,item})=>({
          userId:id,calendarDate:item.day,restingHeartRateInBeatsPerMinute:item.resting
        }))};
      }
      // Keep version 2 compatible with the existing consumer. It revalidates
      // the projected payload, consent, account, stage and receipt time.
      // Encrypt independently of OAuth keys and await durable queue receipt.
      const envelope=JSON.stringify({receivedAt,payload:parsed});
      if(new TextEncoder().encode(envelope).byteLength>MAX_BODY+128) throw new PublicError("Payload too large",413);
      stage="queue_send";
      const sealed=await seal(queueCrypto(env),envelope);
      await env.GARMIN_DELIVERY_QUEUE.send({version:2,sealed});
      deliveryLog({stage:"ingress",outcome:"queued",received:counts});
      return json({received:true});
    } catch(e) {
      const response=handleError(e);
      // Do not log untrusted unauthenticated request contents.
      if(authenticated) deliveryLog({stage:"ingress",outcome:"rejected",at:stage,httpStatus:response.status,...(counts?{received:counts}:{})});
      return response;
    }
  },
  async queue(batch,env) {
    for(const message of batch.messages) {
      let stage="readiness";
      try {
        if(transportState(env)!=="ready") {deliveryLog({stage:"queue",outcome:"retry",at:stage});message.retry();continue;}
        stage="decode";
        if(message.body?.version!==2||typeof message.body.sealed!=="string") throw Error("Invalid message");
        const body=JSON.parse(await unseal(queueCrypto(env),message.body.sealed));
        const now=currentSeconds();
        // Do not automatically replay old or unversioned envelopes. Expired
        // control events also require operator review, not silent acknowledgement.
        if(!Number.isSafeInteger(body.receivedAt)||body.receivedAt<=0||body.receivedAt>now||now-body.receivedAt>86400) throw Error("Expired or invalid receipt");
        stage="delivery_scope";
        await checkDeliveryScope(body.payload,env);
        stage="validate";
        const metricsMapping=activityMetricsMapping(env,"ingest");
        const events=validate(body.payload,configuredHRVMapping(env),metricsMapping);
        stage="retention";
        const retained=retainedGarminEvents(events,env,body.receivedAt,now);
        const received=countEvents(events), eligible=countEvents(retained), byCategory={};
        stage="ingest";
        const result=await ingest(env.GARMIN_DB,retained,permissions(env),body.receivedAt,env.GARMIN_GRANULAR_CONSENT_ENABLED==="true",(kind,outcome)=>{
          const key=diagnosticKind(kind);
          const bucket=byCategory[key]??(byCategory[key]={});
          bucket[outcome]=(bucket[outcome]??0)+1;
        },metricsMapping);
        stage="ack";
        message.ack();
        deliveryLog({stage:"queue",outcome:"processed",received,eligible,byCategory,...result});
      } catch {
        // Queue retry/DLQ policy handles failures. Never log bodies or errors
        // carrying external data. Review retention and deletion before live use.
        deliveryLog({stage:"queue",outcome:"retry",at:stage});
        message.retry();
      }
    }
  }
};
