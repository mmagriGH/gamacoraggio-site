import test from "node:test";
import assert from "node:assert/strict";
import {webcrypto} from "node:crypto";
import transport,{parseNetworks,matchesNetworks,transportState,pruneExpiredGarminRecords,retainedGarminEvents} from "../worker/transport.mjs";
import {normalizedPermissions} from "../../functions/_lib/garmin-handlers.js";
import {unseal,seal} from "../../functions/_lib/garmin-core.js";
if(!globalThis.crypto) Object.defineProperty(globalThis,"crypto",{value:webcrypto});

const source="192.0.2.10", client="fixture_client", key=Buffer.alloc(32,42).toString("base64url");
const env={
  GARMIN_PUSH_ENABLED:"true",GARMIN_AUTH_MODE:"source_network",
  GARMIN_SECURITY_REVIEWED:"true",GARMIN_PAYLOAD_REVIEWED:"true",
  GARMIN_INGRESS_REVIEWED:"true",GARMIN_COMPLIANCE_REVIEWED:"true",
  GARMIN_PROCESSOR_REVIEWED:"true",
  GARMIN_SOURCE_NETWORKS:"192.0.2.0/24,198.51.100.8/32",
  GARMIN_SOURCE_CLIENT_HEADER:"fixture-client-id",GARMIN_SOURCE_CLIENT_ID:client,
  GARMIN_ACTIVITY_PERMISSION:"FIXTURE_ACTIVITY",GARMIN_HEALTH_PERMISSION:"FIXTURE_HEALTH",
  GARMIN_QUEUE_KEY_B64:key,
  GARMIN_DB:{prepare(){throw Error("Unexpected synchronous database access");}},
  GARMIN_DELIVERY_QUEUE:{send:async()=>{}}
};
const body={activities:[{userId:"fixture_user",summaryId:"fixture_record"}]};
function request({headers={},cf={},payload=body,query=""}={}) {
  const r=new Request("https://fixture.invalid/endurostrength/api/garmin/push"+query,{
    method:"POST",headers:{"Content-Type":"application/json","CF-Connecting-IP":source,"fixture-client-id":client,...headers},
    body:typeof payload==="string"?payload:JSON.stringify(payload)
  });
  if(cf!==null) Object.defineProperty(r,"cf",{value:cf});
  return r;
}
test("network matching uses strict CIDR boundaries and rejects broad/malformed configuration",()=>{
  const n=parseNetworks(env.GARMIN_SOURCE_NETWORKS);
  for(const addr of ["192.0.2.0","192.0.2.255","198.51.100.8"]) assert.equal(matchesNetworks(addr,n),true);
  for(const addr of ["192.0.3.0","198.51.100.9","192.0.2.10, 1.2.3.4","::ffff:192.0.2.10","192.00.2.10"]) assert.equal(matchesNetworks(addr,n),false);
  for(const entry of ["0.0.0.0/0","192.0.2.10/24","192.0.2.0/33","256.1.2.3/32","192.0.2.0/24,","", "192.0.2.0"]) assert.equal(parseNetworks(entry),null);
});
test("all independent gates and queue are required",()=>{
  assert.equal(transportState(env),"ready");
  for(const gate of ["GARMIN_SECURITY_REVIEWED","GARMIN_PAYLOAD_REVIEWED","GARMIN_INGRESS_REVIEWED","GARMIN_COMPLIANCE_REVIEWED","GARMIN_PROCESSOR_REVIEWED"]) {
    assert.equal(transportState({...env,[gate]:"false"}),"not_configured");
  }
  assert.equal(transportState({...env,GARMIN_DELIVERY_QUEUE:undefined}),"not_configured");
  assert.equal(transportState({...env,GARMIN_PUSH_ENABLED:"false"}),"disabled");
});
test("rejects untrusted source, spoofed forwarding metadata and incorrect client identity",async()=>{
  for(const options of [
    {headers:{"CF-Connecting-IP":"203.0.113.4","X-Forwarded-For":source,"X-Real-IP":source}},
    {headers:{"fixture-client-id":"wrong_client"}},
    {headers:{"CF-Worker":"example.invalid"}},
    {cf:{worker:{upstream_zone:"fixture.invalid"}}},
    {cf:null},{query:"?key=fixture"}
  ]) assert.equal((await transport.fetch(request(options),env)).status,401);
});
test("acknowledges only after encrypted queue receipt, with no synchronous DB write",async()=>{
  let sent, finish, started;
  const entered=new Promise(resolve=>started=resolve);
  const pending=new Promise(resolve=>finish=resolve);
  const e={...env,GARMIN_DELIVERY_QUEUE:{async send(value){sent=value;started();await pending;}}};
  let completed=false;
  const response=transport.fetch(request(),e).then(r=>{completed=true;return r;});
  await entered;
  assert.equal(completed,false);
  assert.equal(sent.version,2);
  assert.equal(JSON.stringify(sent).includes("fixture_user"),false);
  const envelope=JSON.parse(await unseal({GARMIN_ENCRYPTION_KEY_B64:key},sent.sealed));
  assert.deepEqual(envelope.payload,body);
  assert.ok(Number.isSafeInteger(envelope.receivedAt));
  assert.ok(Math.abs(envelope.receivedAt-Math.floor(Date.now()/1000))<=2);
  finish();
  assert.equal((await response).status,200);
});
test("queue failure does not acknowledge, disabled gate does not enqueue",async()=>{
  let count=0;
  const e={...env,GARMIN_DELIVERY_QUEUE:{async send(){count++;throw Error("fixture failure");}}};
  assert.equal((await transport.fetch(request(),e)).status,503);
  assert.equal(count,1);
  assert.equal((await transport.fetch(request(),{...e,GARMIN_PUSH_ENABLED:"false"})).status,503);
  assert.equal(count,1);
});
test("rejects oversize and malformed transport input",async()=>{
  assert.equal((await transport.fetch(request({payload:"x".repeat(81921)}),env)).status,413);
  assert.equal((await transport.fetch(request({payload:"not-json"}),env)).status,400);
  assert.equal((await transport.fetch(request({payload:{bad:1}}),env)).status,400);
});
test("consumer retries rather than acknowledging while disabled or on invalid ciphertext",async()=>{
  let ack=0,retry=0;
  const message={body:{version:1,sealed:"bad"},ack(){ack++;},retry(){retry++;}};
  await transport.queue({messages:[message]},{...env,GARMIN_PUSH_ENABLED:"false"});
  await transport.queue({messages:[message]},env);
  assert.equal(ack,0);assert.equal(retry,2);
});
test("permission normalization handles legacy response envelopes and refuses invalid grants",()=>{
  assert.deepEqual(normalizedPermissions({permissions:["FIXTURE_HEALTH","FIXTURE_ACTIVITY","FIXTURE_HEALTH"]}),["FIXTURE_ACTIVITY","FIXTURE_HEALTH"]);
  assert.deepEqual(normalizedPermissions(["FIXTURE_ACTIVITY",true]),[]);
  assert.deepEqual(normalizedPermissions({permissions:"FIXTURE_ACTIVITY"}),[]);
  assert.deepEqual(normalizedPermissions(null),[]);
});

