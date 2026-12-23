import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {webcrypto} from "node:crypto";
import {validAccessToken,seal,unseal,deviceHash} from "../../functions/_lib/garmin-core.js";
import worker,{readiness,hasPermission,ingest,validate} from "../worker/index.mjs";
import {displayScopes,contextData,disconnect,callback,verifyAuthorization,status} from "../../functions/_lib/garmin-handlers.js";
if(!globalThis.crypto) Object.defineProperty(globalThis,"crypto",{value:webcrypto});

const token="synthetic_"+"a".repeat(48);
const id="fixture_user_001";
const grant=JSON.stringify(["FIXTURE_ACTIVITY","FIXTURE_HEALTH"]);
const envBase={GARMIN_PUSH_ENABLED:"true",GARMIN_AUTH_MODE:"bearer",GARMIN_SECURITY_REVIEWED:"true",
  GARMIN_PAYLOAD_REVIEWED:"true",GARMIN_ACTIVITY_PERMISSION:"FIXTURE_ACTIVITY",
  GARMIN_HEALTH_PERMISSION:"FIXTURE_HEALTH",GARMIN_INGESTION_TOKEN:token};
const activity={userId:id,summaryId:"fixture_activity_1",activityType:"RUNNING",
  startTimeInSeconds:Math.floor(Date.now()/1000)-3600,durationInSeconds:1800,distanceInMeters:5000,
  averageHeartRateInBeatsPerMinute:145};
function fixture(t) {
  const sql=new DatabaseSync(":memory:");
  t.after(()=>sql.close());
  sql.exec(readFileSync(new URL("../schema.sql",import.meta.url),"utf8"));
  sql.prepare("INSERT INTO garmin_connections VALUES (?,?,?,?,?,?,?,?,?)").run(
    "fixture_device",id,"fake","fake",2000000000,null,grant,1,1);
  const db={
    prepare(query) {
      return {bind(...args) {
        const execute=()=>sql.prepare(query).run(...args);
        return {
          execute, run:async()=>({meta:{changes:Number(execute().changes)}}),
          all:async()=>({results:sql.prepare(query).all(...args)}), first:async()=>sql.prepare(query).get(...args)??null
        };
      }};
    },
    async batch(statements) {
      sql.exec("BEGIN");
      try {const result=statements.map(s=>{const r=s.execute();return {...r,success:true,meta:{changes:Number(r.changes)}};});sql.exec("COMMIT");return result;}
      catch(e){sql.exec("ROLLBACK");throw e;}
    }
  };
  return {sql,env:{...envBase,GARMIN_DB:db},count:table=>Number(sql.prepare("SELECT COUNT(*) AS n FROM "+table).get().n)};
}
// Exercise normalization and persistence directly with synthetic fixtures.
// The shared module is no longer an HTTP ingestion endpoint.
async function send(env,body) {
  try {
    const events=validate(body);
    return Response.json(await ingest(env.GARMIN_DB,events,scopes));
  } catch(e) {
    return Response.json({error:"Fixture rejected"},{status:e.status||500});
  }
}
test("legacy worker rejects all requests even when all original gates are enabled",async t=>{
  const f=fixture(t);
  const request=new Request("https://fixture.invalid/endurostrength/api/garmin/push",{
    method:"POST",headers:{"Authorization":"Bearer "+token,"Content-Type":"application/json"},
    body:JSON.stringify({activities:[activity]})});
  assert.equal((await worker.fetch(request,f.env)).status,503);
  assert.equal(request.bodyUsed,false);
  assert.equal(f.count("garmin_activities"),0);
  assert.equal((await worker.fetch(new Request("https://fixture.invalid/healthcheck"),f.env)).status,503);
});
test("shared readiness rejects missing configuration",async t=>{
  const f=fixture(t);
  for(const override of [{GARMIN_PUSH_ENABLED:"false"},{GARMIN_SECURITY_REVIEWED:"false"},
      {GARMIN_PAYLOAD_REVIEWED:"false"},{GARMIN_AUTH_MODE:"unconfirmed"},{GARMIN_ACTIVITY_PERMISSION:""}]) {
    assert.notEqual(readiness({...f.env,...override}),"ready");
  }
});
test("activity upserts are idempotent and account-scoped",async t=>{
  const f=fixture(t);
  for(let i=0;i<2;i++) {
    const r=await send(f.env,{activities:[activity]});
    assert.equal(r.status,200);assert.equal((await r.json()).accepted,1);
  }
  assert.equal(f.count("garmin_activities"),1);
  assert.equal(f.sql.prepare("SELECT mean_hr FROM garmin_activities").get().mean_hr,145);
  const r=await send(f.env,{activities:[{...activity,userId:"unknown_fixture"}]});
  assert.equal((await r.json()).ignored,1);assert.equal(f.count("garmin_activities"),1);
});
test("permission grants must be explicit and well formed",async t=>{
  const f=fixture(t);
  assert.equal(hasPermission('{"FIXTURE_ACTIVITY":true}',"FIXTURE_ACTIVITY"),false);
  for(const p of ["[]","invalid",JSON.stringify(["FIXTURE_HEALTH"])]) {
    f.sql.prepare("UPDATE garmin_connections SET permissions_json=?").run(p);
    const r=await send(f.env,{activities:[activity]});
    assert.equal((await r.json()).ignored,1);
  }
  assert.equal(f.count("garmin_activities"),0);
});
test("health upsert keeps one record per category and calendar day",async t=>{
  const f=fixture(t);
  const p={dailies:[{userId:id,calendarDate:"2026-01-01",restingHeartRateInBeatsPerMinute:50}],
    sleeps:[{userId:id,calendarDate:"2026-01-01",durationInSeconds:25200}]};
  for(let i=0;i<2;i++) assert.equal((await (await send(f.env,p)).json()).accepted,2);
  assert.equal(f.count("garmin_health"),2);
});
test("permission change clears grants and records and denies later events",async t=>{
  const f=fixture(t);
  await send(f.env,{activities:[activity]});
  const r=await send(f.env,{activities:[activity],userPermissionsChange:[{userId:id}]});
  assert.deepEqual(await r.json(),{accepted:0,ignored:1,consentEvents:1});
  assert.equal(f.count("garmin_activities"),0);
  assert.equal(f.sql.prepare("SELECT permissions_json FROM garmin_connections").get().permissions_json,"[]");
  assert.equal((await (await send(f.env,{activities:[activity]})).json()).ignored,1);
});
test("deregistration deletes every linked installation and rejects replay",async t=>{
  const f=fixture(t);
  f.sql.prepare("INSERT INTO garmin_connections SELECT ?,garmin_user_id,access_ciphertext,refresh_ciphertext,access_expires_at,refresh_expires_at,permissions_json,created_at,updated_at FROM garmin_connections").run("other_fixture");
  await send(f.env,{activities:[activity]});
  const r=await send(f.env,{deregistrations:[{userId:id}]});
  assert.equal(r.status,200);assert.equal(f.count("garmin_connections"),0);assert.equal(f.count("garmin_activities"),0);
  assert.equal((await (await send(f.env,{activities:[activity]})).json()).ignored,1);
});
test("malformed or unsupported envelopes fail before writes",async t=>{
  const f=fixture(t);
  for(const body of [{activities:[activity],unknown:[]},{activities:[activity,null]},
    {activities:[{...activity,callbackURL:"https://fixture.invalid"}]},
    {sleeps:[{userId:id,calendarDate:"2026-02-30",durationInSeconds:1}]}]) {
    assert.equal((await send(f.env,body)).status,422);
  }
  assert.equal((await send(f.env,{activities:Array(101).fill(activity)})).status,413);
  assert.equal(f.count("garmin_activities"),0);
});

const scopes={activities:"FIXTURE_ACTIVITY",dailies:"FIXTURE_HEALTH",sleeps:"FIXTURE_HEALTH"};
test("queued delivery from before reauthorization cannot restore data",async t=>{
  const f=fixture(t);
  const now=Math.floor(Date.now()/1000);
  f.sql.prepare("UPDATE garmin_connections SET updated_at=?").run(now-10);
  const events=validate({activities:[activity]});
  assert.equal((await ingest(f.env.GARMIN_DB,events,scopes,now-11)).ignored,1);
  assert.equal((await ingest(f.env.GARMIN_DB,events,scopes,now-10)).ignored,1);
  assert.equal(f.count("garmin_activities"),0);
  assert.equal((await ingest(f.env.GARMIN_DB,events,scopes,now-9)).accepted,1);
});
test("late queue processing cannot overwrite newer-received activity or wellness",async t=>{
  const f=fixture(t);
  const now=Math.floor(Date.now()/1000);
  const recent=validate({activities:[activity],sleeps:[{userId:id,calendarDate:"2026-01-01",durationInSeconds:25200}]});
  const older=validate({activities:[{...activity,distanceInMeters:1}],sleeps:[{userId:id,calendarDate:"2026-01-01",durationInSeconds:60}]});
  assert.equal((await ingest(f.env.GARMIN_DB,recent,scopes,now-1)).accepted,2);
  for(const stamp of [now-2,now-1]) assert.equal((await ingest(f.env.GARMIN_DB,older,scopes,stamp)).ignored,2);
  assert.equal(f.sql.prepare("SELECT distance_meters FROM garmin_activities").get().distance_meters,5000);
  assert.equal(f.sql.prepare("SELECT sleep_seconds FROM garmin_health").get().sleep_seconds,25200);
});
test("atomic write guard denies consent change after permission snapshot",async t=>{
  const f=fixture(t);
  const now=Math.floor(Date.now()/1000);
  const original=f.env.GARMIN_DB.prepare.bind(f.env.GARMIN_DB);
  f.env.GARMIN_DB.prepare=query=>{
    if(query.startsWith("INSERT INTO garmin_activities")) f.sql.prepare("UPDATE garmin_connections SET updated_at=?").run(now);
    return original(query);
  };
  assert.equal((await ingest(f.env.GARMIN_DB,validate({activities:[activity]}),scopes,now-1)).ignored,1);
  assert.equal(f.count("garmin_activities"),0);
});

