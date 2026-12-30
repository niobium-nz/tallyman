import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {retainedFixture,target,scope,pub,priv,up,cdn,repositoryId,ownerId,encode,sha,blob} from './fictional-retained-custody.mjs';
import {verifyRetainedEpochEvidence,isVerifiedRetainedEpochEvidence,rehydratePhaseEvidence,isVerifiedRetainedPhase,readRetainedPhaseSlot,readRetainedQueueFacts} from '../../scripts/gates/retained-phase-evidence.mjs';
import {proposeHeldEpochClaim} from '../../scripts/gates/held-epoch-contract.mjs';
import {createPhaseEvidenceWriter,PHASE_EVIDENCE_LAYOUTS} from '../../scripts/gates/phase-evidence-writer.mjs';
import {verifyFixedCapturePlan,captureProtectedScenario} from '../../scripts/gates/protected-capture.mjs';
import {FIXTURE_PHASE_SEQUENCE,isVerifiedPhasePrefix,verifyPhasePrefix,rehydratePhasePrefix,proposeNextFixturePhase} from '../../scripts/gates/phase-sequence.mjs';
const at=1800000000;
async function setup(t,{large=false,phase='capture-queue-facts',pilotPreparation,epochAt=at,bindRecord=false}={}){
 const initial=await retainedFixture(t);
 let custody;
 if(bindRecord){const x=initial.source,raw=JSON.stringify({schemaVersion:1,environment:'staging',state:'passed',scansPaused:true,commit:x.commit,runId:x.runId,runAttempt:x.runAttempt,artifactDigest:x.artifactDigest,deployedVersion:x.versionId,smokeCoverage:'empty'});
  initial.intent.recordDigest=sha(raw);initial.refreshIntent();custody=await initial.verify({recordDigest:sha(raw)});
 }else custody=await initial.verify();
 const original={...custody.source,bytesDigest:custody.release.bytesDigest,recordDigest:custody.recordDigest};
 const identity={repositoryId,ownerId},files=new Map(),assets=new Map(),calls=[];
 const epochController={commit:original.commit,runId:'103',runAttempt:'1',repositoryId:custody.repositoryId};
 const phaseController={commit:original.commit,runId:'104',runAttempt:'1',repositoryId:custody.repositoryId};
 let parent=custody.resultReceipt.commit,seq=0;
 const filePath=name=>'gate-evidence/v1/'+scope+'/'+name;
 function put(name,bytes){
  const path=filePath(name),commit=sha(Buffer.from('fictional-phase-commit-'+(++seq))).slice(0,40);
  const receipt={path,branch:'main',size:bytes.length,sha256:sha(bytes),blobSha:blob(bytes),...identity,commit};
  files.set(path,{receipt,bytes:Buffer.from(bytes),parent});parent=commit;return receipt;
 }
 function read(name){return files.get(filePath(name));}
 function rewrite(name,value){const f=read(name),bytes=encode(value);f.bytes=bytes;f.receipt={...f.receipt,size:bytes.length,sha256:sha(bytes),blobSha:blob(bytes)};return f.receipt;}
 const i={schemaVersion:1,state:'claim_intent',target,targetDigest:custody.targetDigest,original,custodyResultReceipt:custody.resultReceipt,controller:epochController,
  ownerProofDigests:{headroom:'a'.repeat(64),quiescence:'b'.repeat(64),review:'c'.repeat(64)},createdAt:epochAt};
 const ir=put('epoch/claim-intent.json',encode(i));
 const source={commit:original.commit,runId:original.runId,runAttempt:original.runAttempt,artifactDigest:original.artifactDigest,bytesDigest:original.bytesDigest,versionId:original.versionId};
 const releaseRaw=JSON.stringify({schemaVersion:1,environment:'staging',state:'passed',scansPaused:true,commit:source.commit,runId:source.runId,runAttempt:source.runAttempt,artifactDigest:source.artifactDigest,deployedVersion:source.versionId,smokeCoverage:'empty'});
 const claim=proposeHeldEpochClaim({hold:'held-v1',target,rows:[],source,originalReleaseRaw:releaseRaw,privateIntentDigest:ir.sha256,createdAt:epochAt}).claim;
 const claimDigest=sha(claim.details_json);
 const er={schemaVersion:1,state:'claimed',controller:epochController,targetDigest:custody.targetDigest,original,custodyResultDigest:custody.resultReceipt.sha256,intentDigest:ir.sha256,intentReceipt:ir,claimDigest};
 const epochReceipt=put('epoch/claim-result.json',encode(er));
 const archive=custody.privateArchiveReceipt,release={repositoryId,ownerId,tag:archive.tag,releaseId:archive.releaseId,targetCommit:archive.targetCommit};
 const binding={targetDigest:custody.targetDigest,epochClaimDigest:claimDigest,custodyResultDigest:custody.resultReceipt.sha256,original,controller:phaseController,predecessorReceiptDigest:epochReceipt.sha256,phase,repositoryId,ownerId};
 const dir=join(initial.s.privateRoot,'phase-writer');await mkdir(dir,{mode:0o700});
 const writer=await createPhaseEvidenceWriter({context:binding,localRoot:dir,release,verifyContext:async()=>structuredClone(binding),small:{
  requireAbsent:async(s,n)=>{assert.equal(s,scope);assert.ok(!read(n));},put:async(s,n,b)=>{assert.equal(s,scope);return put(n,b);},get:async(s,n,r)=>{assert.equal(s,scope);assert.deepEqual(read(n).receipt,r);return Buffer.from(read(n).bytes);}},large:{
  put:async(s,k,d,r,b)=>{assert.equal(s,scope);const asset={...r,assetId:997,name:(k==='record'?'evidence-record-':'telemetry-')+d+'.bin',size:b.length,sha256:d};assets.set(asset.assetId,{receipt:asset,bytes:Buffer.from(b)});return asset;},get:async(s,k,d,r)=>{assert.equal(s,scope);assert.deepEqual(assets.get(r.assetId).receipt,r);return Buffer.from(assets.get(r.assetId).bytes);}}});
 const facts=large?Buffer.alloc(600000,42):Buffer.from('{"fictional":true}\n');await writer.begin();if(phase==='capture-queue-facts')await writer.writeRaw('facts',facts);else{assert.equal(phase,'pilot-prepare');const values=pilotPreparation?await pilotPreparation(custody,original):{intent:{fictional:true},result:{fictional:true}};await writer.writeJSON('intent',values.intent);await writer.writeJSON('result',values.result);}await writer.finish();
 const f={initial,custody,original,identity,files,assets,read,rewrite,calls,claim,epochController,phaseController,phase,binding,facts,main:parent,publicMain:original.commit};
 const workflows={
  'staging-gate-epoch-claim.yml':{id:90,path:'.github/workflows/staging-gate-epoch-claim.yml',name:'Protected staging gate epoch claim',state:'active',job:'epoch-claim',step:'Claim exact held staging gate epoch'},
  'staging-gate-phase.yml':{id:91,path:'.github/workflows/staging-gate-phase.yml',name:'Protected staging gate phase',state:'active',job:'gate-phase',step:'Execute exact held staging gate phase'}};
 const native=(c,w,name=phase)=>({run:{display_title:w.job==='epoch-claim'?'Tallyman staging gate epoch claim':'Tallyman staging gate phase: '+name,id:Number(c.runId),workflow_id:w.id,path:w.path,event:'workflow_dispatch',head_branch:'main',head_sha:c.commit,run_attempt:1,status:'completed',conclusion:'success',repository:{id:c.repositoryId,full_name:'niobium-nz/tallyman'},head_repository:{id:c.repositoryId,full_name:'niobium-nz/tallyman'}},job:{id:Number(c.runId)+1000,name:w.job,run_id:Number(c.runId),run_attempt:1,head_sha:c.commit,head_branch:'main',status:'completed',conclusion:'success',steps:[{name:w.step,status:'completed',conclusion:'success'}]}});
 f.epochNative=native(epochController,workflows['staging-gate-epoch-claim.yml']);f.phaseNative=native(phaseController,workflows['staging-gate-phase.yml']);f.additionalNative=[];f.lastPhaseDigest=read('phases/'+phase+'/phase-result.json').receipt.sha256;
 f.newWriter=async(name,outputRoot)=>{
  const c={...phaseController,runId:String(105+f.additionalNative.length)},b={...binding,phase:name,controller:c,predecessorReceiptDigest:f.lastPhaseDigest};
  const directory=outputRoot?join(outputRoot,'phase-evidence',name):join(initial.s.privateRoot,'phase-'+name);await mkdir(directory,{recursive:true,mode:0o700});
  const w=await createPhaseEvidenceWriter({context:b,localRoot:directory,release,verifyContext:async()=>structuredClone(b),small:{
    requireAbsent:async(s,n)=>{assert.equal(s,scope);assert.ok(!read(n));},put:async(s,n,bytes)=>{assert.equal(s,scope);const r=put(n,bytes);f.main=parent;return r;},get:async(s,n,r)=>{assert.equal(s,scope);assert.deepEqual(read(n).receipt,r);return Buffer.from(read(n).bytes);}},large:{
    put:async(s,k,d,r,bytes)=>{const a={...r,assetId:997+assets.size,name:(k==='record'?'evidence-record-':'telemetry-')+d+'.bin',size:bytes.length,sha256:d};assets.set(a.assetId,{receipt:a,bytes:Buffer.from(bytes)});return a;},get:async(s,k,d,r)=>Buffer.from(assets.get(r.assetId).bytes)}});
  const complete=async()=>{const result=await w.finish();f.lastPhaseDigest=result.sha256;f.additionalNative.push(native(c,workflows['staging-gate-phase.yml'],name));return result;};
  return {w,b,directory,complete};
 };
 f.appendPhase=async(name,overrides={})=>{const {w,complete}=await f.newWriter(name);await w.begin();for(const slot of PHASE_EVIDENCE_LAYOUTS[name]){if(slot.optional&&!Object.hasOwn(overrides,slot.name))continue;const value=overrides[slot.name]??(slot.name.startsWith('deployment-')?{state:slot.name.slice(11)}:{fictional:name,slot:slot.name});if(slot.kind==='json')await w.writeJSON(slot.name,value);else await w.writeRaw(slot.name,Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value)+'\n'));}await complete();};
 const ghFetch=async(u,o)=>{
  calls.push(u);assert.equal(o.method,'GET');assert.equal(o.headers.Authorization,'Bearer fictional-github');assert.equal(o.redirect,'error');
  if(u===pub)return Response.json({id:custody.repositoryId,full_name:'niobium-nz/tallyman',default_branch:'main'});
  if(u===pub+'/branches/main')return Response.json({name:'main',commit:{sha:f.publicMain}});
  if(u.startsWith(pub+'/actions/workflows/')){const w=workflows[u.split('/').at(-1)];assert.ok(w);const {job,step,...row}=w;return Response.json(row);}
  for(const n of [f.epochNative,f.phaseNative,...f.additionalNative]){if(u===pub+'/actions/runs/'+n.run.id)return Response.json(n.run);if(u===pub+'/actions/runs/'+n.run.id+'/attempts/1/jobs?per_page=100')return Response.json({total_count:1,jobs:[n.job]});}
  assert.fail('unexpected public read');
 };
 const evidenceFetch=async(u,o)=>{
  calls.push(u);assert.equal(o.method??'GET','GET');
  if(u===cdn){assert.deepEqual(o.headers,{Accept:'application/octet-stream'});return new Response(assets.get(f.readAsset??997).bytes,{headers:{'content-type':'application/octet-stream'}});}
  assert.equal(o.headers.Authorization,'Bearer fictional-evidence');const override=f.override?.(u,o);if(override!==undefined)return override;
  if(u===priv)return Response.json(initial.p.repo);
  if(u===priv+'/branches/main')return Response.json({name:'main',commit:{sha:f.main}});
  if(u===priv+'/releases/'+release.releaseId)return Response.json({...initial.release});
  const assetMetadata=entry=>({id:entry.receipt.assetId,name:entry.receipt.name,state:'uploaded',content_type:'application/octet-stream',size:entry.receipt.size,digest:'sha256:'+entry.receipt.sha256,url:priv+'/releases/assets/'+entry.receipt.assetId,uploader:initial.p.repo.owner});
  if(u===priv+'/releases/'+release.releaseId+'/assets?per_page=100')return Response.json([...assets.values()].map(assetMetadata));
  if(u.startsWith(priv+'/releases/assets/')){const id=Number(u.split('/').at(-1));f.readAsset=id;return o.headers.Accept==='application/octet-stream'?new Response(null,{status:302,headers:{Location:cdn}}):Response.json(assetMetadata(assets.get(id)));}
  const url=new URL(u),suffix=url.pathname.slice(new URL(priv).pathname.length);
  if(suffix==='/commits'){const e=files.get(url.searchParams.get('path'));assert.ok(e);return Response.json([{sha:e.receipt.commit}]);}
  if(suffix.startsWith('/commits/')){const e=[...files.values()].find(e=>e.receipt.commit===suffix.split('/').at(-1));assert.ok(e);return Response.json({sha:e.receipt.commit,parents:[{sha:e.parent}],files:[{filename:e.receipt.path,status:'added',sha:e.receipt.blobSha}]});}
  if(suffix.startsWith('/contents/')){const e=files.get(suffix.slice(10)),ref=url.searchParams.get('ref');assert.ok(e);if(ref===e.parent)return new Response(null,{status:404});assert.ok([e.receipt.commit,'main'].includes(ref));return Response.json({type:'file',name:e.receipt.path.split('/').at(-1),path:e.receipt.path,size:e.bytes.length,sha:e.receipt.blobSha,encoding:'base64',content:e.bytes.toString('base64')});}
  assert.fail('unexpected private read');
 };
 const auth={ghToken:'fictional-github',evidenceToken:'fictional-evidence',ghFetch,evidenceFetch};
 f.auth=auth;f.verifyEpoch=patch=>verifyRetainedEpochEvidence({custody,target,hold:'held-v1',rows:[claim],...auth,...patch});
 f.verifyPhase=async patch=>rehydratePhaseEvidence({custody,epoch:await f.verifyEpoch(),phase,...auth,...patch});
 return f;
}
test('genuine retained epoch plus native successful phase produces strictly branded exact raw facts copy',async t=>{
 const f=await setup(t),e=await f.verifyEpoch();assert.ok(isVerifiedRetainedEpochEvidence(e)&&Object.isFrozen(e));assert.equal(isVerifiedRetainedEpochEvidence({...e}),false);
 const p=await f.verifyPhase({epoch:e});assert.ok(isVerifiedRetainedPhase(p)&&Object.isFrozen(p));assert.equal(isVerifiedRetainedPhase({...p}),false);
 const facts=readRetainedQueueFacts(p);assert.deepEqual(facts.bytes,f.facts);assert.equal(facts.sha256,sha(f.facts));facts.bytes[0]^=1;assert.deepEqual(readRetainedQueueFacts(p).bytes,f.facts);
 assert.throws(()=>readRetainedQueueFacts({...p}));assert.throws(()=>readRetainedPhaseSlot(p,'arbitrary'));assert.ok(f.calls.every(u=>!u.includes('/actions/artifacts')));
});
test('exact same-custody record asset readback supports facts above Contents cap',async t=>{const f=await setup(t,{large:true}),p=await f.verifyPhase();assert.deepEqual(readRetainedQueueFacts(p).bytes,f.facts);assert.ok(f.calls.includes(cdn));});
for(const [name,mutate] of [
 ['failed epoch native',f=>f.epochNative.run.conclusion='failure'],['skipped epoch native',f=>f.epochNative.job.steps[0].conclusion='skipped'],
 ['wrong epoch intent version',f=>{const i=JSON.parse(f.read('epoch/claim-intent.json').bytes);i.original.versionId='other-version';f.rewrite('epoch/claim-intent.json',i);}],
 ['wrong epoch result linkage',f=>{const r=JSON.parse(f.read('epoch/claim-result.json').bytes);r.claimDigest='0'.repeat(64);f.rewrite('epoch/claim-result.json',r);}],
 ['epoch result ambiguous history',f=>{f.override=u=>u.includes('/commits?')&&u.includes(encodeURIComponent('epoch/claim-result.json'))?Response.json([{sha:'1'.repeat(40)},{sha:'2'.repeat(40)}]):undefined;}],
])test(name+' refuses',async t=>{const f=await setup(t);mutate(f);await assert.rejects(f.verifyEpoch());});
for(const [name,mutate] of [
 ['failed phase native',f=>f.phaseNative.run.conclusion='failure'],['skipped phase step',f=>f.phaseNative.job.steps[0].conclusion='skipped'],['wrong native attempt',f=>f.phaseNative.run.run_attempt=2],['wrong native dispatch phase',f=>f.phaseNative.run.display_title='Tallyman staging gate phase: pilot-prepare'],
 ['wrong phase original source',f=>{const r=JSON.parse(f.read('phases/'+f.phase+'/phase-result.json').bytes);r.binding.original.versionId='different-version';f.rewrite('phases/'+f.phase+'/phase-result.json',r);}],
 ['wrong predecessor',f=>{const r=JSON.parse(f.read('phases/'+f.phase+'/phase-result.json').bytes);r.binding.predecessorReceiptDigest='0'.repeat(64);f.rewrite('phases/'+f.phase+'/phase-result.json',r);}],
 ['missing required slot',f=>{const r=JSON.parse(f.read('phases/'+f.phase+'/phase-result.json').bytes);r.outputs=[];f.rewrite('phases/'+f.phase+'/phase-result.json',r);}],
 ['unrelated private commit between slot and result',f=>{f.read('phases/'+f.phase+'/phase-result.json').parent='0'.repeat(40);}],
 ['wrong current raw bytes',f=>{const d=f.read('phases/'+f.phase+'/facts.bin');d.bytes=Buffer.from(d.bytes);d.bytes[0]^=1;}],
 ['wrong data manifest digest',f=>{const m=JSON.parse(f.read('phases/'+f.phase+'/slot-facts.json').bytes);m.digest='0'.repeat(64);f.rewrite('phases/'+f.phase+'/slot-facts.json',m);}],
 ['wrong current main',f=>{f.publicMain='0'.repeat(40);}],
])test(name+' refuses',async t=>{const f=await setup(t);mutate(f);await assert.rejects(f.verifyPhase());});
test('forged epoch or predecessor/custody and absent current claim rows reject',async t=>{const f=await setup(t),e=await f.verifyEpoch();await assert.rejects(f.verifyEpoch({rows:[]}));await assert.rejects(f.verifyEpoch({hold:'unclaimed-v1'}));await assert.rejects(f.verifyEpoch({custody:{...f.custody}}));await assert.rejects(f.verifyPhase({epoch:{...e}}));await assert.rejects(f.verifyPhase({epoch:e,predecessor:{...e}}));});
test('corrupt raw large facts and conflicting original draft receipt fail closed',async t=>{
 const f=await setup(t,{large:true});f.assets.get(997).bytes[0]^=1;await assert.rejects(f.verifyPhase());
 const g=await setup(t,{large:true});g.initial.release.target_commitish='0'.repeat(40);await assert.rejects(g.verifyPhase());
});
test('phase result path with ambiguous history or extra commit file refuses',async t=>{
 const f=await setup(t);f.override=u=>u.includes('/commits?')&&u.includes(encodeURIComponent('phases/'+f.phase+'/phase-result.json'))?Response.json([{sha:'1'.repeat(40)},{sha:'2'.repeat(40)}]):undefined;await assert.rejects(f.verifyPhase());
 const g=await setup(t),r=g.read('phases/'+g.phase+'/phase-result.json');g.override=u=>u.includes('/commits/'+r.receipt.commit)?Response.json({sha:r.receipt.commit,parents:[{sha:r.parent}],files:[{filename:r.receipt.path,status:'added',sha:r.receipt.blobSha},{filename:'unexpected',status:'added',sha:'3'.repeat(40)}]}):undefined;await assert.rejects(g.verifyPhase());
});


