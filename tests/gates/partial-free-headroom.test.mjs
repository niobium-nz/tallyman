import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {writeFile,readFile,unlink,rename,symlink} from 'node:fs/promises';
import {join,dirname,relative} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {QUOTAS} from '../../scripts/gates/contract.mjs';
import {derivePartialFreeHeadroom} from '../../scripts/gates/partial-free-headroom.mjs';
import {readOriginalD1IdentityProjection} from '../../scripts/gates/original-d1-identity-projection.mjs';
import {retainedFixture,target} from './fictional-retained-custody.mjs';
const now=1800000000000,pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n'),hash=b=>createHash('sha256').update(b).digest('hex');
function envelope(result){return {success:true,errors:[],messages:[],result,result_info:{count:result.length,page:1,total_count:result.length,total_pages:1,per_page:50}};}
async function fixture(t){
 const f=await retainedFixture(t,'1',true),custody=await f.verify();
 const d1=envelope([{uuid:target.databaseId,name:'tallyman-staging',file_size:100},{uuid:'33333333-3333-3333-3333-333333333333',name:'tallyman-production',file_size:200},
  {uuid:'55555555-5555-5555-5555-555555555555',name:'fictional-unrelated',file_size:300}]);
 const access=envelope([{id:'fictional-user-1',access_seat:true},{id:'fictional-user-2',access_seat:false}]);
 const observation={schemaVersion:1,source:'cloudflare_inventory_candidate',accountId:target.accountId,targetDigest:custody.targetDigest,sourceCommit:custody.source.commit,
  d1:{observedAt:now-100,envelope:d1},access:{observedAt:now-200,envelope:access}};
 const forecast={schemaVersion:1,source:'owner_reviewed_measured_forecast',targetDigest:custody.targetDigest,sourceCommit:custody.source.commit,observedAt:now-300,
  forecastProofSha256:'a'.repeat(64),quotas:Object.entries(QUOTAS).map(([id,q])=>({id,scope:q.scope,plannedAdditional:1}))};
 const g={f,custody,d1,access,observation,forecast};
 g.derive=patch=>{const observationBytes=pretty(observation),forecastBytes=pretty(forecast);return derivePartialFreeHeadroom({custody,sourceRoot:f.s.sourceRoot,observationBytes,observationSha256:hash(observationBytes),forecastBytes,forecastSha256:hash(forecastBytes),now,...patch});};
 return g;
}
const get=(r,id)=>r.quotas.find(q=>q.id===id);
test('genuine fictional custody exact source and 4 partial candidates, eight daily unknown, zero gate-known',async t=>{
 const f=await fixture(t),r=await f.derive();
 assert.equal(r.activationReady,false);assert.equal(r.knownQuotaCount,0);assert.equal(r.quotas.length,12);
 assert.equal(r.quotas.filter(q=>q.status==='unknown').length,8);
 for(const [id,used] of [['account_d1_databases',3],['account_d1_bytes',600],['database_bytes',100],['account_access_seats',1]]){
  const q=get(r,id);assert.equal(q.status,'candidate');assert.equal(q.used,used);assert.equal(q.remainingAfterForecast,QUOTAS[id].limit-used-1);
 }
 assert.ok(!JSON.stringify(r).includes('fictional-user'));assert.ok(!JSON.stringify(r).includes('fictional-unrelated'));
});
test('exact source cannot be replaced by a lookalike custody or modified tracked manifest',async t=>{
 const f=await fixture(t);await assert.rejects(f.derive({custody:{...f.custody}}));
 const p=join(f.f.s.sourceRoot,'infra/environments/production.json'),raw=await readFile(p);await writeFile(p,Buffer.concat([raw,Buffer.from(' ')]));
 await assert.rejects(f.derive(),{code:'partial_headroom_source_unverified'});
});
test('closed D1 native response only, no hidden pagination, errors/messages/truncation, optional per_page=50',async t=>{
 const f=await fixture(t),original=structuredClone(f.d1);
 delete f.d1.result_info.per_page;assert.equal(get(await f.derive(),'account_d1_databases').used,3);
 for(const alter of [e=>e.next='hidden',e=>e.errors=[{}],e=>e.messages=['x'],e=>e.truncated=true,e=>e.result_info.truncated=null,
  e=>e.result_info.per_page=49,e=>e.result_info.total_count=4,e=>e.result_info.total_pages=2,e=>e.result_info.next_cursor='hidden',e=>e.result_info.page=2,
  e=>e.result[0].uuid='bad',e=>e.result[1].uuid=e.result[0].uuid,e=>e.result[1].name=e.result[0].name]){
  Object.assign(f.observation.d1,{envelope:structuredClone(original)});alter(f.observation.d1.envelope);
  const r=await f.derive();assert.equal(get(r,'account_d1_databases').status,'unknown');
  assert.equal(get(r,'database_bytes').status,'unknown');assert.equal(get(r,'account_access_seats').status,'candidate');
 }
});
test('owned and peer identity must be exact; missing or renamed resource refuses',async t=>{
 const f=await fixture(t);f.d1.result[1].name='renamed';await assert.rejects(f.derive(),{code:'partial_headroom_inventory_target_mismatch'});
});
test('unknown other size never becomes zero; owned exact candidate separate, positive headroom required',async t=>{
 const f=await fixture(t);delete f.d1.result[2].file_size;
 const r=await f.derive();assert.equal(get(r,'account_d1_bytes').status,'unknown');assert.equal(get(r,'database_bytes').used,100);
 f.forecast.quotas.find(q=>q.id==='database_bytes').plannedAdditional=QUOTAS.database_bytes.limit-100;
 assert.equal(get(await f.derive(),'database_bytes').status,'insufficient');
});
test('strict digest, complete scope/positive forecast and fresh observed times',async t=>{
 const f=await fixture(t);await assert.rejects(f.derive({forecastSha256:'0'.repeat(64)}));f.forecast.quotas[0].plannedAdditional=0;await assert.rejects(f.derive());
 f.forecast.quotas[0].plannedAdditional=1;f.forecast.quotas[0].scope='database';await assert.rejects(f.derive());
 f.forecast.quotas[0].scope='account';f.observation.d1.observedAt=now-3600001;await assert.rejects(f.derive());
});
test('denied/absent inventory and invalid seat flags remain unknown, never infer zero',async t=>{
 const f=await fixture(t);f.observation.d1=null;f.access.result[0].access_seat=null;
 assert.ok((await f.derive()).quotas.every(q=>q.status==='unknown'));
});
test('zero reference or observation/forecast clocks cannot qualify even within an otherwise fresh hour',async t=>{
 const f=await fixture(t);
 f.forecast.observedAt=0;f.observation.d1.observedAt=0;f.observation.access.observedAt=0;
 await assert.rejects(f.derive({now:0}));await assert.rejects(f.derive({now:1}));
 f.forecast.observedAt=1;await assert.rejects(f.derive({now:1}));
 f.observation.d1.observedAt=1;await assert.rejects(f.derive({now:1}));
 f.observation.access.observedAt=1;assert.equal((await f.derive({now:1})).quotas.filter(q=>q.status==='candidate').length,4);
 f.forecast.observedAt=0;await assert.rejects(f.derive({now:1}));
});

