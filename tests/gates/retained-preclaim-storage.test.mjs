import {test} from 'node:test';
import assert from 'node:assert/strict';
import {retainedFixture,pub,priv,scope,encode,sha,blob} from './fictional-retained-custody.mjs';
import {QUOTAS} from '../../scripts/gates/contract.mjs';
import {verifyRetainedPreclaimStorage,isVerifiedRetainedPreclaimStorage,readRetainedPreclaimRecord,verifyHistoricalPreclaimAssociation,isVerifiedHistoricalPreclaimAssociation,readHistoricalPreclaimRecord} from '../../scripts/gates/retained-preclaim-storage.mjs';
import {proposeHeldEpochClaim} from '../../scripts/gates/held-epoch-contract.mjs';
import {verifyRetainedEpochEvidence,isVerifiedRetainedEpochEvidence} from '../../scripts/gates/retained-phase-evidence.mjs';
const at=1800000000000,digest='d'.repeat(64),names=['intent','headroom','quiescence','review','result'];
async function fixture(t,{risk=false,changeHeadroom}={}){
 const base=await retainedFixture(t),custody=await base.verify(),files=new Map(),calls=[];
 let parent=custody.resultReceipt.commit,seq=0;
 const binding={target:custody.target,targetDigest:custody.targetDigest,source:{...custody.source,bytesDigest:custody.release.bytesDigest,recordDigest:custody.recordDigest},
  custodyResultReceipt:custody.resultReceipt,hold:'unclaimed-v1',markerRowsDigest:sha(Buffer.from('[]')),controller:{commit:custody.source.commit,runId:'9901',runAttempt:'1',repositoryId:custody.repositoryId}};
 const put=(name,value,logical='preclaim/'+name+'.json')=>{
  const path='gate-evidence/v1/'+scope+'/'+logical,bytes=encode(value),commit=sha(Buffer.from('invented-preclaim-'+(++seq))).slice(0,40);
  const receipt={path,branch:'main',size:bytes.length,sha256:sha(bytes),blobSha:blob(bytes),...custody.privateIdentity,commit};
  files.set(name,{receipt,parent,bytes});parent=commit;return receipt;
 };
 const intent=put('intent',{schemaVersion:1,state:'intent',binding,createdAt:at-60000});
 const headroomValue={schemaVersion:1,state:'candidate_retained',binding,capturedAt:at-20000,forecastReceiptDigest:digest,plannedJobs:245,
  quotas:Object.entries(QUOTAS).map(([id,q])=>({id,scope:q.scope,source:q.daily?'native_metered_utc':id==='account_access_seats'?'zero_trust_overview_aggregate':'native_d1_inventory',
   quality:'measured',coverage:'complete',used:1,plannedAdditional:id.endsWith('queue_operations')?7350:1,windowStart:q.daily?Math.floor(at/86400000)*86400000:at-30000,
   windowEnd:at-21000,observedAt:at-20500,proofSha256:digest}))};
 if(risk){headroomValue.schemaVersion=2;headroomValue.capacityPolicy='risk_managed_free';
  for(const q of headroomValue.quotas){q.reason=null;if(!QUOTAS[q.id].daily)q.windowStart=q.windowEnd=q.observedAt;}
  Object.assign(headroomValue.quotas[0],{source:'cloudflare_graphql_workers',quality:'estimated',coverage:'partial',used:12.5});
  Object.assign(headroomValue.quotas[1],{source:'unavailable',quality:'unknown',coverage:'unknown',reason:'not_collected',used:null,
   observedAt:null,windowStart:null,windowEnd:null,proofSha256:null});}
 changeHeadroom?.(headroomValue);
 const headroom=put('headroom',headroomValue);
 const quiescence=put('quiescence',{schemaVersion:1,state:'candidate_retained',binding,observedAt:at-50000,capturedAt:at-10000,markerRowsDigest:binding.markerRowsDigest,
  ...Object.fromEntries(['beforeReceiptDigest','afterReceiptDigest','firstRawDigest','secondRawDigest','ingestionWitnessDigest','ledgerDigest','queueConfigDigest','workerConfigDigest'].map(k=>[k,digest]))});
 const review=put('review',{schemaVersion:1,state:'review_reference_retained',binding,reviewedAt:at-5000,headroomReceiptDigest:headroom.sha256,quiescenceReceiptDigest:quiescence.sha256,reviewAuthorityReceiptDigest:digest});
 const result=put('result',{schemaVersion:1,state:'retained',binding,completedAt:at-1000,intentReceipt:intent,headroomReceipt:headroom,quiescenceReceipt:quiescence,reviewReceipt:review,qualification:'not_evaluated'});
 const f={custody,files,calls,main:parent,repo:structuredClone(base.p.repo),result};
 f.append=(name,value,logical)=>{const receipt=put(name,value,logical);f.main=parent;return receipt;};
 f.rewrite=(name,value)=>{const old=files.get(name),bytes=Buffer.isBuffer(value)?value:encode(value);old.bytes=bytes;old.receipt={...old.receipt,size:bytes.length,sha256:sha(bytes),blobSha:blob(bytes)};};
 f.fetch=async(url,opts)=>{
  calls.push(url);assert.equal(opts.method,'GET');assert.equal(opts.redirect,'error');assert.equal(opts.headers.Authorization,'Bearer fictional-storage');
  assert.ok(url.startsWith(priv));const override=f.override?.(url,opts);if(override!==undefined)return override;
  if(url===priv)return Response.json(f.repo);
  if(url===priv+'/branches/main')return Response.json({name:'main',commit:{sha:f.main}});
  const u=new URL(url),suffix=u.pathname.slice(new URL(priv).pathname.length);
  const byPath=path=>[...files.values()].find(e=>e.receipt.path===path);
  if(suffix==='/commits'){const e=byPath(u.searchParams.get('path'));assert.equal(u.searchParams.get('sha'),f.main);return Response.json(e?[{sha:e.receipt.commit}]:[]);}
  if(suffix.startsWith('/commits/')){const e=[...files.values()].find(e=>e.receipt.commit===suffix.split('/').at(-1));assert.ok(e);return Response.json({sha:e.receipt.commit,parents:[{sha:e.parent}],files:[{filename:e.receipt.path,status:'added',sha:e.receipt.blobSha}]});}
  if(suffix.startsWith('/contents/')){const e=byPath(suffix.slice(10)),ref=u.searchParams.get('ref');assert.ok(e);if(ref===e.parent)return new Response(null,{status:404});
   assert.ok([e.receipt.commit,'main'].includes(ref));return Response.json({type:'file',name:e.receipt.path.split('/').at(-1),path:e.receipt.path,size:e.bytes.length,sha:e.receipt.blobSha,encoding:'base64',content:e.bytes.toString('base64')});}
  assert.fail('unexpected read');
 };
 f.verify=extra=>verifyRetainedPreclaimStorage({custody,evidenceToken:'fictional-storage',evidenceFetch:f.fetch,...extra});return f;
}
test('genuine custody and five exact private records produce storage-only current-tip brand, private copies',async t=>{
 const f=await fixture(t),v=await f.verify();
 assert.ok(isVerifiedRetainedPreclaimStorage(v));assert.ok(Object.isFrozen(v));assert.equal(isVerifiedRetainedEpochEvidence(v),false);
 assert.equal(v.effectAuthority,false);assert.equal(v.headroom,'not_qualified');assert.equal(v.nativePreclaimProvenance,'not_evaluated');
 assert.deepEqual(v.resultReceipt,f.result);
 for(const name of names){const r=readRetainedPreclaimRecord(v,name);assert.deepEqual(r.bytes,f.files.get(name).bytes);r.bytes[0]^=1;r.receipt.path='invented';assert.deepEqual(readRetainedPreclaimRecord(v,name).bytes,f.files.get(name).bytes);}
 assert.throws(()=>readRetainedPreclaimRecord({...v},'intent'));assert.throws(()=>readRetainedPreclaimRecord(v,'other'));
 assert.equal(f.calls.filter(u=>u.includes('/commits?')).length,5);
 assert.equal(f.calls.filter(u=>u.includes('/contents/')&&u.endsWith('?ref=main')).length,5);
});
test('version 2 five-record storage linkage allows explicit unknown only, never actual measurement, authority or known pressure',async t=>{
 const f=await fixture(t,{risk:true}),v=await f.verify();assert.ok(isVerifiedRetainedPreclaimStorage(v));
 assert.equal(v.headroom,'not_qualified');assert.equal(v.ownerReview,'not_evaluated');assert.equal(v.effectAuthority,false);
 const h=JSON.parse(readRetainedPreclaimRecord(v,'headroom').bytes);assert.equal(h.schemaVersion,2);assert.equal(h.quotas[1].used,null);
 assert.equal(h.quotas[1].proofSha256,null);assert.equal(h.quotas[0].used,12.5);
 for(const changeHeadroom of [h=>h.quotas[0].used=100000,h=>h.quotas[0].proofSha256=null,h=>h.quotas[1].proofSha256=digest,
  h=>h.quotas[1].used=0,h=>h.quotas[1].plannedAdditional=1,h=>delete h.capacityPolicy,h=>h.schemaVersion=1,h=>h.quotas[0].plannedAdditional=0]){
  const one=await fixture(t,{risk:true,changeHeadroom});await assert.rejects(one.verify());
 }
});
test('wrong repo/owner/tip/lineage/missing record or forged custody refuses',async t=>{
 for(const mutate of [
  f=>f.repo.owner.id++,f=>f.repo.private=false,f=>f.repo.full_name='other/repo',
  f=>f.main='a'.repeat(40),f=>f.files.get('headroom').parent='b'.repeat(40),
  f=>f.files.delete('result'),f=>f.files.get('result').parent=f.files.get('intent').receipt.commit,
 ]){const f=await fixture(t);mutate(f);await assert.rejects(f.verify());}
 const f=await fixture(t);await assert.rejects(f.verify({custody:{...f.custody}}));assert.equal(f.calls.length,0);
});
test('digest-consistent malformed canonical/root records and mismatched proof links refuse',async t=>{
 for(const mutate of [
  f=>{const r=JSON.parse(f.files.get('result').bytes);r.qualification='accepted';f.rewrite('result',r);},
  f=>{const r=JSON.parse(f.files.get('result').bytes);r.reviewReceipt.sha256='c'.repeat(64);f.rewrite('result',r);},
  f=>{const r=JSON.parse(f.files.get('result').bytes);r.other='invented';f.rewrite('result',r);},
  f=>{const r=JSON.parse(f.files.get('result').bytes);r.binding.controller.runId=f.custody.source.runId;f.rewrite('result',r);},
  f=>f.rewrite('result',Buffer.from(f.files.get('result').bytes.toString().replace('{','{"schemaVersion":1,'))),
 ]){const f=await fixture(t);mutate(f);await assert.rejects(f.verify());}
});
test('ambiguous history/current content, redirect/failure, oversized response and branch drift refuse without replay',async t=>{
 for(const override of [
  (u)=>u.includes('/commits?')?Response.json([{sha:'a'.repeat(40)},{sha:'b'.repeat(40)}]):undefined,
  u=>u.includes('/commits?')?new Response('[]',{headers:{link:'<other>; rel="next"'}}):undefined,
  u=>u.includes('/contents/')&&u.endsWith('ref=main')?Response.json({path:'other'}):undefined,
  u=>u.includes('/contents/')?new Response(null,{status:302,headers:{location:'https://example.test/'}}):undefined,
  u=>u.includes('/commits?')?new Response('x'.repeat(1024**2+1)):undefined,
  u=>u.includes('/commits?')?new Response(null,{status:403}):undefined,
 ]){const f=await fixture(t);f.override=override;await assert.rejects(f.verify(),e=>e.code==='retained_preclaim_storage_unverified');}
 const f=await fixture(t);let n=0;f.override=u=>{if(u.endsWith('/branches/main')&&++n===3)f.main='a'.repeat(40);};await assert.rejects(f.verify());
});