test('fixed genuine empty and one-phase prefix gives the exact next binding, not authorization',async t=>{
 const f=await setup(t,{phase:'pilot-prepare'}),epoch=await f.verifyEpoch();
 const empty=verifyPhasePrefix({custody:f.custody,epoch,phases:[]});assert.equal(empty.next,'pilot-prepare');assert.ok(isVerifiedPhasePrefix(empty));
 assert.deepEqual(proposeNextFixturePhase({prefix:empty,phase:'pilot-prepare',controller:f.phaseController}),f.binding);
 const first=await f.verifyPhase({epoch}),one=verifyPhasePrefix({custody:f.custody,epoch,phases:[first]});
 assert.equal(one.next,'pilot-resume');const next={...f.phaseController,runId:'105'};
 const b=proposeNextFixturePhase({prefix:one,phase:'pilot-resume',controller:next});assert.equal(b.predecessorReceiptDigest,first.resultReceipt.sha256);assert.equal(b.phase,'pilot-resume');assert.deepEqual(b.controller,next);
 const rehydrated=await rehydratePhasePrefix({custody:f.custody,epoch,next:'pilot-resume',...f.auth});assert.equal(rehydrated.next,'pilot-resume');assert.deepEqual(rehydrated.usedRunIds,one.usedRunIds);
 assert.equal(one.disposition,'retained_prefix_only');assert.ok(Object.isFrozen(one.phases));assert.ok(Object.isFrozen(b.controller));
});
test('fixed phase prefix rejects skipped phase, forged phase and epoch, current run collision or wrong source',async t=>{
 const f=await setup(t),epoch=await f.verifyEpoch(),facts=await f.verifyPhase({epoch});
 assert.throws(()=>verifyPhasePrefix({custody:f.custody,epoch,phases:[facts]}));
 assert.throws(()=>verifyPhasePrefix({custody:f.custody,epoch:{...epoch},phases:[]}));
 const g=await setup(t,{phase:'pilot-prepare'}),e=await g.verifyEpoch(),p=await g.verifyPhase({epoch:e});
 const prefix=verifyPhasePrefix({custody:g.custody,epoch:e,phases:[p]});
 for(const phases of [[{...p}],[p,p],[facts]])assert.throws(()=>verifyPhasePrefix({custody:g.custody,epoch:e,phases}));
 for(const controller of [g.phaseController,g.epochController,{...g.phaseController,runId:g.custody.controller.runId},{...g.phaseController,runId:g.original.runId},{...g.phaseController,runId:'105',commit:'0'.repeat(40)},{...g.phaseController,runId:'105',runAttempt:'2'}])assert.throws(()=>proposeNextFixturePhase({prefix,phase:'pilot-resume',controller}));
 assert.throws(()=>proposeNextFixturePhase({prefix:{...prefix},phase:'pilot-resume',controller:{...g.phaseController,runId:'105'}}));
 assert.throws(()=>proposeNextFixturePhase({prefix,phase:'pilot-start',controller:{...g.phaseController,runId:'105'}}));
 await assert.rejects(rehydratePhasePrefix({custody:g.custody,epoch:e,next:'pilot-start',...g.auth}));
});
test('the ordered phase list is fixed and does not equate fixture evidence with closure/recovery',()=>{
 assert.equal(FIXTURE_PHASE_SEQUENCE.length,32);assert.equal(new Set(FIXTURE_PHASE_SEQUENCE).size,32);
 assert.ok(FIXTURE_PHASE_SEQUENCE.indexOf('pilot-resume')<FIXTURE_PHASE_SEQUENCE.indexOf('pilot-start'));
 assert.equal(FIXTURE_PHASE_SEQUENCE[FIXTURE_PHASE_SEQUENCE.indexOf('capture-queue_over_limit')-1],'capture-queue-facts');
 assert.ok(FIXTURE_PHASE_SEQUENCE.indexOf('retention-restore')<FIXTURE_PHASE_SEQUENCE.indexOf('capture-fetch_max_grid'));
 assert.equal(FIXTURE_PHASE_SEQUENCE.at(-1),'capture-summary');assert.ok(!FIXTURE_PHASE_SEQUENCE.includes('epoch-close'));
});
test('private main change after genuine epoch read refuses otherwise valid phase history',async t=>{
 const f=await setup(t,{phase:'pilot-prepare'}),epoch=await f.verifyEpoch();f.main='a'.repeat(40);
 await assert.rejects(f.verifyPhase({epoch}),{code:'retained_phase_history_changed'});
});


