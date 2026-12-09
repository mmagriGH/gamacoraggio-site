// Standalone, opt-in ingestion boundary. No OAuth secrets or upstream URL fetches.
import { PublicError, json, handleError, sha256, currentSeconds } from "../../functions/_lib/garmin-core.js";
import { normalizedActivity, normalizedPermissions } from "../../functions/_lib/garmin-handlers.js";

const MAX_BYTES=262144, MAX_EVENTS=100;
const GROUPS=new Set(["activities","dailies","sleeps","deregistrations","userPermissionsChange"]);
const validID=id=>typeof id==="string" && /^[A-Za-z0-9_-]{8,128}$/.test(id);
const object=value=>value!==null && typeof value==="object" && !Array.isArray(value);
const validSecret=value=>typeof value==="string" && /^[A-Za-z0-9_-]{43,128}$/.test(value);

// Candidate authentication mode only. A provider must confirm it can send this
// header. Never fall back to query or path credentials, even in preview.
export async function authenticate(request,env) {
  const token=env.GARMIN_INGESTION_TOKEN;
  const match=/^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(request.headers.get("Authorization")||"");
  if(!validSecret(token)||!match) throw new PublicError("Unauthorized",401);
  const a=await sha256(token), b=await sha256(match[1]);
  let diff=0; for(let i=0;i<a.length;i++) diff|=a[i]^b[i];
  if(diff!==0) throw new PublicError("Unauthorized",401);
}

function configuredPermissions(env) {
  const a=env.GARMIN_ACTIVITY_PERMISSION, h=env.GARMIN_HEALTH_PERMISSION;
  if(typeof a!=="string"||typeof h!=="string"||!a||!h||a===h||
     !/^[A-Z0-9_]{1,80}$/.test(a)||!/^[A-Z0-9_]{1,80}$/.test(h)) return null;
  return {activities:a,dailies:h,sleeps:h};
}
export function readiness(env) {
  if(env.GARMIN_PUSH_ENABLED!=="true") return "disabled";
  if(env.GARMIN_AUTH_MODE!=="bearer" || env.GARMIN_SECURITY_REVIEWED!=="true" ||
     env.GARMIN_PAYLOAD_REVIEWED!=="true" || !validSecret(env.GARMIN_INGESTION_TOKEN) ||
     !configuredPermissions(env) || !env.GARMIN_DB) return "not_configured";
  return "ready";
}
export function hasPermission(serialized,permission) {
  try {
    return normalizedPermissions(JSON.parse(serialized)).includes(permission);
  } catch { return false; }
}

async function boundedJSON(request) {
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type")||"")) throw new PublicError("JSON required",415);
  const length=request.headers.get("content-length");
  if(length!==null && (!/^\d+$/.test(length)||Number(length)>MAX_BYTES)) throw new PublicError("Payload too large",413);
  const reader=request.body?.getReader();
  if(!reader) throw new PublicError("Missing body",400);
  const decoder=new TextDecoder("utf-8",{fatal:true});
  let total=0, body="";
  try {
    while(true) {
      const {done,value}=await reader.read();
      if(done) break;
      total+=value.byteLength;
      if(total>MAX_BYTES) { await reader.cancel(); throw new PublicError("Payload too large",413); }
      body+=decoder.decode(value,{stream:true});
    }
    body+=decoder.decode();
    return JSON.parse(body);
  } catch(e) {
    if(e instanceof PublicError) throw e;
    throw new PublicError("Malformed JSON",400);
  } finally { reader.releaseLock(); }
}

function health(event,kind) {
  const day=event.calendarDate;
  if(typeof day!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const date=new Date(day+"T00:00:00Z");
  if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==day) return null;
  const value=event.sleepTimeInSeconds??event.durationInSeconds;
  const sleep=kind==="sleeps"&&typeof value==="number"&&Number.isFinite(value)&&value>=0&&value<=86400?Math.round(value):null;
  const hr=event.restingHeartRateInBeatsPerMinute;
  const resting=Number.isInteger(hr)&&hr>=25&&hr<=250?hr:null;
  return sleep===null&&resting===null?null:{day,sleep,resting};
}

