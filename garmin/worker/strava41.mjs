const host="https://gamacoraggio.com";
const hex=b=>Array.from(new Uint8Array(b),x=>x.toString(16).padStart(2,"0")).join("");
export const hash=async s=>hex(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s)));
const random=()=>hex(crypto.getRandomValues(new Uint8Array(32)));
const valid=s=>typeof s==="string"&&/^[a-f0-9]{64}$/.test(s);
const headers={"X-ES-Revision":"51","Cache-Control":"no-store","Referrer-Policy":"no-referrer"};

const readScope="activity:read,read";
const writeScope="activity:read_all,activity:write,read";
const scopeKey=s=>typeof s==="string"?s.split(/[, ]+/).filter(Boolean).sort().join(","):"";
const modeForScope=s=>scopeKey(s)===readScope?"read":
  [writeScope,"activity:read,activity:read_all,activity:write,read"].includes(scopeKey(s))?"upload":null;
const sportKey=s=>typeof s==="string"?s.toLowerCase().replace(/[^a-z]/g,""):"";
export function sameExport(a, workout){
 const t=Date.parse(a.start_date), start=Date.parse(workout.start), duration=Number(workout.elapsed), elapsed=a.elapsed_time;
 if(!Number.isFinite(t)||!Number.isSafeInteger(elapsed)||elapsed<=0||sportKey(a.sport_type||a.type)!==sportKey(workout.sport))return false;
 const drift=Math.abs(t-start)/1000, endDrift=Math.abs(t+elapsed*1000-start-duration*1000)/1000;
 const overlap=(Math.min(t+elapsed*1000,start+duration*1000)-Math.max(t,start))/1000;
 if(workout.sport==="WeightTraining")return drift<=300&&endDrift<=300&&Math.abs(elapsed-duration)<=300&&overlap>=.9*Math.max(elapsed,duration);
 return drift<=120&&endDrift<=180&&Math.abs(elapsed-duration)<=Math.max(60,Math.min(180,duration*.08))&&overlap>=.9*Math.max(elapsed,duration);
}
function validWorkout(w,now){
 return typeof w.workoutID==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(w.workoutID)&&
 ["WeightTraining","Workout"].includes(w.sport)&&w.name===(w.sport==="WeightTraining"?"EnduroStrength · Strength":"EnduroStrength · Workout")&&
 typeof w.start==="string"&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/.test(w.start)&&
 Number.isFinite(Date.parse(w.start))&&Date.parse(w.start)>0&&typeof w.elapsed==="string"&&/^\d{1,5}$/.test(w.elapsed)&&
 Number(w.elapsed)>0&&Number(w.elapsed)<=86400&&Date.parse(w.start)+Number(w.elapsed)*1000<=now+1000&&w.visibility==="only_me";
}
const fail=(status=400)=>Response.json({error:"pilot unavailable"},{status,headers});
// Limit decoded bytes even if Content-Length is missing or compressed.
export async function limitedJSON42(response,limit){
 const reader=response.body.getReader(), decoder=new TextDecoder("utf-8",{fatal:true});
 let used=0, text="";
 try{
  for(;;){
   const {done,value}=await reader.read();
   if(done)break;
   used+=value.byteLength;
   if(used>limit){await reader.cancel();throw Error("Provider response too large");}
   text+=decoder.decode(value,{stream:true});
  }
  return JSON.parse(text+decoder.decode());
 }finally{try{reader.releaseLock()}catch{}}
}
// The device stores only an opaque, seat-bound grant in its Keychain.
async function grant44(env,seat,value,open=false){
 const enc=new TextEncoder();
 const material=await crypto.subtle.importKey("raw",enc.encode(env.STRAVA_PEPPER),"HKDF",false,["deriveKey"]);
 const key=await crypto.subtle.deriveKey({name:"HKDF",hash:"SHA-256",salt:enc.encode(seat),info:enc.encode("EnduroStrength Strava auto v1")},material,{name:"AES-GCM",length:256},false,["decrypt","encrypt"]);
 if(open){
  const bytes=Uint8Array.from(atob(value),x=>x.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:"AES-GCM",iv:bytes.slice(0,12)},key,bytes.slice(12))));
 }
 const iv=crypto.getRandomValues(new Uint8Array(12));
 const bytes=await crypto.subtle.encrypt({name:"AES-GCM",iv},key,enc.encode(JSON.stringify(value)));
 return btoa(String.fromCharCode(...iv,...new Uint8Array(bytes)));
}
export default {
 async scheduled(_,env){await env.GARMIN_DB.prepare("DELETE FROM es_strava_attempts WHERE expires<=?").bind(Date.now()).run()},
 async fetch(req,env){
  let stage="S00";
  const unavailable=()=>Response.json({error:"pilot unavailable"},{status:503,headers:{...headers,"X-ES-Stage":stage}});
  try{
   const url=new URL(req.url), q=url.searchParams, now=Date.now();
   if(url.origin!==host||!env.STRAVA_INVITES||!env.STRAVA_SECRET||!env.STRAVA_PEPPER)return unavailable();
   const db=(sql,...args)=>env.GARMIN_DB.prepare(sql).bind(...args);
   if(url.pathname==="/endurostrength/api/strava/callback"&&req.method==="GET"){
    const state=q.get("state"),code=q.get("code"),mode=modeForScope(q.get("scope"));
    if(!valid(state)||!code||code.length>512||q.has("error")||!mode||(mode==="upload"&&env.STRAVA_EXPORT41!=="YES"))
     return new Response("Authorization canceled or permissions changed. Close this page and retry in EnduroStrength.",{headers,status:400});
    const ticket=random();
    if(!await db("UPDATE es_strava_attempts SET proof=? WHERE state=? AND proof IS NULL AND expires>? RETURNING state",await hash(ticket+code+":"+mode),state,now).first())return fail();
    const dest=new URL("com.gamacoraggio.endurostrength://oauth/strava");
    dest.search=new URLSearchParams({ticket,state,code}).toString();
    return new Response(null,{status:302,headers:{...headers,Location:dest.href}});
   }
   if(req.method!=="POST"||Number(req.headers.get("content-length")??0)>4096)return fail();
   const invite=req.headers.get("Authorization")?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
   const list=JSON.parse(env.STRAVA_INVITES);
   if(!invite||!Array.isArray(list)||list.length>10||!list.every(valid))return fail(403);
   const binding=await hash(invite);
   const beta=!list.includes(binding);
   let seat=binding;
   const approved=new Set((env.STRAVA_ATHLETES49||"").split(",").map(x=>x.trim()).filter(x=>/^[1-9][0-9]{0,15}$/.test(x)));
   if(beta && (req.headers.get("X-ES-Pilot")!=="49" || !approved.size || approved.size>10))return fail(403);
   if(!req.body)return fail();
   const reader=req.body.getReader(),chunks=[];let received=0;
   for(;;){const {value,done}=await reader.read();if(done)break;received+=value.byteLength;
    if(received>4096){await reader.cancel();return fail();}chunks.push(value);}
   const bytes=new Uint8Array(received);let offset=0;
   for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
   const body=JSON.parse(new TextDecoder().decode(bytes));
   // Reject unknown or nested data at the boundary, including exercise results.
   if(!body||typeof body!=="object"||Array.isArray(body)||Object.values(body).some(v=>typeof v!=="string"))return fail();
   const summary=["workoutID","name","sport","start","elapsed","visibility"];
   const allowed=url.pathname==="/endurostrength/api/strava/begin"?["challenge"]:
     url.pathname==="/endurostrength/api/strava/sync"?["grant"]:
     url.pathname==="/endurostrength/api/strava/auto"?["grant","operation",...summary]:
     url.pathname==="/endurostrength/api/strava/exchange"?["state","verifier","ticket","code","remember","link","operation",...summary]:[];
   if(Object.keys(body).some(k=>!allowed.includes(k)))return fail();
   const {challenge,state,verifier,ticket,code}=body;
   const mode=body.operation==="upload"?"upload":"read";
   if(body.operation!==undefined&&body.operation!=="upload")return fail();
   if(url.pathname==="/endurostrength/api/strava/begin"&&valid(challenge)){
    const nonce=random();
    if(beta){
     // Bound outstanding unauthenticated attempts independently of legacy access.
     const result=await db("INSERT INTO es_strava_attempts(state,seat,challenge,expires) SELECT ?,?,?,? WHERE (SELECT count(*) FROM es_strava_attempts WHERE expires>?)<40",nonce,seat,challenge,now+300000,now).run();
     if(!(result.meta?.changes??result.changes))return fail(429);
     return Response.json({state:nonce},{headers});
    }
    await db("INSERT INTO es_strava_attempts(state,seat,challenge,expires) VALUES(?,?,?,?)",nonce,seat,challenge,now+300000).run();
    return Response.json({state:nonce},{headers});
   }
   const link=body.link==="yes"&&mode==="upload";
   if(url.pathname==="/endurostrength/api/strava/exchange" &&
      (link||mode==="read") && summary.some(k=>Object.hasOwn(body,k)))return fail();
   const auto=url.pathname==="/endurostrength/api/strava/auto";
   const sync=url.pathname==="/endurostrength/api/strava/sync";
   let token,athlete,grant;
   stage="S20"; if(auto||sync){
    if(sync&&(mode!=="read"||typeof body.grant!=="string"||Object.keys(body).length!==1))return fail(403);
    if(auto&&(mode!=="upload"||link||env.STRAVA_EXPORT41!=="YES"||!validWorkout(body,now)||typeof body.grant!=="string"))return fail(403);
    let session;
    try {session=await grant44(env,seat,body.grant,true)}catch{return fail(403)}
    if(beta){
     if(!approved.has(String(session.id))||!valid(session.seat49))return fail(403);
     seat=session.seat49;
    }else if(session.seat49)return fail(403);
    if(auto&&session.readOnly)return fail(403);
    athlete=session.athlete;
    if(session.until<=now||!await db("SELECT seat FROM es_strava_seats WHERE seat=? AND athlete=?",seat,athlete).first())return fail(403);
    const response=await fetch("https://www.strava.com/api/v3/oauth/token",{method:"POST",redirect:"manual",headers:{Accept:"application/json","Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({client_id:"304163",client_secret:env.STRAVA_SECRET.trim(),refresh_token:session.refresh,grant_type:"refresh_token"}).toString()});
    if(!response.ok)return fail([400,401,403].includes(response.status)?403:response.status===429?429:502);
    token=await limitedJSON42(response,65536);
    if(!token.refresh_token||!token.access_token)return fail(502);
    token.athlete={id:session.id};
    grant=await grant44(env,binding,{...session,refresh:token.refresh_token});
   }else{
   if(url.pathname!=="/endurostrength/api/strava/exchange"||![state,ticket,verifier].every(valid)||typeof code!=="string"||!code||code.length>512)return fail();
   if(mode==="upload"&&(env.STRAVA_EXPORT41!=="YES"||(!link&&!validWorkout(body,now))))return fail(403);
   stage="S10"; const consumed=await db("DELETE FROM es_strava_attempts WHERE state=? AND seat=? AND challenge=? AND proof=? AND expires>?",state,seat,await hash(verifier),await hash(ticket+code+":"+mode),now).run();
   if((consumed.meta?.changes??consumed.changes)!==1)return fail(403);
   stage="S30"; const options={method:"POST",redirect:"manual",headers:{Accept:"application/json","Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({client_id:"304163",client_secret:env.STRAVA_SECRET.trim(),code,grant_type:"authorization_code"}).toString()};
   let r;
   try {
    r=await fetch("https://www.strava.com/api/v3/oauth/token",options);
   } catch(e) {
    const m=String(e?.message||"");
    stage=/dns|resolve host/i.test(m)?"S34":/tls|ssl|certificate/i.test(m)?"S35":/subrequest/i.test(m)?"S36":e instanceof TypeError?"S31":"S32";
    return unavailable();
   }
   if(r.status>=300&&r.status<400){stage="S33";return unavailable()}
   if(!r.ok){
    if(r.status===429)return fail(429);
    stage=({400:"S40",401:"S41",403:"S42"})[r.status] || (r.status>=500?"S43":"S44");
    if(r.status===400||r.status===401){
     try{
      const err=await limitedJSON42(r,8192);
      const fields=Array.isArray(err?.errors)?err.errors.map(x=>x?.field):[];
      if(fields.includes("client_secret")||fields.includes("client_id"))stage="S45";
      else if(fields.includes("code"))stage="S46";
      else if(err?.error==="invalid_client" || (Array.isArray(err?.errors)&&err.errors.some(x=>/^client|^application/i.test(String(x?.resource)))))stage="S60";
      else if(err?.error==="invalid_grant")stage="S61";
      else if(/authorization error/i.test(String(err?.message)))stage="S62";
      else if(r.status===401)stage="S63";
     }catch{stage=/text\/html/i.test(r.headers.get("content-type")||"")?"S64":"S65"}
    }
    return unavailable();
   }
   stage="S12"; token=await limitedJSON42(r,65536);
   if(!Number.isSafeInteger(token.athlete?.id)||typeof token.access_token!=="string"||!token.access_token){stage="S47";return unavailable()}
   if(token.scope!==undefined&&modeForScope(token.scope)!==mode)return fail(403);
   stage="S13"; athlete=await hash(env.STRAVA_PEPPER+":"+token.athlete.id);
   if(beta){
    if(!approved.has(String(token.athlete.id)))return fail(403);
    const existing=await db("SELECT seat FROM es_strava_seats WHERE athlete=?",athlete).first();
    seat=existing?.seat??await hash("pilot49:"+athlete);
    if(!existing&&(await db("SELECT count(*) AS n FROM es_strava_seats").first()).n>=10)return fail(409);
   }
   stage="S14";
   try { await db("INSERT OR IGNORE INTO es_strava_seats VALUES(?,?)",seat,athlete).run(); }
   catch(e){if(beta&&/\bfull\b/.test(String(e?.message)))return fail(409);throw e}
   stage="S15"; if(!await db("SELECT seat FROM es_strava_seats WHERE seat=? AND athlete=?",seat,athlete).first())return fail(403);
    stage="S16"; if(link||(mode==="read"&&body.remember==="yes")){
      if(!token.refresh_token)return fail(502);
      grant=await grant44(env,binding,{readOnly:!link,...(beta?{seat49:seat}:{}),athlete,id:token.athlete.id,refresh:token.refresh_token,until:now+90*86400000});
      if(link)return Response.json({grant},{headers});
    }
   }
   const result=uploadStatus=>Response.json({uploadStatus,grant},{headers});
   if(mode==="upload"){
    stage="S21"; const workoutHash=await hash(env.STRAVA_PEPPER+":"+seat+":"+body.workoutID);
    const previous=await db("SELECT status FROM es_strava_exports41 WHERE seat=? AND workout_hash=?",seat,workoutHash).first();
    if(previous)return result(previous.status==="pending"?"pending":"duplicate");
    // Broad read scope is used only for an owner-specific duplicate check, not
    // to return private records to the app or export them to other providers.
    const start=Math.floor(Date.parse(body.start)/1000);
    const query=new URLSearchParams({after:String(start-(auto?86400:301)),before:String(start+301),per_page:"100",page:"1"});
    const recent=await fetch("https://www.strava.com/api/v3/athlete/activities?"+query,{headers:{Authorization:"Bearer "+token.access_token},redirect:"manual"});
    if(!recent.ok)return result("unavailable");
    const rows=await limitedJSON42(recent,2097152);
    if(!Array.isArray(rows)||rows.length>=100||rows.some(a=>a.athlete?.id!==token.athlete.id))return result("unavailable");
    const status=rows.some(a=>sameExport(a,body)||(auto&&["weighttraining","workout","yoga","pilates","crossfit"].includes(sportKey(a.sport_type||a.type))&&Date.parse(a.start_date)/1000<=start+300&&Date.parse(a.start_date)/1000+Number(a.elapsed_time)>=start+Number(body.elapsed)-300&&Date.parse(a.start_date)/1000<start+Number(body.elapsed)&&Date.parse(a.start_date)/1000+Number(a.elapsed_time)>start))?"duplicate":"pending";
    // Atomic claim across all devices. An uncertain result remains pending;
    // never blindly retry a non-idempotent external creation.
    const claim=await db("INSERT OR IGNORE INTO es_strava_exports41 VALUES(?,?,?,?) RETURNING status",seat,workoutHash,status,now).first();
    if(!claim){const current=await db("SELECT status FROM es_strava_exports41 WHERE seat=? AND workout_hash=?",seat,workoutHash).first();return result(current?.status==="pending"?"pending":"duplicate");}
    if(status==="duplicate")return result("duplicate");
    try {
     const upload=await fetch("https://www.strava.com/api/v3/activities",{method:"POST",redirect:"manual",
       headers:{Authorization:"Bearer "+token.access_token},body:new URLSearchParams({
       name:body.name,sport_type:body.sport,start_date_local:body.start,elapsed_time:body.elapsed,visibility:"only_me"})});
     if(!upload.ok)return result("pending");
     const created=await limitedJSON42(upload,524288);
     if(!Number.isSafeInteger(created.id)||created.athlete?.id!==token.athlete.id)return result("pending");
     await db("UPDATE es_strava_exports41 SET status='created' WHERE seat=? AND workout_hash=?",seat,workoutHash).run();
     return Response.json({uploadStatus:created.visibility==="only_me"?"created":"privacy",
       activityID:String(created.id),grant},{headers});
    }catch{return result("pending");}
   }
   // Persist the rotated grant even when the subsequent activities read fails.
   try {
   stage="S17"; const a=await fetch("https://www.strava.com/api/v3/athlete/activities?per_page=10",{headers:{Authorization:"Bearer "+token.access_token},redirect:"manual"});
   if(!a.ok){
    if(grant)return Response.json({grant,readError:a.status},{headers});
    if(a.status===429)return fail(429);
    stage=({401:"S51",403:"S52"})[a.status] || (a.status>=500?"S53":a.status>=300&&a.status<400?"S54":"S55");
    return unavailable();
   }
   stage="S18"; const rows=await limitedJSON42(a,524288);
   if(!Array.isArray(rows)||rows.length>10){stage="S56";throw Error("activities")}
   stage="S19"; const activities=rows.filter(x=>x.athlete?.id===token.athlete.id&&x.visibility==="everyone"&&Number.isSafeInteger(x.id)
    &&typeof(x.sport_type||x.type)==="string"&&(x.sport_type||x.type).length<100&&x.start_date?.length<=64&&Number.isSafeInteger(x.moving_time)&&x.moving_time>=0&&Number.isFinite(Date.parse(x.start_date)))
    .map(x=>({id:String(x.id),sport:x.sport_type||x.type,seconds:x.moving_time,date:x.start_date,
     ...(Number.isSafeInteger(x.elapsed_time)&&x.elapsed_time>0?{elapsedSeconds:x.elapsed_time}:{}),
     ...(typeof x.device_name==="string"?{deviceName:x.device_name.slice(0,100)}:{})}));
   return Response.json({activities,grant},{headers});
   }catch{
    return grant?Response.json({grant,readError:502},{headers}):unavailable();
   }
  }catch{return unavailable()}
 }
}
