import test from "node:test";
import assert from "node:assert/strict";
import {webcrypto} from "node:crypto";
import {
  PublicError, randomSecret, sha256, pkceChallenge, seal, unseal,
  requireReady, deviceHash, authenticateWebhook, safePositiveNumber, callbackURL,
  garminAuthorized, GARMIN_USER_ID, GARMIN_PERMISSIONS, html, GARMIN_APP_RETURN, requireOAuthPilot, requireOAuthPilotAccount, requireReviewedOAuthAccess, productionAccessSettings, requireProductionAccount
} from "../../functions/_lib/garmin-core.js";
import {trainingGuidance,normalizedActivity,deliverySummary,push,ingestionState,reviewedGarminUses,internalVerificationCoaching} from "../../functions/_lib/garmin-handlers.js";

if (!globalThis.crypto) Object.defineProperty(globalThis, "crypto", {value:webcrypto});
const env = {
  GARMIN_ENCRYPTION_KEY_B64: Buffer.alloc(32,4).toString("base64"),
  GARMIN_CLIENT_ID: "fake-id",
  GARMIN_CLIENT_SECRET: "fake-secret",
  GARMIN_DB: {},
  GARMIN_INTEGRATION_ENABLED: "true",
  GARMIN_WEBHOOK_TOKEN: "1".repeat(64)
};
const requestWith = key => new Request("https://gamacoraggio.com/test", {headers:{Authorization:"Bearer "+key}});

test("disabled integration fails closed", () => {
  assert.throws(() => requireReady({...env,GARMIN_INTEGRATION_ENABLED:"false"}), e => e instanceof PublicError && e.status===503);
});
test("PKCE challenge is S256 and unique per verifier", async () => {
  const a=randomSecret(64),b=randomSecret(64);
  assert.notEqual(a,b);
  assert.match(await pkceChallenge(a),/^[a-zA-Z0-9_-]{43}$/);
  assert.notEqual(await pkceChallenge(a),await pkceChallenge(b));
});
test("AES-GCM protects data and rejects tampered ciphertext", async () => {
  const first=await seal(env,"fake access token");
  const second=await seal(env,"fake access token");
  assert.notEqual(first,second);
  assert.equal(await unseal(env,first),"fake access token");
  await assert.rejects(unseal(env,first.slice(0,-4)+"AAAA"));
});
test("device keys are never returned as database identity", async () => {
  const token=randomSecret();
  const id=await deviceHash(requestWith(token));
  assert.match(id,/^[a-f0-9]{64}$/);
  assert.notEqual(id,token);
  await assert.rejects(deviceHash(new Request("https://gamacoraggio.com/test")), e=>e.status===401);
});
test("push endpoint rejects wrong webhook token", async () => {
  const right=new Request("https://gamacoraggio.com/test?key="+env.GARMIN_WEBHOOK_TOKEN);
  const wrong=new Request("https://gamacoraggio.com/test?key="+"2".repeat(64));
  await authenticateWebhook(right,env);
  await assert.rejects(authenticateWebhook(wrong,env),e=>e.status===401);
});
test("normalizer does not accept arbitrary numeric values",()=>{
  assert.equal(safePositiveNumber(-2),null);
  assert.equal(safePositiveNumber(Number.POSITIVE_INFINITY),null);
  assert.equal(safePositiveNumber(200),200);
});
test("training volume does not claim physiological recovery",()=>{
  const now=Math.floor(Date.now()/1000);
  const guidance=trainingGuidance([
    {started_at:now-600,duration_seconds:4000},
    {started_at:now-7200,duration_seconds:4200}
  ],[]);
  assert.equal(guidance.volumeCategory,"high-volume");
  assert.equal(guidance.isMedicalRecoveryScore,false);
  assert.equal(guidance.activityCountLast48Hours,2);
});

test("uses the registered production callback by default", () => {
  assert.equal(callbackURL(env), "https://gamacoraggio.com/endurostrength/oauth/garmin/callback");
});
test("accepts a stable Pages preview branch callback", () => {
  const redirect = "https://feature-endurostrength-2-gar.gamacoraggio-site.pages.dev/endurostrength/oauth/garmin/callback";
  assert.equal(callbackURL({...env,GARMIN_REDIRECT_URI:redirect}),redirect);
});
test("rejects unsafe or malformed OAuth callback addresses", () => {
  const attempts = [
    "http://gamacoraggio.com/endurostrength/oauth/garmin/callback",
    "https://evil.example/endurostrength/oauth/garmin/callback",
    "https://gamacoraggio.com/endurostrength/oauth/garmin/callback?key=leak",
    "https://gamacoraggio-site.pages.dev/endurostrength/oauth/garmin/callback",
    "https://gamacoraggio.com/other/callback"
  ];
  for (const uri of attempts) {
    assert.throws(() => callbackURL({...env,GARMIN_REDIRECT_URI:uri}), e => e.status===503);
  }
});

