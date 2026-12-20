// Standalone, opt-in ingestion boundary. No OAuth secrets or upstream URL fetches.
import { PublicError, json, sha256, currentSeconds } from "../../functions/_lib/garmin-core.js";
import { normalizedActivity, normalizedPermissions } from "../../functions/_lib/garmin-handlers.js";

import {normalizeActivityMetrics,revalidateActivityMetrics} from "../../functions/_lib/garmin-activity-metrics.mjs";
import {normalizeHRVMeasurement} from "./hrv-normalized.mjs";
import {invalidateAccountFlows} from "../../functions/_lib/garmin-device-transfer.mjs";

const carryFields=new Set(["maximumHeartRate", "activeCalories", "elevationGainMeters", "elevationLossMeters", "runCadenceSPM", "maxRunCadenceSPM", "cyclingCadenceRPM", "maxCyclingCadenceRPM", "swimCadenceSPM", "activeLengths", "stepCount", "avgSpeedMPS", "maxSpeedMPS", "avgPaceMinKm", "maxPaceMinKm"]);
const MAX_EVENTS=100;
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

function health(event,kind) {
  const day=event.calendarDate;
  if(typeof day!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const date=new Date(day+"T00:00:00Z");
  if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==day) return null;
  const value=event.sleepTimeInSeconds??event.durationInSeconds;
  const sleep=kind==="sleeps"&&typeof value==="number"&&Number.isFinite(value)&&value>=0&&value<=86400?Math.round(value):null;
  const hr=event.restingHeartRateInBeatsPerMinute;
  const resting=Number.isInteger(hr)&&hr>=25&&hr<=250?hr:null;
  if(sleep===null&&resting===null) return null;
  // Rank revisions only within the same authenticated delivery. Garmin's
  // daily duration is cumulative; a known finalized sleep outranks an
  // unclassified/preliminary one. Do not store these ranking inputs.
  const rank=kind==="dailies"&&Number.isSafeInteger(event.durationInSeconds)&&
    event.durationInSeconds>=0&&event.durationInSeconds<=86400?event.durationInSeconds:
    kind==="sleeps"&&event.validation==="ENHANCED_FINAL"?1:0;
  return {day,sleep,resting,rank};
}