async function refreshFixture(t) {
  const f=fixture(t);
  const env={...f.env,GARMIN_ENCRYPTION_KEY_B64:Buffer.alloc(32,9).toString("base64url"),GARMIN_CLIENT_ID:"fixture_client",GARMIN_CLIENT_SECRET:"fixture_secret"};
  f.sql.prepare("UPDATE garmin_connections SET access_ciphertext=?,refresh_ciphertext=?,access_expires_at=1").run(await seal(env,"old_access"),await seal(env,"old_refresh"));
  const row=()=>f.sql.prepare("SELECT * FROM garmin_connections WHERE device_hash='fixture_device'").get();
  return {...f,env,row};
}
test("atomic refresh claim blocks simultaneous refresh from either installation",async t=>{
  const f=await refreshFixture(t);
  f.sql.prepare("INSERT INTO garmin_connections SELECT ?,garmin_user_id,access_ciphertext,refresh_ciphertext,access_expires_at,refresh_expires_at,permissions_json,created_at,updated_at FROM garmin_connections").run("other_fixture");
  const other=f.sql.prepare("SELECT * FROM garmin_connections WHERE device_hash='other_fixture'").get();
  const snapshot=f.row();
  let entered,release,calls=0;
  const started=new Promise(r=>entered=r), pending=new Promise(r=>release=r);
  const before=globalThis.fetch;
  t.after(()=>{globalThis.fetch=before;release();});
  globalThis.fetch=async()=>{calls++;entered();await pending;return new Response(JSON.stringify({access_token:"new_access",refresh_token:"new_refresh",expires_in:3600}));};
  const first=validAccessToken(f.env,snapshot);
  await started;
  await assert.rejects(validAccessToken(f.env,snapshot),e=>e.status===409);
  await assert.rejects(validAccessToken(f.env,other),e=>e.status===409);
  release();
  assert.equal(await first,"new_access");
  assert.equal(calls,1);
  assert.equal(await unseal(f.env,f.row().refresh_ciphertext),"new_refresh");
});
test("ambiguous refresh failure stays locked rather than reusing a rotated token",async t=>{
  const f=await refreshFixture(t);
  let calls=0;
  const before=globalThis.fetch;
  t.after(()=>{globalThis.fetch=before;});
  globalThis.fetch=async()=>{calls++;throw Error("fixture network interruption");};
  await assert.rejects(validAccessToken(f.env,f.row()));
  assert.equal(f.row().access_expires_at,-1);
  await assert.rejects(validAccessToken(f.env,f.row()),e=>e.status===409);
  assert.equal(calls,1);
});
test("late refresh result cannot replace a reauthorized installation",async t=>{
  const f=await refreshFixture(t);
  const newer=await seal(f.env,"replacement_refresh");
  const before=globalThis.fetch;
  t.after(()=>{globalThis.fetch=before;});
  globalThis.fetch=async()=>{
    f.sql.prepare("UPDATE garmin_connections SET access_expires_at=2000000000,refresh_ciphertext=?,updated_at=updated_at+1").run(newer);
    return new Response(JSON.stringify({access_token:"stale_access",refresh_token:"stale_refresh",expires_in:3600}));
  };
  await assert.rejects(validAccessToken(f.env,f.row()),e=>e.status===409);
  assert.equal(await unseal(f.env,f.row().refresh_ciphertext),"replacement_refresh");
});

test("granular withdrawal removes only revoked categories and never adds a grant",async t=>{
  const f=fixture(t);
  const data=validate({activities:[activity],sleeps:[{userId:id,calendarDate:"2026-01-01",durationInSeconds:25200}]});
  await ingest(f.env.GARMIN_DB,data,scopes);
  const control=validate({userPermissionsChange:[{userId:id,permissions:["FIXTURE_ACTIVITY","FIXTURE_NEW_SCOPE"]}]});
  await ingest(f.env.GARMIN_DB,control,scopes,null,true);
  assert.equal(f.count("garmin_activities"),1);
  assert.equal(f.count("garmin_health"),0);
  assert.deepEqual(JSON.parse(f.sql.prepare("SELECT permissions_json FROM garmin_connections").get().permissions_json),["FIXTURE_ACTIVITY"]);
  await ingest(f.env.GARMIN_DB,validate({userPermissionsChange:[{userId:id,permissions:["FIXTURE_HEALTH","FIXTURE_ACTIVITY"]}]}),scopes,null,true);
  assert.deepEqual(JSON.parse(f.sql.prepare("SELECT permissions_json FROM garmin_connections").get().permissions_json),["FIXTURE_ACTIVITY"]);
});
test("granular withdrawal is conservative for malformed notices and invalidates outstanding sign-in",async t=>{
  const f=fixture(t);
  await ingest(f.env.GARMIN_DB,validate({activities:[activity]}),scopes);
  f.sql.prepare("INSERT INTO garmin_oauth_flows (state,device_hash,verifier_ciphertext,expires_at) VALUES (?,?,?,?)").run("fixture_state","fixture_device","fake",2000000000);
  await ingest(f.env.GARMIN_DB,validate({userPermissionsChange:[{userId:id,permissions:["FIXTURE_ACTIVITY",true]}]}),scopes,null,true);
  assert.equal(f.count("garmin_oauth_flows"),0);
  assert.equal(f.count("garmin_activities"),0);
  assert.equal(f.sql.prepare("SELECT permissions_json FROM garmin_connections").get().permissions_json,"[]");
});
test("display scope requires explicit matching grants across installations",()=>{
  const one={permissions_json:grant};
  const both={GARMIN_ACTIVITY_PERMISSION:"FIXTURE_ACTIVITY",GARMIN_HEALTH_PERMISSION:"FIXTURE_HEALTH"};
  assert.deepEqual(displayScopes([one],{}),{activityAllowed:false,healthAllowed:false});
  assert.deepEqual(displayScopes([one,{permissions_json:'["FIXTURE_ACTIVITY"]'}],both),{activityAllowed:true,healthAllowed:false});
  assert.deepEqual(displayScopes([one,{permissions_json:"bad"}],both),{activityAllowed:false,healthAllowed:false});
});
async function authorizedFixture(t) {
  const f=await refreshFixture(t);
  const request=new Request("https://fixture.invalid/context",{headers:{Authorization:"Bearer "+token}});
  const hash=await deviceHash(request);
  f.sql.prepare("UPDATE garmin_connections SET device_hash=?,access_expires_at=?").run(hash,Math.floor(Date.now()/1000)+3600);
  const env={...f.env,GARMIN_INTEGRATION_ENABLED:"true",GARMIN_DEPLOYMENT_ENVIRONMENT:"production",GARMIN_PRODUCTION_ACCESS_MODE:"starter",GARMIN_STARTER_LAUNCH_REVIEWED:"true",GARMIN_STARTER_USER_LIMIT:"10",GARMIN_PRODUCTION_OAUTH_REVIEWED:"true",GARMIN_RECOVERY_REVIEWED:"true",GARMIN_RETENTION_REVIEWED:"true",GARMIN_RETENTION_DAYS:"30",GARMIN_ACTIVITY_DISPLAY_REVIEWED:"true",GARMIN_WELLNESS_DISPLAY_REVIEWED:"true",GARMIN_INGESTION:{fetch:async()=>new Response(JSON.stringify({service:"garmin-ingestion",state:"ready"}))}};
  return {...f,env,request,hash};
}
test("context suppresses disabled delivery and separates authorized categories",async t=>{
  const f=await authorizedFixture(t);
  await ingest(f.env.GARMIN_DB,validate({activities:[activity],sleeps:[{userId:id,calendarDate:"2026-01-01",durationInSeconds:25200}]}),scopes);
  f.sql.prepare("UPDATE garmin_connections SET permissions_json=?").run('["FIXTURE_ACTIVITY"]');
  const body=await (await contextData({request:f.request,env:f.env})).json();
  assert.equal(body.activities.length,1);assert.equal(body.health.length,0);
  assert.deepEqual(body.access,{activityAllowed:true,healthAllowed:false});
  assert.equal(body.guidance,null);
  const off=await (await contextData({request:f.request,env:{...f.env,GARMIN_INGESTION:undefined}})).json();
  assert.equal(off.activities.length,0);assert.equal(off.delivery,null);
});
test("failed upstream disconnection still deletes local data and removes grants",async t=>{
  const f=await authorizedFixture(t);
  await ingest(f.env.GARMIN_DB,validate({activities:[activity],sleeps:[{userId:id,calendarDate:"2026-01-01",durationInSeconds:25200}]}),scopes);
  const before=globalThis.fetch;
  t.after(()=>{globalThis.fetch=before;});
  globalThis.fetch=async()=>new Response("fixture failure",{status:503});
  const result=await disconnect({request:f.request,env:f.env});
  assert.equal(result.status,502);
  assert.equal(f.count("garmin_activities"),0);assert.equal(f.count("garmin_health"),0);
  assert.equal(f.sql.prepare("SELECT permissions_json FROM garmin_connections").get().permissions_json,"[]");
});
test("callback cannot revive an authorization flow invalidated while upstream is pending",async t=>{
  const f=await authorizedFixture(t);
  const state="S".repeat(43),now=Math.floor(Date.now()/1000);
  f.sql.prepare("INSERT INTO garmin_oauth_flows (state,device_hash,verifier_ciphertext,expires_at) VALUES (?,?,?,?)").run(state,f.hash,await seal(f.env,"v".repeat(86)),now+600);
  const before=globalThis.fetch;
  t.after(()=>{globalThis.fetch=before;});
  let count=0;
  globalThis.fetch=async()=>{
    count++;
    if(count===1)return new Response(JSON.stringify({access_token:"new_access",refresh_token:"new_refresh"}));
    if(count===2)return new Response(JSON.stringify({userId:id}));
    await ingest(f.env.GARMIN_DB,validate({deregistrations:[{userId:id}]}),scopes);
    return new Response(JSON.stringify({permissions:["FIXTURE_ACTIVITY"]}));
  };
  const result=await callback({request:new Request("https://fixture.invalid/callback?state="+state+"&code=fixture_code"),env:f.env});
  assert.equal(result.status,409);
  assert.equal(count,3,"callback must reach the upstream withdrawal, not reject the fixture verifier");
  assert.equal(f.count("garmin_connections"),0);
});