test("consumer refuses legacy, expired and future-dated envelopes without database writes",async()=>{
  const now=Math.floor(Date.now()/1000);
  let ack=0,retry=0;
  const make=(version,sealed)=>({body:{version,sealed},ack(){ack++;},retry(){retry++;}});
  const cryptoEnv={GARMIN_ENCRYPTION_KEY_B64:key};
  const messages=[
    make(1,await seal(cryptoEnv,JSON.stringify(body))),
    make(2,await seal(cryptoEnv,JSON.stringify({receivedAt:now-86401,payload:body}))),
    make(2,await seal(cryptoEnv,JSON.stringify({receivedAt:now+120,payload:body})))
  ];
  await transport.queue({messages},env);
  assert.equal(ack,0);assert.equal(retry,3);
});

test("slow upload cannot move receipt across a connection boundary",async()=>{
  const originalNow=Date.now;
  const initial=1796850000000;
  let clock=initial, controller, sent;
  Date.now=()=>clock;
  try {
    const stream=new ReadableStream({start(c){controller=c;}});
    const req=new Request("https://fixture.invalid/endurostrength/api/garmin/push",{
      method:"POST",duplex:"half",
      headers:{"Content-Type":"application/json","CF-Connecting-IP":source,"fixture-client-id":client},
      body:stream
    });
    Object.defineProperty(req,"cf",{value:{}});
    const response=transport.fetch(req,{...env,GARMIN_DELIVERY_QUEUE:{async send(value){sent=value;}}});
    clock+=10000;
    controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
    controller.close();
    assert.equal((await response).status,200);
    const envelope=JSON.parse(await unseal({GARMIN_ENCRYPTION_KEY_B64:key},sent.sealed));
    assert.equal(envelope.receivedAt,initial/1000);
    assert.deepEqual(envelope.payload,body);
  } finally {Date.now=originalNow;}
});

