import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {disabledConfig,parseArguments,names} from "../worker/provision-production.mjs";
const template=readFileSync(new URL("../worker/wrangler.production.example.jsonc",import.meta.url),"utf8");
const db="12345678-1234-1234-1234-123456789abc",account="a".repeat(32);
test("production provisioning config has no public routes and all reviews disabled",()=>{
  const c=disabledConfig(template,db,account);
  assert.equal(c.name,names.worker);
  assert.equal(c.d1_databases[0].database_id,db);
  assert.equal(c.account_id,account);
  assert.equal(c.workers_dev,false);
  assert.equal(c.preview_urls,false);
  assert.equal(c.vars.GARMIN_PUSH_ENABLED,"false");
  assert.equal(c.vars.GARMIN_PRODUCTION_ACCESS_MODE,"disabled");
  assert.ok(Object.entries(c.vars).filter(([k])=>k.endsWith("REVIEWED")).every(([,v])=>v==="false"));
});
test("provisioning refuses a live, preview or invalid configuration",()=>{
  for(const changed of [template.replace('"GARMIN_PUSH_ENABLED": "false"','"GARMIN_PUSH_ENABLED": "true"'),template.replace('"workers_dev": false','"workers_dev": true'),template.replace('"endurostrength-garmin-production"','"endurostrength-garmin-preview"')])
    assert.throws(()=>disabledConfig(changed,db,account));
  assert.throws(()=>disabledConfig(template,"00000000-0000-0000-0000-000000000000",account));
  assert.throws(()=>parseArguments(["--apply"]));
  assert.equal(parseArguments(["--account",account]).apply,false);
  assert.throws(()=>parseArguments(["--apply","--account",account,"--location","enam"]));
  assert.equal(parseArguments(["--apply","--account",account,"--location","enam","--confirm-new-worker"]).apply,true);
});


test("Pages healthcheck does not call an expired pilot ready",async()=>{
  const {onRequestGet}=await import("../../functions/endurostrength/api/garmin/healthcheck.js");
  const env={GARMIN_DB:{prepare(){return {bind(){return {async first(){return {n:4};}};}};}},
    GARMIN_INTEGRATION_ENABLED:"true",GARMIN_CLIENT_ID:"fixture",GARMIN_CLIENT_SECRET:"fixture",GARMIN_ENCRYPTION_KEY_B64:"fixture",
    GARMIN_DEPLOYMENT_ENVIRONMENT:"preview",
    GARMIN_REDIRECT_URI:"https://fixture.gamacoraggio-site.pages.dev/endurostrength/oauth/garmin/callback",
    GARMIN_PILOT_STAGE:"wellness",GARMIN_PILOT_ACCOUNT_SHA256:"a".repeat(64),GARMIN_PILOT_EXPIRES_AT:"1"};
  const result=await onRequestGet({env});
  assert.equal(result.status,503);
  assert.deepEqual(await result.json(),{service:"endurostrength-garmin",status:"not_configured",database:"ready"});
});