test("queued deregistration across a newer installation boundary quarantines all grants without deleting credentials",async t=>{
  const f=fixture(t),now=Math.floor(Date.now()/1000);
  await ingest(f.env.GARMIN_DB,validate({activities:[activity]}),scopes);
  f.sql.prepare("INSERT INTO garmin_connections SELECT ?,garmin_user_id,access_ciphertext,refresh_ciphertext,access_expires_at,refresh_expires_at,permissions_json,created_at,? FROM garmin_connections").run("newer_fixture",now);
  f.sql.prepare("INSERT INTO garmin_oauth_flows (state,device_hash,verifier_ciphertext,expires_at) VALUES (?,?,?,?)").run("fixture_state","newer_fixture","fake",now+600);
  await ingest(f.env.GARMIN_DB,validate({deregistrations:[{userId:id}]}),scopes,now-1);
  assert.equal(f.count("garmin_connections"),2);
  assert.equal(f.count("garmin_activities"),0);
  assert.equal(f.count("garmin_oauth_flows"),0);
  assert.ok(f.sql.prepare("SELECT permissions_json FROM garmin_connections").all().every(x=>x.permissions_json==="[]"));
  assert.equal((await ingest(f.env.GARMIN_DB,validate({activities:[activity]}),scopes,now)).ignored,1);
});
test("unambiguous queued deregistration deletes all older installations",async t=>{
  const f=fixture(t),now=Math.floor(Date.now()/1000);
  await ingest(f.env.GARMIN_DB,validate({deregistrations:[{userId:id}]}),scopes,now);
  assert.equal(f.count("garmin_connections"),0);
});

test("extended history is opt-in, bounded and preserves category consent",async t=>{
  const f=await authorizedFixture(t);
  const now=Math.floor(Date.now()/1000);
  const day=n=>new Date((now-n*86400)*1000).toISOString().slice(0,10);
  await ingest(f.env.GARMIN_DB,validate({activities:[
    {...activity,summaryId:"recent",startTimeInSeconds:now-3600},
    {...activity,summaryId:"baseline",startTimeInSeconds:now-20*86400},
    {...activity,summaryId:"outside",startTimeInSeconds:now-32*86400}
  ],sleeps:Array.from({length:30},(_,i)=>({userId:id,calendarDate:day(i),durationInSeconds:25200}))}),scopes);
  const read=async env=>(await (await contextData({request:f.request,env})).json());
  const normal=await read(f.env);
  assert.equal(normal.activities.length,1);assert.equal(normal.health.length,14);assert.equal(normal.wellnessHistoryExtended,false);
  const extended={...f.env,GARMIN_EXTENDED_HISTORY_REVIEWED:"true"};
  const result=await read(extended);
  assert.deepEqual(result.activities.map(a=>a.external_id),["recent","baseline"]);
  assert.equal(result.health.length,30);assert.equal(result.guidance,null);assert.equal(result.wellnessHistoryExtended,true);
  f.sql.prepare("UPDATE garmin_connections SET permissions_json=?").run('["FIXTURE_ACTIVITY"]');
  const revoked=await read(extended);
  assert.equal(revoked.health.length,0);assert.equal(revoked.activities.length,2);
  const disabled=await read({...extended,GARMIN_INGESTION:undefined});
  assert.equal(disabled.activities.length,0);assert.equal(disabled.health.length,0);
});

test("internal HRV migration preserves legacy records and fences stale receipts",async t=>{
  const f=fixture(t),now=Math.floor(Date.now()/1000);
  await ingest(f.env.GARMIN_DB,validate({sleeps:[{userId:id,calendarDate:"2026-01-01",durationInSeconds:25200}]}),scopes);
  f.sql.exec(readFileSync(new URL("../migrations/0001_hrv.sql",import.meta.url),"utf8"));
  assert.equal(f.sql.prepare("SELECT sleep_seconds FROM garmin_health").get().sleep_seconds,25200);
  const hScopes={...scopes,normalizedHRV:scopes.dailies};
  const event=milliseconds=>({controls:[],data:[{kind:"normalizedHRV",id,item:{day:"2026-01-01",milliseconds}}]});
  assert.throws(()=>validate({normalizedHRV:[]}));
  assert.equal((await ingest(f.env.GARMIN_DB,event(54),hScopes,now-1)).accepted,1);
  assert.equal((await ingest(f.env.GARMIN_DB,event(20),hScopes,now-2)).ignored,1);
  assert.equal((await ingest(f.env.GARMIN_DB,event(0),hScopes,now)).ignored,1);
  assert.equal(f.sql.prepare("SELECT hrv_milliseconds FROM garmin_health WHERE event_kind='hrv'").get().hrv_milliseconds,54);
  await ingest(f.env.GARMIN_DB,validate({userPermissionsChange:[{userId:id,permissions:["FIXTURE_ACTIVITY"]}]}),hScopes,now,true);
  assert.equal(f.count("garmin_health"),0);
  assert.equal((await ingest(f.env.GARMIN_DB,event(60),hScopes,now)).ignored,1);
});
test("HRV context and receipt metadata remain hidden unless independently reviewed",async t=>{
  const f=await authorizedFixture(t);
  f.sql.exec(readFileSync(new URL("../migrations/0001_hrv.sql",import.meta.url),"utf8"));
  const now=Math.floor(Date.now()/1000),day=new Date(now*1000).toISOString().slice(0,10);
  f.sql.prepare("INSERT INTO garmin_health (garmin_user_id,event_kind,observed_date,hrv_milliseconds,received_at) VALUES (?,'hrv',?,?,?)").run(id,day,54,now);
  const read=async env=>(await (await contextData({request:f.request,env})).json());
  const hidden=await read(f.env);
  assert.equal(hidden.health.length,0);assert.equal(hidden.delivery.healthRecordCount,0);
  const reviewed={...f.env,GARMIN_HRV_DISPLAY_REVIEWED:"true",GARMIN_EXTENDED_HISTORY_REVIEWED:"true"};
  const shown=await read(reviewed);
  assert.equal(shown.health[0].hrv_milliseconds,54);assert.equal(shown.delivery.healthRecordCount,1);
  f.sql.prepare("UPDATE garmin_connections SET permissions_json=?").run('["FIXTURE_ACTIVITY"]');
  assert.equal((await read(reviewed)).health.length,0);
});