test("network-only mode is explicit, independently gated and never a header-mode fallback",async()=>{
  let sent=0;
  const candidate={...env,GARMIN_AUTH_MODE:"source_network_only",
    GARMIN_SOURCE_CLIENT_HEADER:undefined,GARMIN_SOURCE_CLIENT_ID:undefined,
    GARMIN_DELIVERY_QUEUE:{async send(){sent++;}}};
  assert.equal(transportState(candidate),"not_configured");
  assert.equal((await transport.fetch(request(),candidate)).status,401);
  const reviewed={...candidate,GARMIN_NETWORK_ONLY_REVIEWED:"true"};
  assert.equal(transportState(reviewed),"not_configured");
  const pilot={...reviewed,...await pilotEnv("activities")};
  assert.equal(transportState(pilot),"ready");
  const req=request({payload:pilotActivity});
  req.headers.delete("fixture-client-id");
  assert.equal((await transport.fetch(req,pilot)).status,200);
  assert.equal(sent,1);
  assert.equal((await transport.fetch(request({headers:{"CF-Connecting-IP":"203.0.113.4"}}),reviewed)).status,401);
  assert.equal((await transport.fetch(request({headers:{"CF-Worker":"fixture.invalid"}}),reviewed)).status,401);
  assert.equal((await transport.fetch(request({cf:null}),reviewed)).status,401);
  assert.equal((await transport.fetch(request(),{...reviewed,GARMIN_AUTH_MODE:"source_network"})).status,401);
  assert.equal(sent,1);
});

const pilotActivity={activities:[{userId:"fixture_user",summaryId:"fixture_record",
  startTimeInSeconds:1796850000,durationInSeconds:60,activityType:"RUNNING"}]};
async function pilotEnv(stage) {
  const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode("fixture_user")));
  return {GARMIN_DEPLOYMENT_ENVIRONMENT:"preview",GARMIN_PILOT_STAGE:stage,
    GARMIN_PILOT_ACCOUNT_SHA256:Array.from(digest,b=>b.toString(16).padStart(2,"0")).join(""),
    GARMIN_PILOT_EXPIRES_AT:String(Math.floor(Date.now()/1000)+3600)};
}
test("network-only pilot limits account and categories before retaining any payload",async()=>{
  let sent=0;
  const e={...env,GARMIN_AUTH_MODE:"source_network_only",GARMIN_NETWORK_ONLY_REVIEWED:"true",
    ...await pilotEnv("controls"),GARMIN_DELIVERY_QUEUE:{async send(){sent++;}}};
  assert.equal(transportState(e),"ready");
  assert.equal((await transport.fetch(request({payload:pilotActivity}),e)).status,422);
  const control={userPermissionsChange:[{userId:"fixture_user",permissions:[]}]};
  assert.equal((await transport.fetch(request({payload:control}),e)).status,200);
  const activity={...e,GARMIN_PILOT_STAGE:"activities"};
  assert.equal((await transport.fetch(request({payload:pilotActivity}),activity)).status,200);
  const foreign={activities:[{...pilotActivity.activities[0],userId:"other_fixture"}]};
  assert.equal((await transport.fetch(request({payload:foreign}),activity)).status,403);
  const mixed={...pilotActivity,...foreign,activities:[...pilotActivity.activities,...foreign.activities]};
  assert.equal((await transport.fetch(request({payload:mixed}),activity)).status,403);
  assert.equal((await transport.fetch(request({payload:{sleeps:[{userId:"fixture_user",calendarDate:"2026-12-09",durationInSeconds:25000}]}}),activity)).status,422);
  assert.equal(sent,2);
  for(const change of [{GARMIN_DEPLOYMENT_ENVIRONMENT:"production"},{GARMIN_PILOT_EXPIRES_AT:"1"},
    {GARMIN_PILOT_ACCOUNT_SHA256:"bad"},{GARMIN_PILOT_STAGE:"all"},{GARMIN_PILOT_EXPIRES_AT:String(Math.floor(Date.now()/1000)+86401)}]) {
    assert.equal(transportState({...activity,...change}),"not_configured");
    assert.equal((await transport.fetch(request({payload:pilotActivity}),{...activity,...change})).status,503);
  }
});
test("queued pilot delivery is rechecked against current scope before database access",async()=>{
  const e={...env,GARMIN_AUTH_MODE:"source_network_only",GARMIN_NETWORK_ONLY_REVIEWED:"true",...await pilotEnv("controls")};
  const sealed=await seal({GARMIN_ENCRYPTION_KEY_B64:key},JSON.stringify({receivedAt:Math.floor(Date.now()/1000),payload:pilotActivity}));
  let ack=0,retry=0,dbAccess=0;
  const db={prepare(){dbAccess++;throw Error("unexpected DB access");}};
  await transport.queue({messages:[{body:{version:2,sealed},ack(){ack++;},retry(){retry++;}}]},{...e,GARMIN_DB:db});
  assert.equal(dbAccess,0);assert.equal(ack,0);assert.equal(retry,1);
});