test('native mock full fixed prefix binds retention window, rejects cropped plan, and captures once with real retained provenance',async t=>{
 const f=await setup(t,{phase:'pilot-prepare'}),captureFrom=at+3600,to=captureFrom+100*3600,now=(to+60)*1000;
 const run={schemaVersion:1,operation:'staging_retention_window',phase:'operations',state:'started',prepared:{target:{workerName:'tallyman-staging'},artifactDigest:f.original.artifactDigest,bytesDigest:f.original.bytesDigest},executionVersion:'fictional-retention-version',captureFrom,captureToExclusive:to,expectedInvocations:100,completedAt:captureFrom-60,scansPaused:true,workerHardOff:true,queuePaused:true};
 const stopped={...run,state:'stopped',parent:run,completedAt:to+10};
 for(const phase of FIXTURE_PHASE_SEQUENCE.slice(1,FIXTURE_PHASE_SEQUENCE.indexOf('capture-scheduled_operations'))){await f.appendPhase(phase,phase==='retention-operations-start'?{result:run}:phase==='retention-stop'?{result:stopped}:{});}
 const epoch=await f.verifyEpoch(),prefix=await rehydratePhasePrefix({custody:f.custody,epoch,next:'capture-scheduled_operations',...f.auth});
 const plan={id:'scheduled_operations',workerName:'tallyman-staging',versionId:run.executionVersion,from:captureFrom*1000,to:to*1000-1,expectedInvocations:100};
 assert.equal(await verifyFixedCapturePlan({prefix,scenario:plan,now}),null);
 await assert.rejects(verifyFixedCapturePlan({prefix,scenario:{...plan,from:plan.from+1},now}),{code:'protected_capture_plan_unverified'});
 await assert.rejects(verifyFixedCapturePlan({prefix,scenario:{...plan,id:'fetch_max_grid'},now}),{code:'protected_capture_witness_required'});
 const output=join(f.initial.s.privateRoot,'capture');await mkdir(join(output,'proofs'),{recursive:true,mode:0o700});
 const {w,complete,directory}=await f.newWriter('capture-scheduled_operations',output);await w.begin();
 const events=[];for(let i=0;i<100;i++){
  const timestamp=captureFrom*1000+i*3600000,workers={scriptName:plan.workerName,scriptVersion:{id:plan.versionId},eventType:'cron'};
  events.push({dataset:'cloudflare-workers',timestamp,$workers:{...workers,cpuTimeMs:0,wallTimeMs:12,outcome:'ok'},$metadata:{type:'cf-worker-event',id:'invoked-'+i,requestId:'request-'+i}});
  events.push({dataset:'cloudflare-workers',timestamp,$workers:workers,$metadata:{type:'cf-worker-log',id:'log-'+i,requestId:'request-'+i,level:'log'},source:{event:'tallyman_scheduled_workload',schemaVersion:1,branch:'operations',completed:true,status:i<2?'worked':'idle',counts:{unpaidClaimsRecovered:0,paidClaimsUnknown:0,deadlineJobsCancelled:0,deadlinePaidUnknown:0,publishedJobs:0,deletedJobs:i<2?25:0,deletedSummaries:i<2?25:0,deletedAuditEvents:0}}});
 }
 let queries=0;await assert.rejects(captureProtectedScenario({prefix,scenario:plan,writer:w,outputDir:output,now:()=>now,env:{CLOUDFLARE_ACCOUNT_ID:'f'.repeat(32),CLOUDFLARE_API_TOKEN:'fictional'},fetcher:async()=>{queries++;}}),{code:'protected_capture_target_mismatch'});assert.equal(queries,0);
 const supplied=structuredClone(plan),env={CLOUDFLARE_ACCOUNT_ID:target.accountId,CLOUDFLARE_API_TOKEN:'fictional'};
 const capture=captureProtectedScenario({prefix,scenario:supplied,writer:w,outputDir:output,now:()=>now,env,fetcher:async(u,o)=>{queries++;assert.ok(u.includes('/accounts/'+target.accountId+'/'));assert.equal(o.headers.Authorization,'Bearer fictional');const req=JSON.parse(o.body);assert.deepEqual(req.timeframe,{from:plan.from,to:plan.to});return Response.json({success:true,result:{run:{status:'COMPLETED'},events:{count:events.length,events}}});}});
 supplied.from++;env.CLOUDFLARE_ACCOUNT_ID='f'.repeat(32);env.CLOUDFLARE_API_TOKEN='changed-fictional';const result=await capture;
 assert.equal(queries,1);assert.deepEqual(result,{scenario:'scheduled_operations',captureRecorded:true,acceptance:'not_evaluated'});await complete();
 assert.ok(f.read('phases/capture-scheduled_operations/scenario-result.json'));const stored=JSON.parse(f.read('phases/capture-scheduled_operations/scenario-result.json').bytes);
 assert.deepEqual(stored.partial.workload,{maximumInvocations:2,partialInvocations:0,idleInvocations:98});
});