// Validate whole envelope before database writes. Reject unknown group shapes,
// and never follow notification callback URLs. Consent events are handled first.
export function validate(payload,hrvMapping=null,metricsMapping=null) {
  if(!object(payload)||!Object.keys(payload).length) throw new PublicError("Invalid payload",400);
  let total=0;
  const controls=[], data=[];
  for(const [kind,events] of Object.entries(payload)) {
    const isHRV=hrvMapping!==null&&kind===hrvMapping.group;
    if((!GROUPS.has(kind)&&!isHRV)||!Array.isArray(events)) throw new PublicError("Unsupported payload group",422);
    total+=events.length;
    if(total>MAX_EVENTS) throw new PublicError("Too many events",413);
    for(let event of events) {
      if(!object(event)||!validID(event.userId)||"callbackURL" in event||"callbackUrl" in event) throw new PublicError("Invalid push event",422);
      if(kind==="deregistrations"||kind==="userPermissionsChange") {
        controls.push({kind,id:event.userId,remaining:kind==="userPermissionsChange"&&Array.isArray(event.permissions)?normalizedPermissions(event.permissions):[]}); continue;
      }
      if(isHRV) {
        // Map only the daily average. A missing measurement is not zero.
        const item=normalizeHRVMeasurement({day:event.calendarDate,milliseconds:event[hrvMapping.averageField]});
        if(!item) throw new PublicError("Invalid HRV summary",422);
        data.push({kind:"normalizedHRV",id:event.userId,item});
        continue;
      }
      if(kind==="activities") {
        if(metricsMapping && object(event.summary)) {
          const nested=event.summary;
          if(("userId" in nested && nested.userId!==event.userId) ||
             ["activityId","summaryId","activityType","startTimeInSeconds"].some(k=>k in nested && k in event && nested[k]!==event[k]))
            throw new PublicError("Conflicting activity summary",422);
          event={...nested,...event};
        }
        const id=event.summaryId??event.activityId;
        const stamp=event.startTimeInSeconds??event.startTimeInSecondsUTC;
        if(!((typeof id==="string"&&/^[a-zA-Z0-9_-]{1,100}$/.test(id))||
             (typeof id==="number"&&Number.isSafeInteger(id)&&id>0))||
           !Number.isSafeInteger(stamp)) throw new PublicError("Invalid activity identity",422);
      }
      const item=kind==="activities"?normalizedActivity(event):health(event,kind);
      if(!item) throw new PublicError("Invalid summary",422);
      if(kind==="activities"&&metricsMapping) {
        item.performance=normalizeActivityMetrics(event,metricsMapping,item.sport);
        item.hasMappedInput=Object.entries(metricsMapping).some(([k,f])=>carryFields.has(k)&&Object.hasOwn(event,f));
      }
      data.push({kind,id:event.userId,item});
    }
  }
  // Preserve positions of independent records; only reorder revisions of
  // the same account/category/day. Stable order retains old behavior on ties.
  const groups=new Map();
  for(const [index,event] of data.entries()) {
    if(event.kind!=="dailies"&&event.kind!=="sleeps") continue;
    const key=JSON.stringify([event.kind,event.id,event.item.day]);
    if(!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(index);
  }
  for(const indices of groups.values()) {
    const ordered=indices.map(i=>data[i]).sort((a,b)=>b.item.rank-a.item.rank);
    indices.forEach((index,i)=>{data[index]=ordered[i];});
  }
  return {controls,data};
}

export async function ingest(db,events,permissions,receivedAt=null,granular=false,observe=null,metricsMapping=null) {
  // Queued deliveries carry an authenticated receipt timestamp in seconds.
  // A same-second consent change is ambiguous: deny rather than restore data.
  if(receivedAt!==null&&(!Number.isSafeInteger(receivedAt)||receivedAt<=0||receivedAt>currentSeconds())) throw new Error("Invalid delivery receipt");
  let accepted=0, ignored=0, consentEvents=0;
  // Internal observer receives fixed category/reason labels, never event data.
  const report=(kind,outcome)=>{if(observe) observe(kind,outcome);};
  const ignore=(kind,outcome)=>{ignored++;report(kind,outcome);};
  const blocked=new Set();
  // A notice can remove an existing verified grant but never add one.
  // The intersection path is separately gated until provider semantics are
  // approved. Missing/malformed notices clear all grants.
  for(const {kind,id,remaining} of events.controls) {
    blocked.add(id);
    // A complete, well-formed notification covering both configured export
    // scopes is not evidence of withdrawal unless an existing grant is absent.
    // It must NEVER add grants or reanimate a previously invalidated flow.
    // No timestamp or connection update on the no-op path: OAuth independently
    // verifies identity and permissions, and retains its original commit fence.
    // Keep the existing granular-consent path and all withdrawal paths intact.
    if(kind==="userPermissionsChange"&&!granular&&
       typeof permissions.activities==="string"&&permissions.activities.length>0&&
       typeof permissions.dailies==="string"&&permissions.dailies.length>0&&
       remaining.includes(permissions.activities)&&remaining.includes(permissions.dailies)) {
      // Decide inside the D1 transaction, not from a stale JavaScript read.
      // Non-array or malformed stored grants are conservatively quarantined.
      // All guarded deletes precede the grant update so the predicate is stable.
      const guard=` AND EXISTS (SELECT 1 FROM garmin_connections c WHERE c.garmin_user_id=? AND
        CASE WHEN json_valid(c.permissions_json) THEN
          CASE WHEN json_type(c.permissions_json)='array' THEN
            (SELECT COUNT(*) FROM json_each(c.permissions_json))>100 OR
            EXISTS (SELECT 1 FROM json_each(c.permissions_json) p WHERE p.type<>'text'
              OR length(p.value)<1 OR length(p.value)>80 OR p.value GLOB '*[^A-Z0-9_]*'
              OR p.value NOT IN (SELECT value FROM json_each(?)))
          ELSE 1 END
        ELSE 1 END)`;
      const args=[id,JSON.stringify(remaining)];
      const result=await db.batch([
        await invalidateAccountFlows(db,id,guard,args),
        db.prepare("DELETE FROM garmin_activities WHERE garmin_user_id=?"+guard).bind(id,...args),
        db.prepare("DELETE FROM garmin_health WHERE garmin_user_id=?"+guard).bind(id,...args),
        db.prepare("UPDATE garmin_connections SET permissions_json='[]',updated_at=MAX(updated_at+1,unixepoch()) WHERE garmin_user_id=?"+guard).bind(id,...args)
      ]);
      if(result.some(r=>r.success===false)) throw new Error("Permission control transaction failed");
      const changed=Number(result[3]?.meta?.changes??0)>0;
      console.info(JSON.stringify({event:"garmin_oauth",stage:"provider_control",outcome:changed?"full_notice_prior_grant_removed":"full_notice_no_withdrawal",invalidated:Number(result[0]?.meta?.changes??0),activityListed:remaining.includes(permissions.activities),healthListed:remaining.includes(permissions.dailies),permissionCount:remaining.length}));
      consentEvents++;
      continue;
    }
    const invalidate=await invalidateAccountFlows(db,id);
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
      const result=await db.batch([invalidate,db.prepare(intersection).bind(JSON.stringify(remaining),id),
        removeUnlessGranted("garmin_activities").bind(id,id,id,permissions.activities),
        removeUnlessGranted("garmin_health").bind(id,id,id,permissions.dailies)]);
      console.info(JSON.stringify({event:"garmin_oauth",stage:"provider_control",outcome:"permission_change",invalidated:Number(result[0]?.meta?.changes??0),activityListed:remaining.includes(permissions.activities),healthListed:remaining.includes(permissions.dailies),permissionCount:remaining.length}));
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
      const result=await db.batch([invalidate,...mutations,
        db.prepare("DELETE FROM garmin_activities WHERE garmin_user_id=?").bind(id),
        db.prepare("DELETE FROM garmin_health WHERE garmin_user_id=?").bind(id)]);
      console.info(JSON.stringify({event:"garmin_oauth",stage:"provider_control",outcome:kind==="deregistrations"?"deregistration":"permission_change",invalidated:Number(result[0]?.meta?.changes??0),activityListed:remaining.includes(permissions.activities),healthListed:remaining.includes(permissions.dailies),permissionCount:remaining.length}));
    }
    consentEvents++;
  }
  const seenHealthDays=new Set();
  for(const {kind,id,item} of events.data) {
    if(blocked.has(id)) {ignore(kind,"control_in_same_delivery");continue;}
    if(kind==="dailies"||kind==="sleeps") {
      const key=JSON.stringify([kind,id,item.day]);
      if(seenHealthDays.has(key)) {ignore(kind,"superseded_in_delivery");continue;}
      seenHealthDays.add(key);
    }
    const rows=(await db.prepare("SELECT permissions_json,updated_at FROM garmin_connections WHERE garmin_user_id=?").bind(id).all()).results||[];
    // If installations disagree, deny the event until permissions are refreshed.
    if(!rows.length) {ignore(kind,"no_connection");continue;}
    if(!rows.every(row=>hasPermission(row.permissions_json,permissions[kind]))) {ignore(kind,"permission_missing");continue;}
    if(receivedAt!==null&&!rows.every(row=>row.updated_at<receivedAt)) {ignore(kind,"receipt_before_or_at_connection_boundary");continue;}
    // Check the permission snapshots again inside the write, so a concurrent
    // revoke or change cannot leave newly imported records behind.
    const grant=rows[0].permissions_json;
    if(!rows.every(row=>row.permissions_json===grant)) {ignore(kind,"grant_snapshot_disagreement");continue;}
    const guard=" WHERE EXISTS (SELECT 1 FROM garmin_connections WHERE garmin_user_id=? AND permissions_json=?) AND NOT EXISTS (SELECT 1 FROM garmin_connections WHERE garmin_user_id=? AND (permissions_json<>?"+(receivedAt===null?"":" OR updated_at>=?")+")) ";
    const guardArgs=[id,grant,id,grant,...(receivedAt===null?[]:[receivedAt])];
    const now=receivedAt??currentSeconds();
    // Receipt order is not provider event order. Reject older or tied receipts
    // instead of letting a retry overwrite a more recently received record.
    const newer=receivedAt===null?"":" WHERE excluded.received_at > ";
    let statement;
    if(kind==="normalizedHRV") {
      // Internal normalized adapter only, reached through a configured mapping.
      // Use the same health permission and receipt fence.
      const hrv=normalizeHRVMeasurement(item);
      if(!hrv||receivedAt===null||permissions[kind]!==permissions.dailies) {ignore(kind,"invalid_hrv_context");continue;}
      statement=db.prepare("INSERT INTO garmin_health (garmin_user_id,event_kind,observed_date,hrv_milliseconds,received_at) SELECT ?,'hrv',?,?,?"+guard+
        "ON CONFLICT(garmin_user_id,event_kind,observed_date) DO UPDATE SET hrv_milliseconds=excluded.hrv_milliseconds,received_at=excluded.received_at WHERE excluded.received_at > garmin_health.received_at")
        .bind(id,hrv.day,hrv.milliseconds,now,...guardArgs);
    } else if(kind==="activities") {
      const reviewed=metricsMapping!==null;
      const performance=reviewed?revalidateActivityMetrics(item.performance,metricsMapping,item.sport):null;
      // Only preserve mapped summary measurements for the same activity and sport.
      // Do not retain withdrawn keys, unrecognized JSON, or stale coaching classifications.
      const retained=reviewed?Object.keys(metricsMapping).filter(k=>carryFields.has(k)):[];
      const oldValues=retained.map(k=>"'"+k+"',json_extract(garmin_activities.performance_json,'$."+k+"')").join(",");
      const merge=oldValues?
        "CASE WHEN (excluded.sport=garmin_activities.sport OR excluded.sport='unknown') AND json_valid(garmin_activities.performance_json) THEN NULLIF(json_patch(json_patch('{}',json_object("+oldValues+")),COALESCE(excluded.performance_json,'{}')),'{}') ELSE excluded.performance_json END":
        "excluded.performance_json";
      statement=db.prepare("INSERT INTO garmin_activities (garmin_user_id,external_id,started_at,duration_seconds,sport,distance_meters,mean_hr,received_at"+(reviewed?",performance_json":"")+") SELECT ?,?,?,?,?,?,?,?"+(reviewed?",?":"")+guard+
        "ON CONFLICT(garmin_user_id,external_id) DO UPDATE SET started_at=excluded.started_at,duration_seconds=COALESCE(excluded.duration_seconds,garmin_activities.duration_seconds),sport=COALESCE(NULLIF(excluded.sport,'unknown'),garmin_activities.sport),distance_meters=COALESCE(excluded.distance_meters,garmin_activities.distance_meters),mean_hr=COALESCE(excluded.mean_hr,garmin_activities.mean_hr),received_at=excluded.received_at"+(reviewed?",performance_json="+merge:"")+(newer?newer+"garmin_activities.received_at":""))
        .bind(id,item.eventId,item.stamp,item.duration,item.sport,item.distance,item.heart,now,...(reviewed?[performance?JSON.stringify(performance):null]:[]),...guardArgs);
    } else {
      statement=db.prepare("INSERT INTO garmin_health (garmin_user_id,event_kind,observed_date,sleep_seconds,resting_hr,received_at) SELECT ?,?,?,?,?,?"+guard+
        "ON CONFLICT(garmin_user_id,event_kind,observed_date) DO UPDATE SET sleep_seconds=excluded.sleep_seconds,resting_hr=excluded.resting_hr,received_at=excluded.received_at"+(newer?newer+"garmin_health.received_at":""))
        .bind(id,kind,item.day,item.sleep,item.resting,now,...guardArgs);
    }
    const result=await statement.run();
    if(result.meta?.changes===1) {
      accepted++;report(kind,"accepted");
      if(kind==="activities" && metricsMapping) {
        report(kind,item.performance?"metrics_normalized":item.hasMappedInput?"metrics_filtered":"metrics_absent");
      }
    }
    else ignore(kind,"write_guard_or_non_newer_receipt");
  }
  return {accepted,ignored,consentEvents};
}

// This module is shared by the queued transport. It is never an ingress
// service. An accidental deployment must not accept or process any payload.
export default {
  async fetch() {
    return json({error:"Use the dedicated queued ingestion service"},503);
  }
};