test("large daily pilot requests queue only validated necessary measurements",async()=>{
  let sent;
  const e={...env,GARMIN_AUTH_MODE:"source_network_only",GARMIN_NETWORK_ONLY_REVIEWED:"true",
    ...await pilotEnv("wellness"),GARMIN_DELIVERY_QUEUE:{async send(value){sent=value;}}};
  const daily={userId:"fixture_user",calendarDate:"2026-12-09",restingHeartRateInBeatsPerMinute:52,
    averageHeartRateInBeatsPerMinute:75,minHeartRateInBeatsPerMinute:45,
    unusedFixture:"x".repeat(180*1024)};
  assert.equal((await transport.fetch(request({payload:{dailies:[daily]}}),e)).status,200);
  assert.equal(sent.version,2);
  assert.ok(JSON.stringify(sent).length<1024);
  const envelope=JSON.parse(await unseal({GARMIN_ENCRYPTION_KEY_B64:key},sent.sealed));
  assert.deepEqual(envelope.payload,{dailies:[{userId:"fixture_user",calendarDate:"2026-12-09",restingHeartRateInBeatsPerMinute:52}]});
  assert.ok(Number.isSafeInteger(envelope.receivedAt));
});

test("large daily pilot cannot bypass account, stage, event count or input limits",async()=>{
  let sent=0;
  const e={...env,GARMIN_AUTH_MODE:"source_network_only",GARMIN_NETWORK_ONLY_REVIEWED:"true",
    ...await pilotEnv("wellness"),GARMIN_DELIVERY_QUEUE:{async send(){sent++;}}};
  const daily={userId:"fixture_user",calendarDate:"2026-12-09",restingHeartRateInBeatsPerMinute:52,
    unusedFixture:"x".repeat(180*1024)};
  assert.equal((await transport.fetch(request({payload:{dailies:[daily,{...daily,userId:"other_fixture"}]}}),e)).status,403);
  assert.equal((await transport.fetch(request({payload:{dailies:[daily,{...daily,calendarDate:"invalid"}]}}),e)).status,422);
  assert.equal((await transport.fetch(request({payload:{dailies:[daily],activities:pilotActivity.activities}}),e)).status,413);
  assert.equal((await transport.fetch(request({payload:{dailies:[daily]}}),{...e,GARMIN_PILOT_STAGE:"activities"})).status,413);
  assert.equal((await transport.fetch(request({payload:{dailies:[{...daily,unusedFixture:"x".repeat(2*1024*1024)}]}}),e)).status,413);
  const small={userId:"fixture_user",calendarDate:"2026-12-09",restingHeartRateInBeatsPerMinute:52};
  assert.equal((await transport.fetch(request({payload:{dailies:Array.from({length:101},()=>small)}}),e)).status,413);
  assert.equal(sent,0);
});

