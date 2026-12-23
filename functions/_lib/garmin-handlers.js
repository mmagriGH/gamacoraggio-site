import {
  callbackURL, GARMIN_AUTHORIZE, GARMIN_USER_ID, GARMIN_PERMISSIONS, GARMIN_REVOKE,
  currentSeconds, PublicError, json, html, handleError, requireReady, randomSecret,
  deviceHash, seal, unseal, pkceChallenge, tokenRequest, garminAuthorized, connected,
  validAccessToken, deleteExpiredFlows, authenticateWebhook, safePositiveNumber, requireOAuthPilot, requireOAuthPilotAccount, retentionPolicy, wellnessRetentionPolicy, requireReviewedOAuthAccess, productionAccessSettings
} from "./garmin-core.js";
import {activityMetricsMapping,exposeActivityMetrics} from "./garmin-activity-metrics.mjs";
import {transferSnapshot,checkedGrants,encodeFlow,decodeFlow,commitAuthorizedTransfer,bindFlowAccount,invalidateAccountFlows} from "./garmin-device-transfer.mjs";

const run = async (context, handler, asHtml = false, allowWithdrawal = false) => {
  try { requireReady(context.env,allowWithdrawal); return await handler(context); }
  catch (error) {
    if (asHtml) return html(error instanceof PublicError ? error.message : "Could not complete Garmin authorization", error instanceof PublicError ? error.status : 503);
    return handleError(error);
  }
};
// Normalize legacy stored permission envelopes and current array values.
// Invalid or missing values must never imply a grant.
export function normalizedPermissions(value) {
  const list=Array.isArray(value)?value:value?.permissions;
  if(!Array.isArray(list)||list.length>100||!list.every(x=>typeof x==="string"&&/^[A-Z0-9_]{1,80}$/.test(x))) return [];
  return [...new Set(list)].sort();
}
function storedPermissions(value) {
  try { return normalizedPermissions(JSON.parse(value)); } catch { return []; }
}
export const start = context => run(context, async ({request,env}) => {
  requireReviewedOAuthAccess(env);
  const hash=await deviceHash(request);
  const existing=await connected(env,hash);
  if(existing) await requireOAuthPilotAccount(env,existing.garmin_user_id);
  await deleteExpiredFlows(env);
  const state=randomSecret();
  const verifier=randomSecret(64);
  const transfer=request.headers.get("X-EnduroStrength-Transfer")==="1";
  await env.GARMIN_DB.prepare("INSERT INTO garmin_oauth_flows (state,device_hash,verifier_ciphertext,expires_at) VALUES (?,?,?,?)")
    .bind(state,hash,await seal(env,encodeFlow(verifier,transfer)),currentSeconds()+600).run();
  const url=new URL(GARMIN_AUTHORIZE);
  url.search=new URLSearchParams({
    client_id:env.GARMIN_CLIENT_ID,response_type:"code",code_challenge:await pkceChallenge(verifier),
    code_challenge_method:"S256",redirect_uri:callbackURL(env),state
  }).toString();
  oauthDiagnostic("start",transfer?"transfer_started":"link_started");
  return json({authorizationURL:url.toString(),expiresIn:600,transferAccepted:transfer});
});
// Diagnostics contain only a fixed stage/outcome, never request or account data.
export function oauthFlowOutcome(flow, now) {
  if (!flow) return "missing_or_invalidated";
  if (flow.expires_at < now) return "expired";
  if (flow.consumed_at != null) return "already_consumed";
  return "ready";
}
function oauthDiagnostic(stage, outcome) {
  console.info(JSON.stringify({event:"garmin_oauth",stage,outcome}));
}
export const callback = context => run(context, async ({request,env}) => {
  requireReviewedOAuthAccess(env);
  const args=new URL(request.url).searchParams;
  const state=args.get("state") || "";
  if(!/^[A-Za-z0-9_-]{43}$/.test(state)) throw new PublicError("Invalid authorization state",400);
  const flow=await env.GARMIN_DB.prepare("SELECT * FROM garmin_oauth_flows WHERE state=?").bind(state).first();
  const outcome=oauthFlowOutcome(flow,currentSeconds());
  oauthDiagnostic("callback_lookup",outcome);
  if(outcome==="expired") throw new PublicError("This Garmin sign-in session expired. Open EnduroStrength to try again.",400);
  if(outcome==="missing_or_invalidated") throw new PublicError("Garmin sign-in could not be completed. Open EnduroStrength to check your connection or start again.",400);
  if(outcome==="already_consumed") throw new PublicError("This Garmin sign-in was already processed or is still being checked. Open EnduroStrength to check your connection.",409);
  const consumedAt=currentSeconds();
  const consumed=await env.GARMIN_DB.prepare("UPDATE garmin_oauth_flows SET consumed_at=? WHERE state=? AND consumed_at IS NULL AND expires_at>=?")
    .bind(consumedAt,state,consumedAt).run();
  if(consumed.meta.changes!==1) {
    oauthDiagnostic("callback_claim","claim_rejected");
    throw new PublicError("This Garmin sign-in could not be claimed. Open EnduroStrength to check your connection or try again.",409);
  }
  oauthDiagnostic("callback_claim","claimed");
  if(args.has("error")) return html("Garmin authorization was declined. No data was imported.");
  const code=args.get("code");
  if(!code||code.length>2048) throw new PublicError("Authorization code missing",400);
  const mode=decodeFlow(await unseal(env,flow.verifier_ciphertext));
  const token=await tokenRequest(env,{
    grant_type:"authorization_code",code,code_verifier:mode.verifier,redirect_uri:callbackURL(env)
  });
  const identity=await garminAuthorized(GARMIN_USER_ID,token.access_token);
  if(typeof identity.userId!=="string" || !identity.userId || identity.userId.length>128) throw new PublicError("Garmin did not return a valid user identifier",502);
  await requireOAuthPilotAccount(env,identity.userId);
  await bindFlowAccount(env.GARMIN_DB,{state,flow,consumedAt,id:identity.userId,now:currentSeconds()});
  const before=await transferSnapshot(env.GARMIN_DB,identity.userId);
  const permissions=checkedGrants(await garminAuthorized(GARMIN_PERMISSIONS,token.access_token));
  const previous=await connected(env,flow.device_hash);
  if(previous && previous.garmin_user_id!==identity.userId) {
    throw new PublicError("Disconnect the previous Garmin account before linking a different one",409);
  }
  await requireOAuthPilotAccount(env,identity.userId);
  const now=currentSeconds();
  const capacity=productionAccessSettings(env)?.capacity??1;
  await commitAuthorizedTransfer(env.GARMIN_DB,{
    flow,state,consumedAt,id:identity.userId,before,fresh:permissions,transfer:mode.transfer,
    access:await seal(env,token.access_token),refresh:await seal(env,token.refresh_token),
    accessExpires:now+Number(token.expires_in||3600),
    refreshExpires:token.refresh_token_expires_in?now+Number(token.refresh_token_expires_in):null,
    now,capacity
  });
  oauthDiagnostic("callback_commit","linked");
  return html("Your account has been linked.", 200, true);
},true);
export const status = context => run(context, async ({request,env}) => {
  requireReviewedOAuthAccess(env);
  const hash=await deviceHash(request);
  const conn=await connected(env,hash);
  if(conn) await requireOAuthPilotAccount(env,conn.garmin_user_id);
  return json({connected:!!conn,permissions:conn?storedPermissions(conn.permissions_json):[],lastUpdated:conn?.updated_at||null,authorizationNeedsVerification:!!conn&&conn.access_expires_at<=currentSeconds()});
});
// Verify the existing token, renewing through the protected refresh boundary when expired.
// An observed permission discrepancy quarantines the account; never add grants.
// Do not return the account ID, token, or raw upstream permission response.
export const verifyAuthorization = context => run(context, async ({request,env}) => {
  requireReviewedOAuthAccess(env);
  const hash=await deviceHash(request);
  let conn=await connected(env,hash);
  if(!conn) return json({state:"not_linked",activityGranted:false,healthGranted:false});
  await requireOAuthPilotAccount(env,conn.garmin_user_id);
  if(conn.access_expires_at===-1) return json({state:"refresh_required",activityGranted:false,healthGranted:false});
  if(conn.access_expires_at<=currentSeconds()) {
    if(!conn.refresh_ciphertext||(conn.refresh_expires_at&&conn.refresh_expires_at<=currentSeconds()))
      return json({state:"refresh_required",activityGranted:false,healthGranted:false});
    const original=conn;
    const renewed=await validAccessToken(env,conn);
    conn=await connected(env,hash);
    if(!conn||conn.garmin_user_id!==original.garmin_user_id||
      conn.permissions_json!==original.permissions_json||conn.access_expires_at<=currentSeconds()||
      await unseal(env,conn.access_ciphertext)!==renewed)
      throw new PublicError("Garmin connection changed during renewal; check again",409);
  }
  const id=conn.garmin_user_id;
  const columns="device_hash,updated_at,permissions_json,access_ciphertext,refresh_ciphertext,access_expires_at,refresh_expires_at";
  const snapshot=async()=> (await env.GARMIN_DB.prepare("SELECT "+columns+" FROM garmin_connections WHERE garmin_user_id=? ORDER BY device_hash").bind(id).all()).results||[];
  const values=row=>[row.device_hash,row.updated_at,row.permissions_json,row.access_ciphertext,row.refresh_ciphertext,row.access_expires_at,row.refresh_expires_at];
  const before=await snapshot();
  if(!before.some(row=>JSON.stringify(values(row))===JSON.stringify(values(conn))))
    throw new PublicError("Garmin connection changed during verification; check again",409);
  const expected=JSON.stringify(before.map(values));
  const access=await unseal(env,conn.access_ciphertext);
  const identity=await garminAuthorized(GARMIN_USER_ID,access);
  if(identity?.userId!==conn.garmin_user_id) throw new PublicError("Garmin account identity does not match the stored connection",409);
  const response=await garminAuthorized(GARMIN_PERMISSIONS,access);
  const list=Array.isArray(response)?response:response?.permissions;
  if(!Array.isArray(list)||list.length>100||!list.every(x=>typeof x==="string"&&/^[A-Z0-9_]{1,80}$/.test(x))) throw new PublicError("Garmin returned invalid permissions",502);
  const fresh=normalizedPermissions(list);
  const current=await connected(env,hash);
  if(!current||current.garmin_user_id!==conn.garmin_user_id||current.updated_at!==conn.updated_at||
    current.access_ciphertext!==conn.access_ciphertext||current.refresh_ciphertext!==conn.refresh_ciphertext||
    current.access_expires_at!==conn.access_expires_at||current.permissions_json!==conn.permissions_json)
    throw new PublicError("Garmin connection changed during verification; check again",409);
  const after=await snapshot();
  await requireOAuthPilotAccount(env,id);
  if(JSON.stringify(after.map(values))!==expected)
    throw new PublicError("Garmin connection changed during verification; check again",409);
  const prior=storedPermissions(conn.permissions_json);
  const same=before.every(row=>JSON.stringify(fresh)===JSON.stringify(storedPermissions(row.permissions_json)));
  // Extra upstream scopes alone are not withdrawal. Retain only previously
  // verified, agreeing grants; added grants require explicit fresh OAuth.
  const additive=prior.length>0&&prior.every(p=>fresh.includes(p))&&
    before.every(row=>JSON.stringify(prior)===JSON.stringify(storedPermissions(row.permissions_json)));
  if(!same&&!additive) {
    // Conservative account-wide withdrawal: only explicit reauthorization can
    // restore grants. All deletes and the grant change share an atomic snapshot
    // guard, so an older verification cannot erase a newer connection.
    const guard=" AND (SELECT COALESCE(json_group_array(json_array("+columns+")),'[]') FROM (SELECT "+columns+" FROM garmin_connections WHERE garmin_user_id=? ORDER BY device_hash))=?";
    const result=await env.GARMIN_DB.batch([
      await invalidateAccountFlows(env.GARMIN_DB,id,guard,[id,expected]),
      env.GARMIN_DB.prepare("DELETE FROM garmin_activities WHERE garmin_user_id=?"+guard).bind(id,id,expected),
      env.GARMIN_DB.prepare("DELETE FROM garmin_health WHERE garmin_user_id=?"+guard).bind(id,id,expected),
      env.GARMIN_DB.prepare("UPDATE garmin_connections SET permissions_json='[]',updated_at=MAX(updated_at+1,unixepoch()) WHERE garmin_user_id=?"+guard).bind(id,id,expected)
    ]);
    oauthDiagnostic("verification_quarantine",Number(result[0]?.meta?.changes??0)>0?"flows_invalidated":"no_flows_invalidated");
    const last=result[result.length-1];
    if(Number(last?.meta?.changes??last?.changes)!==before.length)
      throw new PublicError("Garmin connection changed during verification; check again",409);
    return json({state:"permissions_changed",activityGranted:false,healthGranted:false,checkedAt:currentSeconds()});
  }
  return json({state:"verified",
    activityGranted:prior.includes(env.GARMIN_ACTIVITY_PERMISSION),
    healthGranted:prior.includes(env.GARMIN_HEALTH_PERMISSION),
    checkedAt:currentSeconds()});
});
export const disconnect = context => run(context, async ({request,env}) => {
  const hash=await deviceHash(request);
  const conn=await connected(env,hash);
  if(!conn) {
    // Withdrawal before the OAuth callback commits must invalidate its flow.
    // The callback INSERT checks this state again after upstream awaits.
    await env.GARMIN_DB.prepare("DELETE FROM garmin_oauth_flows WHERE device_hash=?").bind(hash).run();
    // If a callback committed during the first lookup, require another withdrawal.
    if(await connected(env,hash)) throw new PublicError("Connection changed; retry disconnect",409);
    return json({connected:false});
  }
  const id=conn.garmin_user_id;
  // User withdrawal first: suppress imports and erase local records even if
  // the upstream revocation fails. Keep encrypted credentials solely so that
  // revocation can be retried, not so that importing can resume.
  await env.GARMIN_DB.batch([
    await invalidateAccountFlows(env.GARMIN_DB,id),
    env.GARMIN_DB.prepare("UPDATE garmin_connections SET permissions_json='[]',updated_at=MAX(updated_at+1,unixepoch()) WHERE garmin_user_id=?").bind(id),
    env.GARMIN_DB.prepare("DELETE FROM garmin_activities WHERE garmin_user_id=?").bind(id),
    env.GARMIN_DB.prepare("DELETE FROM garmin_health WHERE garmin_user_id=?").bind(id)
  ]);
  const snapshot=async()=> (await env.GARMIN_DB.prepare("SELECT device_hash,updated_at,permissions_json FROM garmin_connections WHERE garmin_user_id=? ORDER BY device_hash").bind(id).all()).results||[];
  const before=await snapshot();
  const current=await connected(env,hash);
  if(!current) return json({connected:false,deletedData:true});
  if(current.garmin_user_id!==id||current.permissions_json!=="[]"||
    !before.some(row=>row.device_hash===hash&&row.updated_at===current.updated_at)||
    before.some(row=>row.permissions_json!=="[]")) throw new PublicError("Connection changed; check Garmin permissions again",409);
  try {
    const access=await validAccessToken(env,current);
    await garminAuthorized(GARMIN_REVOKE,access,"DELETE");
  } catch {
    throw new PublicError("Imported data was deleted and local import stopped. Garmin revocation was not confirmed; remove EnduroStrength in Garmin Connected Apps or retry disconnect.",502);
  }
  // A provider revoke may affect a newly authorized grant upstream. Never
  // treat a late response as proof that new local credentials can be deleted.
  // A refresh during revoke can advance the boundary too: require retry.
  // Compare the full account snapshot inside the atomic batch, not just
  // before it. Keep the connections until dependent deletes have run.
  const expected=JSON.stringify(before.map(row=>[row.device_hash,row.updated_at,row.permissions_json]));
  const guard=" AND (SELECT COALESCE(json_group_array(json_array(device_hash,updated_at,permissions_json)),'[]') FROM (SELECT device_hash,updated_at,permissions_json FROM garmin_connections WHERE garmin_user_id=? ORDER BY device_hash))=?";
  await env.GARMIN_DB.batch([
    await invalidateAccountFlows(env.GARMIN_DB,id,guard,[id,expected]),
    env.GARMIN_DB.prepare("DELETE FROM garmin_activities WHERE garmin_user_id=?"+guard).bind(id,id,expected),
    env.GARMIN_DB.prepare("DELETE FROM garmin_health WHERE garmin_user_id=?"+guard).bind(id,id,expected),
    env.GARMIN_DB.prepare("DELETE FROM garmin_connections WHERE garmin_user_id=?"+guard).bind(id,id,expected)
  ]);
  if((await snapshot()).length) throw new PublicError("Garmin connection changed during revocation; verify Connected Apps and reconnect if necessary",409);
  return json({connected:false,deletedData:true});
},false,true);
function dateFromSeconds(n) {
  if(!Number.isFinite(n)) return null;
  const d=new Date(n*1000);
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0,10) : null;
}
function integerInRange(value,min,max) { return Number.isInteger(value) && value>=min && value<=max ? value:null; }
// Missing/null values must remain missing rather than Number(null) == 0.
// Integer seconds are the wire contract with the iOS preview.
function optionalNumber(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return NaN;
}
function normalizedSeconds(value,max) {
  const n=safePositiveNumber(optionalNumber(value),max);
  return n===null ? null : Math.round(n);
}
// Garmin Activity API push summaries identify workouts by summaryId. Some
// variants also carry activityId, so preserve it as a fallback.
export function normalizedActivity(activity) {
  const eventId=String(activity.summaryId ?? activity.activityId ?? "").slice(0,100);
  const stamp=Number(activity.startTimeInSeconds ?? activity.startTimeInSecondsUTC);
  if(!/^[a-zA-Z0-9_-]{1,100}$/.test(eventId)||!Number.isFinite(stamp)||stamp<946684800||stamp>currentSeconds()+86400) return null;
  const duration=normalizedSeconds(activity.durationInSeconds,172800);
  const distance=safePositiveNumber(optionalNumber(activity.distanceInMeters),1000000);
  const heart=integerInRange(Number(activity.averageHeartRateInBeatsPerMinute),25,250);
  const sport=String(activity.activityType ?? "unknown").replace(/[^a-zA-Z0-9 _-]/g,"").slice(0,40)||"unknown";
  return {eventId,stamp,duration,distance,heart,sport};
}
function normalizedHealth(event,kind) {
  const day=String(event.calendarDate??dateFromSeconds(Number(event.startTimeInSeconds))??"");
  if(!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const sleep=kind==="sleeps" ? normalizedSeconds(event.sleepTimeInSeconds??event.durationInSeconds,86400) : null;
  const resting=integerInRange(Number(event.restingHeartRateInBeatsPerMinute),25,250);
  if(sleep===null&&resting===null) return null;
  return {kind,day,sleep,resting};
}
// Legacy Pages endpoint must never become an alternate ingestion path.
export const push = context => run(context, async ({request,env}) => {
  await authenticateWebhook(request,env);
  throw new PublicError("Use the dedicated ingestion service",503);
});
export function trainingGuidance(activities,health) {
  const cutoff=currentSeconds()-48*3600;
  const recent=activities.filter(a=>a.started_at>=cutoff);
  const minutes=Math.round(recent.reduce((sum,a)=>sum+(Number(a.duration_seconds)||0),0)/60);
  const level=recent.length===0?"insufficient-data":minutes>=120?"high-volume":minutes>=60?"moderate-volume":"light-volume";
  const message=level==="high-volume"?"Consider a lighter strength session around recent endurance volume.":level==="moderate-volume"?"Check your schedule before adding demanding leg work.":level==="light-volume"?"Recent logged endurance volume is limited; confirm any missing sessions.":"No recent Garmin activities. Your manual training plan remains the source of truth.";
  return {minutesLast48Hours:minutes,activityCountLast48Hours:recent.length,volumeCategory:level,suggestion:message,isMedicalRecoveryScore:false};
}
// Counts describe stored distinct records, not webhook requests or consent scopes.
export function deliverySummary(activity,health) {
  const total=row=>Number.isSafeInteger(row?.total)&&row.total>=0?row.total:0;
  const latest=row=>total(row)>0&&Number.isSafeInteger(row?.latest)&&row.latest>0?row.latest:null;
  return {activityRecordCount:total(activity),healthRecordCount:total(health),
    lastActivityReceivedAt:latest(activity),lastHealthReceivedAt:latest(health)};
}
// A service binding is optional. Do not infer delivery from OAuth or count
// records as proof that ingestion is currently enabled.
export async function ingestionState(env) {
  if(!env.GARMIN_INGESTION) return "not_configured";
  try {
    const response=await env.GARMIN_INGESTION.fetch("https://ingestion.internal/healthcheck");
    if(!response.ok) return "unavailable";
    const data=await response.json();
    return data.service==="garmin-ingestion" && ["ready","disabled","not_configured"].includes(data.state)
      ? data.state : "unavailable";
  } catch {return "unavailable";}
}
// Independent display scope: never infer access from an account link or a
// working delivery transport. All installations must explicitly grant it.
export function displayScopes(rows,env) {
  const a=env.GARMIN_ACTIVITY_PERMISSION,h=env.GARMIN_HEALTH_PERMISSION;
  const configured=typeof a==="string"&&typeof h==="string"&&a!==h&&
    /^[A-Z0-9_]{1,80}$/.test(a)&&/^[A-Z0-9_]{1,80}$/.test(h);
  const grants=rows.map(row=>storedPermissions(row.permissions_json));
  return {
    activityAllowed:!!configured&&grants.length>0&&grants.every(g=>g.includes(a)),
    healthAllowed:!!configured&&grants.length>0&&grants.every(g=>g.includes(h))
  };
}
// Backend attestations are independent of display, account consent and
// local coaching opt-in. Preview data can never activate planning or AI.
export function reviewedGarminUses(env,access,pilot) {
  const production=!pilot&&productionAccessSettings(env)?.mode==="starter";
  const planningAllowed=production&&access.activityAllowed&&env.GARMIN_PLANNING_REVIEWED==="true";
  const processorAllowed=production&&env.GARMIN_MODEL_PROCESSOR_REVIEWED==="true";
  const aiAllowed=planningAllowed&&processorAllowed&&env.GARMIN_AI_REVIEWED==="true";
  return {planningAllowed,processorAllowed,aiAllowed};
}
// Owner-only internal acceptance. This is distinct from provider-reviewed
// public use. It is never granted to preview, Starter or multiple accounts.
// contextData has already authenticated and rechecked the linked account.
export function internalVerificationCoaching(env,access,pilot) {
  const policy=productionAccessSettings(env);
  const enabled=!pilot&&policy?.mode==="verification"&&policy.capacity===1&&
    env.GARMIN_INTERNAL_COACHING_ENABLED==="true"&&access.activityAllowed===true;
  const ai=enabled&&env.GARMIN_INTERNAL_AI_ENABLED==="true";
  return {planningAllowed:!!enabled,aiAllowed:!!ai,processorAllowed:!!ai};
}
export const contextData = context => run(context, async ({request,env}) => {
  requireReviewedOAuthAccess(env);
  const hash=await deviceHash(request);
  const conn=await connected(env,hash);
  const none={activityAllowed:false,healthAllowed:false};
  const empty=(connected,ingestionState)=>json({connected,activities:[],health:[],guidance:null,
    delivery:null,access:none,ingestionState});
  if(!conn) return empty(false,"not_configured");
  await requireOAuthPilotAccount(env,conn.garmin_user_id);
  const state=await ingestionState(env);
  if(state!=="ready") return empty(true,state);
  const snapshot=async()=> (await env.GARMIN_DB.prepare("SELECT device_hash,permissions_json,updated_at,access_expires_at FROM garmin_connections WHERE garmin_user_id=? ORDER BY device_hash").bind(conn.garmin_user_id).all()).results||[];
  const before=await snapshot();
  if(!before.some(r=>r.device_hash===hash&&r.updated_at===conn.updated_at&&r.permissions_json===conn.permissions_json&&r.access_expires_at>currentSeconds())) return empty(true,state);
  const granted=displayScopes(before,env);
  const activePilot=requireOAuthPilot(env);
  const access={
    activityAllowed:granted.activityAllowed&&(activePilot?activePilot.stage!=="controls":env.GARMIN_ACTIVITY_DISPLAY_REVIEWED==="true"),
    healthAllowed:granted.healthAllowed&&(activePilot?activePilot.stage==="wellness":env.GARMIN_WELLNESS_DISPLAY_REVIEWED==="true")};
  if(!access.activityAllowed&&!access.healthAllowed) return empty(true,state);
  // Extended history is independently gated until display/retention review.
  // It exposes only already stored, authorized summaries; never backfills.
  const extended=env.GARMIN_EXTENDED_HISTORY_REVIEWED==="true";
  const now=currentSeconds();
  const retention=retentionPolicy(env,now);
  const historyDays=Math.min(extended?30:7,retention?.days??30);
  const from=now-historyDays*86400;
  const wellnessRetention=wellnessRetentionPolicy(env,now);
  const longWellness=extended&&(wellnessRetention?.days??0)>30;
  const wellnessDays=longWellness?wellnessRetention.days:Math.min(28,retention?.days??30);
  const dayFrom=longWellness?wellnessRetention.day:new Date((now-(retention?.days??30)*86400)*1000).toISOString().slice(0,10);
  const wellnessReceiptClause=wellnessRetention?" AND received_at>=?":"";
  const wellnessReceiptArgs=wellnessRetention?[wellnessRetention.cutoff]:[];
  const receiptClause=retention?" AND received_at>=?":"";
  const receiptArgs=retention?[retention.cutoff]:[];
  const dayTo=new Date((now+86400)*1000).toISOString().slice(0,10);
  // HRV exposure requires an independent review and the additive migration.
  const hrvReviewed=env.GARMIN_HRV_DISPLAY_REVIEWED==="true";
  const healthColumns="event_kind,observed_date,sleep_seconds,resting_hr"+(hrvReviewed?",hrv_milliseconds":"");
  const healthKinds=hrvReviewed?"('dailies','sleeps','hrv')":"('dailies','sleeps')";
  const metricsMapping=activityMetricsMapping(env,"display");
  const [activities,health,activityDelivery,healthDelivery]=await Promise.all([
    access.activityAllowed?env.GARMIN_DB.prepare("SELECT external_id,started_at,duration_seconds,sport,distance_meters,mean_hr"+(metricsMapping?",performance_json":"")+" FROM garmin_activities WHERE garmin_user_id=? AND started_at>=? AND started_at<=?"+receiptClause+" ORDER BY started_at DESC,external_id LIMIT ?").bind(conn.garmin_user_id,from,now,...receiptArgs,extended?200:60).all():null,
    access.healthAllowed?env.GARMIN_DB.prepare("SELECT "+healthColumns+" FROM garmin_health WHERE garmin_user_id=? AND observed_date>=? AND observed_date<=? AND event_kind IN "+healthKinds+wellnessReceiptClause+" ORDER BY observed_date DESC,event_kind LIMIT ?").bind(conn.garmin_user_id,dayFrom,dayTo,...wellnessReceiptArgs,longWellness?(wellnessDays+1)*(hrvReviewed?3:2):(extended?(hrvReviewed?96:64):(hrvReviewed?21:14))).all():null,
    access.activityAllowed?env.GARMIN_DB.prepare("SELECT COUNT(*) AS total, MAX(received_at) AS latest FROM garmin_activities WHERE garmin_user_id=?"+(retention?" AND started_at>=?":"")+receiptClause).bind(conn.garmin_user_id,...(retention?[retention.cutoff]:[]),...receiptArgs).first():null,
    access.healthAllowed?env.GARMIN_DB.prepare("SELECT COUNT(*) AS total, MAX(received_at) AS latest FROM garmin_health WHERE garmin_user_id=? AND event_kind IN "+healthKinds+(wellnessRetention?" AND observed_date>=?":"")+wellnessReceiptClause).bind(conn.garmin_user_id,...(wellnessRetention?[wellnessRetention.day]:[]),...wellnessReceiptArgs).first():null
  ]);
  // Suppress results if consent/linkage changed while the queries ran.
  const after=await snapshot();
  await requireOAuthPilotAccount(env,conn.garmin_user_id);
  if(JSON.stringify(before)!==JSON.stringify(after)||!after.some(r=>r.device_hash===hash&&r.access_expires_at>currentSeconds())) return empty(after.some(r=>r.device_hash===hash),state);
  const pilot=requireOAuthPilot(env);
  // A distinct explicit attestation for using the reported category in
  // local effort review. Require existing planning eligibility as well:
  // reviewed Starter planning or the owner-only single-account verification
  // gate. Preview, multi-account verification and AI remain separate.
  const reviewedUses=reviewedGarminUses(env,access,pilot);
  const internalUses=internalVerificationCoaching(env,access,pilot);
  const effortReviewAllowed=(reviewedUses.planningAllowed||internalUses.planningAllowed) &&
    env.GARMIN_ACTIVITY_EFFORT_REVIEWED==="true";
  const activityRows=(activities?.results||[]).map(row=>{
    const {performance_json,...basic}=row;
    const performance=exposeActivityMetrics(performance_json,metricsMapping,row.sport);
    return performance?{...basic,performance,
      ...(effortReviewAllowed&&performance.primaryTrainingBenefit?{effort_review_allowed:true}:{})}:basic;
  });
  return json({connected:true,activities:activityRows,health:health?.results||[],guidance:null,
    delivery:deliverySummary(activityDelivery,healthDelivery),access,ingestionState:state,activityHistoryWindowDays:historyDays,
    wellnessHistoryExtended:access.healthAllowed&&extended,
    wellnessHistoryWindowDays:access.healthAllowed?wellnessDays:0,
    pilotExpiresAt:pilot?.expires??null,reviewedUses,
    internalVerificationCoaching:internalUses});
});
export const workoutPreview = context => run(context, async ({request,env}) => {
  requireReviewedOAuthAccess(env);
  const hash=await deviceHash(request);
  const conn=await connected(env,hash);
  if(!conn) throw new PublicError("Connect Garmin first",401);
  await requireOAuthPilotAccount(env,conn.garmin_user_id);
  const body=await request.text();
  if(body.length>10000) throw new PublicError("Workout too large",413);
  let payload;try {payload=JSON.parse(body);}catch{throw new PublicError("Invalid workout",400);}
  const title=typeof payload?.title==="string"?payload.title.trim().slice(0,80):"";
  const steps=Array.isArray(payload?.steps)?payload.steps:[];
  if(!title||steps.length<1||steps.length>30) throw new PublicError("Workout needs a title and 1-30 steps",400);
  const preview=steps.map(step=>{
    const name=typeof step?.name==="string"?step.name.trim().slice(0,100):"";
    const seconds=integerInRange(step?.durationSeconds,10,3600);
    const repetitions=integerInRange(step?.repetitions,1,200);
    if(!name||(!seconds&&!repetitions)) throw new PublicError("Every step needs an exercise and valid duration or repetitions",400);
    return {name,durationSeconds:seconds,repetitions};
  });
  // No Garmin Training API call until the licensed schema, approvals, and user consent are confirmed.
  return json({title,steps:preview,publishAvailable:false,message:"Preview only. Garmin workout publishing is not yet enabled."});
});
