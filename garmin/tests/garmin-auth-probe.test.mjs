import test from "node:test";
import assert from "node:assert/strict";
import probe,{classify} from "../worker/auth-probe.mjs";
const env={PROBE_ENABLED:"true",PROBE_PROCESSOR_REVIEWED:"true",PROBE_INGRESS_REVIEWED:"true",
  PROBE_SOURCE_NETWORKS:"192.0.2.0/24",PROBE_CLIENT_HEADER:"fixture-client-id",PROBE_CLIENT_ID:"fixture_client"};
function request(headers={},cf={},path="/probe"){
  const r=new Request("https://fixture.invalid"+path,{method:"POST",headers:{"CF-Connecting-IP":"192.0.2.10",...headers},body:"synthetic"});
  if(cf!==null) Object.defineProperty(r,"cf",{value:cf});
  return r;
}
test("probe distinguishes only header match, absence and mismatch",()=>{
  assert.equal(classify(request({"fixture-client-id":"fixture_client"}),env),"match");
  assert.equal(classify(request(),env),"missing");
  assert.equal(classify(request({"fixture-client-id":"other_client"}),env),"mismatch");
});
test("probe fails closed without all review gates and valid settings",()=>{
  for(const key of ["PROBE_ENABLED","PROBE_PROCESSOR_REVIEWED","PROBE_INGRESS_REVIEWED","PROBE_SOURCE_NETWORKS","PROBE_CLIENT_HEADER","PROBE_CLIENT_ID"])
    assert.equal(classify(request(),{...env,[key]:undefined}),null);
});
test("probe rejects forwarded spoofing and worker subrequests",()=>{
  for(const r of [request({"CF-Connecting-IP":"203.0.113.4","X-Forwarded-For":"192.0.2.10"}),request({"CF-Worker":"fixture.invalid"}),request({},{worker:{}}),request({},null)])
    assert.equal(classify(r,env),null);
});
test("probe never acknowledges or consumes a notification body",async()=>{
  const r=request();
  assert.equal((await probe.fetch(r,{...env,PROBE_ENABLED:"false"})).status,503);
  assert.equal(r.bodyUsed,false);
  assert.equal((await probe.fetch(request({},{},"/other"),env)).status,404);
  assert.equal((await probe.fetch(request({},{},"/probe?x=1"),env)).status,404);
});
