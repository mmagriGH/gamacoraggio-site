const host="https://gamacoraggio.com";
const hex=b=>Array.from(new Uint8Array(b),x=>x.toString(16).padStart(2,"0")).join("");
export const hash=async s=>hex(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s)));
const random=()=>hex(crypto.getRandomValues(new Uint8Array(32)));
const valid=s=>typeof s==="string"&&/^[a-f0-9]{64}$/.test(s);
const headers={"Cache-Control":"no-store","Referrer-Policy":"no-referrer"};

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
   if(used>limit)throw Error("Provider response too large");
   text+=decoder.decode(value,{stream:true});
  }
  return JSON.parse(text+decoder.decode());
 }finally{await reader.cancel();}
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
  try{
   const url=new URL(req.url), q=url.searchParams, now=Date.now();
   if(url.origin!==host||!env.STRAVA_INVITES||!env.STRAVA_SECRET||!env.STRAVA_PEPPER)return fail(503);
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
   const seat=await hash(invite);
   if(!list.includes(seat))return fail(403);
   if(!req.body)return fail();
   const reader=req.body.getReader(),chunks=[];let received=0;
   for(;;){const {value,done}=await reader.read();if(done)break;received+=value.byteLength;
    if(received>4096){await reader.cancel();return fail();}chunks.push(value);}
   const bytes=new Uint8Array(received);let offset=0;
   for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
   const body=JSON.parse(new TextDecoder().decode(bytes));
   const {challenge,state,verifier,ticket,code}=body;
   const mode=body.operation==="upload"?"upload":"read";
   if(body.operation!==undefined&&body.operation!=="upload")return fail();
   if(url.pathname==="/endurostrength/api/strava/begin"&&valid(challenge)){
    const nonce=random();
    await db("INSERT INTO es_strava_attempts(state,seat,challenge,expires) VALUES(?,?,?,?)",nonce,seat,challenge,now+300000).run();
    return Response.json({state:nonce},{headers});
   }
   const link=body.link==="yes"&&mode==="upload";
   const auto=url.pathname==="/endurostrength/api/strava/auto";
   let token,athlete,grant;
   if(auto){
    if(mode!=="upload"||link||env.STRAVA_EXPORT41!=="YES"||!validWorkout(body,now)||typeof body.grant!=="string")return fail(403);
    let session;
    try {session=await grant44(env,seat,body.grant,true)}catch{return fail(403)}
    athlete=session.athlete;
    if(session.until<=now||!await db("SELECT seat FROM es_strava_seats WHERE seat=? AND athlete=?",seat,athlete).first())return fail(403);
    const response=await fetch("https://www.strava.com/oauth/token",{method:"POST",redirect:"error",body:new URLSearchParams({client_id:"304163",client_secret:env.STRAVA_SECRET,refresh_token:session.refresh,grant_type:"refresh_token"})});
    if(!response.ok)return fail(response.status===400?403:502);
    token=await limitedJSON42(response,65536);
    if(!token.refresh_token||!token.access_token)return fail(502);
    token.athlete={id:session.id};
    grant=await grant44(env,seat,{...session,refresh:token.refresh_token});
   }else{
   if(url.pathname!=="/endurostrength/api/strava/exchange"||![state,ticket,verifier].every(valid)||typeof code!=="string"||!code||code.length>512)return fail();
   if(mode==="upload"&&(env.STRAVA_EXPORT41!=="YES"||(!link&&!validWorkout(body,now))))return fail(403);
   if(!await db("DELETE FROM es_strava_attempts WHERE state=? AND seat=? AND challenge=? AND proof=? AND expires>? RETURNING state",state,seat,await hash(verifier),await hash(ticket+code+":"+mode),now).first())return fail(403);
   const r=await fetch("https://www.strava.com/oauth/token",{method:"POST",redirect:"error",body:new URLSearchParams({client_id:"304163",client_secret:env.STRAVA_SECRET,code,grant_type:"authorization_code"})});
   if(!r.ok)return fail(502);
   token=await limitedJSON42(r,65536);
   if(!Number.isSafeInteger(token.athlete?.id)||typeof token.access_token!=="string"||!token.access_token)return fail(502);
   if(token.scope!==undefined&&modeForScope(token.scope)!==mode)return fail(403);
   athlete=await hash(env.STRAVA_PEPPER+":"+token.athlete.id);
   await db("INSERT OR IGNORE INTO es_strava_seats VALUES(?,?)",seat,athlete).run();
   if(!await db("SELECT seat FROM es_strava_seats WHERE seat=? AND athlete=?",seat,athlete).first())return fail(403);
    if(link){
      if(!token.refresh_token)return fail(502);
      return Response.json({grant:await grant44(env,seat,{athlete,id:token.athlete.id,refresh:token.refresh_token,until:now+90*86400000})},{headers});
    }
   }
   const result=uploadStatus=>Response.json({uploadStatus,grant},{headers});
   if(mode==="upload"){
    const workoutHash=await hash(env.STRAVA_PEPPER+":"+seat+":"+body.workoutID);
    const previous=await db("SELECT status FROM es_strava_exports41 WHERE seat=? AND workout_hash=?",seat,workoutHash).first();
    if(previous)return result(previous.status==="pending"?"pending":"duplicate");
    // Broad read scope is used only for an owner-specific duplicate check, not
    // to return private records to the app or export them to other providers.
    const start=Math.floor(Date.parse(body.start)/1000);
    const query=new URLSearchParams({after:String(start-(auto?86400:301)),before:String(start+301),per_page:"100",page:"1"});
    const recent=await fetch("https://www.strava.com/api/v3/athlete/activities?"+query,{headers:{Authorization:"Bearer "+token.access_token},redirect:"error"});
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
     const upload=await fetch("https://www.strava.com/api/v3/activities",{method:"POST",redirect:"error",
       headers:{Authorization:"Bearer "+token.access_token},body:new URLSearchParams({
       name:body.name,sport_type:body.sport,start_date_local:body.start,elapsed_time:body.elapsed,visibility:"only_me"})});
     if(!upload.ok)return result("pending");
     const created=await limitedJSON42(upload,524288);
     if(!Number.isSafeInteger(created.id)||created.athlete?.id!==token.athlete.id)return result("pending");
     await db("UPDATE es_strava_exports41 SET status='created' WHERE seat=? AND workout_hash=?",seat,workoutHash).run();
     return result("created");
    }catch{return result("pending");}
   }
   const a=await fetch("https://www.strava.com/api/v3/athlete/activities?per_page=10",{headers:{Authorization:"Bearer "+token.access_token},redirect:"error"});
   if(!a.ok)return fail(a.status===429?429:502);
   const rows=await limitedJSON42(a,524288);
   if(!Array.isArray(rows)||rows.length>10)return fail(502);
   const activities=rows.filter(x=>x.athlete?.id===token.athlete.id&&x.visibility==="everyone"&&Number.isSafeInteger(x.id)
    &&typeof(x.sport_type||x.type)==="string"&&(x.sport_type||x.type).length<100&&x.start_date?.length<=64&&Number.isSafeInteger(x.moving_time)&&x.moving_time>=0&&Number.isFinite(Date.parse(x.start_date)))
    .map(x=>({id:String(x.id),sport:x.sport_type||x.type,seconds:x.moving_time,date:x.start_date,
     ...(Number.isSafeInteger(x.elapsed_time)&&x.elapsed_time>0?{elapsedSeconds:x.elapsed_time}:{}),
     ...(typeof x.device_name==="string"?{deviceName:x.device_name.slice(0,100)}:{})}));
   return Response.json({activities},{headers});
  }catch{return fail(503)}
 }
}