test("scheduled retention is opt-in, validates its duration and deletes real rows by cutoff",async()=>{
  let writes=0;
  const db={prepare(sql){return {bind(...args){return {sql,args};}};},
    async batch(statements){writes++; assert.equal(statements.length,3);
      assert.match(statements[0].sql,/DELETE FROM garmin_oauth_flows/);
      assert.match(statements[1].sql,/DELETE FROM garmin_activities/);
      assert.match(statements[2].sql,/DELETE FROM garmin_health/);
      assert.deepEqual(statements[0].args,[1700000000]);
      assert.deepEqual(statements[1].args,[1700000000-7*86400,1700000000-7*86400]);
      assert.deepEqual(statements[2].args,[new Date((1700000000-7*86400)*1000).toISOString().slice(0,10),1700000000-7*86400]);
      return statements.map(()=>({success:true}));}};
  assert.deepEqual(await pruneExpiredGarminRecords({GARMIN_DB:db},1700000000),{enabled:false});
  assert.equal(writes,0);
  for(const days of ["0","31","NaN","7.5",""])
    await assert.rejects(pruneExpiredGarminRecords({GARMIN_DB:db,GARMIN_RETENTION_REVIEWED:"true",GARMIN_RETENTION_DAYS:days},1700000000),e=>e.status===503);
  assert.equal(writes,0);
  assert.deepEqual(await pruneExpiredGarminRecords({GARMIN_DB:db,GARMIN_RETENTION_REVIEWED:"true",GARMIN_RETENTION_DAYS:"7"},1700000000),{enabled:true});
  assert.equal(writes,1);
});

test("retention replay filter preserves consent controls and refuses old summaries",()=>{
  const now=1700000000,cutoff=now-7*86400,day=new Date(cutoff*1000).toISOString().slice(0,10);
  const older=new Date((cutoff-86400)*1000).toISOString().slice(0,10);
  const control={kind:"deregistrations",id:"fixture_user"};
  const oldActivity={kind:"activities",item:{stamp:cutoff-1}};
  const currentActivity={kind:"activities",item:{stamp:cutoff}};
  const oldHealth={kind:"normalizedHRV",item:{day:older}};
  const currentHealth={kind:"sleeps",item:{day}};
  const events={controls:[control],data:[oldActivity,currentActivity,oldHealth,currentHealth]};
  const reviewed={GARMIN_RETENTION_REVIEWED:"true",GARMIN_RETENTION_DAYS:"7"};
  assert.deepEqual(retainedGarminEvents(events,reviewed,now,now),{controls:[control],data:[currentActivity,currentHealth]});
  assert.deepEqual(retainedGarminEvents(events,reviewed,cutoff-1,now),{controls:[control],data:[]});
  assert.deepEqual(retainedGarminEvents(events,{},now,now),events);
});
test("production ingress requires independent storage and queue retention review",()=>{
  const reviewed={...env,GARMIN_DEPLOYMENT_ENVIRONMENT:"production",GARMIN_PRODUCTION_ACCESS_MODE:"starter",GARMIN_STARTER_LAUNCH_REVIEWED:"true",GARMIN_STARTER_USER_LIMIT:"10",GARMIN_PRODUCTION_INGRESS_REVIEWED:"true",
    GARMIN_RETENTION_REVIEWED:"true",GARMIN_RETENTION_DAYS:"30",GARMIN_QUEUE_RETENTION_REVIEWED:"true",GARMIN_RECOVERY_REVIEWED:"true"};
  assert.equal(transportState(reviewed),"ready");
  for(const gate of ["GARMIN_PRODUCTION_INGRESS_REVIEWED","GARMIN_RETENTION_REVIEWED","GARMIN_QUEUE_RETENTION_REVIEWED","GARMIN_RECOVERY_REVIEWED"])
    assert.equal(transportState({...reviewed,[gate]:"false"}),"not_configured");
  assert.equal(transportState({...reviewed,GARMIN_RETENTION_DAYS:"31"}),"not_configured");
});