test("late disconnect response preserves newly authorized account and records",async t=>{
  const f=await authorizedFixture(t);
  const before=globalThis.fetch;
  t.after(()=>{globalThis.fetch=before;});
  globalThis.fetch=async()=>{
    f.sql.prepare("UPDATE garmin_connections SET permissions_json=?,updated_at=updated_at+1").run(grant);
    await ingest(f.env.GARMIN_DB,validate({activities:[activity]}),scopes);
    return new Response(null,{status:204});
  };
  const result=await disconnect({request:f.request,env:f.env});
  assert.equal(result.status,409);
  assert.equal(f.count("garmin_connections"),1);
  assert.equal(f.count("garmin_activities"),1);
  assert.equal(f.sql.prepare("SELECT permissions_json FROM garmin_connections").get().permissions_json,grant);
});
test("successful disconnect removes unchanged account after upstream revocation",async t=>{
  const f=await authorizedFixture(t);
  const before=globalThis.fetch;
  t.after(()=>{globalThis.fetch=before;});
  globalThis.fetch=async()=>new Response(null,{status:204});
  const result=await disconnect({request:f.request,env:f.env});
  assert.equal(result.status,200);
  assert.equal(f.count("garmin_connections"),0);
});

test("reviewed HRV adapter maps only the configured average through the queue and consent boundary",async t=>{
  const f=fixture(t);
  f.sql.exec(readFileSync(new URL("../migrations/0001_hrv.sql",import.meta.url),"utf8"));
  const {default:transport,configuredHRVMapping,transportState}=await import("../worker/transport.mjs");
  const now=Math.floor(Date.now()/1000);
  const payload={fixtureNightly:[{userId:id,calendarDate:"2026-01-02",fixtureAverage:57,fixtureMaximum:90}]};
  const key=Buffer.alloc(32,42).toString("base64url");
  let ack=0,retry=0;
  const env={...f.env,GARMIN_INGRESS_REVIEWED:"true",GARMIN_COMPLIANCE_REVIEWED:"true",
    GARMIN_PROCESSOR_REVIEWED:"true",GARMIN_DELIVERY_QUEUE:{send:async()=>{}},
    GARMIN_QUEUE_KEY_B64:key,GARMIN_HRV_GROUP:"fixtureNightly",GARMIN_HRV_AVERAGE_FIELD:"fixtureAverage"};
  const sealed=await seal({GARMIN_ENCRYPTION_KEY_B64:key},JSON.stringify({receivedAt:now,payload}));
  const message={body:{version:2,sealed},ack(){ack++;},retry(){retry++;}};
  assert.equal(configuredHRVMapping(env),null);
  await transport.queue({messages:[message]},env);
  assert.equal(retry,1);assert.equal(ack,0);assert.equal(f.count("garmin_health"),0);
  const reviewed={...env,GARMIN_HRV_PAYLOAD_REVIEWED:"true"};
  assert.equal(transportState(reviewed),"ready");
  assert.equal(transportState({...reviewed,GARMIN_HRV_GROUP:"activities"}),"not_configured");
  assert.throws(()=>validate({fixtureNightly:[{userId:id,calendarDate:"2026-01-02",fixtureMaximum:90}]},configuredHRVMapping(reviewed)));
  await transport.queue({messages:[message]},reviewed);
  assert.equal(ack,1);
  assert.equal(f.sql.prepare("SELECT hrv_milliseconds FROM garmin_health WHERE event_kind='hrv'").get().hrv_milliseconds,57);
  await ingest(f.env.GARMIN_DB,validate({userPermissionsChange:[{userId:id}]}),scopes);
  await transport.queue({messages:[message]},reviewed);
  assert.equal(f.count("garmin_health"),0);
});

test("authorization check preserves matching grants and quarantines changed permissions",async t=>{
  const f=await authorizedFixture(t), original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  const row=()=>f.sql.prepare("SELECT * FROM garmin_connections").get();
  const before=row();
  let calls=0;
  globalThis.fetch=async url=>{calls++;return Response.json(url.endsWith("/id")?{userId:id}:JSON.parse(grant));};
  const result=await verifyAuthorization({request:f.request,env:f.env});
  assert.equal(result.status,200);
  const body=await result.json();
  assert.equal(body.state,"verified");assert.equal(body.activityGranted,true);assert.equal(body.healthGranted,true);
  assert.deepEqual(Object.keys(body).sort(),["activityGranted","checkedAt","healthGranted","state"]);
  assert.equal(calls,2);assert.deepEqual(row(),before);
  await send(f.env,{activities:[activity],dailies:[{userId:id,calendarDate:"2026-01-01",restingHeartRateInBeatsPerMinute:50}]});
  assert.equal(f.count("garmin_activities"),1);assert.equal(f.count("garmin_health"),1);
  globalThis.fetch=async url=>Response.json(url.endsWith("/id")?{userId:id}:["FIXTURE_ACTIVITY"]);
  const changed=await (await verifyAuthorization({request:f.request,env:f.env})).json();
  assert.equal(changed.state,"permissions_changed");assert.equal(changed.healthGranted,false);
  assert.equal(changed.activityGranted,false);
  assert.equal(row().permissions_json,"[]");assert.equal(row().access_ciphertext,before.access_ciphertext);
  assert.equal(f.count("garmin_activities"),0);assert.equal(f.count("garmin_health"),0);
  assert.equal((await (await send(f.env,{activities:[activity]})).json()).ignored,1);
  globalThis.fetch=async url=>Response.json(url.endsWith("/id")?{userId:id}:JSON.parse(grant));
  assert.equal((await (await verifyAuthorization({request:f.request,env:f.env})).json()).activityGranted,false);
  assert.equal(row().permissions_json,"[]");
});
test("authorization check fails closed for expired token, upstream rejection or concurrent consent change",async t=>{
  const f=await authorizedFixture(t), original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async()=>{throw Error("unexpected upstream call");};
  // An expired access token alone is renewable. Only an expired refresh
  // credential must produce refresh_required without contacting Garmin.
  f.sql.prepare("UPDATE garmin_connections SET access_expires_at=1,refresh_expires_at=1").run();
  assert.equal((await (await verifyAuthorization({request:f.request,env:f.env})).json()).state,"refresh_required");
  f.sql.prepare("UPDATE garmin_connections SET access_expires_at=?,refresh_expires_at=NULL").run(Math.floor(Date.now()/1000)+3600);
  globalThis.fetch=async()=>new Response("private upstream error",{status:401});
  const rejected=await verifyAuthorization({request:f.request,env:f.env});
  assert.equal(rejected.status,502);assert.match((await rejected.json()).error,/HTTP 401/);
  globalThis.fetch=async url=>{
    if(url.endsWith("/id"))return Response.json({userId:id});
    f.sql.prepare("UPDATE garmin_connections SET permissions_json='[]',updated_at=updated_at+1").run();
    return Response.json(JSON.parse(grant));
  };
  assert.equal((await verifyAuthorization({request:f.request,env:f.env})).status,409);
  assert.equal(f.sql.prepare("SELECT permissions_json FROM garmin_connections").get().permissions_json,"[]");
});

test("permission quarantine cannot erase a newer account snapshot during the atomic write",async t=>{
  const f=await authorizedFixture(t), original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  await send(f.env,{activities:[activity]});
  const db=f.env.GARMIN_DB, batch=db.batch.bind(db);
  db.batch=async statements=>{
    f.sql.prepare("UPDATE garmin_connections SET updated_at=updated_at+1").run();
    return batch(statements);
  };
  globalThis.fetch=async url=>Response.json(url.endsWith("/id")?{userId:id}:[]);
  assert.equal((await verifyAuthorization({request:f.request,env:f.env})).status,409);
  assert.equal(f.sql.prepare("SELECT permissions_json FROM garmin_connections").get().permissions_json,grant);
  assert.equal(f.count("garmin_activities"),1);
});

test("expired preview scope preserves the stored connection and renewal restores status without reconnect",async t=>{
  const f=await authorizedFixture(t);
  const now=Math.floor(Date.now()/1000);
  const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(id))),b=>b.toString(16).padStart(2,"0")).join("");
  const pilot={...f.env,GARMIN_REDIRECT_URI:"https://feature-endurostrength-2-gar.gamacoraggio-site.pages.dev/endurostrength/oauth/garmin/callback",
    GARMIN_DEPLOYMENT_ENVIRONMENT:"preview",GARMIN_PILOT_STAGE:"activities",GARMIN_PILOT_ACCOUNT_SHA256:digest,GARMIN_PILOT_EXPIRES_AT:String(now-1)};
  assert.equal((await status({request:f.request,env:pilot})).status,503);
  assert.equal(f.count("garmin_connections"),1);
  const renewed={...pilot,GARMIN_PILOT_EXPIRES_AT:String(now+3600)};
  const response=await status({request:f.request,env:renewed});
  assert.equal(response.status,200);
  assert.equal((await response.json()).connected,true);
  assert.equal(f.count("garmin_connections"),1);
  assert.equal((await status({request:f.request,env:{...renewed,GARMIN_PILOT_ACCOUNT_SHA256:"0".repeat(64)}})).status,403);
  assert.equal(f.count("garmin_connections"),1);
});
test("unreviewed production OAuth and category access remain closed",async t=>{
  const f=await authorizedFixture(t);
  assert.equal((await status({request:f.request,env:{...f.env,GARMIN_PRODUCTION_OAUTH_REVIEWED:"false"}})).status,503);
  await ingest(f.env.GARMIN_DB,validate({activities:[activity]}),scopes);
  const result=await contextData({request:f.request,env:{...f.env,GARMIN_ACTIVITY_DISPLAY_REVIEWED:"false",GARMIN_WELLNESS_DISPLAY_REVIEWED:"false"}});
  assert.equal(result.status,200);
  const body=await result.json();
  assert.deepEqual(body.access,{activityAllowed:false,healthAllowed:false});
  assert.equal(body.activities.length,0);
});