test('genuine retained terminal optional native times are strict and repeated',async t=>{
 const {requireRetainedReportedStepInterval}=await import('../../scripts/gates/retained-phase-evidence.mjs'),f=await setup(t);
 const absent=await f.verifyPhase();assert.equal(absent.nativeTiming,null);assert.throws(()=>requireRetainedReportedStepInterval({phase:absent,from:1,to:2}));
 function clocks(n){Object.assign(n.run,{created_at:'2026-12-30T00:00:00Z',run_started_at:'2026-12-30T00:00:01Z',updated_at:'2026-12-30T00:02:00Z'});Object.assign(n.job,{started_at:'2026-12-30T00:00:02Z',completed_at:'2026-12-30T00:01:18Z'});Object.assign(n.job.steps[0],{number:4,started_at:'2026-12-29T16:00:12.137-08:00',completed_at:'2026-12-30T13:01:17.531+13:00'});}
 clocks(f.phaseNative);clocks(f.epochNative);
 const e=await f.verifyEpoch(),p=await f.verifyPhase({epoch:e}),{stepStartedAtMs:from,stepCompletedAtMs:to}=p.nativeTiming;
 assert.deepEqual(p.native,{workflowId:91,jobId:1104});assert.equal(from,Date.parse(f.phaseNative.job.steps[0].started_at));assert.equal(requireRetainedReportedStepInterval({phase:p,from,to}).effectAuthority,false);assert.equal(requireRetainedReportedStepInterval({phase:e,from,to}).actualObservationOrigin,'not_evaluated');
 assert.throws(()=>requireRetainedReportedStepInterval({phase:{...p},from,to}));assert.throws(()=>requireRetainedReportedStepInterval({phase:p,from,to:to+1}));
 let n=0;await assert.rejects(f.verifyPhase({epoch:e,ghFetch:async(u,o)=>{const r=await f.auth.ghFetch(u,o);if(u.endsWith('/actions/runs/104/attempts/1/jobs?per_page=100')&&++n===2){const v=await r.json();v.jobs[0].steps[0].completed_at='2026-12-30T13:01:17.532+13:00';return Response.json(v);}return r;}}));assert.equal(n,2);
 delete f.phaseNative.job.steps[0].completed_at;await assert.rejects(f.verifyPhase({epoch:e}),{code:'retained_native_timing_unverified'});
});