test('shared source identity projection reads exact original fictional manifests, only narrow immutable coordinates',async t=>{
 const f=await fixture(t),sourceRoot=f.f.s.sourceRoot,args={custody:f.custody,sourceRoot};
 const expected={disposition:'original_d1_identity_projection_only',targetDigest:f.custody.targetDigest,sourceCommit:f.custody.source.commit,
  stagingDatabase:{id:target.databaseId,name:'tallyman-staging'},peerDatabase:{id:'33333333-3333-3333-3333-333333333333',name:'tallyman-production'}};
 const result=await readOriginalD1IdentityProjection(args);
 assert.deepEqual(result,expected);assert.equal(Object.isFrozen(result),true);
 for(const k of ['stagingDatabase','peerDatabase']){assert.equal(Object.isFrozen(result[k]),true);assert.throws(()=>{result[k].id='foreign';});}
 assert.equal(Object.hasOwn(result,'sourceRoot'),false);assert.equal(Object.hasOwn(result,'manifest'),false);
 assert.deepEqual(await readOriginalD1IdentityProjection({...args,sourceRoot:relative(process.cwd(),sourceRoot)}),expected);
 assert.deepEqual(await readOriginalD1IdentityProjection(args),expected);
 await assert.rejects(readOriginalD1IdentityProjection({...args,custody:{...f.custody}}),{code:'partial_headroom_custody_required'});
 await assert.rejects(readOriginalD1IdentityProjection({...args,manifest:expected}),{code:'partial_headroom_unverified'});
 await assert.rejects(readOriginalD1IdentityProjection({...args,sourceRoot:undefined}),{code:'partial_headroom_unverified'});
 const link=join(dirname(sourceRoot),'linked-source');await symlink(sourceRoot,link);
 await assert.rejects(readOriginalD1IdentityProjection({...args,sourceRoot:link}),{code:'partial_headroom_unverified'});
 await assert.rejects(readOriginalD1IdentityProjection({...args,sourceRoot:sourceRoot+'/missing'}),{code:'partial_headroom_source_unverified'});
 assert.equal((await f.derive()).knownQuotaCount,0);
});
test('original identity extraction preserves source mismatch refusals for altered, missing, symlink, oversized or wrong HEAD',async t=>{
 const f=await fixture(t),sourceRoot=f.f.s.sourceRoot,args={custody:f.custody,sourceRoot};
 const file=join(sourceRoot,'infra/environments/production.json'),raw=await readFile(file),backup=file+'.fixture-backup';
 const refused=()=>assert.rejects(readOriginalD1IdentityProjection(args),{code:'partial_headroom_source_unverified'});
 for(const bytes of [Buffer.concat([raw,Buffer.from(' ')]),Buffer.from('null'),Buffer.alloc(65537)]){
  try{await writeFile(file,bytes);await refused();}finally{await writeFile(file,raw);}
 }
 await rename(file,backup);
 try{await refused();await symlink(backup,file);await refused();await unlink(file);}finally{await rename(backup,file);}
 const exec=promisify(execFile);
 await exec('git',['-C',sourceRoot,'-c','user.name=Fictional','-c','user.email=fictional@example.invalid','commit','--allow-empty','-qm','foreign fictional HEAD']);
 await refused();await assert.rejects(f.derive(),{code:'partial_headroom_source_unverified'});
 const foreign=await retainedFixture(t,'1',false),custody=await foreign.verify();
 await assert.rejects(readOriginalD1IdentityProjection({custody,sourceRoot:foreign.s.sourceRoot}),{code:'partial_headroom_source_unverified'});
});
