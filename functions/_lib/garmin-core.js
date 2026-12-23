// Cloudflare Pages Functions utilities: no embedded credentials.
const encoder = new TextEncoder();
export const CALLBACK = "https://gamacoraggio.com/endurostrength/oauth/garmin/callback";
// Registered redirect must exactly match the Garmin application setting.
// Preview may use the stable, branch-specific Cloudflare Pages alias, never a
// random deployment hash. This never weakens the integration feature flag.
export function callbackURL(env) {
  const value = env.GARMIN_REDIRECT_URI || CALLBACK;
  let url;
  try { url = new URL(value); }
  catch { throw new PublicError("Garmin redirect configuration is invalid", 503); }
  const isProduction = url.hostname === "gamacoraggio.com";
  const isPreview = url.hostname.endsWith(".gamacoraggio-site.pages.dev") &&
    url.hostname !== "gamacoraggio-site.pages.dev";
  if (url.protocol !== "https:" || (!isProduction && !isPreview) ||
      url.pathname !== "/endurostrength/oauth/garmin/callback" ||
      url.search || url.hash || url.port || url.username || url.password) {
    throw new PublicError("Garmin redirect configuration is not approved", 503);
  }
  return url.toString();
}
export const GARMIN_AUTHORIZE = "https://connect.garmin.com/oauth2Confirm";
export const GARMIN_TOKEN = "https://diauth.garmin.com/di-oauth2-service/oauth/token";
export const GARMIN_USER_ID = "https://apis.garmin.com/wellness-api/rest/user/id";
export const GARMIN_PERMISSIONS = "https://apis.garmin.com/wellness-api/rest/user/permissions";
export const GARMIN_REVOKE = "https://apis.garmin.com/wellness-api/rest/user/registration";
export const currentSeconds = () => Math.floor(Date.now() / 1000);