const when=ms=>new Date(ms).toISOString();
async function historyFixture(t,{later=false,changeIntent,changeParent}={}){
 const f=await fixture(t),c=f.custody,original={...c.source,bytesDigest:c.release.bytesDigest,recordDigest:c.recordDigest};
 const controller={commit:c.source.commit,runId:'9902',runAttempt:'1',repositoryId:c.repositoryId};
 const i={schemaVersion:1,state:'claim_intent',target:c.target,targetDigest:c.targetDigest,original,custodyResultReceipt:c.resultReceipt,
  controller,ownerProofDigests:Object.fromEntries(['headroom','quiescence','review'].map(n=>[n,f.files.get(n).receipt.sha256])),createdAt:at/1000};
 changeIntent?.(i);
 const ir=f.append('epoch-intent',i,'epoch/claim-intent.json');
 if(changeParent)f.files.get('epoch-intent').parent=changeParent;
 const source={commit:original.commit,runId:original.runId,runAttempt:original.runAttempt,artifactDigest:original.artifactDigest,bytesDigest:original.bytesDigest,versionId:original.versionId};
 const releaseRaw=JSON.stringify({schemaVersion:1,environment:'staging',state:'passed',scansPaused:true,commit:source.commit,runId:source.runId,runAttempt:source.runAttempt,artifactDigest:source.artifactDigest,deployedVersion:source.versionId,smokeCoverage:'empty'});
 const claim=proposeHeldEpochClaim({hold:'held-v1',target:c.target,rows:[],source,originalReleaseRaw:releaseRaw,privateIntentDigest:ir.sha256,createdAt:i.createdAt}).claim;
 f.append('epoch-result',{schemaVersion:1,state:'claimed',controller,targetDigest:c.targetDigest,original,custodyResultDigest:c.resultReceipt.sha256,intentDigest:ir.sha256,intentReceipt:ir,claimDigest:sha(claim.details_json)},'epoch/claim-result.json');
 if(later)f.append('later',{invented:true},'phases/pilot-prepare/phase-intent.json');
 const repo={id:c.repositoryId,full_name:'niobium-nz/tallyman'},mk=(prior)=>{
  const path=prior?'.github/workflows/staging-gate-preclaim.yml':'.github/workflows/staging-gate-epoch-claim.yml',name=prior?'Protected staging gate preclaim':'Protected staging gate epoch claim',
   job=prior?'preclaim':'epoch-claim',step=prior?'Retain exact unclaimed staging gate preclaim evidence':'Claim exact held staging gate epoch',
   runId=prior?9901:9902,flowId=prior?31:32,start=prior?at-70000:at-100,end=prior?at-500:at+10000;
  return {workflow:{id:flowId,path,name,state:'active'},run:{id:runId,workflow_id:flowId,path,event:'workflow_dispatch',head_branch:'main',head_sha:c.source.commit,
   run_attempt:1,display_title:prior?'Tallyman staging gate preclaim':'Tallyman staging gate epoch claim',status:'completed',conclusion:'success',repository:repo,head_repository:repo,
   created_at:when(start-4000),run_started_at:when(start-2000),updated_at:when(end+200)},
   job:{id:runId+100,name:job,run_id:runId,run_attempt:1,head_sha:c.source.commit,head_branch:'main',status:'completed',conclusion:'success',
    started_at:when(start-1000),completed_at:when(end+100),steps:[{name:step,number:3,status:'completed',conclusion:'success',started_at:when(start),completed_at:when(end)}]}};
 };
 f.prior=mk(true);f.epochNative=mk(false);f.nativeMain={name:'main',protected:true,commit:{sha:c.source.commit}};
 f.gh=async(url,o)=>{
  f.calls.push(url);assert.equal(o.method,'GET');assert.equal(o.headers.Authorization,'Bearer fictional-public');
  const override=f.ghOverride?.(url,o);if(override!==undefined)return override;
  if(url===pub)return Response.json({...repo,default_branch:'main'});
  if(url===pub+'/branches/main')return Response.json(f.nativeMain);
  for(const n of [f.prior,f.epochNative]){
   if(url===pub+'/actions/workflows/'+n.workflow.path.split('/').at(-1))return Response.json(n.workflow);
   if(url===pub+'/actions/runs/'+n.run.id||url===pub+'/actions/runs/'+n.run.id+'/attempts/1')return Response.json(n.run);
   if(url===pub+'/actions/runs/'+n.run.id+'/attempts/1/jobs?per_page=100')return Response.json({total_count:1,jobs:[n.job]});
  }
  assert.fail('unexpected native read');
 };
 const adapters={custody:c,evidenceToken:'fictional-storage',evidenceFetch:f.fetch,ghToken:'fictional-public',ghFetch:f.gh};
 f.epoch=await verifyRetainedEpochEvidence({...adapters,target:c.target,hold:'held-v1',rows:[claim]});
 f.historical=extra=>verifyHistoricalPreclaimAssociation({...adapters,epoch:f.epoch,...extra});return f;
}
test('historical native preclaim and exact epoch intent associate at pinned later history without storage tip or gate authority',async t=>{
 for(const later of [false,true]){
  const f=await historyFixture(t,{later}),p=await f.historical();
  assert.ok(isVerifiedHistoricalPreclaimAssociation(p));assert.equal(isVerifiedRetainedPreclaimStorage(p),false);assert.equal(isVerifiedRetainedEpochEvidence(p),false);
  assert.equal(p.effectAuthority,false);assert.equal(p.ownerReview,'not_evaluated');assert.equal(p.headroom,'not_qualified');
  assert.deepEqual(p.epochIntentReceipt,f.epoch.intentReceipt);assert.deepEqual(p.preclaimResultReceipt,f.result);
  const raw=readHistoricalPreclaimRecord(p,'result');raw.bytes[0]^=1;assert.deepEqual(readHistoricalPreclaimRecord(p,'result').bytes,f.files.get('result').bytes);
  assert.throws(()=>readHistoricalPreclaimRecord({...p},'result'));await assert.rejects(f.verify());
 }
});
test('historical native wrong workflow, run, job, step or partial/absent/reversed timing refuses',async t=>{
 for(const mutate of [
  f=>f.prior.workflow.state='disabled',f=>f.prior.run.run_attempt=2,f=>f.prior.run.display_title='wrong',
  f=>f.prior.run.conclusion='failure',f=>f.prior.job.name='other',f=>f.prior.job.steps[0].name='other',
  f=>delete f.prior.run.created_at,f=>{for(const key of ['created_at','run_started_at','updated_at'])delete f.prior.run[key];for(const row of [f.prior.job,f.prior.job.steps[0]])for(const k of ['started_at','completed_at'])delete row[k];},
  f=>f.prior.job.steps[0].started_at=when(at-30000),
  f=>{f.prior.job.completed_at=when(at+1000);f.prior.run.updated_at=when(at+2000);},
  f=>f.nativeMain.protected=false,
 ]){const f=await historyFixture(t);mutate(f);await assert.rejects(f.historical());}
});
test('historical exact epoch intent receipt, direct parent, digest triplet and genuine brand all required',async t=>{
 for(const opts of [{changeIntent:i=>i.createdAt+=11},{changeParent:'f'.repeat(40)},{changeIntent:i=>i.ownerProofDigests.review='f'.repeat(64)}]){
  const f=await historyFixture(t,opts);await assert.rejects(f.historical());
 }
 const f=await historyFixture(t);await assert.rejects(f.historical({epoch:{...f.epoch}}));
 const v=JSON.parse(f.files.get('epoch-intent').bytes);v.createdAt++;f.rewrite('epoch-intent',v);await assert.rejects(f.historical());
});
test('historical private drift, denied/ambiguous native read and repeated timing drift refuse',async t=>{
 const f=await historyFixture(t);f.main='a'.repeat(40);await assert.rejects(f.historical());
 for(const path of ['staging-gate-preclaim.yml','/actions/runs/9901/attempts/1','/actions/runs/9901/attempts/1/jobs?per_page=100']){
  const x=await historyFixture(t);x.ghOverride=u=>u.endsWith(path)?new Response(null,{status:404}):undefined;await assert.rejects(x.historical());
 }
 for(const denied of [()=>new Response(null,{status:403}),()=>new Response(null,{status:302,headers:{location:'https://example.test'}})]){
  const x=await historyFixture(t);x.ghOverride=u=>u.endsWith('staging-gate-preclaim.yml')?denied():undefined;await assert.rejects(x.historical());
 }
 const x=await historyFixture(t);let count=0;const gh=x.gh;
 await assert.rejects(x.historical({ghFetch:async(...args)=>{if(args[0].endsWith('/actions/runs/9901/attempts/1')&&++count===2)x.prior.run.updated_at=when(at-100);return gh(...args);}}));
});
