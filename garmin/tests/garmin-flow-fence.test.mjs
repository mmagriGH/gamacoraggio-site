import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {accountFlowTag,bindFlowAccount,invalidateAccountFlows,commitAuthorizedTransfer,transferSnapshot} from '../../functions/_lib/garmin-device-transfer.mjs';

function fixture(t) {
  const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());
  sql.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  const db={prepare(q){return {bind(...args){return {q,args,async run(){return {meta:{changes:Number(sql.prepare(q).run(...args).changes)}}},async all(){return {results:sql.prepare(q).all(...args)}}}}}},async batch(items){sql.exec('BEGIN');try{const out=items.map(({q,args})=>({success:true,meta:{changes:Number(sql.prepare(q).run(...args).changes)}}));sql.exec('COMMIT');return out;}catch(e){sql.exec('ROLLBACK');throw e;}}};
  const now=2000000000;
  const put=(state,device,result='pending')=>sql.prepare('INSERT INTO garmin_oauth_flows (state,device_hash,verifier_ciphertext,expires_at,consumed_at,result) VALUES (?,?,?,?,?,?)').run(state,device,'fixture',now+500,now-1,result);
  const states=()=>sql.prepare('SELECT state FROM garmin_oauth_flows ORDER BY state').all().map(r=>r.state);
  const flow=device=>({device_hash:device,expires_at:now+500});
  return {sql,db,now,put,states,flow};
}
test('withdrawal before account binding rejects unknown destination flow',async t=>{
  const f=fixture(t);f.put('pending','new');
  await f.db.batch([await invalidateAccountFlows(f.db,'withdrawn')]);
  await assert.rejects(bindFlowAccount(f.db,{state:'pending',flow:f.flow('new'),consumedAt:f.now-1,id:'withdrawn',now:f.now}),/changed/);
  assert.deepEqual(f.states(),[]);
});
test('withdrawal invalidates matching bound and unknown flows only',async t=>{
  const f=fixture(t);f.put('same','new');f.put('unknown','newer');f.put('unrelated','other',await accountFlowTag('unrelated'));
  const tag=await bindFlowAccount(f.db,{state:'same',flow:f.flow('new'),consumedAt:f.now-1,id:'withdrawn',now:f.now});
  assert.match(tag,/^account:[a-f0-9]{64}$/);
  await f.db.batch([await invalidateAccountFlows(f.db,'withdrawn')]);
  assert.deepEqual(f.states(),['unrelated']);
});
test('stale guarded withdrawal cannot delete flows; bound result is required for commit',async t=>{
  const f=fixture(t);f.put('pending','new');
  await f.db.batch([await invalidateAccountFlows(f.db,'id',' AND ?=1',[0])]);
  assert.deepEqual(f.states(),['pending']);
  const opts={flow:f.flow('new'),state:'pending',consumedAt:f.now-1,id:'id',before:await transferSnapshot(f.db,'id'),fresh:['ACTIVITY'],transfer:true,access:'newA',refresh:'newR',accessExpires:f.now+3600,refreshExpires:null,now:f.now,capacity:2};
  await assert.rejects(commitAuthorizedTransfer(f.db,opts),/changed/);
  await bindFlowAccount(f.db,{state:'pending',flow:f.flow('new'),consumedAt:f.now-1,id:'id',now:f.now});
  await commitAuthorizedTransfer(f.db,opts);
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM garmin_connections').get().n,1);
});