// Diagnostics must distinguish upstream stages without exposing Garmin response bodies.
test("Garmin lookup failures expose only the stage and HTTP status", async () => {
  const before=globalThis.fetch;
  try {
    globalThis.fetch=async () => new Response(JSON.stringify({message:"sensitive Garmin private payload", access_token:"should-not-leak"}),{status:403});
    await assert.rejects(garminAuthorized(GARMIN_USER_ID,"sensitive-bearer-token"), err =>
      err instanceof PublicError && err.status===502 &&
      err.message==="Garmin identity lookup failed (HTTP 403)." &&
      !err.message.includes("sensitive") && !err.message.includes("private")
    );
    globalThis.fetch=async () => new Response("rate limit body", {status:429});
    await assert.rejects(garminAuthorized(GARMIN_PERMISSIONS,"secret-token"), err =>
      err instanceof PublicError && err.status===502 &&
      err.message==="Garmin permission lookup failed (HTTP 429)."
    );
  } finally {
    globalThis.fetch=before;
  }
});

test("Garmin identity network failures are sanitized", async () => {
  const before=globalThis.fetch;
  try {
    globalThis.fetch=async () => { throw new Error("Do not leak internal network details"); };
    await assert.rejects(garminAuthorized(GARMIN_USER_ID,"secret-token"), err =>
      err instanceof PublicError && err.message==="Garmin identity lookup could not reach Garmin (network error)."
    );
  } finally { globalThis.fetch=before; }
});

test("Garmin push accepts Activity API summaryId without activityId", () => {
  const now=Math.floor(Date.now()/1000);
  const event={
    userId:"4aacafe82427c251df9c9592d0c06768",
    summaryId:"EXAMPLE_12345",
    activityType:"RUNNING",
    startTimeInSeconds:now-3600,
    durationInSeconds:1800,
    distanceInMeters:5000
  };
  const result=normalizedActivity(event);
  assert.equal(result.eventId,"EXAMPLE_12345");
  assert.equal(result.sport,"RUNNING");
  assert.equal(result.duration,1800);
  assert.equal(result.distance,5000);
});
test("Garmin push retains activityId as fallback and rejects missing IDs", () => {
  const now=Math.floor(Date.now()/1000);
  assert.equal(normalizedActivity({activityId:12345,startTimeInSeconds:now,durationInSeconds:900}).eventId,"12345");
  assert.equal(normalizedActivity({startTimeInSeconds:now,durationInSeconds:900}),null);
});

test("delivery metadata distinguishes empty records from successful receipt",()=>{
  assert.deepEqual(deliverySummary({total:0,latest:null},{total:0,latest:null}),
    {activityRecordCount:0,healthRecordCount:0,lastActivityReceivedAt:null,lastHealthReceivedAt:null});
  assert.deepEqual(deliverySummary({total:2,latest:1800000000},{total:1,latest:1799999999}),
    {activityRecordCount:2,healthRecordCount:1,lastActivityReceivedAt:1800000000,lastHealthReceivedAt:1799999999});
});
test("Garmin duration normalization matches integer Swift wire fields and preserves missing values",()=>{
  const event={summaryId:"example",startTimeInSeconds:Math.floor(Date.now()/1000)-60};
  assert.equal(normalizedActivity({...event,durationInSeconds:123.6}).duration,124);
  assert.equal(normalizedActivity({...event,durationInSeconds:null,distanceInMeters:null}).duration,null);
  assert.equal(normalizedActivity({...event,durationInSeconds:null,distanceInMeters:null}).distance,null);
});