test("authorization verification renews expired access with valid refresh and preserves account grants",async t=>{
  const f=await authorizedFixture(t), original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  f.sql.prepare("UPDATE garmin_connections SET access_expires_at=1,refresh_expires_at=NULL").run();
  const before=f.sql.prepare("SELECT * FROM garmin_connections WHERE device_hash=?").get(f.hash);
  let refreshCalls=0,identityCalls=0,permissionCalls=0;
  globalThis.fetch=async url=>{
    if(url.endsWith("/token")){
      refreshCalls++;
      return Response.json({access_token:"new_access",refresh_token:"new_refresh",expires_in:3600});
    }
    if(url.endsWith("/id")){identityCalls++;return Response.json({userId:id});}
    if(url.endsWith("/permissions")){permissionCalls++;return Response.json(JSON.parse(grant));}
    throw Error("unexpected fixture route");
  };
  const response=await verifyAuthorization({request:f.request,env:f.env});
  assert.equal(response.status,200);
  const body=await response.json();
  assert.equal(body.state,"verified");
  assert.equal(body.activityGranted,true);
  assert.equal(body.healthGranted,true);
  assert.deepEqual([refreshCalls,identityCalls,permissionCalls],[1,1,1]);
  const after=f.sql.prepare("SELECT * FROM garmin_connections WHERE device_hash=?").get(f.hash);
  assert.equal(after.garmin_user_id,before.garmin_user_id);
  assert.equal(after.permissions_json,before.permissions_json);
  assert.equal(await unseal(f.env,after.refresh_ciphertext),"new_refresh");
  assert.ok(after.access_expires_at>Math.floor(Date.now()/1000));
  assert.equal(f.count("garmin_connections"),1);
});

test("ambiguous automatic renewal fails closed without reusing the refresh token",async t=>{
  const f=await authorizedFixture(t), original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  f.sql.prepare("UPDATE garmin_connections SET access_expires_at=1").run();
  let calls=0;
  globalThis.fetch=async()=>{calls++;throw Error("fixture network interruption");};
  const first=await verifyAuthorization({request:f.request,env:f.env});
  assert.ok(first.status>=400);
  const after=f.sql.prepare("SELECT * FROM garmin_connections WHERE device_hash=?").get(f.hash);
  assert.equal(after.access_expires_at,-1);
  assert.equal((await (await verifyAuthorization({request:f.request,env:f.env})).json()).state,"refresh_required");
  assert.equal(calls,1);
});


test("Starter cap counts unique accounts atomically; moving a linked account requires explicit transfer",async t=>{
  const f=await authorizedFixture(t), before=globalThis.fetch;
  t.after(()=>{globalThis.fetch=before;});
  const env={...f.env,GARMIN_STARTER_USER_LIMIT:"1"};
  async function signIn(state,device,user,transfer=false){
    const now=Math.floor(Date.now()/1000);
    f.sql.prepare("INSERT INTO garmin_oauth_flows (state,device_hash,verifier_ciphertext,expires_at) VALUES (?,?,?,?)").run(state,device,await seal(env,(transfer?"transfer:":"")+"v".repeat(86)),now+600);
    globalThis.fetch=async url=>{
      if(url.endsWith("/token")) return Response.json({access_token:"new_access",refresh_token:"new_refresh",expires_in:3600});
      if(url.endsWith("/id")) return Response.json({userId:user});
      if(url.endsWith("/permissions")) return Response.json({permissions:JSON.parse(grant)});
      throw Error("unexpected upstream route");
    };
    return callback({request:new Request("https://fixture.invalid/callback?state="+state+"&code=fixture_code"),env});
  }
  const foreign=await signIn("X".repeat(43),"second_fixture_device","another_fixture_user");
  assert.equal(foreign.status,409);
  assert.match(await foreign.text(),/capacity has been reached/);
  assert.equal(f.count("garmin_connections"),1);
  const ordinary=await signIn("Y".repeat(43),"second_fixture_device",id);
  assert.equal(ordinary.status,409);
  assert.match(await ordinary.text(),/Move Garmin connection/);
  assert.equal(f.count("garmin_connections"),1);
  assert.equal(f.sql.prepare("SELECT device_hash FROM garmin_connections").get().device_hash,f.hash);
  const same=await signIn("Z".repeat(43),"second_fixture_device",id,true);
  assert.equal(same.status,200);
  assert.equal(f.count("garmin_connections"),1);
  assert.equal(f.sql.prepare("SELECT device_hash FROM garmin_connections").get().device_hash,"second_fixture_device");
  assert.equal(f.sql.prepare("SELECT COUNT(DISTINCT garmin_user_id) AS n FROM garmin_connections").get().n,1);
});


test("withdrawal before first connection fences an in-flight OAuth callback",async t=>{
  const f=await authorizedFixture(t), state="W".repeat(43),now=Math.floor(Date.now()/1000);
  f.sql.prepare("DELETE FROM garmin_connections").run();
  f.sql.prepare("INSERT INTO garmin_oauth_flows (state,device_hash,verifier_ciphertext,expires_at) VALUES (?,?,?,?)").run(state,f.hash,await seal(f.env,"v".repeat(86)),now+600);
  const before=globalThis.fetch;
  t.after(()=>{globalThis.fetch=before;});
  let count=0;
  globalThis.fetch=async()=>{
    count++;
    if(count===1)return Response.json({access_token:"new_access",refresh_token:"new_refresh"});
    if(count===2)return Response.json({userId:id});
    const withdrawn=await disconnect({request:f.request,env:{...f.env,GARMIN_INTEGRATION_ENABLED:"false",GARMIN_RECOVERY_REVIEWED:"false"}});
    assert.equal(withdrawn.status,200);
    assert.equal((await withdrawn.json()).connected,false);
    return Response.json({permissions:["FIXTURE_ACTIVITY"]});
  };
  const response=await callback({request:new Request("https://fixture.invalid/callback?state="+state+"&code=fixture_code"),env:f.env});
  assert.equal(response.status,409);
  assert.equal(count,3,"callback must reach the upstream withdrawal, not reject the fixture verifier");
  assert.equal(f.count("garmin_oauth_flows"),0);
  assert.equal(f.count("garmin_connections"),0);
  assert.equal(f.count("garmin_activities"),0);
});

// Exercise the real callback and authenticated control processing, not just
// the SQL helper. The destination has never been linked to this account.
for(const phase of ['identity','permissions']) for(const kind of ['deregistrations','userPermissionsChange']) {
  test(`cross-device ${kind} during ${phase} lookup cannot revive a grant`,async t=>{
    const f=await authorizedFixture(t), state='Q'.repeat(43), now=Math.floor(Date.now()/1000);
    f.sql.prepare('INSERT INTO garmin_oauth_flows (state,device_hash,verifier_ciphertext,expires_at) VALUES (?,?,?,?)').run(state,'new_unlinked_device',await seal(f.env,'transfer:'+'v'.repeat(86)),now+600);
    await ingest(f.env.GARMIN_DB,validate({activities:[activity]}),scopes);
    const original=globalThis.fetch; t.after(()=>{globalThis.fetch=original;});
    let withdrew=false;
    globalThis.fetch=async url=>{
      if(url.endsWith('/token')) return Response.json({access_token:'new_access',refresh_token:'new_refresh',expires_in:3600});
      const withdraw=async()=>{await ingest(f.env.GARMIN_DB,validate({[kind]:[{userId:id}]}),scopes);withdrew=true;};
      if(url.endsWith('/id')) {if(phase==='identity') await withdraw();return Response.json({userId:id});}
      if(url.endsWith('/permissions')) {if(phase==='permissions') await withdraw();return Response.json({permissions:JSON.parse(grant)});}
      throw Error('unexpected upstream route');
    };
    const response=await callback({request:new Request('https://fixture.invalid/callback?state='+state+'&code=fixture_code'),env:f.env});
    assert.equal(withdrew,true);assert.equal(response.status,409);
    assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM garmin_connections WHERE device_hash='new_unlinked_device'").get().n,0);
    assert.equal(f.count('garmin_activities'),0);
    assert.equal(f.count('garmin_oauth_flows'),0);
    const retained=f.sql.prepare('SELECT permissions_json FROM garmin_connections').all();
    assert.ok(retained.every(row=>row.permissions_json==='[]'));
  });
}

