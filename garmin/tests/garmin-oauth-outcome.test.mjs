import test from 'node:test';
import assert from 'node:assert/strict';
import {oauthFlowOutcome} from '../../functions/_lib/garmin-handlers.js';
const now=2000000000;
test('missing or invalidated callback is not misreported as expiry',()=>{
  assert.equal(oauthFlowOutcome(null,now),'missing_or_invalidated');
});
test('expired callback cannot be used',()=>{
  assert.equal(oauthFlowOutcome({expires_at:now-1,consumed_at:null},now),'expired');
});
test('duplicate callback cannot be claimed again',()=>{
  assert.equal(oauthFlowOutcome({expires_at:now+1,consumed_at:now-1},now),'already_consumed');
});
test('unused callback at expiry boundary remains claimable',()=>{
  assert.equal(oauthFlowOutcome({expires_at:now,consumed_at:null},now),'ready');
});
