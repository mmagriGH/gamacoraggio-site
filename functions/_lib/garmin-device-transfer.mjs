// Explicit installation handoff. Existing account-wide withdrawal rules are
// unchanged. No upstream revocation, manual grants or historical backfill.
import {PublicError,sha256} from './garmin-core.js';
const columns='device_hash,updated_at,permissions_json,access_ciphertext,refresh_ciphertext,access_expires_at,refresh_expires_at';
const fields=columns.split(',');
const values=row=>fields.map(k=>row[k]);
export async function transferSnapshot(db,id) {
  return (await db.prepare(`SELECT ${columns} FROM garmin_connections WHERE garmin_user_id=? ORDER BY device_hash`).bind(id).all()).results||[];
}
export function checkedGrants(value) {
  const a=Array.isArray(value)?value:value?.permissions;
  if(!Array.isArray(a)||a.length>100||!a.every(x=>typeof x==='string'&&/^[A-Z0-9_]{1,80}$/.test(x))) throw new PublicError('Garmin returned invalid permissions',502);
  return [...new Set(a)].sort();
}
function existingGrants(raw) { try {return checkedGrants(JSON.parse(raw));} catch {return [];} }
// Use the existing encrypted verifier field; the mode is bound to the
// original authenticated start request, not to callback query parameters.
export function encodeFlow(verifier,transfer) {return transfer?'transfer:'+verifier:verifier;}
export function decodeFlow(raw) {
  const transfer=raw.startsWith('transfer:');
  const verifier=transfer?raw.slice(9):raw;
  if(!/^[A-Za-z0-9_-]{43,128}$/.test(verifier)) throw new PublicError('Invalid Garmin sign-in session',400);
  return {verifier,transfer};
}
export async function commitAuthorizedTransfer(db,{flow,state,consumedAt,id,before,fresh,transfer,access,refresh,accessExpires,refreshExpires,now,capacity}) {
  const tag=await accountFlowTag(id);
  const other=before.some(r=>r.device_hash!==flow.device_hash);
  if(other&&!transfer) throw new PublicError('Use Move Garmin connection on the iPhone you want to connect.',409);
  // Fresh explicit OAuth only. A flow started before a consent/registration
  // change must not replace the newer state. Ambiguity fails closed.
  const started=flow.expires_at-600;
  if(before.some(r=>r.updated_at>=started)) throw new PublicError('Garmin connection changed during sign-in. Start again.',409);
  const expected=JSON.stringify(before.map(values));
  const grants=JSON.stringify(fresh);
  // A fresh, authenticated grant may add scopes without losing previously
  // authorized history. Never preserve when any prior scope was removed or
  // when an installation had no verified grant.
  const prior=before.map(r=>existingGrants(r.permissions_json));
  const preserve=prior.length>0&&prior.every(g=>g.length>0&&
    JSON.stringify(g)===JSON.stringify(prior[0])&&g.every(p=>fresh.includes(p)));
  const version=Math.max(now,...before.map(r=>r.updated_at+1));
  const snapshot=`(SELECT COALESCE(json_group_array(json_array(${columns})),'[]') FROM (SELECT ${columns} FROM garmin_connections WHERE garmin_user_id=? ORDER BY device_hash))`;
  const insert=db.prepare(`INSERT INTO garmin_connections (device_hash,garmin_user_id,access_ciphertext,refresh_ciphertext,access_expires_at,refresh_expires_at,permissions_json,created_at,updated_at)
    SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM garmin_oauth_flows WHERE state=? AND device_hash=? AND consumed_at=? AND expires_at>=? AND result=?)
    AND ${snapshot}=? AND (EXISTS (SELECT 1 FROM garmin_connections WHERE garmin_user_id=?) OR (SELECT COUNT(DISTINCT garmin_user_id) FROM garmin_connections) < ?)
    ON CONFLICT(device_hash) DO UPDATE SET access_ciphertext=excluded.access_ciphertext,refresh_ciphertext=excluded.refresh_ciphertext,access_expires_at=excluded.access_expires_at,refresh_expires_at=excluded.refresh_expires_at,permissions_json=excluded.permissions_json,updated_at=excluded.updated_at WHERE garmin_connections.garmin_user_id=excluded.garmin_user_id`)
    .bind(flow.device_hash,id,access,refresh,accessExpires,refreshExpires,grants,now,version,state,flow.device_hash,consumedAt,now,tag,id,expected,id,capacity);
  // Every mutation is fenced by the exact newly sealed credential, unique to
  // this OAuth callback. The full snapshot includes the refresh claim and
  // both old credentials: a late refresh cannot overwrite this fresh grant.
  // D1 batch is atomic; failed CAS cannot retire devices.
  const fence=' AND EXISTS (SELECT 1 FROM garmin_connections WHERE garmin_user_id=? AND device_hash=? AND access_ciphertext=? AND updated_at=?)';
  const args=[id,flow.device_hash,access,version];
  const mutations=[insert];
  if(!preserve) for(const table of ['garmin_activities','garmin_health']) mutations.push(db.prepare(`DELETE FROM ${table} WHERE garmin_user_id=?`+fence).bind(id,...args));
  mutations.push(db.prepare('DELETE FROM garmin_oauth_flows WHERE device_hash IN (SELECT device_hash FROM garmin_connections WHERE garmin_user_id=? AND device_hash<>?)'+fence).bind(id,flow.device_hash,...args));
  mutations.push(db.prepare('DELETE FROM garmin_connections WHERE garmin_user_id=? AND device_hash<>?'+fence).bind(id,flow.device_hash,...args));
  const results=await db.batch(mutations);
  if(results.some(r=>r.success===false)) throw new PublicError('Garmin consent or connection changed during sign-in; start again',409);
  if(Number(results[0]?.meta?.changes)!==1) {
    // Preserve the existing capacity-specific feedback after a failed atomic
    // insert. This read cannot grant access or change the transaction outcome.
    const counts=(await db.prepare("SELECT COUNT(DISTINCT garmin_user_id) AS n, COUNT(CASE WHEN garmin_user_id=? THEN 1 END) AS existing FROM garmin_connections").bind(id).all()).results?.[0];
    if(counts&&!Number(counts.existing)&&Number(counts.n)>=capacity)
      throw new PublicError('Garmin connection capacity has been reached',409);
    throw new PublicError('Garmin consent or connection changed during sign-in; start again',409);
  }
  return {preserved:preserve};
}