// Validate whole envelope before database writes. Reject unknown group shapes,
// and never follow notification callback URLs. Consent events are handled first.
export function validate(payload) {
  if(!object(payload)||!Object.keys(payload).length) throw new PublicError("Invalid payload",400);
  let total=0;
  const controls=[], data=[];
  for(const [kind,events] of Object.entries(payload)) {
    if(!GROUPS.has(kind)||!Array.isArray(events)) throw new PublicError("Unsupported payload group",422);
    total+=events.length;
    if(total>MAX_EVENTS) throw new PublicError("Too many events",413);
    for(const event of events) {
      if(!object(event)||!validID(event.userId)||"callbackURL" in event||"callbackUrl" in event) throw new PublicError("Invalid push event",422);
      if(kind==="deregistrations"||kind==="userPermissionsChange") {
        controls.push({kind,id:event.userId,remaining:kind==="userPermissionsChange"&&Array.isArray(event.permissions)?normalizedPermissions(event.permissions):[]}); continue;
      }
      if(kind==="activities") {
        const id=event.summaryId??event.activityId;
        const stamp=event.startTimeInSeconds??event.startTimeInSecondsUTC;
        if(!((typeof id==="string"&&/^[a-zA-Z0-9_-]{1,100}$/.test(id))||
             (typeof id==="number"&&Number.isSafeInteger(id)&&id>0))||
           !Number.isSafeInteger(stamp)) throw new PublicError("Invalid activity identity",422);
      }
      const item=kind==="activities"?normalizedActivity(event):health(event,kind);
      if(!item) throw new PublicError("Invalid summary",422);
      data.push({kind,id:event.userId,item});
    }
  }
  return {controls,data};
}