test("successful callback returns only a fixed app link and keeps a manual fallback", async () => {
  const response=html("Your account has been linked.",200,true);
  const body=await response.text();
  assert.equal(response.headers.get("cache-control"),"no-store");
  assert.equal(response.headers.get("referrer-policy"),"no-referrer");
  assert.ok(body.includes('href="'+GARMIN_APP_RETURN+'"'));
  assert.ok(body.includes('window.location.replace("'+GARMIN_APP_RETURN+'")'));
  assert.match(response.headers.get("content-security-policy"),/script-src 'nonce-/);
  assert.ok(!GARMIN_APP_RETURN.includes("?"));
});
test("failed callback escapes markup and does not attempt automatic return", async () => {
  const response=html("<script>unsafe</script>",400);
  const body=await response.text();
  assert.equal(response.status,400);
  assert.ok(body.includes("&lt;script&gt;"));
  assert.ok(!body.includes("window.location.replace"));
});
test("push is disabled by default even when authorization is configured", async () => {
  const request=new Request("https://gamacoraggio.com/test?key="+env.GARMIN_WEBHOOK_TOKEN,{method:"POST",body:"{}"});
  const response=await push({request,env});
  assert.equal(response.status,503);
});
test("legacy Pages push refuses even enabled authenticated requests without reading or writing", async () => {
  const db={prepare(){throw Error("Unexpected database access");}};
  const request=new Request("https://gamacoraggio.com/test?key="+env.GARMIN_WEBHOOK_TOKEN,{method:"POST",body:JSON.stringify({activities:[{userId:"fixture_account"}]})});
  const response=await push({request,env:{...env,GARMIN_DB:db,GARMIN_PUSH_ENABLED:"true"}});
  assert.equal(response.status,503);
  assert.equal(request.bodyUsed,false);
});

test("Pages delivery status is fail-closed without a verified service binding",async()=>{
  assert.equal(await ingestionState({}),"not_configured");
  assert.equal(await ingestionState({GARMIN_INGESTION:{fetch:async()=>new Response("bad",{status:500})}}),"unavailable");
  assert.equal(await ingestionState({GARMIN_INGESTION:{fetch:async()=>new Response(JSON.stringify({service:"garmin-ingestion",state:"disabled"}))}}),"disabled");
  assert.equal(await ingestionState({GARMIN_INGESTION:{fetch:async()=>new Response(JSON.stringify({service:"garmin-ingestion",state:"ready"}))}}),"ready");
});

test("Pages OAuth pilot denies missing, expired, foreign and overlong scope", async () => {
  const now=1000000;
  const digest=Array.from(await sha256("fixture_user"),b=>b.toString(16).padStart(2,"0")).join("");
  const pilot={GARMIN_REDIRECT_URI:"https://fixture.gamacoraggio-site.pages.dev/endurostrength/oauth/garmin/callback",
    GARMIN_DEPLOYMENT_ENVIRONMENT:"preview",GARMIN_PILOT_STAGE:"wellness",
    GARMIN_PILOT_ACCOUNT_SHA256:digest,GARMIN_PILOT_EXPIRES_AT:String(now+60)};
  assert.equal(requireOAuthPilot({},now),null);
  assert.equal(requireOAuthPilot(pilot,now).digest,digest);
  await requireOAuthPilotAccount(pilot,"fixture_user",now);
  await assert.rejects(requireOAuthPilotAccount(pilot,"foreign_user",now),e=>e.status===403);
  for(const change of [{GARMIN_PILOT_EXPIRES_AT:String(now)},{GARMIN_PILOT_EXPIRES_AT:String(now+86401)},
    {GARMIN_PILOT_ACCOUNT_SHA256:""},{GARMIN_DEPLOYMENT_ENVIRONMENT:"production"},{GARMIN_PILOT_STAGE:"all"}])
    assert.throws(()=>requireOAuthPilot({...pilot,...change},now),e=>e.status===503);
  assert.throws(()=>requireOAuthPilot({GARMIN_REDIRECT_URI:pilot.GARMIN_REDIRECT_URI},now),e=>e.status===503);
});

test("Garmin planning and AI require independent production reviews and cannot run in pilot",()=>{
  const reviewed={GARMIN_DEPLOYMENT_ENVIRONMENT:"production",GARMIN_PRODUCTION_ACCESS_MODE:"starter",GARMIN_STARTER_LAUNCH_REVIEWED:"true",GARMIN_STARTER_USER_LIMIT:"10",GARMIN_PLANNING_REVIEWED:"true",
    GARMIN_MODEL_PROCESSOR_REVIEWED:"true",GARMIN_AI_REVIEWED:"true"};
  const access={activityAllowed:true,healthAllowed:false};
  assert.deepEqual(reviewedGarminUses({},access,null),{planningAllowed:false,processorAllowed:false,aiAllowed:false});
  assert.deepEqual(reviewedGarminUses(reviewed,access,{stage:"wellness"}),{planningAllowed:false,processorAllowed:false,aiAllowed:false});
  assert.deepEqual(reviewedGarminUses(reviewed,access,null),{planningAllowed:true,processorAllowed:true,aiAllowed:true});
  assert.equal(reviewedGarminUses({...reviewed,GARMIN_MODEL_PROCESSOR_REVIEWED:"false"},access,null).aiAllowed,false);
  assert.equal(reviewedGarminUses({...reviewed,GARMIN_PLANNING_REVIEWED:"false"},access,null).aiAllowed,false);
  assert.equal(reviewedGarminUses(reviewed,{activityAllowed:false},null).planningAllowed,false);
});

test("production OAuth requires explicit reviewed environment; withdrawal can continue while disabled",()=>{
  assert.throws(()=>requireReviewedOAuthAccess({}),e=>e.status===503);
  assert.throws(()=>requireReviewedOAuthAccess({GARMIN_DEPLOYMENT_ENVIRONMENT:"production"}),e=>e.status===503);
  assert.equal(requireReviewedOAuthAccess({GARMIN_DEPLOYMENT_ENVIRONMENT:"production",GARMIN_PRODUCTION_ACCESS_MODE:"starter",GARMIN_STARTER_LAUNCH_REVIEWED:"true",GARMIN_STARTER_USER_LIMIT:"10",GARMIN_PRODUCTION_OAUTH_REVIEWED:"true",GARMIN_RECOVERY_REVIEWED:"true",GARMIN_RETENTION_REVIEWED:"true",GARMIN_RETENTION_DAYS:"30"}),null);
  assert.doesNotThrow(()=>requireReady({...env,GARMIN_INTEGRATION_ENABLED:"false"},true));
  assert.throws(()=>requireReady({...env,GARMIN_INTEGRATION_ENABLED:"false",GARMIN_DB:undefined},true),e=>e.status===503);
});

test("production verification admits exactly two configured identities without preview expiry",async()=>{
  const digest=async id=>Array.from(await sha256(id),b=>b.toString(16).padStart(2,"0")).join("");
  const a=await digest("fixture-a"), b=await digest("fixture-b");
  const e={GARMIN_DEPLOYMENT_ENVIRONMENT:"production",GARMIN_PRODUCTION_OAUTH_REVIEWED:"true",GARMIN_RECOVERY_REVIEWED:"true",GARMIN_RETENTION_REVIEWED:"true",GARMIN_RETENTION_DAYS:"30",
    GARMIN_PRODUCTION_ACCESS_MODE:"verification",GARMIN_VERIFICATION_ACCOUNT_SHA256S:a+","+b};
  assert.equal(requireReviewedOAuthAccess(e,1),null);
  assert.equal(requireReviewedOAuthAccess(e,2000000000),null);
  assert.equal(productionAccessSettings(e).capacity,2);
  await requireProductionAccount(e,"fixture-a");
  await requireProductionAccount(e,"fixture-b");
  await assert.rejects(requireProductionAccount(e,"fixture-c"),err=>err.status===403);
  for(const value of [a+","+a,a+","+b+","+"c".repeat(64),a+","+b+",bad","",a+",",a.toUpperCase()]) {
    assert.equal(productionAccessSettings({...e,GARMIN_VERIFICATION_ACCOUNT_SHA256S:value}),null);
  }
  assert.equal(reviewedGarminUses({...e,GARMIN_PLANNING_REVIEWED:"true",GARMIN_AI_REVIEWED:"true",
    GARMIN_MODEL_PROCESSOR_REVIEWED:"true"},{activityAllowed:true},null).aiAllowed,false);
});
test("single-account production verification is permanent, allowlisted and display-only",async()=>{
  const a=Array.from(await sha256("fixture-a"),b=>b.toString(16).padStart(2,"0")).join("");
  const e={GARMIN_DEPLOYMENT_ENVIRONMENT:"production",GARMIN_PRODUCTION_OAUTH_REVIEWED:"true",
    GARMIN_RECOVERY_REVIEWED:"true",GARMIN_RETENTION_REVIEWED:"true",GARMIN_RETENTION_DAYS:"30",
    GARMIN_PRODUCTION_ACCESS_MODE:"verification",GARMIN_VERIFICATION_ACCOUNT_SHA256S:a};
  assert.deepEqual(productionAccessSettings(e),{mode:"verification",capacity:1,digests:[a]});
  assert.equal(requireReviewedOAuthAccess(e,2000000000),null);
  await requireProductionAccount(e,"fixture-a");
  await assert.rejects(requireProductionAccount(e,"fixture-b"),err=>err.status===403);
  assert.equal(productionAccessSettings({...e,GARMIN_DEPLOYMENT_ENVIRONMENT:"preview"}),null);
  assert.throws(()=>requireReviewedOAuthAccess({...e,GARMIN_RECOVERY_REVIEWED:"false"}),err=>err.status===503);
  assert.deepEqual(reviewedGarminUses({...e,GARMIN_PLANNING_REVIEWED:"true",GARMIN_AI_REVIEWED:"true",
    GARMIN_MODEL_PROCESSOR_REVIEWED:"true"},{activityAllowed:true},null),
    {planningAllowed:false,processorAllowed:false,aiAllowed:false});
});
test("Starter mode requires an explicitly reviewed positive connected-user limit",()=>{
  const e={GARMIN_DEPLOYMENT_ENVIRONMENT:"production",GARMIN_PRODUCTION_ACCESS_MODE:"starter",GARMIN_STARTER_LAUNCH_REVIEWED:"true"};
  for(const limit of [undefined,"0","1.5","-1","999999999999"]) assert.equal(productionAccessSettings({...e,GARMIN_STARTER_USER_LIMIT:limit}),null);
  assert.equal(productionAccessSettings({...e,GARMIN_STARTER_USER_LIMIT:"10"}).capacity,10);
  assert.equal(productionAccessSettings({...e,GARMIN_STARTER_USER_LIMIT:"10",GARMIN_STARTER_LAUNCH_REVIEWED:"false"}),null);
});


test("production OAuth requires recovery and valid retention review but withdrawal remains available",()=>{
  const ready={...env,GARMIN_DEPLOYMENT_ENVIRONMENT:"production",GARMIN_REDIRECT_URI:"https://gamacoraggio.com/endurostrength/oauth/garmin/callback",GARMIN_PRODUCTION_ACCESS_MODE:"starter",GARMIN_STARTER_LAUNCH_REVIEWED:"true",GARMIN_STARTER_USER_LIMIT:"10",GARMIN_PRODUCTION_OAUTH_REVIEWED:"true",GARMIN_RECOVERY_REVIEWED:"true",GARMIN_RETENTION_REVIEWED:"true",GARMIN_RETENTION_DAYS:"30"};
  assert.equal(requireReviewedOAuthAccess(ready),null);
  for(const change of [{GARMIN_RECOVERY_REVIEWED:undefined},{GARMIN_RETENTION_REVIEWED:"false"},{GARMIN_RETENTION_DAYS:"31"}]) {
    assert.throws(()=>requireReviewedOAuthAccess({...ready,...change}),e=>e.status===503);
    assert.doesNotThrow(()=>requireReady({...ready,...change,GARMIN_INTEGRATION_ENABLED:"false"},true));
  }
});

test("internal coaching is opt-in, single-account production verification only, with independent AI kill switch",()=>{
  const e={GARMIN_DEPLOYMENT_ENVIRONMENT:"production",GARMIN_PRODUCTION_ACCESS_MODE:"verification",
    GARMIN_VERIFICATION_ACCOUNT_SHA256S:"a".repeat(64),GARMIN_INTERNAL_COACHING_ENABLED:"true",GARMIN_INTERNAL_AI_ENABLED:"true"};
  const access={activityAllowed:true};
  const closed={planningAllowed:false,aiAllowed:false,processorAllowed:false};
  assert.deepEqual(internalVerificationCoaching(e,access,null),{planningAllowed:true,aiAllowed:true,processorAllowed:true});
  assert.deepEqual(internalVerificationCoaching({...e,GARMIN_INTERNAL_COACHING_ENABLED:"false"},access,null),closed);
  assert.deepEqual(internalVerificationCoaching({...e,GARMIN_INTERNAL_AI_ENABLED:"false"},access,null),{planningAllowed:true,aiAllowed:false,processorAllowed:false});
  assert.deepEqual(internalVerificationCoaching({...e,GARMIN_VERIFICATION_ACCOUNT_SHA256S:e.GARMIN_VERIFICATION_ACCOUNT_SHA256S+","+"b".repeat(64)},access,null),closed);
  assert.deepEqual(internalVerificationCoaching({...e,GARMIN_DEPLOYMENT_ENVIRONMENT:"preview"},access,null),closed);
  assert.deepEqual(internalVerificationCoaching({...e,GARMIN_PRODUCTION_ACCESS_MODE:"starter",GARMIN_STARTER_LAUNCH_REVIEWED:"true",GARMIN_STARTER_USER_LIMIT:"10"},access,null),closed);
  assert.deepEqual(internalVerificationCoaching(e,{activityAllowed:false},null),closed);
  assert.deepEqual(internalVerificationCoaching(e,access,{stage:"wellness"}),closed);
  assert.deepEqual(reviewedGarminUses(e,access,null),{planningAllowed:false,aiAllowed:false,processorAllowed:false});
});