test('provider withdrawal before first link invalidates unidentified OAuth flow',async t=>{
  const f=await authorizedFixture(t), state='U'.repeat(43), now=Math.floor(Date.now()/1000);
  f.sql.exec('DELETE FROM garmin_connections');
  f.sql.prepare('INSERT INTO garmin_oauth_flows (state,device_hash,verifier_ciphertext,expires_at) VALUES (?,?,?,?)').run(state,'new_unlinked_device',await seal(f.env,'v'.repeat(86)),now+600);
  const original=globalThis.fetch; t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async url=>{
    if(url.endsWith('/token')) return Response.json({access_token:'new_access',refresh_token:'new_refresh'});
    if(url.endsWith('/id')) {await ingest(f.env.GARMIN_DB,validate({deregistrations:[{userId:id}]}),scopes);return Response.json({userId:id});}
    throw Error('withdrawn flow must not reach permission lookup');
  };
  const response=await callback({request:new Request('https://fixture.invalid/callback?state='+state+'&code=fixture_code'),env:f.env});
  assert.equal(response.status,409);assert.equal(f.count('garmin_connections'),0);assert.equal(f.count('garmin_oauth_flows'),0);
});


// Full-permission notification during OAuth: provider notice alone is never
// authority to grant access. Reproduce production (granular consent disabled).
const fullNotice=()=>validate({userPermissionsChange:[{userId:id,permissions:["FIXTURE_ACTIVITY","FIXTURE_HEALTH"]}]});
const pendingFlow=(f,state='pending')=>f.sql.prepare("INSERT INTO garmin_oauth_flows (state,device_hash,verifier_ciphertext,expires_at) VALUES (?,?,?,?)").run(state,'new_device','fixture',Math.floor(Date.now()/1000)+600);

test("full export notice does not clear an existing grant, data, timestamp or pending flow",async t=>{
  const f=fixture(t);
  pendingFlow(f);
  await ingest(f.env.GARMIN_DB,validate({activities:[activity]}),scopes);
  const before=f.sql.prepare("SELECT * FROM garmin_connections").get();
  for(let i=0;i<2;i++) await ingest(f.env.GARMIN_DB,fullNotice(),scopes,null,false);
  assert.deepEqual(f.sql.prepare("SELECT * FROM garmin_connections").get(),before);
  assert.equal(f.count("garmin_oauth_flows"),1);
  assert.equal(f.count("garmin_activities"),1);
});

test("full export notice on first link or quarantined link cannot add grants",async t=>{
  const f=fixture(t);
  pendingFlow(f);
  f.sql.prepare("UPDATE garmin_connections SET permissions_json='[]'").run();
  const before=f.sql.prepare("SELECT * FROM garmin_connections").get();
  await ingest(f.env.GARMIN_DB,fullNotice(),scopes,null,false);
  assert.deepEqual(f.sql.prepare("SELECT * FROM garmin_connections").get(),before);
  assert.equal(f.count("garmin_oauth_flows"),1);
  assert.equal((await ingest(f.env.GARMIN_DB,validate({activities:[activity]}),scopes)).ignored,1);
  f.sql.prepare("DELETE FROM garmin_connections").run();
  await ingest(f.env.GARMIN_DB,fullNotice(),scopes,null,false);
  assert.equal(f.count("garmin_connections"),0);
  assert.equal(f.count("garmin_oauth_flows"),1);
});

test("full export notice still quarantines if another prior grant was removed",async t=>{
  const f=fixture(t);
  pendingFlow(f);
  f.sql.prepare("UPDATE garmin_connections SET permissions_json=?").run(JSON.stringify(["FIXTURE_ACTIVITY","FIXTURE_HEALTH","FIXTURE_EXTRA"]));
  await ingest(f.env.GARMIN_DB,validate({activities:[activity]}),scopes);
  await ingest(f.env.GARMIN_DB,fullNotice(),scopes,null,false);
  assert.equal(f.count("garmin_oauth_flows"),0);
  assert.equal(f.count("garmin_activities"),0);
  assert.equal(f.sql.prepare("SELECT permissions_json FROM garmin_connections").get().permissions_json,"[]");
});

test("partial and malformed permission notices still invalidate; late full notice cannot restore",async t=>{
  const f=fixture(t);
  for(const remaining of [["FIXTURE_ACTIVITY"],[],["FIXTURE_ACTIVITY","FIXTURE_HEALTH",true]]) {
    f.sql.prepare("UPDATE garmin_connections SET permissions_json=?").run(grant);
    pendingFlow(f);
    await ingest(f.env.GARMIN_DB,validate({userPermissionsChange:[{userId:id,permissions:remaining}]}),scopes,null,false);
    assert.equal(f.count("garmin_oauth_flows"),0);
    await ingest(f.env.GARMIN_DB,fullNotice(),scopes,null,false);
    assert.equal(f.count("garmin_oauth_flows"),0);
    assert.equal(f.sql.prepare("SELECT permissions_json FROM garmin_connections").get().permissions_json,"[]");
  }
});

test("full export notice cannot exempt malformed stored grants from quarantine",async t=>{
  const f=fixture(t);
  for(const raw of ["not-json",'{}','[null]','["INVALID-SCOPE"]']) {
    f.sql.prepare("UPDATE garmin_connections SET permissions_json=?").run(raw);
    pendingFlow(f);
    await ingest(f.env.GARMIN_DB,fullNotice(),scopes,null,false);
    assert.equal(f.count("garmin_oauth_flows"),0);
    assert.equal(f.sql.prepare("SELECT permissions_json FROM garmin_connections").get().permissions_json,"[]");
  }
});

test("migration callback survives full notices before and during fresh permission lookup",async t=>{
  const f=await authorizedFixture(t),state="N".repeat(43),now=Math.floor(Date.now()/1000);
  f.sql.prepare("UPDATE garmin_connections SET permissions_json='[]',updated_at=?").run(now-30);
  f.sql.prepare("INSERT INTO garmin_oauth_flows (state,device_hash,verifier_ciphertext,expires_at) VALUES (?,?,?,?)").run(state,'new_device',await seal(f.env,"transfer:"+"v".repeat(86)),now+600);
  await ingest(f.env.GARMIN_DB,fullNotice(),scopes,now,false);
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  let calls=0;
  globalThis.fetch=async()=>{
    calls++;
    if(calls===1)return Response.json({access_token:"new_access",refresh_token:"new_refresh",expires_in:3600});
    if(calls===2)return Response.json({userId:id});
    if(calls===3){await ingest(f.env.GARMIN_DB,fullNotice(),scopes,null,false);return Response.json({permissions:["FIXTURE_ACTIVITY","FIXTURE_HEALTH"]});}
    throw Error("Unexpected provider request");
  };
  const response=await callback({request:new Request("https://fixture.invalid/callback?state="+state+"&code=fixture_code"),env:f.env});
  assert.equal(response.status,200);assert.equal(calls,3);
  const rows=f.sql.prepare("SELECT device_hash,permissions_json FROM garmin_connections").all();
  assert.equal(rows.length,1);assert.equal(rows[0].device_hash,"new_device");assert.equal(rows[0].permissions_json,grant);
  // A duplicate full notice after commit must not undo the newly verified link.
  await ingest(f.env.GARMIN_DB,fullNotice(),scopes,null,false);
  assert.deepEqual(f.sql.prepare("SELECT device_hash,permissions_json FROM garmin_connections").all(),rows);
});

test("actual withdrawal during callback remains a fence even if followed by a full notice",async t=>{
  const f=await authorizedFixture(t),state="Q".repeat(43),now=Math.floor(Date.now()/1000);
  f.sql.prepare("UPDATE garmin_connections SET updated_at=?").run(now-30);
  f.sql.prepare("INSERT INTO garmin_oauth_flows (state,device_hash,verifier_ciphertext,expires_at) VALUES (?,?,?,?)").run(state,'new_device',await seal(f.env,"transfer:"+"v".repeat(86)),now+600);
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  let calls=0;
  globalThis.fetch=async()=>{
    calls++;
    if(calls===1)return Response.json({access_token:"new_access",refresh_token:"new_refresh",expires_in:3600});
    if(calls===2)return Response.json({userId:id});
    await ingest(f.env.GARMIN_DB,validate({userPermissionsChange:[{userId:id,permissions:["FIXTURE_ACTIVITY"]}]}),scopes,null,false);
    await ingest(f.env.GARMIN_DB,fullNotice(),scopes,null,false);
    return Response.json({permissions:["FIXTURE_ACTIVITY","FIXTURE_HEALTH"]});
  };
  const response=await callback({request:new Request("https://fixture.invalid/callback?state="+state+"&code=fixture_code"),env:f.env});
  assert.equal(response.status,409);assert.equal(calls,3);
  assert.equal(f.count("garmin_oauth_flows"),0);
  const rows=f.sql.prepare("SELECT device_hash,permissions_json FROM garmin_connections").all();
  assert.equal(rows.length,1);assert.equal(rows[0].device_hash,f.hash);assert.equal(rows[0].permissions_json,"[]");
});

