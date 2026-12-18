// Gated adapter for separately reviewed Activity API summary fields.
// Do not guess provider field names, units, or Starter authorization.
// Configuration maps known canonical names to explicitly reviewed top-level
// provider properties; no raw JSON, samples, routes, or derived scores stored.
const ranges=Object.freeze({
  maximumHeartRate:[1,300], minimumHeartRate:[1,300],
  activeCalories:[0,50000], elevationLossMeters:[0,30000],
  maxRunCadenceSPM:[1,400], maxCyclingCadenceRPM:[1,300], swimCadenceSPM:[1,300],
  activeLengths:[0,100000], stepCount:[0,1000000],
  avgSpeedMPS:[0,100], maxSpeedMPS:[0,100], avgPaceMinKm:[0.01,600], maxPaceMinKm:[0.01,600], elevationGainMeters:[0,30000],
  runCadenceSPM:[1,400], strideLengthMeters:[0.01,10],
  groundContactMilliseconds:[1,2000], groundContactLeftPercent:[0,100],
  verticalOscillationCM:[0.01,100], verticalRatioPercent:[0.01,100],
  runningPowerWatts:[1,4000], cyclingPowerWatts:[1,4000],
  cyclingCadenceRPM:[1,300], cyclingLeftPowerPercent:[0,100],
  swimStrokes:[1,100000], swimSWOLF:[1,500],
  aerobicTrainingEffect:[0,5], anaerobicTrainingEffect:[0,5], exerciseLoad:[0,10000]
});
const own=(o,k)=>Object.hasOwn(o,k);
const benefitKey="primaryTrainingBenefit";
const benefits=Object.freeze(["recovery","base","tempo","threshold","vo2max","anaerobic","sprint"]);
const fieldName=v=>typeof v==="string" && /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(v) &&
  !["constructor","prototype","userId","summaryId","activityId","startTimeInSeconds","startTimeInSecondsUTC"].includes(v);
function validBenefitMapping(value) {
  return value && typeof value==="object" && !Array.isArray(value) &&
    Object.keys(value).length===2 && fieldName(value.field) &&
    value.values && typeof value.values==="object" && !Array.isArray(value.values) &&
    Object.keys(value.values).length>0 && Object.keys(value.values).length<=32 &&
    Object.keys(value.values).every(k=>/^[A-Za-z0-9_ -]{1,80}$/.test(k) &&
      !["constructor","prototype","__proto__"].includes(k)) &&
    Object.values(value.values).every(v=>benefits.includes(v));
}
const sportOnly=Object.freeze({
  maxRunCadenceSPM:"run",maxCyclingCadenceRPM:"ride",swimCadenceSPM:"swim",activeLengths:"swim",
  runCadenceSPM:"run",strideLengthMeters:"run",groundContactMilliseconds:"run",
  groundContactLeftPercent:"run",verticalOscillationCM:"run",verticalRatioPercent:"run",
  runningPowerWatts:"run",cyclingPowerWatts:"ride",cyclingCadenceRPM:"ride",
  cyclingLeftPowerPercent:"ride",swimStrokes:"swim",swimSWOLF:"swim"
});
function sportFamily(raw) {
  const s=String(raw??"").toLowerCase().replace(/[- ]/g,"_");
  if(["run","running","trail_running","treadmill_running","indoor_running","virtual_running"].includes(s)) return "run";
  if(["ride","bike","cycling","road_biking","mountain_biking","indoor_cycling","virtual_ride"].includes(s)) return "ride";
  if(["swim","swimming","lap_swimming","open_water_swimming"].includes(s)) return "swim";
  return "";
}
export function activityMetricsMapping(env, use) {
  if(!["ingest","display"].includes(use) || env.GARMIN_ACTIVITY_METRICS_REVIEWED!=="true" ||
     (use==="display" && env.GARMIN_ACTIVITY_METRICS_DISPLAY_REVIEWED!=="true")) return null;
  const raw=env.GARMIN_ACTIVITY_METRICS_FIELDS;
  if(typeof raw!=="string" || raw.length>4096) return null;
  let map; try { map=JSON.parse(raw); } catch { return null; }
  if(!map || typeof map!=="object" || Array.isArray(map)) return null;
  const keys=Object.keys(map), values=Object.values(map);
  if(!keys.length || keys.some(k=>!own(ranges,k) && k!==benefitKey) ||
     keys.some(k=>k===benefitKey?!validBenefitMapping(map[k]):!fieldName(map[k])) ||
     new Set(values.map(v=>typeof v==="string"?v:v.field)).size!==values.length) return null;
  return Object.freeze(map);
}
function sanitized(record,map,sport,stored=false) {
  if(!record || !map || typeof record!=="object" || Array.isArray(record)) return null;
  const family=sportFamily(sport);
  const result={};
  for(const [key,field] of Object.entries(map)) {
    if(key===benefitKey) {
      if(!validBenefitMapping(field) || !family) continue;
      const property=stored?key:field.field;
      if(!own(record,property)) continue;
      const value=record[property];
      if(typeof value!=="string") continue;
      const canonical=stored?(Object.values(field.values).includes(value)?value:null):
        (own(field.values,value)?field.values[value]:null);
      if(benefits.includes(canonical)) result[key]=canonical;
      continue;
    }
    if(!own(ranges,key) || (own(sportOnly,key) && sportOnly[key]!==family)) continue;
    const property=stored?key:field;
    if(!own(record,property)) continue;
    const value=record[property], [min,max]=ranges[key];
    if(["stepCount","activeLengths"].includes(key)&&!Number.isSafeInteger(value)) continue;
    if(typeof value==="number" && Number.isFinite(value) && value>=min && value<=max) result[key]=value;
  }
  if(result.minimumHeartRate!==undefined && result.maximumHeartRate!==undefined && result.minimumHeartRate>result.maximumHeartRate) {
    delete result.minimumHeartRate; delete result.maximumHeartRate;
  }
  return Object.keys(result).length?result:null;
}
export function normalizeActivityMetrics(summary,map,sport) {
  return sanitized(summary,map,sport);
}
// Defense in depth: the queued worker validates again before writing only
// normalized, allowlisted fields. No reconstruction of raw provider values.
export function revalidateActivityMetrics(normalized,map,sport) {
  return sanitized(normalized,map,sport,true);
}
export function exposeActivityMetrics(serialized,map,sport) {
  if(!map || typeof serialized!=="string" || serialized.length>4096) return null;
  try { return sanitized(JSON.parse(serialized),map,sport,true); } catch { return null; }
}