async function pilotControlFixture(t,editInitial=()=>{},editIntents=()=>{}){
 const {buildFixtureBatch}=await import('../../scripts/gates/fixture.mjs');
 const {QUOTAS}=await import('../../scripts/gates/contract.mjs');
 let prepared,batch,request,pt,until=at+26*3600;
 const f=await setup(t,{phase:'pilot-prepare',epochAt:at-30,pilotPreparation:async(c,o)=>{
  pt={environment:'staging',workerName:target.workerName,databaseId:target.databaseId,queueId:target.queueId};
  request={schemaVersion:1,environment:'staging',runId:'pilot',stage:'pilot',scheduledAt:at,release:{commit:o.commit,runId:o.runId,runAttempt:o.runAttempt,artifactDigest:o.artifactDigest,versionId:o.versionId}};
  batch=await buildFixtureBatch({runId:'pilot',stage:'pilot',scheduledAt:at,sourceCommit:o.commit,now:at-20});
  const intent={schemaVersion:1,operation:'prepare_staging_fixtures',state:'intent',createdAt:at-20,request,target:pt,artifactDigest:o.artifactDigest,bytesDigest:o.bytesDigest,expected:batch.expected,scanIds:batch.scanIds,configIds:batch.configIds,businessIds:batch.businessIds,approvalId:batch.approvalId};
  editIntents('prepare',intent);prepared={...intent,state:'prepared',completedAt:at-18,scansPaused:true,workerHardOff:true};return {intent,result:prepared};
 }});
 const o=f.original,qt={accountId:target.accountId,environment:'staging',workerName:target.workerName,queueId:target.queueId};
 await f.appendPhase('pilot-resume'); // only opaque receipt association; no invented producer schema
 const profileIntent={schemaVersion:1,operation:'configure_staging_fixture_profile',state:'intent',createdAt:at+1,environment:'staging',runId:'pilot',stage:'pilot',until,fixtureScenario:'near_limit',artifactDigest:o.artifactDigest,bytesDigest:o.bytesDigest,commit:o.commit,releaseRunId:o.runId,releaseRunAttempt:o.runAttempt,beforeVersion:o.versionId,journalId:'staging-fixture-profile-pilot-pilot',target:pt,scanIds:batch.scanIds,approvalId:batch.approvalId,quiescenceVerified:true};
 editIntents('profile',profileIntent);
 const profile={...profileIntent,state:'configured',completedAt:at+2,afterVersion:'pilot-profile-version',bindingsAfter:[...Object.entries({SCANS_ENABLED:'false',LOCAL_IDENTITY:'false',ENVIRONMENT:'staging',APPLICATION_VERSION:o.commit,PROVIDER_MODE:'fixture',FIXTURE_SCENARIO:'near_limit',STAGING_BENCHMARK_UNTIL:String(until),ACCESS_ISSUER:'https://fictional.cloudflareaccess.com',ACCESS_AUDIENCE:'fictional-audience'}).map(([name,text])=>({name,type:'plain_text',text})),{name:'DB',type:'d1',id:target.databaseId},{name:'JOBS',type:'queue',queue_name:'tallyman-staging-jobs'}],scansPaused:true,workerHardOff:true};
 const expected={...batch.expected,businessesEnabled:true,scansPaused:false,activatedAt:at+4,until};
 const ai={schemaVersion:1,operation:'activate_staging_fixtures',state:'intent',createdAt:at,runId:'pilot',stage:'pilot',sourceVersion:o.versionId,scanIds:batch.scanIds,businessIds:batch.businessIds,request,target:pt,preparedApprovalId:batch.approvalId,approvalId:batch.approvalId+'-activated',artifactDigest:o.artifactDigest,bytesDigest:o.bytesDigest,until,quiescenceVerified:true,headroomReviewed:true,headroom:{schemaVersion:1,environment:'staging',capturedAt:at*1000,quotas:Object.entries(QUOTAS).map(([id,policy])=>({id,scope:policy.scope,source:'cloudflare',observedAt:at*1000,windowStart:Math.floor(at/86400)*86400000,windowEnd:at*1000,used:0,plannedAdditional:id.endsWith('queue_operations')?7350:1}))},expected:{...expected,activatedAt:at},measurementGate:'not_evaluated'};
 editInitial(ai.expected);editIntents('start',ai);
 const active={...ai,state:'activated',completedAt:at+5,expected,profile,activatedVersion:'pilot-active-version',scansPaused:false,workerHardOff:false};
 await f.appendPhase('pilot-start',{intent:ai,'profile-intent':profileIntent,'profile-result':profile,result:active});
 const si={schemaVersion:1,operation:'stop_staging_fixtures',state:'intent',createdAt:at+10,target:pt,runId:'pilot',stage:'pilot',preparedApprovalId:batch.approvalId,sourceVersion:o.versionId,artifactDigest:o.artifactDigest,bytesDigest:o.bytesDigest,until,scanIds:batch.scanIds,businessIds:batch.businessIds,activationState:'activated',auditId:batch.approvalId+'-stopped',quiescenceVerified:false,ownerReviewRequired:true};
 editIntents('stop',si);
 await f.appendPhase('pilot-stop',{intent:si,result:{...si,state:'stopped',stoppedAt:at+11,scansPaused:true,workerHardOff:true,schedules:0,completedAt:at+12}});
 const qi={schemaVersion:1,operation:'set_staging_fixture_queue_delivery',state:'intent',createdAt:at+20,target:qt,beforePaused:false,requestedPaused:true,changed:true,stableConfig:{schemaVersion:1,target:qt,queue:{queue_id:target.queueId,queue_name:'tallyman-staging-jobs',settings:{delivery_delay:0,message_retention_period:86400},producers:[{type:'worker',script:target.workerName}]},consumers:[{type:'worker',consumer_id:'3'.repeat(32),script:target.workerName,settings:{batch_size:1,max_concurrency:2,max_retries:3,max_wait_time_ms:1000,retry_delay:60}}]},workerVersion:'pilot-paused-version',quiescenceVerified:false};
 await f.appendPhase('pilot-queue-pause',{intent:qi,result:{...qi,state:'configured',completedAt:at+21,currentPaused:true}});
 const iso=n=>new Date(n*1000).toISOString();
 const clocks=(n,start)=>{Object.assign(n.run,{created_at:iso(start),run_started_at:iso(start),updated_at:iso(start+9)});Object.assign(n.job,{started_at:iso(start),completed_at:iso(start+9)});Object.assign(n.job.steps[0],{number:4,started_at:iso(start),completed_at:iso(start+9)});};
 [f.epochNative,f.phaseNative,...f.additionalNative].forEach((n,i)=>clocks(n,at-30+i*10));
 const get=async()=>rehydratePhasePrefix({custody:f.custody,epoch:await f.verifyEpoch(),next:'capture-queue_results_100',...f.auth});
 return {f,get,active,clocks};
}
test('exact retained first-five pilot controls associate native receipt and own-step clocks only, never fabricate resume or capture witness',async t=>{
 const {proposeRetainedPilotControlReceiptAssociation,isRetainedPilotControlReceiptAssociation}=await import('../../scripts/gates/retained-pilot-controls.mjs');
 const {f,get,active,clocks}=await pilotControlFixture(t);
 const prefix=await get(),candidate=await proposeRetainedPilotControlReceiptAssociation({prefix});
 assert.ok(isRetainedPilotControlReceiptAssociation(candidate));assert.equal(isRetainedPilotControlReceiptAssociation({...candidate}),false);assert.equal(candidate.activationInitialExpectedAt,at);assert.equal(candidate.activationIntentAt,at);assert.equal(candidate.activationReportedAt,at+4);assert.equal(candidate.captureWindow,'unavailable');assert.equal(candidate.pilotResumeSemantics,'unavailable');assert.equal(candidate.actualQuiescence,'not_evaluated');assert.equal(candidate.effectAuthority,false);assert.equal(candidate.phases.length,5);
 assert.equal(candidate.privateMain,prefix.previous.resultReceipt.commit);
 await assert.rejects(proposeRetainedPilotControlReceiptAssociation({prefix:{...prefix}}));
 await assert.rejects(proposeRetainedPilotControlReceiptAssociation({prefix,quiescenceVerified:true}));
 const plan={id:'queue_results_100',workerName:target.workerName,versionId:active.activatedVersion,from:(at)*1000,to:(at+21)*1000,expectedInvocations:100};
 await assert.rejects(verifyFixedCapturePlan({prefix,scenario:plan,now:(at+30)*1000}),{code:'protected_capture_witness_required'});
 const phaseIntent=f.read('phases/pilot-start/phase-intent.json'),oldParent=phaseIntent.parent;phaseIntent.parent='f'.repeat(40);
 await assert.rejects(proposeRetainedPilotControlReceiptAssociation({prefix:await get()}));phaseIntent.parent=oldParent;
 const n=f.additionalNative[1];clocks(n,at+6);
 await assert.rejects(proposeRetainedPilotControlReceiptAssociation({prefix:await get()}));clocks(n,at);
 f.main='e'.repeat(40);await assert.rejects(proposeRetainedPilotControlReceiptAssociation({prefix:await get()}));
});

