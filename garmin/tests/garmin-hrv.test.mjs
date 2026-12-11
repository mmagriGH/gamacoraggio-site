import test from "node:test";
import assert from "node:assert/strict";
import {normalizeHRVMeasurement} from "../worker/hrv-normalized.mjs";
test("normalized HRV contract accepts valid integer milliseconds and calendar day",()=>{
  assert.deepEqual(normalizeHRVMeasurement({day:"2024-02-29",milliseconds:54}),{day:"2024-02-29",milliseconds:54});
});
test("normalized HRV rejects missing, invalid or unverified measurements",()=>{
  for(const milliseconds of [null,undefined,0,-1,1001,54.5,"54",NaN,Infinity,true])
    assert.equal(normalizeHRVMeasurement({day:"2026-12-09",milliseconds}),null);
  for(const day of ["2026-02-29","2026-13-01","2026-12-09T00:00:00Z",null])
    assert.equal(normalizeHRVMeasurement({day,milliseconds:54}),null);
  assert.equal(normalizeHRVMeasurement(null),null);
});
