import test from "node:test";
import assert from "node:assert/strict";
import {activityMetricsMapping,normalizeActivityMetrics,revalidateActivityMetrics,exposeActivityMetrics} from "../../functions/_lib/garmin-activity-metrics.mjs";
import {validate} from "../worker/index.mjs";
const fields={runCadenceSPM:"fixtureCadence",aerobicTrainingEffect:"fixtureAerobic",exerciseLoad:"fixtureLoad",maximumHeartRate:"fixtureMaximum"};
const env={GARMIN_ACTIVITY_METRICS_REVIEWED:"true",GARMIN_ACTIVITY_METRICS_DISPLAY_REVIEWED:"true",GARMIN_ACTIVITY_METRICS_FIELDS:JSON.stringify(fields)};
test("separate review and exact mapping required",()=>{
  assert.equal(activityMetricsMapping({},"ingest"),null);
  assert.equal(activityMetricsMapping({...env,GARMIN_ACTIVITY_METRICS_DISPLAY_REVIEWED:"false"},"display"),null);
  for(const map of ["{}",'{"arbitrary":"data"}','{"runCadenceSPM":"userId"}','{"runCadenceSPM":"x","exerciseLoad":"x"}',"bad"])
    assert.equal(activityMetricsMapping({...env,GARMIN_ACTIVITY_METRICS_FIELDS:map},"ingest"),null);
  assert.deepEqual(activityMetricsMapping(env,"ingest"),fields);
});
test("only reviewed finite numeric values on relevant sport, no raw data",()=>{
  const map=activityMetricsMapping(env,"ingest");
  const sample={fixtureCadence:166,fixtureAerobic:3.9,fixtureLoad:141,fixtureMaximum:"156",unknown:"private"};
  assert.deepEqual(normalizeActivityMetrics(sample,map,"RUNNING"),{runCadenceSPM:166,aerobicTrainingEffect:3.9,exerciseLoad:141});
  assert.deepEqual(normalizeActivityMetrics(sample,map,"CYCLING"),{aerobicTrainingEffect:3.9,exerciseLoad:141});
  assert.equal(normalizeActivityMetrics({fixtureAerobic:9,fixtureCadence:NaN},map,"RUNNING"),null);
  assert.deepEqual(normalizeActivityMetrics({fixtureAerobic:0},map,"RUNNING"),{aerobicTrainingEffect:0});
});
test("stored response limited to independently reviewed keys",()=>{
  assert.equal(exposeActivityMetrics('{"runCadenceSPM":166}',null,"RUNNING"),null);
  assert.deepEqual(exposeActivityMetrics('{"runCadenceSPM":166,"exerciseLoad":141,"raw":"private"}', {exerciseLoad:"fixtureLoad"},"RUNNING"),{exerciseLoad:141});
  assert.equal(exposeActivityMetrics("invalid",fields,"RUNNING"),null);
});
test("legacy activity validation unchanged without gate; review adds optional payload",()=>{
  const payload={activities:[{userId:"fixture_user",summaryId:"fixture_run",activityType:"RUNNING",startTimeInSeconds:Math.floor(Date.now()/1000)-1800,durationInSeconds:1800,fixtureCadence:166}]};
  assert.equal(Object.hasOwn(validate(payload).data[0].item,"performance"),false);
  assert.deepEqual(validate(payload,null,activityMetricsMapping(env,"ingest")).data[0].item.performance,{runCadenceSPM:166});
});


test("primary benefit is exact reviewed mapping, no inferred categories or unreviewed strings",()=>{
  const mapped={...fields,primaryTrainingBenefit:{field:"fixtureBenefit",values:{FIXTURE_THRESHOLD:"threshold",FIXTURE_BASE:"base"}}};
  const options={...env,GARMIN_ACTIVITY_METRICS_FIELDS:JSON.stringify(mapped)};
  const map=activityMetricsMapping(options,"ingest");
  assert.deepEqual(map,mapped);
  const values=normalizeActivityMetrics({fixtureBenefit:"FIXTURE_THRESHOLD",fixtureAerobic:3.9},map,"RUNNING");
  assert.deepEqual(values,{aerobicTrainingEffect:3.9,primaryTrainingBenefit:"threshold"});
  assert.deepEqual(revalidateActivityMetrics(values,map,"RUNNING"),values);
  assert.deepEqual(exposeActivityMetrics(JSON.stringify(values),map,"RUNNING"),values);
  assert.equal(normalizeActivityMetrics({fixtureBenefit:"threshold"},map,"RUNNING"),null);
  assert.equal(normalizeActivityMetrics({fixtureBenefit:"FIXTURE_THRESHOLD"},map,"STRENGTH_TRAINING"),null);
  assert.equal(revalidateActivityMetrics({primaryTrainingBenefit:"vo2max"},map,"RUNNING"),null);
  assert.deepEqual(exposeActivityMetrics(JSON.stringify(values),fields,"RUNNING"),{aerobicTrainingEffect:3.9});
  for(const value of ["fixtureBenefit",{field:"userId",values:{x:"base"}},{field:"fixtureBenefit",values:{x:"arbitrary"}},{field:"fixtureCadence",values:{x:"base"}}])
    assert.equal(activityMetricsMapping({...options,GARMIN_ACTIVITY_METRICS_FIELDS:JSON.stringify({...fields,primaryTrainingBenefit:value})},"ingest"),null);
});
