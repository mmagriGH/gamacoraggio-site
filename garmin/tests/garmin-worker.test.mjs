import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {webcrypto} from "node:crypto";
import {validAccessToken,seal,unseal} from "../../functions/_lib/garmin-core.js";
import worker,{readiness,hasPermission,ingest,validate} from "../worker/index.mjs";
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
          all:async()=>({results:sql.prepare(query).all(...args)})
        };
      }};
    },
    async batch(statements) {
      sql.exec("BEGIN");
      try {const result=statements.map(s=>s.execute());sql.exec("COMMIT");return result;}
      catch(e){sql.exec("ROLLBACK");throw e;}
    }
  };
  return {sql,env:{...envBase,GARMIN_DB:db},count:table=>Number(sql.prepare("SELECT COUNT(*) AS n FROM "+table).get().n)};
}
function send(env,body,{authorization="Bearer "+token,query="",method="POST",type="application/json"}={}) {
  return worker.fetch(new Request("https://fixture.invalid/endurostrength/api/garmin/push"+query,{
    method,headers:{"Authorization":authorization,"Content-Type":type},
    ...(method==="POST"?{body:typeof body==="string"?body:JSON.stringify(body)}:{})
  }),env);
}
test("disabled and unreviewed worker never writes",async t=>{
  const f=fixture(t);
  for(const override of [{GARMIN_PUSH_ENABLED:"false"},{GARMIN_SECURITY_REVIEWED:"false"},
      {GARMIN_PAYLOAD_REVIEWED:"false"},{GARMIN_AUTH_MODE:"unconfirmed"},{GARMIN_ACTIVITY_PERMISSION:""}]) {
    assert.notEqual(readiness({...f.env,...override}),"ready");
    assert.equal((await send({...f.env,...override},{activities:[activity]})).status,503);
  }
  assert.equal(f.count("garmin_activities"),0);
});
test("rejects query credentials and wrong header",async t=>{
  const f=fixture(t);
  assert.equal((await send(f.env,{}, {query:"?key=LOGGING_TEST_NOT_A_SECRET"})).status,401);
  assert.equal((await send(f.env,{}, {authorization:"Bearer "+"b".repeat(64)})).status,401);
  assert.equal((await send(f.env,{}, {authorization:""})).status,401);
  assert.equal(f.count("garmin_activities"),0);
});
test("healthcheck is non-sensitive and reports actual gate",async t=>{
  const f=fixture(t);
  const response=await worker.fetch(new Request("https://fixture.invalid/healthcheck"),{...f.env,GARMIN_PUSH_ENABLED:"false"});
  assert.deepEqual(await response.json(),{service:"garmin-ingestion",state:"disabled"});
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
  assert.equal((await send(f.env,"bad json")).status,400);
  assert.equal((await send(f.env," ".repeat(262145))).status,413);
  assert.equal((await send(f.env,{activities:Array(101).fill(activity)})).status,413);
  assert.equal((await send(f.env,{}, {type:"text/plain"})).status,415);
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
