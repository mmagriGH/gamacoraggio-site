// Internal normalized contract only; not a provider notification schema.
// No HTTP route, database mutation, or provider mapping is exposed here.
export function normalizeHRVMeasurement(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const {day, milliseconds}=value;
  if(typeof day!=="string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const date=new Date(day+"T00:00:00Z");
  if(!Number.isFinite(date.getTime()) || date.toISOString().slice(0,10)!==day) return null;
  if(!Number.isInteger(milliseconds) || milliseconds<1 || milliseconds>1000) return null;
  return {day,milliseconds};
}