test('digest-consistent native retained pilot receipts with impossible initial expected facts refuse before any capture witness',async t=>{
 const {proposeRetainedPilotControlReceiptAssociation}=await import('../../scripts/gates/retained-pilot-controls.mjs');
 for(const change of [
  v=>v.activatedAt=at-1, // before scheduled quarter-hour, although prepared
  v=>v.activatedAt=at-19, // before completed preparation
  v=>v.activatedAt=at+1, // after immutable activation intent
  v=>v.activatedAt=0,
  v=>v.jobs=244,
  v=>v.until++,
  v=>v.unexpected='fictional'
 ]){
  const {get}=await pilotControlFixture(t,change);
  const prefix=await get();assert.ok(isVerifiedPhasePrefix(prefix)); // actual fictional receipt lineage verified first
  await assert.rejects(proposeRetainedPilotControlReceiptAssociation({prefix}));
 }
});

test('digest-consistent pilot receipts reject nonproducer intent shapes and contradictory historical literals',async t=>{
 const {proposeRetainedPilotControlReceiptAssociation}=await import('../../scripts/gates/retained-pilot-controls.mjs');
 for(const [phase,change] of [
  ['prepare',v=>v.completedAt=at-18],
  ['profile',v=>v.environment='production'],
  ['profile',v=>delete v.environment],
  ['profile',v=>v.quiescenceVerified=false],
  ['profile',v=>v.afterVersion='pilot-profile-version'],
  ['start',v=>v.quiescenceVerified=false],
  ['start',v=>delete v.quiescenceVerified],
  ['start',v=>v.headroomReviewed=false],
  ['start',v=>v.measurementGate='passed'],
  ['start',v=>delete v.measurementGate],
  ['start',v=>v.claimReceipt={fictional:true}],
  ['start',v=>v.profileReused=true],
  ['start',v=>v.headroom.environment='production'],
  ['stop',v=>v.stoppedAt=at+11],
  ['stop',v=>v.extra='fictional'],
  ['stop',v=>v.ownerReviewRequired=false]
 ]){
  const {get}=await pilotControlFixture(t,undefined,(which,value)=>{if(which===phase)change(value);});
  const prefix=await get();assert.ok(isVerifiedPhasePrefix(prefix));await assert.rejects(proposeRetainedPilotControlReceiptAssociation({prefix}));
 }
});

