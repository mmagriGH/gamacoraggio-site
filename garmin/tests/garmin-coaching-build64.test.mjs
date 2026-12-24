import test from "node:test";
import assert from "node:assert/strict";
import {productionAccessSettings, requireProductionAccount} from "../../functions/_lib/garmin-core.js";
import {reviewedGarminUses, internalVerificationCoaching} from "../../functions/_lib/garmin-handlers.js";

const base = {
  GARMIN_DEPLOYMENT_ENVIRONMENT: "production",
  GARMIN_PRODUCTION_ACCESS_MODE: "starter",
  GARMIN_STARTER_LAUNCH_REVIEWED: "true",
  GARMIN_STARTER_USER_LIMIT: "1000",
  // An old encrypted verification secret can safely remain while unused.
  GARMIN_VERIFICATION_ACCOUNT_SHA256S: "not-used-in-starter"
};

test("Build 64 Starter admits distinct consenting identities without old verification whitelist", async () => {
  const policy = productionAccessSettings(base);
  assert.equal(policy.mode, "starter");
  assert.equal(policy.capacity, 1000);
  for (const id of ["fixture_account_a", "fixture_account_b"]) {
    await assert.doesNotReject(requireProductionAccount(base, id));
  }
});

test("Build 64 Starter refuses missing review or invalid capacity configuration", () => {
  assert.equal(productionAccessSettings({...base, GARMIN_STARTER_LAUNCH_REVIEWED: "false"}), null);
  assert.equal(productionAccessSettings({...base, GARMIN_STARTER_USER_LIMIT: "0"}), null);
  assert.equal(productionAccessSettings({...base, GARMIN_STARTER_USER_LIMIT: ""}), null);
  assert.equal(productionAccessSettings({...base, GARMIN_STARTER_USER_LIMIT: "not-reviewed"}), null);
  assert.equal(productionAccessSettings({...base, GARMIN_PRODUCTION_ACCESS_MODE: "unknown"}), null);
});

test("Build 64 planning and AI remain separate production-reviewed uses", () => {
  const access = {activityAllowed: true, healthAllowed: true};
  const none = reviewedGarminUses(base, access, null);
  assert.deepEqual(none, {planningAllowed: false, processorAllowed: false, aiAllowed: false});
  const planning = reviewedGarminUses({...base, GARMIN_PLANNING_REVIEWED: "true"}, access, null);
  assert.equal(planning.planningAllowed, true);
  assert.equal(planning.aiAllowed, false);

  const noGrant = reviewedGarminUses({...base, GARMIN_PLANNING_REVIEWED: "true"}, {activityAllowed: false}, null);
  assert.equal(noGrant.planningAllowed, false);

  const modelOnly = reviewedGarminUses({...base, GARMIN_PLANNING_REVIEWED: "true", GARMIN_AI_REVIEWED: "true"}, access, null);
  assert.equal(modelOnly.aiAllowed, false);

  const all = reviewedGarminUses({...base, GARMIN_PLANNING_REVIEWED: "true",
    GARMIN_AI_REVIEWED: "true", GARMIN_MODEL_PROCESSOR_REVIEWED: "true"}, access, null);
  assert.equal(all.aiAllowed, true);
  assert.equal(reviewedGarminUses({...base, GARMIN_PLANNING_REVIEWED: "true",
    GARMIN_AI_REVIEWED: "true", GARMIN_MODEL_PROCESSOR_REVIEWED: "true"}, access, {expiry: 1}).aiAllowed, false);
});

test("Build 64 private verification coaching cannot leak into Starter for any user", () => {
  const e = {...base, GARMIN_INTERNAL_COACHING_ENABLED: "true", GARMIN_INTERNAL_AI_ENABLED: "true"};
  const result = internalVerificationCoaching(e, {activityAllowed:true}, null);
  assert.deepEqual(result, {planningAllowed:false,aiAllowed:false,processorAllowed:false});
});
