import {associateRetainedPreclaimTelemetry,isVerifiedRetainedPreclaimTelemetry,readRetainedPreclaimTelemetryRole} from '../../scripts/gates/retained-preclaim-telemetry.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {retainedFixture,pub,priv,scope,encode,sha,blob} from './fictional-retained-custody.mjs';
import {QUOTAS} from '../../scripts/gates/contract.mjs';
import {verifyRetainedPreclaimStorage,isVerifiedRetainedPreclaimStorage,readRetainedPreclaimRecord,verifyHistoricalPreclaimAssociation,isVerifiedHistoricalPreclaimAssociation,readHistoricalPreclaimRecord} from '../../scripts/gates/retained-preclaim-storage.mjs';
import {proposeHeldEpochClaim} from '../../scripts/gates/held-epoch-contract.mjs';
import {verifyRetainedEpochEvidence,isVerifiedRetainedEpochEvidence} from '../../scripts/gates/retained-phase-evidence.mjs';
const first=Buffer.from('invented first telemetry bytes'),second=Buffer.from('invented second telemetry bytes');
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
  ...Object.fromEntries(['beforeReceiptDigest','afterReceiptDigest','ingestionWitnessDigest','ledgerDigest','queueConfigDigest','workerConfigDigest'].map(k=>[k,digest])),firstRawDigest:sha(first),secondRawDigest:sha(second)});
 const review=put('review',{schemaVersion:1,state:'review_reference_retained',binding,reviewedAt:at-5000,headroomReceiptDigest:headroom.sha256,quiescenceReceiptDigest:quiescence.sha256,reviewAuthorityReceiptDigest:digest});
 const result=put('result',{schemaVersion:1,state:'retained',binding,completedAt:at-1000,intentReceipt:intent,headroomReceipt:headroom,quiescenceReceipt:quiescence,reviewReceipt:review,qualification:'not_evaluated'});
 const f={custody,files,calls,main:parent,repo:structuredClone(base.p.repo),result,archive:structuredClone(base.asset),release:structuredClone(base.release)};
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
function assetAdapter(f){
 const anchor=f.custody.privateArchiveReceipt,root=priv+'/releases/',inventory=root+anchor.releaseId+'/assets?per_page=100';
 const data=[first,second],rows=data.map((bytes,i)=>({...structuredClone(f.archive),id:501+i,name:'telemetry-'+sha(bytes)+'.bin',size:bytes.length,digest:'sha256:'+sha(bytes),url:root+'assets/'+(501+i)}));
 const a={rows,data,archive:structuredClone(f.archive),calls:[],release:structuredClone(f.release),inventory};
 a.fetch=async(url,opts)=>{
  a.calls.push(url);assert.equal(opts.method,'GET');assert.equal(opts.body,undefined);assert.equal(opts.headers.Authorization,'Bearer fictional-storage');
  const override=a.override?.(url,opts);if(override!==undefined)return override;
  if(url===priv||url===priv+'/branches/main')return f.fetch(url,opts);
  if(url===root+anchor.releaseId)return Response.json(a.release);
  if(url===inventory)return Response.json([a.archive,...a.rows]);
  const item=a.rows.find(x=>x.url===url);assert.ok(item,'exact asset only');
  if(opts.headers.Accept==='application/octet-stream')return new Response(data[item.id-501],{headers:{'content-type':'application/octet-stream'}});
  return Response.json(item);
 };
 return a;
}
const associate=(f,p,a,other={})=>associateRetainedPreclaimTelemetry({custody:f.custody,preclaim:p,evidenceToken:'fictional-storage',evidenceFetch:a.fetch,...other});
test('genuine current and historical brands read exactly two distinct raw-role assets, defensive copies and no authority',async t=>{
 for(const historical of [false,true]){
  const f=historical?await historyFixture(t,{later:true}):await fixture(t),p=historical?await f.historical():await f.verify(),a=assetAdapter(f),v=await associate(f,p,a);
  assert.ok(isVerifiedRetainedPreclaimTelemetry(v));assert.ok(Object.isFrozen(v));assert.equal(v.effectAuthority,false);assert.equal(v.otherRoleSlots,'unresolved_20');assert.equal(v.historicalAssetPresence,'not_evaluated');assert.equal(v.assetImmutability,'not_evaluated');
  assert.equal(v.preclaimAssociation,historical?'historical_metadata':'current_tip_storage');assert.equal(isVerifiedRetainedPreclaimStorage(v),false);assert.equal(isVerifiedHistoricalPreclaimAssociation(v),false);
  for(const [i,role] of ['firstRaw','secondRaw'].entries()){const r=readRetainedPreclaimTelemetryRole(v,role);assert.deepEqual(r.bytes,a.data[i]);assert.equal(r.receipt.assetId,a.rows[i].id);r.bytes[0]^=1;r.receipt.name='invented';assert.deepEqual(readRetainedPreclaimTelemetryRole(v,role).bytes,a.data[i]);}
  assert.throws(()=>readRetainedPreclaimTelemetryRole({...v},'firstRaw'));assert.throws(()=>readRetainedPreclaimTelemetryRole(v,'forecast'));
  assert.ok(!a.calls.includes(priv+'/releases'));assert.ok(!a.calls.some(u=>u.includes('/contents/')));
 }
});
test('version 2 retained risk capacity has only the same two raw associations and no fixed measured proof-slot count',async t=>{
 const f=await fixture(t,{risk:true}),p=await f.verify(),a=assetAdapter(f),v=await associate(f,p,a);
 assert.equal(v.otherRoleSlots,'unresolved_risk_managed');assert.equal(v.roles.length,2);assert.equal(v.headroom,'not_qualified');
 assert.equal(v.ownerReview,'not_evaluated');assert.equal(v.effectAuthority,false);
 assert.ok(!a.calls.some(u=>u.includes('/contents/')));assert.throws(()=>readRetainedPreclaimTelemetryRole(v,'forecast'));
});
test('forged custody/preclaim, extra input, wrong pin and same digest refuse before asset access',async t=>{
 const f=await fixture(t),p=await f.verify(),a=assetAdapter(f);
 for(const extra of [{custody:{...f.custody}},{preclaim:{...p}},{role:'firstRaw'},{evidenceFetch:undefined}])await assert.rejects(associate(f,p,a,extra));
 assert.equal(a.calls.length,0);
 const q=JSON.parse(f.files.get('quiescence').bytes);q.secondRawDigest=q.firstRawDigest;f.rewrite('quiescence',q);
 const review=JSON.parse(f.files.get('review').bytes);review.quiescenceReceiptDigest=f.files.get('quiescence').receipt.sha256;f.rewrite('review',review);
 const result=JSON.parse(f.files.get('result').bytes);result.quiescenceReceipt=f.files.get('quiescence').receipt;result.reviewReceipt=f.files.get('review').receipt;f.rewrite('result',result);
 const duplicate=await f.verify();await assert.rejects(associate(f,duplicate,a));assert.equal(a.calls.length,0);
 f.main='b'.repeat(40);await assert.rejects(associate(f,p,a));assert.ok(!a.calls.includes(a.inventory));
});
test('missing/wrong kind, duplicate identity, release/owner/size/digest mismatch and raw byte corruption refuse',async t=>{
 const f=await fixture(t),p=await f.verify();
 for(const change of [
  a=>a.rows.pop(),a=>a.rows[0].name=a.rows[0].name.replace('telemetry-','evidence-record-'),a=>a.rows[1].id=a.rows[0].id,
  a=>a.rows[1].name=a.rows[0].name,a=>a.rows[0].size=32*1024**2+1,a=>a.rows[0].digest='sha256:'+'f'.repeat(64),
  a=>a.rows[0].uploader.id++,a=>a.release.draft=false,a=>a.release.target_commitish='c'.repeat(40),
  a=>a.data[0]=Buffer.from(a.data[0]).fill(1),a=>a.archive.size++,a=>a.rows.push({...a.rows[0],id:777})
 ]){const a=assetAdapter(f);change(a);await assert.rejects(associate(f,p,a),e=>e.code==='retained_preclaim_telemetry_unverified');}
});
test('bounded inventory, duplicate JSON, denied reads, unsafe redirect, later asset and branch drift fail closed',async t=>{
 const f=await fixture(t),p=await f.verify();
 for(const make of [
  a=>u=>u===a.inventory?new Response('[]',{headers:{link:'<other>'}}):undefined,
  a=>u=>u===a.inventory?new Response('x'.repeat(1024**2+1)):undefined,
  a=>u=>u===a.inventory?new Response('[{"id":1,"id":2}]'):undefined,
  a=>u=>u===a.inventory?new Response(null,{status:403}):undefined,
  a=>(u,o)=>u===a.rows[0].url&&o.headers.Accept==='application/octet-stream'?new Response(null,{status:302,headers:{location:'https://example.invalid/'}}):undefined,
  a=>{let n=0;return u=>{if(u===a.inventory&&++n===6)a.rows.push({...a.rows[0],name:'invented-other',id:777});};},
 ]){const a=assetAdapter(f);a.override=make(a);await assert.rejects(associate(f,p,a));}
 const a=assetAdapter(f);let n=0;a.override=u=>{if(u===priv+'/branches/main'&&++n===4)f.main='c'.repeat(40);};await assert.rejects(associate(f,p,a));
});
test('documented asset count value drift alone is allowed, including both own downloads',async t=>{
 const f=await fixture(t),p=await f.verify(),a=assetAdapter(f);
 for(const item of [a.archive,...a.rows])item.download_count=0;
 const incidental={...structuredClone(a.archive),id:777,name:'fictional-other',url:priv+'/releases/assets/777',download_count:4};a.rows.push(incidental);
 let binary=0;
 a.override=(u,o)=>{
  const item=a.rows.find(x=>x.url===u);
  if(item&&o.headers.Accept==='application/octet-stream'){binary++;item.download_count++;a.archive.download_count++;incidental.download_count++;}
 };
 const v=await associate(f,p,a);assert.ok(isVerifiedRetainedPreclaimTelemetry(v));assert.equal(binary,2);
 assert.equal(a.rows[0].download_count,1);assert.equal(a.rows[1].download_count,1);assert.equal(a.archive.download_count,2);assert.equal(incidental.download_count,6);
 // Absence is supported only when absence remains exact, even within a mixed inventory.
 const mixed=assetAdapter(f);mixed.rows[0].download_count=Number.MAX_SAFE_INTEGER;
 mixed.override=(u,o)=>{if(u===mixed.rows[0].url&&o.headers.Accept==='application/octet-stream')mixed.rows[0].download_count=0;};
 assert.ok(isVerifiedRetainedPreclaimTelemetry(await associate(f,p,mixed)));
});
test('count must be a nonnegative safe integer with unchanged presence at both inventory fences',async t=>{
 const f=await fixture(t),p=await f.verify();
 for(const finalOnly of [false,true])for(const invalid of [null,'1',true,-1,1.5,Number.MAX_SAFE_INTEGER+1,'negative-zero']){
  const a=assetAdapter(f);for(const row of [a.archive,...a.rows])row.download_count=0;
  let reads=0,binary=0;
  a.override=(u,o)=>{
   if(o.headers.Accept==='application/octet-stream')binary++;
   if(u!==a.inventory||(++reads!== (finalOnly?6:1)))return;
   const rows=structuredClone([a.archive,...a.rows]);
   rows[0].download_count=invalid==='negative-zero'?0:invalid;
   let text=JSON.stringify(rows);if(invalid==='negative-zero')text=text.replace('"download_count":0','"download_count":-0');
   return new Response(text);
  };
  await assert.rejects(associate(f,p,a));assert.equal(binary,finalOnly?2:0);
 }
 for(const initiallyPresent of [false,true]){
  const a=assetAdapter(f);if(initiallyPresent)a.rows[0].download_count=1;
  let reads=0;a.override=u=>{if(u===a.inventory&&++reads===6){const rows=structuredClone([a.archive,...a.rows]);if(initiallyPresent)delete rows[1].download_count;else rows[1].download_count=0;return Response.json(rows);}};
  await assert.rejects(associate(f,p,a));
 }
});
test('count drift does not mask any other asset metadata, membership or ordering drift',async t=>{
 const f=await fixture(t),p=await f.verify();
 for(const mutate of [
  rows=>rows[0].id++,rows=>rows[1].name+='x',rows=>rows[1].size++,rows=>rows[1].digest='sha256:'+'a'.repeat(64),
  rows=>rows[1].state='starter',rows=>rows[1].content_type='application/json',rows=>rows[1].uploader.login='other',
  rows=>rows[0].url+='x',rows=>rows[1].browser_download_url='different',rows=>rows[1].created_at='different',rows=>rows[1].updated_at='different',
  rows=>rows[1].undocumented_metadata.x=2,rows=>delete rows[1].undocumented_metadata,rows=>rows[1].uploader.download_count=2,
  rows=>rows.pop(),rows=>rows.reverse(),
 ]){
  const a=assetAdapter(f);for(const row of [a.archive,...a.rows]){row.download_count=0;row.created_at='2025-01-01T00:00:00Z';row.updated_at=row.created_at;row.browser_download_url='fictional';row.undocumented_metadata={x:1};row.uploader.download_count=1;}
  let reads=0;a.override=u=>{if(u===a.inventory&&++reads===6){const rows=structuredClone([a.archive,...a.rows]);for(const row of rows)row.download_count++;mutate(rows);return Response.json(rows);}};
  await assert.rejects(associate(f,p,a));
 }
});