async function retentionPredecessorFixture(t,edit=()=>{}){
 const {buildRetentionFixture}=await import('../../scripts/gates/retention-fixture.mjs');
 const {inspectRetentionJobs}=await import('../../scripts/gates/retention-state.mjs');
 const {firstOperationsTick}=await import('../../scripts/gates/retention-window.mjs');
 const {QUOTAS}=await import('../../scripts/gates/contract.mjs');
 const {DatabaseSync}=await import('node:sqlite'),{readdirSync,readFileSync}=await import('node:fs');
 const f=await setup(t,{phase:'pilot-prepare',bindRecord:true}),o=f.original,pt={environment:'staging',workerName:target.workerName,databaseId:target.databaseId,queueId:target.queueId};
 const originalRaw=JSON.stringify({schemaVersion:1,environment:'staging',state:'passed',scansPaused:true,commit:o.commit,runId:o.runId,runAttempt:o.runAttempt,artifactDigest:o.artifactDigest,deployedVersion:o.versionId,smokeCoverage:'empty'});assert.equal(sha(originalRaw),o.recordDigest);
 const base={commit:o.commit,runId:o.runId,runAttempt:o.runAttempt,artifactDigest:o.artifactDigest},sourceReleaseId='release-'+o.runId+'-'+o.runAttempt+'-staging';
 const restoredVersion='00000000-0000-4000-8000-000000000091',profileVersion='00000000-0000-4000-8000-000000000092';
 const release={...base,versionId:restoredVersion},headroom=sec=>({schemaVersion:1,environment:'staging',capturedAt:sec*1000,quotas:Object.entries(QUOTAS).map(([id,p])=>({id,scope:p.scope,source:'cloudflare',observedAt:sec*1000,windowStart:Math.floor(sec/86400)*86400000,windowEnd:sec*1000,used:0,plannedAdditional:id.endsWith('queue_operations')?7350:1}))});
 const stopAt=at+100,restoreAt=at+120,prepAt=at+140,maintAt=at+160,finishAt=at+5000,opsAt=at+6400,from=firstOperationsTick(opsAt),to=from+100*3600,until=to+3600;
 const osi={schemaVersion:1,operation:'stop_staging_fixtures',state:'intent',createdAt:stopAt,target:pt,runId:'oversized',stage:'oversized',preparedApprovalId:'staging-fixture-oversized-oversized',sourceVersion:o.versionId,artifactDigest:o.artifactDigest,bytesDigest:o.bytesDigest,until:at+3000,scanIds:['sf-oversized-g-scan','sf-oversized-t-scan'],businessIds:['sf-6f76657273697a6564-g','sf-6f76657273697a6564-t'],activationState:'activated',auditId:'staging-fixture-oversized-oversized-stopped',quiescenceVerified:false,ownerReviewRequired:true};
 const osr={...osi,state:'stopped',stoppedAt:stopAt+1,scansPaused:true,workerHardOff:true,schedules:0,completedAt:stopAt+2};
 const ri={schemaVersion:1,operation:'restore_staging_artifact',state:'intent',createdAt:restoreAt,restorationId:'after-oversized',recordId:sourceReleaseId+'-restore-after-oversized',target:pt,sourceReleaseId,artifactDigest:o.artifactDigest,bytesDigest:o.bytesDigest,release:{...base,versionId:o.versionId},stoppedCohort:osi.preparedApprovalId,previousVersion:'oversized-stopped-version',databaseBefore:{schemaDigest:'d'.repeat(64),records:{jobs:{rows:0,digest:'e'.repeat(64)}}},headroom:headroom(restoreAt),quiescenceVerified:true,headroomReviewed:true};
 const rr={...ri,state:'restored',completedAt:restoreAt+3,deployedVersion:restoredVersion,release,scansPaused:true,workerHardOff:true,measurementGate:'not_evaluated'};
 const deployment={schemaVersion:1,environment:'staging',commit:o.commit,artifactDigest:o.artifactDigest,runId:o.runId,runAttempt:o.runAttempt,previousVersion:ri.previousVersion,bookmark:null,outstanding:null,deployedVersion:null,lastAttemptedPhase:null,state:'preparing',scansPaused:true,rollback:'manual schema-compatible Worker rollback only; never automatic D1 restore',bytesDigest:o.bytesDigest,restoration:{id:ri.restorationId,originalReleaseId:sourceReleaseId,originalReleaseRecord:originalRaw}};
 const passed={...deployment,deployedVersion:restoredVersion,lastAttemptedPhase:'upload',state:'passed',smokeCoverage:'empty'};
 const source={recordId:ri.recordId,recordRaw:JSON.stringify(passed),originalId:sourceReleaseId,originalRaw};
 const request={schemaVersion:1,environment:'staging',runId:'retention',release},batch=await buildRetentionFixture({runId:'retention',sourceCommit:o.commit,now:prepAt});
 const prepared={schemaVersion:1,operation:'prepare_staging_retention',state:'prepared',createdAt:prepAt,completedAt:prepAt+1,request,target:pt,artifactDigest:o.artifactDigest,bytesDigest:o.bytesDigest,...Object.fromEntries(['expected','scanIds','configIds','businessIds','approvalId'].map(k=>[k,batch[k]])),scansPaused:true,workerHardOff:true};
 const queueSnapshot={currentPaused:true,stableConfig:{schemaVersion:1,target:{accountId:target.accountId,environment:'staging',workerName:target.workerName,queueId:target.queueId},queue:{queue_id:target.queueId,queue_name:'tallyman-staging-jobs',settings:{delivery_delay:0,message_retention_period:86400},producers:[{type:'worker',script:target.workerName}]},consumers:[{type:'worker',consumer_id:'3'.repeat(32),script:target.workerName,settings:{batch_size:1,max_concurrency:2,max_retries:3,max_wait_time_ms:1000,retry_delay:60}}]}};
 const pi={...prepared,state:'intent',completedAt:prepAt,quiescenceVerified:true,headroomReviewed:true,headroom:headroom(prepAt),budget:{month:batch.expected.budgetMonth,policy:null,monthHeld:0,developmentCap:1000000,developmentHeld:862500,invalidMonths:0,invalidPhases:0},queueSnapshot};
 const pli={schemaVersion:1,operation:'configure_staging_retention_profile',state:'intent',createdAt:maintAt+1,environment:'staging',runId:'retention',until,artifactDigest:o.artifactDigest,bytesDigest:o.bytesDigest,commit:o.commit,releaseRunId:o.runId,releaseRunAttempt:o.runAttempt,beforeVersion:restoredVersion,journalId:'staging-retention-profile-retention',target:pt,scanIds:batch.scanIds,preparedApprovalId:batch.approvalId,quiescenceVerified:true,queueSnapshot};
 const pl={...pli,state:'configured',completedAt:maintAt+2,afterVersion:profileVersion,bindingsAfter:[...Object.entries({SCANS_ENABLED:'false',LOCAL_IDENTITY:'false',ENVIRONMENT:'staging',APPLICATION_VERSION:o.commit,PROVIDER_MODE:'fixture',STAGING_BENCHMARK_UNTIL:String(until),ACCESS_ISSUER:'https://fictional.cloudflareaccess.com',ACCESS_AUDIENCE:'fictional-audience'}).map(([name,text])=>({name,text,type:'plain_text'})),{name:'DB',type:'d1',id:target.databaseId},{name:'JOBS',type:'queue',queue_name:'tallyman-staging-jobs'}],scansPaused:true,workerHardOff:true};
 const journal=(phase,state)=>'staging-retention-window-retention-'+phase+'-'+state;
 const run=(phase,state,createdAt,profile,extra)=>({schemaVersion:1,operation:'staging_retention_window',phase,state,createdAt,prepared,profile,source,until,cron:phase==='maintenance'?'*/15 * * * *':'45 * * * *',journalId:journal(phase,state),measurementGate:'not_evaluated',...extra});
 const mi=run('maintenance','intent',maintAt,null,{headroom:headroom(maintAt),quiescenceVerified:true,headroomReviewed:true});
 const mr={...mi,profile:pl,state:'started',journalId:journal('maintenance','started'),completedAt:maintAt+3,executionVersion:profileVersion,scansPaused:true,workerHardOff:true,queuePaused:true};
 // Generate the exact retained terminal snapshot by the existing pure
 // fixture and local in-memory migrated SQLite state, never actual D1.
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());db.exec('PRAGMA foreign_keys=ON');
 for(const name of readdirSync('migrations').filter(n=>n.endsWith('.sql')).sort())db.exec(readFileSync('migrations/'+name,'utf8'));
 for(const s of batch.statements)db.prepare(s.sql).all(...s.params);
 for(const [n,id] of batch.scanIds.entries()){
  const ended=maintAt+900*(n+1);
  db.prepare("UPDATE jobs SET state='cancelled',finished_at=?,error_code='scan_deadline' WHERE scan_id=?").run(ended,id);
  db.prepare("INSERT INTO audit_events VALUES(?,'scan_deadline',?,?,'{}')").run('deadline:'+id,id,ended);
  db.prepare("INSERT INTO scan_summaries SELECT scan_id,keyword_id,COUNT(*),0,0,0,0,? FROM jobs WHERE scan_id=? GROUP BY scan_id,keyword_id").run(ended+1,id);
  db.prepare("UPDATE scans SET state='cancelled',finished_at=? WHERE id=?").run(ended+1,id);
 }
 const terminalSnapshot=(await inspectRetentionJobs({operator:{query:async(sql,params)=>db.prepare(sql).all(...params)},prepared,batch,phase:'terminal',now:finishAt})).snapshot;
 const fi=run('maintenance','finish_intent',finishAt,pl,{parent:mr,terminalSnapshot,quiescenceVerified:false,ownerReviewRequired:true});
 const fr={...fi,state:'finished',journalId:journal('maintenance','finished'),completedAt:finishAt+1,executionVersion:profileVersion,scansPaused:true,workerHardOff:true,queuePaused:true};
 const oi=run('operations','intent',opsAt,pl,{parent:fr,headroom:headroom(opsAt),quiescenceVerified:true,headroomReviewed:true,captureFrom:from,captureToExclusive:to,expectedInvocations:100});
 const op={...oi,state:'started',journalId:journal('operations','started'),completedAt:opsAt+1,executionVersion:profileVersion,scansPaused:true,workerHardOff:true,queuePaused:true};
 const si={...op,state:'stop_intent',createdAt:to+10,journalId:journal('operations','stop_intent'),parent:op};
 const sr={...si,profile:pl,state:'stopped',journalId:journal('operations','stopped'),completedAt:to+11,executionVersion:profileVersion,scansPaused:true,workerHardOff:true,queuePaused:true,quiescenceVerified:false,ownerReviewRequired:true};
 const records={'oversized-stop':{intent:osi,result:osr},'oversized-restore':{intent:ri,result:rr,'deployment-preparing':deployment,'deployment-prepared':{...deployment,state:'prepared'},'deployment-deployed':{...passed,state:'deployed'},'deployment-passed':passed},
  'retention-prepare':{intent:pi,result:prepared},'retention-maintenance-start':{intent:mi,result:mr,'profile-intent':pli,'profile-result':pl},'retention-maintenance-finish':{intent:fi,result:fr},'retention-operations-start':{intent:oi,result:op},'retention-stop':{intent:si,result:sr}};
 edit(records);
 const times={'oversized-stop':stopAt,'oversized-restore':restoreAt,'retention-prepare':prepAt,'retention-maintenance-start':maintAt,'retention-maintenance-finish':finishAt,'retention-operations-start':opsAt,'retention-stop':to+10,'capture-scheduled_operations':to+40};
 for(const phase of FIXTURE_PHASE_SEQUENCE.slice(1,FIXTURE_PHASE_SEQUENCE.indexOf('retention-restore'))){
  await f.appendPhase(phase,records[phase]??{});
  if(Object.hasOwn(times,phase)){const n=f.additionalNative.at(-1),start=phase==='retention-operations-start'?times[phase]-200:times[phase],end=times[phase]+8,iso=x=>new Date(x*1000).toISOString();
   Object.assign(n.run,{created_at:iso(start),run_started_at:iso(start),updated_at:iso(end)});Object.assign(n.job,{started_at:iso(start),completed_at:iso(end)});Object.assign(n.job.steps[0],{number:4,started_at:iso(start),completed_at:iso(end)});}
 }
 const prefix=await rehydratePhasePrefix({custody:f.custody,epoch:await f.verifyEpoch(),next:'retention-restore',...f.auth});
 return {f,prefix,from,to,profileVersion,records};
}
test('genuine retained retention predecessor binds exact source/terminal controls/window without cleaned or restore acceptance',async t=>{
 const {associateRetainedRetentionPredecessor,isRetainedRetentionPredecessor}=await import('../../scripts/gates/retained-retention-predecessor.mjs'),x=await retentionPredecessorFixture(t);
 const p=await associateRetainedRetentionPredecessor({prefix:x.prefix});
 assert.ok(isRetainedRetentionPredecessor(p));assert.equal(isRetainedRetentionPredecessor({...p}),false);assert.equal(p.captureFrom,x.from);assert.equal(p.captureToExclusive,x.to);assert.equal(p.operationsVersion,x.profileVersion);
 for(const k of ['preservation','cleanedState','retentionRestore'])assert.equal(p[k],'unavailable');
 assert.equal(p.captureBoundarySample,'not_retained');assert.equal(p.captureBoundaryCompatibility,'reported_interval_only');
 const operations=x.prefix.phases.find(v=>v.phase==='retention-operations-start');assert.ok(Math.floor(operations.nativeTiming.stepStartedAtMs/1000)<x.from-3600);assert.ok(x.records['retention-operations-start'].intent.createdAt>x.from-3600);
 assert.equal(p.terminalSnapshot,'retained_shape_checked_only');assert.equal(p.scheduledCapture,'receipt_associated_only');assert.equal(p.effectAuthority,false);
 await assert.rejects(associateRetainedRetentionPredecessor({prefix:{...x.prefix}}));await assert.rejects(associateRetainedRetentionPredecessor({prefix:x.prefix,ownerReviewVerified:true}));
});
test('genuine digest-consistent retained retention predecessor refuses altered custody/profile/terminal/window or stop parent',async t=>{
 const {associateRetainedRetentionPredecessor}=await import('../../scripts/gates/retained-retention-predecessor.mjs');
 for(const mutate of [
  r=>r['oversized-restore']['deployment-passed'].restoration.originalReleaseRecord='{}',
  r=>r['retention-prepare'].intent.budget.developmentHeld=999999,
  r=>r['retention-maintenance-start']['profile-result'].bindingsAfter.push({name:'DATAFORSEO_SECRET',type:'plain_text',text:'fictional'}),
  r=>r['retention-maintenance-finish'].intent.terminalSnapshot.jobs[0].paid_attempts=1,
  r=>r['retention-operations-start'].intent.captureFrom++,
  r=>{r['retention-operations-start'].intent.captureFrom+=3600;r['retention-operations-start'].intent.captureToExclusive+=3600;},
  r=>r['retention-stop'].intent.parent={state:'started'},
 ]){const x=await retentionPredecessorFixture(t,mutate);await assert.rejects(associateRetainedRetentionPredecessor({prefix:x.prefix}),{code:'retained_retention_predecessor_unverified'});}
});
test('retention predecessor refuses genuine retained metadata outside recorded producer step and does not require direct phase parents',async t=>{
 const {associateRetainedRetentionPredecessor}=await import('../../scripts/gates/retained-retention-predecessor.mjs'),x=await retentionPredecessorFixture(t);
 const get=async()=>rehydratePhasePrefix({custody:x.f.custody,epoch:await x.f.verifyEpoch(),next:'retention-restore',...x.f.auth});
 // The phase model permits intervening independently retained owner evidence.
 // The fixture supplies an uninterpreted different parent; no owner proof is
 // claimed and the native rehydrator still checks within-phase parent chain.
 const ir=x.f.read('phases/retention-operations-start/phase-intent.json');ir.parent='e'.repeat(40);
 assert.equal((await associateRetainedRetentionPredecessor({prefix:await get()})).effectAuthority,false);
 const n=x.f.additionalNative.find(v=>v.run.display_title==='Tallyman staging gate phase: retention-operations-start'),start=x.records['retention-operations-start'].intent.createdAt+4,iso=v=>new Date(v*1000).toISOString();
 Object.assign(n.run,{created_at:iso(start),run_started_at:iso(start),updated_at:iso(start+8)});
 Object.assign(n.job,{started_at:iso(start),completed_at:iso(start+8)});
 Object.assign(n.job.steps[0],{started_at:iso(start),completed_at:iso(start+8)});
 await assert.rejects(associateRetainedRetentionPredecessor({prefix:await get()}),{code:'retained_retention_predecessor_unverified'});
});