test("production daily projection requires explicit review and minimizes multi-account deliveries",async()=>{
  let sent;
  const reviewed={...env,GARMIN_DEPLOYMENT_ENVIRONMENT:"production",GARMIN_PRODUCTION_ACCESS_MODE:"starter",GARMIN_STARTER_LAUNCH_REVIEWED:"true",GARMIN_STARTER_USER_LIMIT:"10",GARMIN_PRODUCTION_INGRESS_REVIEWED:"true",
    GARMIN_RETENTION_REVIEWED:"true",GARMIN_RETENTION_DAYS:"30",GARMIN_QUEUE_RETENTION_REVIEWED:"true",GARMIN_RECOVERY_REVIEWED:"true",
    GARMIN_DELIVERY_QUEUE:{async send(value){sent=value;}}};
  const daily={userId:"fixture_user",calendarDate:"2026-12-09",restingHeartRateInBeatsPerMinute:52,
    unusedFixture:"x".repeat(180*1024)};
  const payload={dailies:[daily,{...daily,userId:"another_fixture"}]};
  assert.equal((await transport.fetch(request({payload}),reviewed)).status,413);
  assert.equal(sent,undefined);
  const e={...reviewed,GARMIN_PRODUCTION_DAILY_PAYLOAD_REVIEWED:"true"};
  assert.equal((await transport.fetch(request({payload}),e)).status,200);
  const envelope=JSON.parse(await unseal({GARMIN_ENCRYPTION_KEY_B64:key},sent.sealed));
  assert.deepEqual(envelope.payload,{dailies:[
    {userId:"fixture_user",calendarDate:"2026-12-09",restingHeartRateInBeatsPerMinute:52},
    {userId:"another_fixture",calendarDate:"2026-12-09",restingHeartRateInBeatsPerMinute:52}
  ]});
  assert.ok(JSON.stringify(sent).length<2048);
  sent=undefined;
  assert.equal((await transport.fetch(request({payload:{dailies:[daily,{...daily,calendarDate:"invalid"}]}}),e)).status,422);
  assert.equal((await transport.fetch(request({payload:{...payload,activities:body.activities}}),e)).status,413);
  assert.equal(sent,undefined);
});


test("production verification uses two approved identities and never falls back to network-only pilot",async()=>{
  const digest=async id=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(id))),b=>b.toString(16).padStart(2,"0")).join("");
  const a=await digest("fixture_user"), b=await digest("second_fixture");
  let sent=0;
  const e={...env,GARMIN_DEPLOYMENT_ENVIRONMENT:"production",GARMIN_PRODUCTION_ACCESS_MODE:"verification",
    GARMIN_VERIFICATION_ACCOUNT_SHA256S:a+","+b,GARMIN_PRODUCTION_INGRESS_REVIEWED:"true",
    GARMIN_RETENTION_REVIEWED:"true",GARMIN_RETENTION_DAYS:"30",GARMIN_QUEUE_RETENTION_REVIEWED:"true",GARMIN_RECOVERY_REVIEWED:"true",
    GARMIN_DELIVERY_QUEUE:{async send(){sent++;}}};
  assert.equal(transportState(e),"ready");
  const two={activities:[pilotActivity.activities[0],{...pilotActivity.activities[0],userId:"second_fixture"}]};
  assert.equal((await transport.fetch(request({payload:two}),e)).status,200);
  const foreign={activities:[...two.activities,{...pilotActivity.activities[0],userId:"foreign_fixture"}]};
  assert.equal((await transport.fetch(request({payload:foreign}),e)).status,403);
  assert.equal(sent,1);
  assert.equal(transportState({...e,GARMIN_AUTH_MODE:"source_network_only",GARMIN_NETWORK_ONLY_REVIEWED:"true"}),"not_configured");
  assert.equal(transportState({...e,GARMIN_VERIFICATION_ACCOUNT_SHA256S:a}),"ready");
  const sealed=await seal({GARMIN_ENCRYPTION_KEY_B64:key},JSON.stringify({receivedAt:Math.floor(Date.now()/1000),payload:foreign}));
  let retry=0,ack=0,dbAccess=0;
  await transport.queue({messages:[{body:{version:2,sealed},retry(){retry++;},ack(){ack++;}}]},
    {...e,GARMIN_DB:{prepare(){dbAccess++;throw Error("unexpected access");}}});
  assert.deepEqual([retry,ack,dbAccess],[1,0,0]);
});