export class PublicError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer"
    }
  });
}
// The fixed app link carries no OAuth code, state, token or identity.
export const GARMIN_APP_RETURN = "com.gamacoraggio.endurostrength://garmin/return";
export function html(message, status = 200, connected = false) {
  const safe = message.replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
  const nonce = randomSecret();
  const script = connected && status === 200
    ? '<script nonce="'+nonce+'">window.location.replace("'+GARMIN_APP_RETURN+'");</script>' : "";
  const title = connected && status === 200 ? "Garmin connected" : "Garmin connection";
  return new Response('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>'+title+' · EnduroStrength</title><style>body{font:1rem system-ui;margin:0;background:#f6f6f7;color:#18181b}main{max-width:28rem;margin:12vh auto;padding:2rem;text-align:center}h1{font-size:1.5rem;margin:0 0 2rem;color:#b84b00}h2{font-size:1.8rem;margin:.8rem 0}p{line-height:1.5;color:#52525b}a{display:block;margin-top:2rem;background:#b84b00;color:white;border-radius:14px;padding:1rem;text-decoration:none;font-weight:700}a:focus-visible{outline:3px solid currentColor;outline-offset:4px}.mark{font-size:2rem;color:#15803d}@media(prefers-color-scheme:dark){body{background:#101012;color:#fafafa}h1{color:#ff7900}p{color:#a1a1aa}a{background:#ff7900;color:#18181b}.mark{color:#30d158}}</style></head><body><main><h1>EnduroStrength</h1>'+(connected && status === 200?'<div class="mark" aria-hidden="true">✓</div>':'')+'<h2>'+title+'</h2><p>'+safe+'</p><a href="'+GARMIN_APP_RETURN+'">Open EnduroStrength</a></main>'+script+'</body></html>', {status,headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff","Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-"+nonce+"'; base-uri 'none'; frame-ancestors 'none'"}});
}
export function handleError(error) {
  return json({error:error instanceof PublicError ? error.message : "Service temporarily unavailable"}, error instanceof PublicError ? error.status : 503);
}
export function requireReady(env,allowWithdrawal=false) {
  if (!allowWithdrawal && env.GARMIN_INTEGRATION_ENABLED !== "true") throw new PublicError("Garmin integration is not yet enabled",503);
  for (const key of ["GARMIN_DB","GARMIN_CLIENT_ID","GARMIN_CLIENT_SECRET","GARMIN_ENCRYPTION_KEY_B64"]) {
    if (!env[key]) throw new PublicError("Garmin integration is not configured",503);
  }
}
// Pages must independently enforce the same bounded pilot as ingestion.
// Withdrawal deliberately does not depend on a still-active pilot.
export function requireOAuthPilot(env,now=currentSeconds()) {
  const preview=new URL(callbackURL(env)).hostname!=="gamacoraggio.com";
  const configured=env.GARMIN_DEPLOYMENT_ENVIRONMENT==="preview"||
    env.GARMIN_PILOT_STAGE!==undefined||env.GARMIN_AUTH_MODE==="source_network_only";
  if(!preview&&!configured) return null;
  const expires=Number(env.GARMIN_PILOT_EXPIRES_AT);
  const digest=env.GARMIN_PILOT_ACCOUNT_SHA256;
  if(!preview||env.GARMIN_DEPLOYMENT_ENVIRONMENT!=="preview"||
    !["controls","activities","wellness"].includes(env.GARMIN_PILOT_STAGE)||
    !/^[a-f0-9]{64}$/.test(digest||"")||
    !Number.isSafeInteger(expires)||expires<=now||expires-now>86400)
    throw new PublicError("Garmin pilot is unavailable",503);
  return {digest,expires,stage:env.GARMIN_PILOT_STAGE};
}
// Permanent production verification is separate from the short, network-only
// preview pilot. The same admission policy must be configured in Pages/Worker.
export function productionAccessSettings(env) {
  if(env.GARMIN_DEPLOYMENT_ENVIRONMENT!=="production") return null;
  if(env.GARMIN_PRODUCTION_ACCESS_MODE==="verification") {
    const raw=env.GARMIN_VERIFICATION_ACCOUNT_SHA256S;
    const digests=typeof raw==="string"?raw.split(","):[];
    if(digests.length<1||digests.length>2||new Set(digests).size!==digests.length||
      !digests.every(x=>/^[a-f0-9]{64}$/.test(x))) return null;
    return {mode:"verification",capacity:digests.length,digests};
  }
  if(env.GARMIN_PRODUCTION_ACCESS_MODE==="starter"&&env.GARMIN_STARTER_LAUNCH_REVIEWED==="true"&&
    /^[1-9][0-9]{0,8}$/.test(env.GARMIN_STARTER_USER_LIMIT||"")) {
    return {mode:"starter",capacity:Number(env.GARMIN_STARTER_USER_LIMIT),digests:[]};
  }
  return null;
}
export async function requireProductionAccount(env,userID) {
  const policy=productionAccessSettings(env);
  if(!policy) throw new PublicError("Garmin production access is not configured",503);
  if(policy.mode==="verification") {
    if(typeof userID!=="string"||!userID) throw new PublicError("Outside verification account",403);
    const digest=Array.from(await sha256(userID),b=>b.toString(16).padStart(2,"0")).join("");
    if(!policy.digests.includes(digest)) throw new PublicError("Outside verification account",403);
  }
}
// Production OAuth requires separate approval. Missing preview config never
// falls back to the production account namespace.
export function requireReviewedOAuthAccess(env,now=currentSeconds()) {
  const pilot=requireOAuthPilot(env,now);
  if(pilot) return pilot;
  if(env.GARMIN_DEPLOYMENT_ENVIRONMENT!=="production"||
    env.GARMIN_PRODUCTION_OAUTH_REVIEWED!=="true"||!productionAccessSettings(env)||
    env.GARMIN_RECOVERY_REVIEWED!=="true"||!retentionPolicy(env,now))
    throw new PublicError("Garmin production authorization is not enabled",503);
  return null;
}
export async function requireOAuthPilotAccount(env,userID,now=currentSeconds()) {
  const pilot=requireOAuthPilot(env,now);
  if(!pilot) {
    await requireProductionAccount(env,userID);
    return;
  }
  if(typeof userID!=="string"||!userID) throw new PublicError("Outside pilot account",403);
  const digest=Array.from(await sha256(userID),b=>b.toString(16).padStart(2,"0")).join("");
  if(digest!==pilot.digest) throw new PublicError("Outside pilot account",403);
}
// One policy for actual deletion, query visibility and consumer replay.
// UTC civil days are used for daily summaries; timestamps for activities.
export function retentionPolicy(env,now=currentSeconds()) {
  if(env.GARMIN_RETENTION_REVIEWED!=="true") return null;
  if(!Number.isSafeInteger(now)||now<=0||
    !/^(?:[1-9]|[12][0-9]|30)$/.test(env.GARMIN_RETENTION_DAYS||""))
    throw new PublicError("Garmin retention configuration is invalid",503);
  const days=Number(env.GARMIN_RETENTION_DAYS),cutoff=now-days*86400;
  return {days,cutoff,day:new Date(cutoff*1000).toISOString().slice(0,10)};
}
// Explicit review for extended normalized daily wellness retention only.
// No activity, raw payload, OAuth or export policy is widened.
export function wellnessRetentionPolicy(env,now=currentSeconds()) {
  const base=retentionPolicy(env,now);
  if(!base || env.GARMIN_LONG_WELLNESS_HISTORY_REVIEWED!=="true" ||
     env.GARMIN_EXTENDED_HISTORY_REVIEWED!=="true" ||
     env.GARMIN_WELLNESS_DISPLAY_REVIEWED!=="true" ||
     env.GARMIN_RECOVERY_REVIEWED!=="true" ||
     !/^(90|365)$/.test(env.GARMIN_WELLNESS_RETENTION_DAYS||"")) return base;
  const days=Number(env.GARMIN_WELLNESS_RETENTION_DAYS);
  const cutoff=now-days*86400;
  const day=new Date((now-(days-1)*86400)*1000).toISOString().slice(0,10);
  return {days,cutoff,day};
}
function bytesToB64(bytes) {
  let value="";
  for(let i=0;i<bytes.length;i+=8192) value+=String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(value).replace(/\+/g,"-").replace(/\//g,"_").replace(/=/g,"");
}
function b64ToBytes(input) {
  const standard=input.replace(/-/g,"+").replace(/_/g,"/");
  return Uint8Array.from(atob(standard+"=".repeat((4-standard.length%4)%4)),c=>c.charCodeAt(0));
}
export function randomSecret(length=32) { return bytesToB64(crypto.getRandomValues(new Uint8Array(length))); }
export async function sha256(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}
export async function deviceHash(request) {
  const header = request.headers.get("Authorization") || "";
  const m = /^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(header);
  if (!m) throw new PublicError("This device is not authorized",401);
  const digest = await sha256(m[1]);
  return Array.from(digest,b=>b.toString(16).padStart(2,"0")).join("");
}
async function encryptionKey(env) {
  const data = b64ToBytes(env.GARMIN_ENCRYPTION_KEY_B64);
  if(data.length !== 32) throw new PublicError("Encryption key is not configured correctly",503);
  return crypto.subtle.importKey("raw",data,{name:"AES-GCM"},false,["encrypt","decrypt"]);
}
export async function seal(env,plaintext) {
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const ciphertext=await crypto.subtle.encrypt({name:"AES-GCM",iv},await encryptionKey(env),encoder.encode(plaintext));
  return "v1."+bytesToB64(iv)+"."+bytesToB64(new Uint8Array(ciphertext));
}
export async function unseal(env,sealed) {
  const parts=sealed.split(".");
  if(parts.length!==3||parts[0]!=="v1") throw new PublicError("Unable to decrypt stored credentials",503);
  const raw=await crypto.subtle.decrypt({name:"AES-GCM",iv:b64ToBytes(parts[1])},await encryptionKey(env),b64ToBytes(parts[2]));
  return new TextDecoder().decode(raw);
}
export async function pkceChallenge(verifier) { return bytesToB64(await sha256(verifier)); }
export async function tokenRequest(env,fields) {
  const response=await fetch(GARMIN_TOKEN,{
    method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},
    body:new URLSearchParams({...fields,client_id:env.GARMIN_CLIENT_ID,client_secret:env.GARMIN_CLIENT_SECRET}).toString()
  });
  if(!response.ok) throw new PublicError("Garmin authorization could not be completed",502);
  const data=await response.json();
  if(typeof data.access_token!=="string"||typeof data.refresh_token!=="string") throw new PublicError("Garmin returned incomplete credentials",502);
  return data;
}
export async function garminAuthorized(url,accessToken,method="GET") {
  const operation=url===GARMIN_USER_ID ? "identity lookup" :
    url===GARMIN_PERMISSIONS ? "permission lookup" :
    url===GARMIN_REVOKE ? "disconnection" : "API request";
  let response;
  try {
    response=await fetch(url,{
      method,headers:{"Authorization":"Bearer "+accessToken,"Accept":"application/json"}
    });
  } catch {
    // Do not surface the upstream URL, response body, token or network details.
    throw new PublicError("Garmin "+operation+" could not reach Garmin (network error).",502);
  }
  if(!response.ok) {
    const status=Number.isInteger(response.status) && response.status>=400 && response.status<=599
      ? String(response.status) : "unknown";
    // The stage and numeric status are enough to diagnose permissions/availability.
    // Never include Garmin's response body, which could contain user information.
    throw new PublicError("Garmin "+operation+" failed (HTTP "+status+").",502);
  }
  if(method==="DELETE") return null;
  try { return await response.json(); }
  catch { throw new PublicError("Garmin "+operation+" returned invalid JSON.",502); }
}
export async function connected(env,hash) {
  return env.GARMIN_DB.prepare("SELECT * FROM garmin_connections WHERE device_hash = ?").bind(hash).first();
}
// A negative access expiry is a durable refresh claim, not an expiry time.
// No automatic lease stealing: if the upstream result is ambiguous, the old
// refresh token may already have been rotated. Reauthorize instead of retrying.
// This protects concurrent refreshes without requiring a schema change.
export async function validAccessToken(env,connection) {
  if(connection.access_expires_at===-1) throw new PublicError("Garmin refresh is pending or interrupted; reconnect if it does not resolve",409);
  if(connection.access_expires_at>currentSeconds()+600) return unseal(env,connection.access_ciphertext);
  if(!connection.refresh_ciphertext || (connection.refresh_expires_at && connection.refresh_expires_at<=currentSeconds())) throw new PublicError("Garmin authorization expired; reconnect your account",401);
  const refresh=await unseal(env,connection.refresh_ciphertext);
  const claim=await env.GARMIN_DB.prepare(
    "UPDATE garmin_connections SET access_expires_at=-1 WHERE device_hash=? AND garmin_user_id=? AND access_expires_at=? AND refresh_ciphertext=? AND access_ciphertext=? AND updated_at=? AND NOT EXISTS (SELECT 1 FROM garmin_connections WHERE garmin_user_id=? AND access_expires_at=-1)"
  ).bind(connection.device_hash,connection.garmin_user_id,connection.access_expires_at,connection.refresh_ciphertext,connection.access_ciphertext,connection.updated_at,connection.garmin_user_id).run();
  if(claim.meta?.changes!==1) throw new PublicError("Garmin connection changed or refresh is already pending; check the connection again",409);
  // Do not release an ambiguous claim after a timeout, rejected response or
  // failed database write. A successful same-installation reauthorization
  // replaces the claimed row; an old in-flight refresh must not overwrite it.
  const token=await tokenRequest(env,{grant_type:"refresh_token",refresh_token:refresh});
  const now=currentSeconds();
  const expires=Number(token.expires_in??3600);
  const refreshExpires=token.refresh_token_expires_in==null?null:Number(token.refresh_token_expires_in);
  if(!Number.isSafeInteger(expires)||expires<=0||expires>31536000||
     (refreshExpires!==null&&(!Number.isSafeInteger(refreshExpires)||refreshExpires<=0||refreshExpires>31536000))) throw new PublicError("Garmin returned invalid credential expiry; reconnect your account",502);
  const saved=await env.GARMIN_DB.prepare(
    "UPDATE garmin_connections SET access_ciphertext=?,refresh_ciphertext=?,access_expires_at=?,refresh_expires_at=?,updated_at=MAX(updated_at+1,?) WHERE device_hash=? AND garmin_user_id=? AND access_expires_at=-1 AND refresh_ciphertext=? AND access_ciphertext=? AND updated_at=?"
  ).bind(
    await seal(env,token.access_token),await seal(env,token.refresh_token),
    now+expires,refreshExpires===null?connection.refresh_expires_at:now+refreshExpires,
    now,connection.device_hash,connection.garmin_user_id,connection.refresh_ciphertext,connection.access_ciphertext,connection.updated_at
  ).run();
  if(saved.meta?.changes!==1) throw new PublicError("Garmin connection changed during refresh; reconnect your account",409);
  return token.access_token;
}
export async function deleteExpiredFlows(env) {
  await env.GARMIN_DB.prepare("DELETE FROM garmin_oauth_flows WHERE expires_at < ?").bind(currentSeconds()).run();
}
// Shared secret in callback URL, since Garmin only receives a URL configuration.
// Do not log query strings, and restrict route via Cloudflare WAF/rate-limits.
export async function authenticateWebhook(request,env) {
  const expected=env.GARMIN_WEBHOOK_TOKEN;
  const presented=new URL(request.url).searchParams.get("key") || "";
  if(!expected||expected.length<40||presented.length<40) throw new PublicError("Unauthorized",401);
  const a=await sha256(expected), b=await sha256(presented);
  let diff=0; for(let i=0;i<a.length;i++) diff |= a[i]^b[i];
  if(diff!==0) throw new PublicError("Unauthorized",401);
}
export function safePositiveNumber(value,max=86400) {
  return typeof value==="number" && Number.isFinite(value) && value>=0 && value<=max ? value : null;
}