// Bind the existing short-lived OAuth flow to a pseudonymous account tag
// as soon as the authenticated identity is known. No new identity table.
export async function accountFlowTag(id) {
  return 'account:'+Array.from(await sha256(id),b=>b.toString(16).padStart(2,'0')).join('');
}
export async function bindFlowAccount(db,{state,flow,consumedAt,id,now}) {
  const tag=await accountFlowTag(id);
  const changed=await db.prepare("UPDATE garmin_oauth_flows SET result=? WHERE state=? AND device_hash=? AND consumed_at=? AND expires_at>=? AND result='pending'")
    .bind(tag,state,flow.device_hash,consumedAt,now).run();
  if(Number(changed.meta?.changes)!==1) throw new PublicError('Garmin consent or connection changed during sign-in; start again',409);
  return tag;
}
// A verified withdrawal can arrive before the OAuth flow knows its account.
// Invalidate unidentified flows conservatively (a retry may be required for an
// unrelated sign-in), as well as identified flows of the withdrawn account.
// The statement must run in the SAME batch as the withdrawal mutations.
export async function invalidateAccountFlows(db,id,guard='',guardArgs=[]) {
  const tag=await accountFlowTag(id);
  return db.prepare("DELETE FROM garmin_oauth_flows WHERE (result NOT LIKE 'account:%' OR result=? OR device_hash IN (SELECT device_hash FROM garmin_connections WHERE garmin_user_id=?))"+guard)
    .bind(tag,id,...guardArgs);
}
