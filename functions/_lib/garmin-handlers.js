import {
  callbackURL, GARMIN_AUTHORIZE, GARMIN_USER_ID, GARMIN_PERMISSIONS, GARMIN_REVOKE,
  currentSeconds, PublicError, json, html, handleError, requireReady, randomSecret,
  deviceHash, seal, unseal, pkceChallenge, tokenRequest, garminAuthorized, connected,
  validAccessToken, deleteExpiredFlows, authenticateWebhook, safePositiveNumber
} from "./garmin-core.js";

const run = async (context, handler, asHtml = false) => {
  try { requireReady(context.env); return await handler(context); }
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
  const hash=await deviceHash(request);
  await deleteExpiredFlows(env);
  const state=randomSecret();
  const verifier=randomSecret(64);
  await env.GARMIN_DB.prepare("INSERT INTO garmin_oauth_flows (state,device_hash,verifier_ciphertext,expires_at) VALUES (?,?,?,?)")
    .bind(state,hash,await seal(env,verifier),currentSeconds()+600).run();
  const url=new URL(GARMIN_AUTHORIZE);
  url.search=new URLSearchParams({
    client_id:env.GARMIN_CLIENT_ID,response_type:"code",code_challenge:await pkceChallenge(verifier),
    code_challenge_method:"S256",redirect_uri:callbackURL(env),state
  }).toString();
  return json({authorizationURL:url.toString(),expiresIn:600});
});
export const callback = context => run(context, async ({request,env}) => {
  const args=new URL(request.url).searchParams;
  const state=args.get("state") || "";
  if(!/^[A-Za-z0-9_-]{43}$/.test(state)) throw new PublicError("Invalid authorization state",400);
  const flow=await env.GARMIN_DB.prepare("SELECT * FROM garmin_oauth_flows WHERE state=?").bind(state).first();
  if(!flow||flow.expires_at<currentSeconds()||flow.consumed_at) throw new PublicError("This Garmin sign-in session expired. Please start again.",400);
  const consumedAt=currentSeconds();
  const consumed=await env.GARMIN_DB.prepare("UPDATE garmin_oauth_flows SET consumed_at=? WHERE state=? AND consumed_at IS NULL AND expires_at>=?")
    .bind(consumedAt,state,consumedAt).run();
  if(consumed.meta.changes!==1) throw new PublicError("This sign-in session was already used.",400);
  if(args.has("error")) return html("Garmin authorization was declined. No data was imported.");
  const code=args.get("code");
  if(!code||code.length>2048) throw new PublicError("Authorization code missing",400);
  const token=await tokenRequest(env,{
    grant_type:"authorization_code",code,code_verifier:await unseal(env,flow.verifier_ciphertext),redirect_uri:callbackURL(env)
  });
  const identity=await garminAuthorized(GARMIN_USER_ID,token.access_token);
  if(typeof identity.userId!=="string" || identity.userId.length>128) throw new PublicError("Garmin did not return a valid user identifier",502);
  const permissions=await garminAuthorized(GARMIN_PERMISSIONS,token.access_token);
  const previous=await connected(env,flow.device_hash);
  if(previous && previous.garmin_user_id!==identity.userId) {
    throw new PublicError("Disconnect the previous Garmin account before linking a different one",409);
  }
  const now=currentSeconds();
  const saved=await env.GARMIN_DB.prepare(
    "INSERT INTO garmin_connections (device_hash,garmin_user_id,access_ciphertext,refresh_ciphertext,access_expires_at,refresh_expires_at,permissions_json,created_at,updated_at) SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM garmin_oauth_flows WHERE state=? AND device_hash=? AND consumed_at=? AND expires_at>=?) "+
    "ON CONFLICT(device_hash) DO UPDATE SET garmin_user_id=excluded.garmin_user_id,access_ciphertext=excluded.access_ciphertext,refresh_ciphertext=excluded.refresh_ciphertext,access_expires_at=excluded.access_expires_at,refresh_expires_at=excluded.refresh_expires_at,permissions_json=excluded.permissions_json,updated_at=MAX(garmin_connections.updated_at+1,excluded.updated_at) WHERE garmin_connections.garmin_user_id=excluded.garmin_user_id AND garmin_connections.updated_at<=?"
  ).bind(flow.device_hash,identity.userId,
    await seal(env,token.access_token),await seal(env,token.refresh_token),
    now+Number(token.expires_in||3600),token.refresh_token_expires_in?now+Number(token.refresh_token_expires_in):null,
    JSON.stringify(normalizedPermissions(permissions)),now,now,state,flow.device_hash,consumedAt,now,flow.expires_at-600).run();
  if(saved.meta?.changes!==1) throw new PublicError("Garmin consent or connection changed during sign-in; start again",409);
  return html("Your account has been linked.", 200, true);
},true);
export const status = context => run(context, async ({request,env}) => {
  const hash=await deviceHash(request);
  const conn=await connected(env,hash);
  return json({connected:!!conn,permissions:conn?storedPermissions(conn.permissions_json):[],lastUpdated:conn?.updated_at||null});
});
export const disconnect = context => run(context, async ({request,env}) => {
  const hash=await deviceHash(request);
  const conn=await connected(env,hash);
  if(!conn) return json({connected:false});
  const id=conn.garmin_user_id;
  // User withdrawal first: suppress imports and erase local records even if
  // the upstream revocation fails. Keep encrypted credentials solely so that
  // revocation can be retried, not so that importing can resume.
  await env.GARMIN_DB.batch([
    env.GARMIN_DB.prepare("DELETE FROM garmin_oauth_flows WHERE device_hash IN (SELECT device_hash FROM garmin_connections WHERE garmin_user_id=?)").bind(id),
    env.GARMIN_DB.prepare("UPDATE garmin_connections SET permissions_json='[]',updated_at=MAX(updated_at+1,unixepoch()) WHERE garmin_user_id=?").bind(id),
    env.GARMIN_DB.prepare("DELETE FROM garmin_activities WHERE garmin_user_id=?").bind(id),
    env.GARMIN_DB.prepare("DELETE FROM garmin_health WHERE garmin_user_id=?").bind(id)
  ]);
  const current=await connected(env,hash);
  if(!current) return json({connected:false,deletedData:true});
  if(current.garmin_user_id!==id) throw new PublicError("Connection changed; check Garmin permissions again",409);
  try {
    const access=await validAccessToken(env,current);
    await garminAuthorized(GARMIN_REVOKE,access,"DELETE");
  } catch {
    throw new PublicError("Imported data was deleted and local import stopped. Garmin revocation was not confirmed; remove EnduroStrength in Garmin Connected Apps or retry disconnect.",502);
  }
  await env.GARMIN_DB.batch([
    env.GARMIN_DB.prepare("DELETE FROM garmin_oauth_flows WHERE device_hash IN (SELECT device_hash FROM garmin_connections WHERE garmin_user_id=?)").bind(id),
    env.GARMIN_DB.prepare("DELETE FROM garmin_connections WHERE garmin_user_id=?").bind(id),
    env.GARMIN_DB.prepare("DELETE FROM garmin_activities WHERE garmin_user_id=?").bind(id),
    env.GARMIN_DB.prepare("DELETE FROM garmin_health WHERE garmin_user_id=?").bind(id)
  ]);
  return json({connected:false,deletedData:true});
});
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
export const push = context => run(context, async ({request,env}) => {
  await authenticateWebhook(request,env);
  // Separate delivery gate: do not ingest until webhook authentication and
  // infrastructure-level log redaction have been verified in this environment.
  if(env.GARMIN_PUSH_ENABLED!=="true") throw new PublicError("Garmin push delivery is not enabled",503);
  const size=Number(request.headers.get("content-length")||0);
  if(size>262144) throw new PublicError("Payload too large",413);
  const body=await request.text();
  if(body.length>262144) throw new PublicError("Payload too large",413);
  let payload; try {payload=JSON.parse(body);} catch {throw new PublicError("Malformed JSON",400);}
  if(!payload||Array.isArray(payload)||typeof payload!=="object") throw new PublicError("Invalid payload",400);
  // Push-only; do not follow callbackURLs or untrusted third-party URLs.
  let accepted=0, unsupportedGroups=0, invalidEvents=0, unknownAccounts=0;
  for(const [kind,events] of Object.entries(payload)) {
    if(!["activities","dailies","sleeps"].includes(kind)||!Array.isArray(events)) { unsupportedGroups++; continue; }
    if(events.length>100) throw new PublicError("Too many events",413);
    for(const event of events) {
      if(!event||typeof event!=="object"||Array.isArray(event)) { invalidEvents++; continue; }
      const userId=String(event.userId??"");
      if(!/^[a-zA-Z0-9_-]{8,128}$/.test(userId)) { invalidEvents++; continue; }
      const registered=await env.GARMIN_DB.prepare("SELECT 1 FROM garmin_connections WHERE garmin_user_id=? LIMIT 1").bind(userId).first();
      if(!registered) { unknownAccounts++; continue; }
      const now=currentSeconds();
      if(kind==="activities") {
        const a=normalizedActivity(event); if(!a) { invalidEvents++; continue; }
        await env.GARMIN_DB.prepare("INSERT INTO garmin_activities (garmin_user_id,external_id,started_at,duration_seconds,sport,distance_meters,mean_hr,received_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT (garmin_user_id,external_id) DO UPDATE SET started_at=excluded.started_at,duration_seconds=excluded.duration_seconds,sport=excluded.sport,distance_meters=excluded.distance_meters,mean_hr=excluded.mean_hr,received_at=excluded.received_at")
          .bind(userId,a.eventId,a.stamp,a.duration,a.sport,a.distance,a.heart,now).run(); accepted++;
      } else {
        const h=normalizedHealth(event,kind); if(!h) { invalidEvents++; continue; }
        await env.GARMIN_DB.prepare("INSERT INTO garmin_health (garmin_user_id,event_kind,observed_date,sleep_seconds,resting_hr,received_at) VALUES (?,?,?,?,?,?) ON CONFLICT (garmin_user_id,event_kind,observed_date) DO UPDATE SET sleep_seconds=excluded.sleep_seconds,resting_hr=excluded.resting_hr,received_at=excluded.received_at")
          .bind(userId,h.kind,h.day,h.sleep,h.resting,now).run(); accepted++;
      }
    }
  }
  // Aggregate counts only: never log payloads, identifiers, headers or URLs.
  // This does not redact Cloudflare automatic request metadata.
  console.info(JSON.stringify({event:"garmin_push_processed",accepted,unsupportedGroups,invalidEvents,unknownAccounts}));
  return json({accepted,unsupportedGroups,invalidEvents,unknownAccounts});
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
export const contextData = context => run(context, async ({request,env}) => {
  const hash=await deviceHash(request);
  const conn=await connected(env,hash);
  const none={activityAllowed:false,healthAllowed:false};
  const empty=(connected,ingestionState)=>json({connected,activities:[],health:[],guidance:null,
    delivery:null,access:none,ingestionState});
  if(!conn) return empty(false,"not_configured");
  const state=await ingestionState(env);
  if(state!=="ready") return empty(true,state);
  const snapshot=async()=> (await env.GARMIN_DB.prepare("SELECT device_hash,permissions_json,updated_at FROM garmin_connections WHERE garmin_user_id=? ORDER BY device_hash").bind(conn.garmin_user_id).all()).results||[];
  const before=await snapshot();
  if(!before.some(r=>r.device_hash===hash&&r.updated_at===conn.updated_at&&r.permissions_json===conn.permissions_json)) return empty(true,state);
  const access=displayScopes(before,env);
  if(!access.activityAllowed&&!access.healthAllowed) return empty(true,state);
  const from=currentSeconds()-7*86400;
  const [activities,health,activityDelivery,healthDelivery]=await Promise.all([
    access.activityAllowed?env.GARMIN_DB.prepare("SELECT external_id,started_at,duration_seconds,sport,distance_meters,mean_hr FROM garmin_activities WHERE garmin_user_id=? AND started_at>=? ORDER BY started_at DESC LIMIT 60").bind(conn.garmin_user_id,from).all():null,
    access.healthAllowed?env.GARMIN_DB.prepare("SELECT event_kind,observed_date,sleep_seconds,resting_hr FROM garmin_health WHERE garmin_user_id=? ORDER BY observed_date DESC LIMIT 14").bind(conn.garmin_user_id).all():null,
    access.activityAllowed?env.GARMIN_DB.prepare("SELECT COUNT(*) AS total, MAX(received_at) AS latest FROM garmin_activities WHERE garmin_user_id=?").bind(conn.garmin_user_id).first():null,
    access.healthAllowed?env.GARMIN_DB.prepare("SELECT COUNT(*) AS total, MAX(received_at) AS latest FROM garmin_health WHERE garmin_user_id=?").bind(conn.garmin_user_id).first():null
  ]);
  // Suppress results if consent/linkage changed while the queries ran.
  const after=await snapshot();
  if(JSON.stringify(before)!==JSON.stringify(after)) return empty(after.some(r=>r.device_hash===hash),state);
  return json({connected:true,activities:activities?.results||[],health:health?.results||[],guidance:null,
    delivery:deliverySummary(activityDelivery,healthDelivery),access,ingestionState:state});
});
export const workoutPreview = context => run(context, async ({request,env}) => {
  const hash=await deviceHash(request);
  if(!await connected(env,hash)) throw new PublicError("Connect Garmin first",401);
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