// Synthetic summaries model the three supported activity types without actual
// user IDs, GPS coordinates, names or personal measurement values.
test("diagnostics observe all three activity types and receipt deduplication",async t=>{
  const f=fixture(t);
  const now=Math.floor(Date.now()/1000);
  const kinds=["RUNNING","WALKING","STRENGTH_TRAINING"];
  const events=validate({activities:kinds.map((kind,i)=>({userId:id,summaryId:900001+i,
    activityType:kind,startTimeInSeconds:now-3000+i*600,durationInSeconds:600}))});
  const observations=[];
  const observe=(kind,outcome)=>observations.push([kind,outcome]);
  assert.deepEqual(await ingest(f.env.GARMIN_DB,events,scopes,now,false,observe),{accepted:3,ignored:0,consentEvents:0});
  assert.deepEqual(observations,Array(3).fill(["activities","accepted"]));
  assert.deepEqual(f.sql.prepare("SELECT sport FROM garmin_activities ORDER BY sport").all().map(r=>r.sport),[...kinds].sort());
  observations.length=0;
  assert.deepEqual(await ingest(f.env.GARMIN_DB,events,scopes,now,false,observe),{accepted:0,ignored:3,consentEvents:0});
  assert.deepEqual(observations,Array(3).fill(["activities","write_guard_or_non_newer_receipt"]));
  assert.equal(f.count("garmin_activities"),3);
});
test("diagnostics distinguish absent connection, denied grant and receipt boundary without changing writes",async t=>{
  const f=fixture(t),now=Math.floor(Date.now()/1000),observations=[];
  const observe=(kind,outcome)=>observations.push([kind,outcome]);
  const events=validate({activities:[activity]});
  await ingest(f.env.GARMIN_DB,validate({activities:[{...activity,userId:"unknown_fixture"}]}),scopes,now,false,observe);
  f.sql.prepare("UPDATE garmin_connections SET permissions_json='[]'").run();
  await ingest(f.env.GARMIN_DB,events,scopes,now,false,observe);
  f.sql.prepare("UPDATE garmin_connections SET permissions_json=?,updated_at=?").run(grant,now);
  await ingest(f.env.GARMIN_DB,events,scopes,now,false,observe);
  assert.deepEqual(observations,[["activities","no_connection"],["activities","permission_missing"],["activities","receipt_before_or_at_connection_boundary"]]);
  assert.equal(f.count("garmin_activities"),0);
});


test("added upstream permission is not withdrawal and cannot grant access",async t=>{
  const f=await authorizedFixture(t), original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  f.sql.prepare("UPDATE garmin_connections SET permissions_json=?").run('["FIXTURE_ACTIVITY"]');
  await ingest(f.env.GARMIN_DB,validate({activities:[activity]}),scopes);
  globalThis.fetch=async url=>Response.json(url.endsWith("/id")?{userId:id}:JSON.parse(grant));
  const response=await (await verifyAuthorization({request:f.request,env:f.env})).json();
  assert.equal(response.state,"verified");assert.equal(response.activityGranted,true);assert.equal(response.healthGranted,false);
  assert.equal(f.sql.prepare("SELECT permissions_json FROM garmin_connections").get().permissions_json,'["FIXTURE_ACTIVITY"]');
  assert.equal(f.count("garmin_activities"),1);
});
test("ambiguous refresh suppresses context without deleting authorized stored history",async t=>{
  const f=await authorizedFixture(t);
  await ingest(f.env.GARMIN_DB,validate({activities:[activity]}),scopes);
  f.sql.exec("UPDATE garmin_connections SET access_expires_at=-1");
  const response=await (await contextData({request:f.request,env:f.env})).json();
  assert.equal(response.connected,true);assert.equal(response.activities.length,0);assert.equal(response.access.activityAllowed,false);
  assert.equal(f.count("garmin_activities"),1);assert.equal(f.count("garmin_connections"),1);
});
test("one delivery prefers completed daily and finalized sleep revisions in either order",async t=>{
  const f=fixture(t), now=Math.floor(Date.now()/1000), day="2026-12-15";
  const early={userId:id,calendarDate:day,durationInSeconds:3600,restingHeartRateInBeatsPerMinute:60};
  const late={...early,durationInSeconds:86400,restingHeartRateInBeatsPerMinute:52};
  const provisional={userId:id,calendarDate:day,durationInSeconds:18000,validation:"PRELIMINARY"};
  const final={...provisional,durationInSeconds:24000,validation:"ENHANCED_FINAL"};
  for(const reverse of [false,true]) {
    f.sql.exec("DELETE FROM garmin_health");
    const ordered=a=>reverse?a.reverse():a;
    const result=await ingest(f.env.GARMIN_DB,validate({dailies:ordered([early,late]),sleeps:ordered([provisional,final])}),scopes,now);
    assert.deepEqual(result,{accepted:2,ignored:2,consentEvents:0});
    assert.equal(f.sql.prepare("SELECT resting_hr FROM garmin_health WHERE event_kind='dailies'").get().resting_hr,52);
    assert.equal(f.sql.prepare("SELECT sleep_seconds FROM garmin_health WHERE event_kind='sleeps'").get().sleep_seconds,24000);
  }
});


test("three complete wellness streams need eight observation days to build seven earlier days",async t=>{
  const f=await authorizedFixture(t);
  f.sql.exec(readFileSync(new URL("../migrations/0001_hrv.sql",import.meta.url),"utf8"));
  const now=Math.floor(Date.now()/1000);
  const insert=f.sql.prepare("INSERT INTO garmin_health (garmin_user_id,event_kind,observed_date,sleep_seconds,resting_hr,received_at,hrv_milliseconds) VALUES (?,?,?,?,?,?,?)");
  for(let i=0;i<8;i++) {
    const day=new Date((now-i*86400)*1000).toISOString().slice(0,10);
    insert.run(id,"dailies",day,null,55,now,null);
    insert.run(id,"sleeps",day,24000,null,now,null);
    insert.run(id,"hrv",day,null,null,now,40);
  }
  const env={...f.env,GARMIN_HRV_DISPLAY_REVIEWED:"true"};
  const limited=await (await contextData({request:f.request,env})).json();
  assert.equal(limited.health.length,21);assert.equal(limited.wellnessHistoryExtended,false);
  const reviewed=await (await contextData({request:f.request,env:{...env,GARMIN_EXTENDED_HISTORY_REVIEWED:"true"}})).json();
  assert.equal(reviewed.health.length,24);assert.equal(reviewed.wellnessHistoryExtended,true);
  assert.equal(f.count("garmin_health"),24);
});


test("daily resting HR never falls back to average or minimum HR; walking is ingested",async t=>{
  const f=fixture(t);
  const date=new Date().toISOString().slice(0,10);
  const daily={userId:id,calendarDate:date,restingHeartRateInBeatsPerMinute:52,
    averageHeartRateInBeatsPerMinute:75,minHeartRateInBeatsPerMinute:45};
  const response=await send(f.env,{dailies:[daily],activities:[{...activity,summaryId:"fixture_walk",activityType:"WALKING",durationInSeconds:1022}]});
  assert.equal(response.status,200);
  assert.equal(f.sql.prepare("SELECT resting_hr FROM garmin_health WHERE event_kind='dailies'").get().resting_hr,52);
  assert.equal(f.sql.prepare("SELECT sport FROM garmin_activities").get().sport,"WALKING");
  const missing={...daily,calendarDate:"2026-12-01"};
  delete missing.restingHeartRateInBeatsPerMinute;
  await send(f.env,{dailies:[missing]});
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM garmin_health WHERE resting_hr IN (75,45)").get().n,0);
});