export async function ingest(db,events,permissions,receivedAt=null,granular=false) {
  // Queued deliveries carry an authenticated receipt timestamp in seconds.
  // A same-second consent change is ambiguous: deny rather than restore data.
  if(receivedAt!==null&&(!Number.isSafeInteger(receivedAt)||receivedAt<=0||receivedAt>currentSeconds())) throw new Error("Invalid delivery receipt");
  let accepted=0, ignored=0, consentEvents=0;
  const blocked=new Set();
  // A notice can remove an existing verified grant but never add one.
  // The intersection path is separately gated until provider semantics are
  // approved. Missing/malformed notices clear all grants.
  for(const {kind,id,remaining} of events.controls) {
    blocked.add(id);
    const invalidate=db.prepare("DELETE FROM garmin_oauth_flows WHERE device_hash IN (SELECT device_hash FROM garmin_connections WHERE garmin_user_id=?)").bind(id);
    if(kind==="userPermissionsChange"&&granular&&remaining.length>0) {
      // Intersect inside the atomic write, not a read/modify/write snapshot.
      // Malformed existing permission values cannot become valid grants.
      const intersection=`UPDATE garmin_connections SET permissions_json=(WITH grants AS (
        SELECT value,type FROM json_each(CASE WHEN json_valid(permissions_json) THEN
          CASE WHEN json_type(permissions_json)='array' THEN permissions_json
            WHEN json_type(permissions_json,'$.permissions')='array' THEN json_extract(permissions_json,'$.permissions')
            ELSE '[]' END ELSE '[]' END)
        ) SELECT CASE WHEN (SELECT COUNT(*) FROM grants)>100 OR EXISTS
          (SELECT 1 FROM grants WHERE type<>'text' OR length(value)<1 OR length(value)>80 OR value GLOB '*[^A-Z0-9_]*')
          THEN '[]' ELSE (SELECT json_group_array(value) FROM
            (SELECT DISTINCT value FROM grants WHERE value IN (SELECT value FROM json_each(?)) ORDER BY value))
          END), updated_at=MAX(updated_at+1,unixepoch()) WHERE garmin_user_id=?`;
      const removeUnlessGranted=table=>db.prepare("DELETE FROM "+table+" WHERE garmin_user_id=? AND (NOT EXISTS (SELECT 1 FROM garmin_connections WHERE garmin_user_id=?) OR EXISTS (SELECT 1 FROM garmin_connections c WHERE c.garmin_user_id=? AND NOT EXISTS (SELECT 1 FROM json_each(c.permissions_json) WHERE value=?)))");
      await db.batch([invalidate,db.prepare(intersection).bind(JSON.stringify(remaining),id),
        removeUnlessGranted("garmin_activities").bind(id,id,id,permissions.activities),
        removeUnlessGranted("garmin_health").bind(id,id,id,permissions.dailies)]);
    } else {
      // A deregistration already queued before a newer connection boundary
      // cannot safely establish that the newer credentials were deregistered.
      // Keep the account locked with no grants or data instead of deleting its
      // credentials. A fresh explicit authorization is required to recover.
      // Decide atomically across all installations; never partially delete.
      const clear=db.prepare("UPDATE garmin_connections SET permissions_json='[]',updated_at=MAX(updated_at+1,unixepoch()) WHERE garmin_user_id=?").bind(id);
      const mutations=kind!=="deregistrations"?[clear]:receivedAt===null
        ? [db.prepare("DELETE FROM garmin_connections WHERE garmin_user_id=?").bind(id)]
        : [db.prepare("DELETE FROM garmin_connections WHERE garmin_user_id=? AND NOT EXISTS (SELECT 1 FROM garmin_connections c WHERE c.garmin_user_id=? AND c.updated_at>=?)").bind(id,id,receivedAt),clear];
      await db.batch([invalidate,...mutations,
        db.prepare("DELETE FROM garmin_activities WHERE garmin_user_id=?").bind(id),
        db.prepare("DELETE FROM garmin_health WHERE garmin_user_id=?").bind(id)]);
    }
    consentEvents++;
  }
  for(const {kind,id,item} of events.data) {
    if(blocked.has(id)) {ignored++;continue;}
    const rows=(await db.prepare("SELECT permissions_json,updated_at FROM garmin_connections WHERE garmin_user_id=?").bind(id).all()).results||[];
    // If installations disagree, deny the event until permissions are refreshed.
    if(!rows.length||!rows.every(row=>hasPermission(row.permissions_json,permissions[kind])&&(receivedAt===null||row.updated_at<receivedAt))) {ignored++;continue;}
    // Check the permission snapshots again inside the write, so a concurrent
    // revoke or change cannot leave newly imported records behind.
    const grant=rows[0].permissions_json;
    if(!rows.every(row=>row.permissions_json===grant)) {ignored++;continue;}
    const guard=" WHERE EXISTS (SELECT 1 FROM garmin_connections WHERE garmin_user_id=? AND permissions_json=?) AND NOT EXISTS (SELECT 1 FROM garmin_connections WHERE garmin_user_id=? AND (permissions_json<>?"+(receivedAt===null?"":" OR updated_at>=?")+")) ";
    const guardArgs=[id,grant,id,grant,...(receivedAt===null?[]:[receivedAt])];
    const now=receivedAt??currentSeconds();
    // Receipt order is not provider event order. Reject older or tied receipts
    // instead of letting a retry overwrite a more recently received record.
    const newer=receivedAt===null?"":" WHERE excluded.received_at > ";
    let statement;
    if(kind==="activities") {
      statement=db.prepare("INSERT INTO garmin_activities (garmin_user_id,external_id,started_at,duration_seconds,sport,distance_meters,mean_hr,received_at) SELECT ?,?,?,?,?,?,?,?"+guard+
        "ON CONFLICT(garmin_user_id,external_id) DO UPDATE SET started_at=excluded.started_at,duration_seconds=excluded.duration_seconds,sport=excluded.sport,distance_meters=excluded.distance_meters,mean_hr=excluded.mean_hr,received_at=excluded.received_at"+(newer?newer+"garmin_activities.received_at":""))
        .bind(id,item.eventId,item.stamp,item.duration,item.sport,item.distance,item.heart,now,...guardArgs);
    } else {
      statement=db.prepare("INSERT INTO garmin_health (garmin_user_id,event_kind,observed_date,sleep_seconds,resting_hr,received_at) SELECT ?,?,?,?,?,?"+guard+
        "ON CONFLICT(garmin_user_id,event_kind,observed_date) DO UPDATE SET sleep_seconds=excluded.sleep_seconds,resting_hr=excluded.resting_hr,received_at=excluded.received_at"+(newer?newer+"garmin_health.received_at":""))
        .bind(id,kind,item.day,item.sleep,item.resting,now,...guardArgs);
    }
    const result=await statement.run();
    if(result.meta?.changes===1) accepted++;else ignored++;
  }
  return {accepted,ignored,consentEvents};
}

export default {
  async fetch(request,env) {
    try {
      const url=new URL(request.url);
      if(url.search||url.hash) return json({error:"Unauthorized"},401);
      if(url.pathname==="/healthcheck"&&request.method==="GET") return json({service:"garmin-ingestion",state:readiness(env)});
      if(url.pathname!=="/endurostrength/api/garmin/push") return json({error:"Not found"},404);
      if(request.method!=="POST") return json({error:"Method not allowed"},405);
      await authenticate(request,env);
      if(readiness(env)!=="ready") throw new PublicError("Garmin ingestion is disabled",503);
      const events=validate(await boundedJSON(request));
      const counts=await ingest(env.GARMIN_DB,events,configuredPermissions(env));
      // No raw request data, URLs, payloads or identifiers in application logs.
      return json(counts);
    } catch(e) { return handleError(e); }
  }
};
