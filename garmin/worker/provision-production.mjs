// Run from an authenticated owner's Mac. No API token or secret is printed.
import {spawnSync} from "node:child_process";
import {readFileSync,writeFileSync,existsSync} from "node:fs";
import {fileURLToPath,pathToFileURL} from "node:url";
import {resolve} from "node:path";
export const names=Object.freeze({
  worker:"endurostrength-garmin-ingestion-production",
  database:"endurostrength-garmin-production",
  queue:"endurostrength-production-delivery",
  dlq:"endurostrength-production-delivery-failed"
});
const root=fileURLToPath(new URL("../../",import.meta.url));
const example="garmin/worker/wrangler.production.example.jsonc";
const local="garmin/worker/wrangler.production.local.jsonc";
const placeholder="00000000-0000-0000-0000-000000000000";
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function disabledConfig(template,databaseID,accountID) {
  if(!uuid.test(databaseID)||databaseID===placeholder||!(/^[a-f0-9]{32}$/i.test(accountID))) throw Error("Invalid database or account ID");
  const config=JSON.parse(template.split("\n").filter(line=>!line.trimStart().startsWith("//")).join("\n"));
  if(config.name!==names.worker||config.main!=="transport.mjs"||
    config.workers_dev!==false||config.preview_urls!==false||config.route||config.routes||
    config.d1_databases?.length!==1||config.d1_databases[0].database_name!==names.database||
    config.d1_databases[0].database_id!==placeholder||
    config.queues?.producers?.length!==1||config.queues.producers[0].queue!==names.queue||
    config.queues?.consumers?.length!==1||config.queues.consumers[0].queue!==names.queue||
    config.queues.consumers[0].dead_letter_queue!==names.dlq||
    config.vars?.GARMIN_PUSH_ENABLED!=="false"||config.vars.GARMIN_PRODUCTION_ACCESS_MODE!=="disabled"||
    Object.entries(config.vars).some(([key,value])=>/REVIEWED$/.test(key)&&value!=="false")||
    Object.keys(config.vars).some(key=>key.includes("PILOT")||/KEY_B64|SECRET|TOKEN/.test(key)))
    throw Error("Production example is not the expected disabled isolated template");
  config.account_id=accountID;
  config.d1_databases[0].database_id=databaseID;
  return config;
}
export function parseArguments(args) {
  const out={apply:false,account:null,location:null,confirmNewWorker:false};
  for(let i=0;i<args.length;i++){
    const arg=args[i];
    if(arg==="--apply"&&!out.apply) out.apply=true;
    else if(arg==="--confirm-new-worker"&&!out.confirmNewWorker) out.confirmNewWorker=true;
    else if(arg==="--account"&&!out.account) out.account=args[++i];
    else if(arg==="--location"&&!out.location) out.location=args[++i];
    else throw Error("Usage: provision-production.mjs [--account ACCOUNT_ID] [--apply --location enam]");
  }
  if(out.account&&!/^[a-f0-9]{32}$/i.test(out.account)) throw Error("Invalid Cloudflare account ID");
  if(out.location&&!["wnam","enam","weur","eeur","apac","oc"].includes(out.location)) throw Error("Invalid D1 location hint");
  if(out.apply&&(!out.account||!out.location||!out.confirmNewWorker)) throw Error("Apply requires account ID, reviewed D1 location hint, and --confirm-new-worker after checking the dashboard");
  return out;
}
function run() {
  const options=parseArguments(process.argv.slice(2));
  const account=options.account||process.env.CLOUDFLARE_ACCOUNT_ID;
  if(!account||!(/^[a-f0-9]{32}$/i.test(account))) throw Error("Pass --account to select the correct Cloudflare account");
  if(process.env.CLOUDFLARE_ACCOUNT_ID&&process.env.CLOUDFLARE_ACCOUNT_ID!==account) throw Error("Account selection mismatch");
  // Use a pinned Wrangler release and explicit config path. Never let CLI
  // generate or overwrite the root Pages configuration.
  function wr(args,{capture=false,config=example}={}) {
    console.log("wrangler "+args.join(" "));
    const child=spawnSync("npx",["--yes","wrangler@4.173.1",...args,"--config",config],{
      cwd:root,env:{...process.env,CLOUDFLARE_ACCOUNT_ID:account,CI:"true",WRANGLER_SEND_METRICS:"false"},
      encoding:"utf8",stdio:capture?["ignore","pipe","inherit"]:"inherit",maxBuffer:4*1024*1024
    });
    if(child.error||child.status!==0) throw Error("Wrangler command failed; stop and review inventory before resuming");
    return capture?child.stdout:"";
  }
  const dbs=()=> {
    const rows=JSON.parse(wr(["d1","list","--json"],{capture:true}));
    if(!Array.isArray(rows)) throw Error("Unexpected D1 inventory format");
    return rows;
  };
  console.log(options.apply?"APPLY: creates a new disabled production stack; no public route or credentials":"PLAN: read-only inventory; no creation");
  wr(["whoami"]);
  const existing=dbs();
  console.log(existing.map(x=>x.name).join("\n"));
  const queues=wr(["queues","list"],{capture:true});
  console.log(queues);
  if(!options.apply){
    console.log("Planned: new D1 + HRV migration, delivery/DLQ (24-hour retention), isolated Worker dry run then disabled deployment.");
    console.log("If any named production resource already exists, do not apply; review it first.");
    return;
  }
  if(existsSync(resolve(root,local))||existing.some(x=>x.name===names.database)||
    [names.queue,names.dlq].some(name=>queues.includes(name))) throw Error("Existing production resources/config found; no automatic adoption or overwrite");
  const suite=spawnSync("npm",["test"],{cwd:resolve(root,"garmin"),stdio:"inherit"});
  if(suite.error||suite.status!==0) throw Error("Backend regression must pass before creating production resources");
  // Validate template before any cloud mutations.
  disabledConfig(readFileSync(resolve(root,example),"utf8"),"11111111-1111-4111-8111-111111111111",account);
  // An existing Worker must also be checked in the dashboard before apply;
  // creation failures stop immediately (never retry, delete, or repurpose).
  wr(["d1","create",names.database,"--location",options.location,"--update-config=false"]);
  const matches=dbs().filter(x=>x.name===names.database);
  if(matches.length!==1) throw Error("Could not identify the new production database uniquely");
  const config=disabledConfig(readFileSync(resolve(root,example),"utf8"),matches[0].uuid,account);
  writeFileSync(resolve(root,local),JSON.stringify(config,null,2)+"\n",{flag:"wx",mode:0o600});
  wr(["d1","execute",names.database,"--remote","--file=garmin/schema.sql"],{config:local});
  wr(["d1","execute",names.database,"--remote","--file=garmin/migrations/0001_hrv.sql"],{config:local});
  const result=JSON.parse(wr(["d1","execute",names.database,"--remote","--json","--command","SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('garmin_oauth_flows','garmin_connections','garmin_activities','garmin_health')) AS tables, (SELECT COUNT(*) FROM pragma_table_info('garmin_health') WHERE name='hrv_milliseconds') AS hrv, (SELECT COUNT(*) FROM garmin_connections) AS connections"],{config:local,capture:true}));
  const check=result?.[0]?.results?.[0];
  if(Number(check?.tables)!==4||Number(check?.hrv)!==1||Number(check?.connections)!==0) throw Error("New schema verification failed");
  wr(["queues","create",names.dlq,"--message-retention-period-secs","86400"],{config:local});
  wr(["queues","create",names.queue,"--message-retention-period-secs","86400"],{config:local});
  wr(["deploy","--dry-run","--outdir","garmin/worker/.production-build"],{config:local});
  wr(["deploy"],{config:local});
  console.log("Disabled production Worker deployed. No public route, OAuth credentials, Pages changes or ingestion activation.");
  console.log("Verify dashboard bindings, routes, retention and deployment. Do not enable review flags yet.");
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{run();}catch(error){console.error(error.message);process.exitCode=1;}
}