test("reviewed activity metrics persist behind consent, receipt, and display gates",async t=>{
  const f=await authorizedFixture(t);
  const now=Math.floor(Date.now()/1000);
  // No migration or feature variables are necessary on the legacy path.
  await ingest(f.env.GARMIN_DB,validate({activities:[activity]}),scopes);
  f.sql.exec(readFileSync(new URL("../activity-metrics-migration.sql",import.meta.url),"utf8"));
  const fields={runCadenceSPM:"fixtureCadence",aerobicTrainingEffect:"fixtureAerobic",primaryTrainingBenefit:{field:"fixtureBenefit",values:{FIXTURE_THRESHOLD:"threshold"}}};
  const enabled={...f.env,GARMIN_ACTIVITY_METRICS_REVIEWED:"true",GARMIN_ACTIVITY_METRICS_DISPLAY_REVIEWED:"true",GARMIN_ACTIVITY_METRICS_FIELDS:JSON.stringify(fields)};
  const enriched={...activity,fixtureCadence:166,fixtureAerobic:3.9,fixtureBenefit:"FIXTURE_THRESHOLD",unreviewed:"do not retain"};
  const events=validate({activities:[enriched]},null,fields);
  assert.equal((await ingest(f.env.GARMIN_DB,events,scopes,now-2,false,null,fields)).accepted,0);
  // Make legacy fixture older so the new receipt is newer than the row.
  f.sql.prepare("UPDATE garmin_activities SET received_at=?").run(now-10);
  assert.equal((await ingest(f.env.GARMIN_DB,events,scopes,now-2,false,null,fields)).accepted,1);
  const row=f.sql.prepare("SELECT performance_json FROM garmin_activities").get();
  assert.deepEqual(JSON.parse(row.performance_json),{runCadenceSPM:166,aerobicTrainingEffect:3.9,primaryTrainingBenefit:"threshold"});
  const read=async env=>(await (await contextData({request:f.request,env})).json()).activities;
  assert.equal(Object.hasOwn((await read(f.env))[0],"performance"),false);
  assert.equal(Object.hasOwn((await read({...enabled,GARMIN_ACTIVITY_METRICS_DISPLAY_REVIEWED:"false"}))[0],"performance"),false);
  const visible=(await read(enabled))[0];
  assert.deepEqual(visible.performance,{runCadenceSPM:166,aerobicTrainingEffect:3.9,primaryTrainingBenefit:"threshold"});
  assert.equal(Object.hasOwn(visible,"performance_json"),false);
  assert.equal(Object.hasOwn(visible,"effort_review_allowed"),false);
  assert.equal(Object.hasOwn((await read({...enabled,GARMIN_ACTIVITY_EFFORT_REVIEWED:"true"}))[0],"effort_review_allowed"),false);
  assert.equal(Object.hasOwn((await read({...enabled,GARMIN_PLANNING_REVIEWED:"true"}))[0],"effort_review_allowed"),false);
  const reviewed={...enabled,GARMIN_PLANNING_REVIEWED:"true",GARMIN_ACTIVITY_EFFORT_REVIEWED:"true"};
  assert.equal((await read(reviewed))[0].effort_review_allowed,true);
  const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(id))),
    b=>b.toString(16).padStart(2,"0")).join("");
  const owner={...enabled,GARMIN_PRODUCTION_ACCESS_MODE:"verification",
    GARMIN_VERIFICATION_ACCOUNT_SHA256S:digest,GARMIN_INTERNAL_COACHING_ENABLED:"true",
    GARMIN_ACTIVITY_EFFORT_REVIEWED:"true"};
  assert.equal((await read(owner))[0].effort_review_allowed,true);
  assert.equal(Object.hasOwn((await read({...owner,GARMIN_INTERNAL_COACHING_ENABLED:"false"}))[0],"effort_review_allowed"),false);
  assert.equal(Object.hasOwn((await read({...owner,GARMIN_VERIFICATION_ACCOUNT_SHA256S:digest+","+"a".repeat(64)}))[0],"effort_review_allowed"),false);
  assert.equal(Object.hasOwn((await read({...reviewed,GARMIN_ACTIVITY_METRICS_DISPLAY_REVIEWED:"false"}))[0],"effort_review_allowed"),false);
  await ingest(f.env.GARMIN_DB,validate({activities:[activity]},null,fields),scopes,now-1,false,null,fields);
  assert.deepEqual(JSON.parse(f.sql.prepare("SELECT performance_json FROM garmin_activities").get().performance_json),{runCadenceSPM:166});
  f.sql.prepare("UPDATE garmin_connections SET permissions_json=?").run('["FIXTURE_HEALTH"]');
  assert.equal((await ingest(f.env.GARMIN_DB,events,scopes,now,false,null,fields)).accepted,0);
  assert.equal((await read(enabled)).length,0);
});

const summaryFields={"maximumHeartRate": "maxHeartRateInBeatsPerMinute", "activeCalories": "activeKilocalories", "elevationGainMeters": "totalElevationGainInMeters", "elevationLossMeters": "totalElevationLossInMeters", "runCadenceSPM": "averageRunCadenceInStepsPerMinute", "maxRunCadenceSPM": "maxRunCadenceInStepsPerMinute", "cyclingCadenceRPM": "averageBikeCadenceInRoundsPerMinute", "maxCyclingCadenceRPM": "maxBikeCadenceInRoundsPerMinute", "swimCadenceSPM": "averageSwimCadenceInStrokesPerMinute", "activeLengths": "numberOfActiveLengths", "stepCount": "steps", "avgSpeedMPS": "averageSpeedInMetersPerSecond", "maxSpeedMPS": "maxSpeedInMetersPerSecond", "avgPaceMinKm": "averagePaceInMinutesPerKilometer", "maxPaceMinKm": "maxPaceInMinutesPerKilometer"};
test("Build 33 summary ingestion, partial correction, duplicate and strength isolation", async t=>{
  const f=await authorizedFixture(t), db=f.env.GARMIN_DB;
  f.sql.exec(readFileSync(new URL("../activity-metrics-migration.sql",import.meta.url),"utf8"));
  const now=Math.floor(Date.now()/1000);
  const put=(a,n)=>ingest(db,validate({activities:[a]},null,summaryFields),scopes,now+n,false,null,summaryFields);
  const row=()=>JSON.parse(f.sql.prepare("SELECT performance_json FROM garmin_activities WHERE external_id=?").get(activity.summaryId).performance_json);
  await put({...activity,averageRunCadenceInStepsPerMinute:162,maxHeartRateInBeatsPerMinute:178,totalElevationLossInMeters:0},-5);
  await put({...activity,summaryId:"strength_2",activityType:"STRENGTH_TRAINING",steps:42},-4);
  await put({...activity,averageRunCadenceInStepsPerMinute:165},-3);
  await put({...activity,averageRunCadenceInStepsPerMinute:123},-3);
  assert.deepEqual(row(),{runCadenceSPM:165,maximumHeartRate:178,elevationLossMeters:0});
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM garmin_activities").get().n,2);
  const env={...f.env,GARMIN_ACTIVITY_METRICS_REVIEWED:"true",GARMIN_ACTIVITY_METRICS_DISPLAY_REVIEWED:"true",GARMIN_ACTIVITY_METRICS_FIELDS:JSON.stringify(summaryFields)};
  const records=(await (await contextData({request:f.request,env})).json()).activities;
  assert.deepEqual(records.find(a=>a.external_id===activity.summaryId).performance,row());
});
test("Build 33 nested summaries and sport filters",()=>{
  const parse=summary=>validate({activities:[{userId:id,summary}]},null,summaryFields).data[0].item.performance;
  const sample={...activity,averageBikeCadenceInRoundsPerMinute:84,maxBikeCadenceInRoundsPerMinute:103,
    averageSwimCadenceInStrokesPerMinute:30,numberOfActiveLengths:20,steps:1.5,activeKilocalories:0,maxSpeedInMetersPerSecond:Infinity};
  assert.deepEqual(parse({...sample,activityType:"CYCLING"}),{cyclingCadenceRPM:84,maxCyclingCadenceRPM:103,activeCalories:0});
  assert.deepEqual(parse({...sample,activityType:"LAP_SWIMMING"}),{swimCadenceSPM:30,activeLengths:20,activeCalories:0});
  assert.throws(()=>parse({...sample,userId:"wrong_user"}));
});

test("reviewed 90/365-day wellness history is isolated from activity retention, and reversible",async t=>{
  const f=await authorizedFixture(t);
  const now=Math.floor(Date.now()/1000);
  const day=n=>new Date((now-n*86400)*1000).toISOString().slice(0,10);
  const env={...f.env,GARMIN_EXTENDED_HISTORY_REVIEWED:"true",
    GARMIN_LONG_WELLNESS_HISTORY_REVIEWED:"true",GARMIN_WELLNESS_RETENTION_DAYS:"365"};
  const insert=f.sql.prepare("INSERT INTO garmin_health (garmin_user_id,event_kind,observed_date,sleep_seconds,received_at) VALUES (?,'sleeps',?,?,?)");
  for(let i=0;i<366;i++)insert.run(id,day(i),25200,now-i*86400);
  await ingest(f.env.GARMIN_DB,validate({activities:[
    {...activity,summaryId:"old_activity",startTimeInSeconds:now-75*86400}
  ]}),scopes);
  const read=async env=>(await (await contextData({request:f.request,env})).json());
  const annual=await read(env);
  assert.equal(annual.wellnessHistoryWindowDays,365);
  assert.equal(annual.health.length,365);
  assert.equal(annual.activities.length,0);
  const ninety=await read({...env,GARMIN_WELLNESS_RETENTION_DAYS:"90"});
  assert.equal(ninety.health.length,90);
  assert.equal(ninety.wellnessHistoryWindowDays,90);
  const off={...env,GARMIN_LONG_WELLNESS_HISTORY_REVIEWED:"false"};
  assert.equal((await read(off)).health.length,31);
  const {pruneExpiredGarminRecords}=await import("../worker/transport.mjs");
  await pruneExpiredGarminRecords(env,now);
  assert.equal(f.count("garmin_health"),365);
  assert.equal(f.count("garmin_activities"),0);
  await pruneExpiredGarminRecords(off,now);
  assert.equal(f.count("garmin_health"),31);
  f.sql.prepare("UPDATE garmin_connections SET permissions_json=?").run('["FIXTURE_ACTIVITY"]');
  assert.equal((await read(env)).health.length,0);
});
