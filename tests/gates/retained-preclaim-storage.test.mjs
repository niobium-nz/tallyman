import {test} from 'node:test';
import assert from 'node:assert/strict';
import {retainedFixture,priv,scope,encode,sha,blob} from './fictional-retained-custody.mjs';
import {QUOTAS} from '../../scripts/gates/contract.mjs';
import {verifyRetainedPreclaimStorage,isVerifiedRetainedPreclaimStorage,readRetainedPreclaimRecord} from '../../scripts/gates/retained-preclaim-storage.mjs';
import {isVerifiedRetainedEpochEvidence} from '../../scripts/gates/retained-phase-evidence.mjs';
const at=1800000000000,digest='d'.repeat(64),names=['intent','headroom','quiescence','review','result'];
async function fixture(t){
 const base=await retainedFixture(t),custody=await base.verify(),files=new Map(),calls=[];
 let parent=custody.resultReceipt.commit,seq=0;
 const binding={target:custody.target,targetDigest:custody.targetDigest,source:{...custody.source,bytesDigest:custody.release.bytesDigest,recordDigest:custody.recordDigest},
  custodyResultReceipt:custody.resultReceipt,hold:'unclaimed-v1',markerRowsDigest:sha(Buffer.from('[]')),controller:{commit:custody.source.commit,runId:'9901',runAttempt:'1',repositoryId:custody.repositoryId}};
 const put=(name,value)=>{
  const path='gate-evidence/v1/'+scope+'/preclaim/'+name+'.json',bytes=encode(value),commit=sha(Buffer.from('invented-preclaim-'+(++seq))).slice(0,40);
  const receipt={path,branch:'main',size:bytes.length,sha256:sha(bytes),blobSha:blob(bytes),...custody.privateIdentity,commit};
  files.set(name,{receipt,parent,bytes});parent=commit;return receipt;
 };
 const intent=put('intent',{schemaVersion:1,state:'intent',binding,createdAt:at-60000});
 const headroom=put('headroom',{schemaVersion:1,state:'candidate_retained',binding,capturedAt:at-20000,forecastReceiptDigest:digest,plannedJobs:245,
  quotas:Object.entries(QUOTAS).map(([id,q])=>({id,scope:q.scope,source:q.daily?'native_metered_utc':id==='account_access_seats'?'zero_trust_overview_aggregate':'native_d1_inventory',
   quality:'measured',coverage:'complete',used:1,plannedAdditional:id.endsWith('queue_operations')?7350:1,windowStart:q.daily?Math.floor(at/86400000)*86400000:at-30000,
   windowEnd:at-21000,observedAt:at-20500,proofSha256:digest}))});
 const quiescence=put('quiescence',{schemaVersion:1,state:'candidate_retained',binding,observedAt:at-50000,capturedAt:at-10000,markerRowsDigest:binding.markerRowsDigest,
  ...Object.fromEntries(['beforeReceiptDigest','afterReceiptDigest','firstRawDigest','secondRawDigest','ingestionWitnessDigest','ledgerDigest','queueConfigDigest','workerConfigDigest'].map(k=>[k,digest]))});
 const review=put('review',{schemaVersion:1,state:'review_reference_retained',binding,reviewedAt:at-5000,headroomReceiptDigest:headroom.sha256,quiescenceReceiptDigest:quiescence.sha256,reviewAuthorityReceiptDigest:digest});
 const result=put('result',{schemaVersion:1,state:'retained',binding,completedAt:at-1000,intentReceipt:intent,headroomReceipt:headroom,quiescenceReceipt:quiescence,reviewReceipt:review,qualification:'not_evaluated'});
 const f={custody,files,calls,main:parent,repo:structuredClone(base.p.repo),result};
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