test("single-account verification rejects foreign and mixed deliveries before queueing or storage",async()=>{
  const a=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode("fixture_user"))),b=>b.toString(16).padStart(2,"0")).join("");
  let sent=0;
  const e={...env,GARMIN_DEPLOYMENT_ENVIRONMENT:"production",GARMIN_PRODUCTION_ACCESS_MODE:"verification",
    GARMIN_VERIFICATION_ACCOUNT_SHA256S:a,GARMIN_PRODUCTION_INGRESS_REVIEWED:"true",
    GARMIN_RETENTION_REVIEWED:"true",GARMIN_RETENTION_DAYS:"30",GARMIN_QUEUE_RETENTION_REVIEWED:"true",GARMIN_RECOVERY_REVIEWED:"true",
    GARMIN_DELIVERY_QUEUE:{async send(){sent++;}}};
  assert.equal(transportState(e),"ready");
  assert.equal((await transport.fetch(request({payload:pilotActivity}),e)).status,200);
  const foreign={activities:[{...pilotActivity.activities[0],userId:"second_fixture"}]};
  const mixed={activities:[...pilotActivity.activities,...foreign.activities]};
  for(const payload of [foreign,mixed]) assert.equal((await transport.fetch(request({payload}),e)).status,403);
  assert.equal(sent,1);
  assert.equal(transportState({...e,GARMIN_AUTH_MODE:"source_network_only",GARMIN_NETWORK_ONLY_REVIEWED:"true"}),"not_configured");
  const sealed=await seal({GARMIN_ENCRYPTION_KEY_B64:key},JSON.stringify({receivedAt:Math.floor(Date.now()/1000),payload:mixed}));
  let retry=0,ack=0,dbAccess=0;
  await transport.queue({messages:[{body:{version:2,sealed},retry(){retry++;},ack(){ack++;}}]},
    {...e,GARMIN_DB:{prepare(){dbAccess++;throw Error("unexpected access");}}});
  assert.deepEqual([retry,ack,dbAccess],[1,0,0]);
});

test("ingress and queue diagnostics use fixed labels without raw identifiers or errors",async()=>{
  const original=console.info, logs=[];
  console.info=(message)=>logs.push(JSON.parse(message));
  try {
    assert.equal((await transport.fetch(request(),env)).status,200);
    assert.deepEqual(logs.at(-1),{event:"garmin_ingestion",stage:"ingress",outcome:"queued",received:{activities:1}});
    assert.equal((await transport.fetch(request({payload:{bad:1}}),env)).status,400);
    assert.equal(logs.at(-1).outcome,"rejected");
    assert.equal(logs.at(-1).httpStatus,400);
    assert.equal(logs.at(-1).at,"parse_envelope");
    let retry=0;
    await transport.queue({messages:[{body:{version:1,sealed:"private_fixture"},retry(){retry++;}}]},env);
    assert.equal(retry,1);
    assert.deepEqual(logs.at(-1),{event:"garmin_ingestion",stage:"queue",outcome:"retry",at:"decode"});
    const output=JSON.stringify(logs);
    for(const value of ["fixture_user","fixture_record","private_fixture","fixture_client"]) assert.equal(output.includes(value),false);
  } finally {console.info=original;}
});


test("daily projection keeps highest cumulative revision first without queueing ranking inputs",async()=>{
  let sent;
  const e={...env,GARMIN_AUTH_MODE:"source_network_only",GARMIN_NETWORK_ONLY_REVIEWED:"true",
    ...await pilotEnv("wellness"),GARMIN_DELIVERY_QUEUE:{async send(value){sent=value;}}};
  const early={userId:"fixture_user",calendarDate:"2026-12-09",restingHeartRateInBeatsPerMinute:60,durationInSeconds:600};
  const late={...early,restingHeartRateInBeatsPerMinute:52,durationInSeconds:86400};
  assert.equal((await transport.fetch(request({payload:{dailies:[early,late]}}),e)).status,200);
  const envelope=JSON.parse(await unseal({GARMIN_ENCRYPTION_KEY_B64:key},sent.sealed));
  assert.deepEqual(envelope.payload,{dailies:[
    {userId:"fixture_user",calendarDate:"2026-12-09",restingHeartRateInBeatsPerMinute:52},
    {userId:"fixture_user",calendarDate:"2026-12-09",restingHeartRateInBeatsPerMinute:60}
  ]});
});
