import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {retainedFixture,target,scope,pub,priv,up,cdn,repositoryId,ownerId,encode,sha,blob} from './fictional-retained-custody.mjs';
import {verifyRetainedEpochEvidence,isVerifiedRetainedEpochEvidence,rehydratePhaseEvidence,isVerifiedRetainedPhase,readRetainedPhaseSlot,readRetainedQueueFacts} from '../../scripts/gates/retained-phase-evidence.mjs';
import {proposeHeldEpochClaim} from '../../scripts/gates/held-epoch-contract.mjs';
import {createPhaseEvidenceWriter,PHASE_EVIDENCE_LAYOUTS} from '../../scripts/gates/phase-evidence-writer.mjs';
import {verifyFixedCapturePlan,captureProtectedScenario} from '../../scripts/gates/protected-capture.mjs';
import {FIXTURE_PHASE_SEQUENCE,isVerifiedPhasePrefix,verifyPhasePrefix,rehydratePhasePrefix,proposeNextFixturePhase} from '../../scripts/gates/phase-sequence.mjs';
const at=1800000000;
async function setup(t,{large=false,phase='capture-queue-facts',pilotPreparation,epochAt=at}={}){
 const initial=await retainedFixture(t);
 const s=initial.source,originalRaw=JSON.stringify({schemaVersion:1,environment:'staging',state:'passed',scansPaused:true,commit:s.commit,runId:s.runId,runAttempt:s.runAttempt,artifactDigest:s.artifactDigest,deployedVersion:s.versionId,smokeCoverage:'empty'});
 initial.intent.recordDigest=sha(originalRaw);initial.refreshIntent();const custody=await initial.verify({recordDigest:sha(originalRaw)});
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
 const f={initial,custody,original,releaseRaw,identity,files,assets,read,rewrite,calls,claim,epochController,phaseController,phase,binding,facts,main:parent,publicMain:original.commit};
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
import {proposePilotResumeCandidate,isPilotResumeCandidate,readPilotResumeCandidate,associatePilotResumeSuppliedSelector,isPilotResumeSuppliedSelectorMatch,readPilotResumeSuppliedSelector} from '../../scripts/gates/pilot-resume-contract.mjs';
import {verifyGateController} from '../../scripts/gates/controller-provenance.mjs';
import {buildFixtureBatch} from '../../scripts/gates/fixture.mjs';
const iso=s=>new Date(s*1000).toISOString();
function clocks(n,from,to){Object.assign(n.run,{created_at:iso(from-4),run_started_at:iso(from-3),updated_at:iso(to+2)});Object.assign(n.job,{started_at:iso(from-2),completed_at:iso(to+1)});Object.assign(n.job.steps[0],{number:3,started_at:iso(from),completed_at:iso(to)});}
async function controller(t,f,{phase='pilot-resume',runId='105',started=at-2,commit=f.original.commit,timing=true}={}){
 const temp=await mkdtemp(join(tmpdir(),'pilot-resume-fiction-'));t.after(()=>rm(temp,{recursive:true,force:true}));const dir=join(temp,'_github_workflow');await mkdir(dir);const path=join(dir,'event.json');
 const repo={id:f.custody.repositoryId,full_name:'niobium-nz/tallyman'},flow='.github/workflows/staging-gate-phase.yml',step='Execute exact held staging gate phase';
 await writeFile(path,JSON.stringify({ref:'main',repository:repo,workflow:flow,inputs:{phase}}));
 const env={GITHUB_ACTIONS:'true',GITHUB_REPOSITORY:repo.full_name,GITHUB_REPOSITORY_ID:String(repo.id),GITHUB_REF:'refs/heads/main',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_RUN_ID:runId,GITHUB_RUN_ATTEMPT:'1',GITHUB_JOB:'gate-phase',GITHUB_SHA:commit,GITHUB_WORKFLOW_SHA:commit,GITHUB_WORKFLOW_REF:repo.full_name+'/'+flow+'@refs/heads/main',GITHUB_SERVER_URL:'https://github.com',GITHUB_API_URL:'https://api.github.com',TARGET_ENVIRONMENT:'staging',TALLYMAN_STAGING_GATE_HOLD:'held-v1',GH_TOKEN:'fictional-token',RUNNER_TEMP:temp,GITHUB_EVENT_PATH:path};
 const run={display_title:'Tallyman staging gate phase: '+phase,id:Number(runId),workflow_id:91,path:flow,event:'workflow_dispatch',head_branch:'main',head_sha:commit,run_attempt:1,status:'in_progress',conclusion:null,repository:repo,head_repository:repo},job={id:Number(runId)+1000,name:'gate-phase',run_id:Number(runId),run_attempt:1,head_sha:commit,head_branch:'main',status:'in_progress',conclusion:null,steps:[{name:step,status:'in_progress',conclusion:null}]};
 if(timing){Object.assign(run,{created_at:iso(started-3),run_started_at:iso(started-2)});Object.assign(job,{started_at:iso(started-1)});Object.assign(job.steps[0],{number:3,started_at:iso(started)});}
 const routes={'':{...repo,default_branch:'main'},'/environments/staging':{name:'staging',id:23,deployment_branch_policy:{custom_branch_policies:true,protected_branches:false},protection_rules:[{type:'branch_policy'}]},'/environments/staging/deployment-branch-policies?per_page=100':{total_count:1,branch_policies:[{type:'branch',name:'main'}]},'/actions/workflows/staging-gate-phase.yml':{id:91,name:'Protected staging gate phase',path:flow,state:'active'},['/actions/runs/'+runId+'/attempts/1']:run,['/actions/runs/'+runId+'/attempts/1/jobs?per_page=100']:{total_count:1,jobs:[job]},'/branches/main':{name:'main',commit:{sha:commit},protected:true}};
 return verifyGateController({env,fetcher:async(u,opt)=>{assert.equal(opt.method,'GET');assert.equal(opt.headers.Authorization,'Bearer fictional-token');assert(u.startsWith(pub));assert(Object.hasOwn(routes,u.slice(pub.length)));return Response.json(routes[u.slice(pub.length)]);}});
}
async function pilot(t,{edit,clock=true,epochTiming=[at-40,at-27]}={}){
 const f=await setup(t,{phase:'pilot-prepare',epochAt:at-30,pilotPreparation:async(c,o)=>{
  const target={environment:'staging',workerName:c.target.workerName,databaseId:c.target.databaseId,queueId:c.target.queueId},request={schemaVersion:1,environment:'staging',runId:'pilot',stage:'pilot',scheduledAt:at,release:{commit:o.commit,runId:o.runId,runAttempt:o.runAttempt,artifactDigest:o.artifactDigest,versionId:o.versionId}};
  const batch=await buildFixtureBatch({runId:'pilot',stage:'pilot',scheduledAt:at,sourceCommit:o.commit,now:at-20});
  const intent={schemaVersion:1,operation:'prepare_staging_fixtures',state:'intent',createdAt:at-20,request,target,artifactDigest:o.artifactDigest,bytesDigest:o.bytesDigest,expected:batch.expected,scanIds:batch.scanIds,configIds:batch.configIds,businessIds:batch.businessIds,approvalId:batch.approvalId};
  const result={...structuredClone(intent),state:'prepared',completedAt:at-18,scansPaused:true,workerHardOff:true};edit?.(intent,result);return {intent,result};
 }});
 if(clock){clocks(f.epochNative,...epochTiming);clocks(f.phaseNative,at-25,at-15);}
 const epoch=await f.verifyEpoch(),phase=await f.verifyPhase({epoch}),prefix=verifyPhasePrefix({custody:f.custody,epoch,phases:[phase]});
 return {f,prefix,epoch,phase,controller:await controller(t,f),epochRows:[f.claim],originalReleaseRaw:f.releaseRaw,cpuSnapshot:null,now:at+5,until:at+26*3600};
}
function input(x,extra={}){const {prefix,controller,epochRows,originalReleaseRaw,cpuSnapshot,now,until}=x;return {prefix,controller,epochRows,originalReleaseRaw,cpuSnapshot,now,until,...extra};}
test('exact genuine pilot prefix/current native controller binds existing fixed read-only selector and only supplied row proof',async t=>{
 const x=await pilot(t),r=await proposePilotResumeCandidate(input(x));assert(isPilotResumeCandidate(r));assert.equal(r.effectAuthority,false);assert.equal(r.binding.phase,'pilot-resume');assert.equal(r.binding.predecessorReceiptDigest,x.phase.resultReceipt.sha256);assert.equal(r.nativeAdmission,'not_evaluated');assert.equal(r.actualOwnedFacts,'not_evaluated');
 const a=readPilotResumeCandidate(r);assert(a.readOnlySelector.sql.startsWith('SELECT CASE WHEN'));assert(a.readOnlySelector.params.length<=100);assert.deepEqual(a.prepareResultBytes,readRetainedPhaseSlot(x.phase,'result').bytes);a.prepareResultBytes[0]^=1;a.readOnlySelector.params[0]='invented';assert.deepEqual(readPilotResumeCandidate(r).prepareResultBytes,readRetainedPhaseSlot(x.phase,'result').bytes);assert.throws(()=>readPilotResumeCandidate({...r}));
 const match=associatePilotResumeSuppliedSelector({candidate:r,rows:[{admitted:1}]});assert(isPilotResumeSuppliedSelectorMatch(match));assert.equal(match.effectAuthority,false);assert.equal(match.nativeAdmission,'not_evaluated');const copy=readPilotResumeSuppliedSelector(match);copy[0].admitted=0;assert.deepEqual(readPilotResumeSuppliedSelector(match),[{admitted:1}]);
 for(const rows of [[],[{admitted:0}],[{admitted:'1'}],[{admitted:true}],[{admitted:1,extra:1}],[{admitted:1},{admitted:1}]])assert.throws(()=>associatePilotResumeSuppliedSelector({candidate:r,rows}));
 assert.throws(()=>associatePilotResumeSuppliedSelector({candidate:{...r},rows:[{admitted:1}]}));
});
test('forged prefix/controller, genuine wrong phase/source/reused run, missing or mismatched timing refuse',async t=>{
 const x=await pilot(t);
 await assert.rejects(controller(t,x.f,{timing:false}));
 const others=[{prefix:{...x.prefix}},{controller:{...x.controller}},{prefix:verifyPhasePrefix({custody:x.f.custody,epoch:x.epoch,phases:[]})},
 {controller:await controller(t,x.f,{phase:'pilot-start'})},{controller:await controller(t,x.f,{runId:'104'})},{controller:await controller(t,x.f,{commit:'a'.repeat(40)})},{controller:await controller(t,x.f,{started:at-16})},{now:at-5}];
 for(const a of others)await assert.rejects(proposePilotResumeCandidate(input(x,a)));
 const noTiming=await pilot(t,{clock:false});await assert.rejects(proposePilotResumeCandidate(input(noTiming)));
 const wrongEpochTiming=await pilot(t,{epochTiming:[at-50,at-40]});await assert.rejects(proposePilotResumeCandidate(input(wrongEpochTiming)));
});
test('exact canonical prepare/source/intent and prior recorded chronology refuse digest-consistent mismatches',async t=>{
 for(const edit of [(i,r)=>r.completedAt=at-10,(i,r)=>r.scansPaused=false,(i,r)=>i.createdAt--,(i,r)=>{i.request.release.versionId='fictional-different';r.request.release.versionId='fictional-different';},(i,r)=>{i.expected.jobs=244;r.expected.jobs=244;},(i,r)=>{i.extra=1;r.extra=1;}]){
  const x=await pilot(t,{edit});await assert.rejects(proposePilotResumeCandidate(input(x)));
 }
});
test('supplied claim row, original release hash, CPU, time/deadline and arbitrary context changes refuse',async t=>{
 const x=await pilot(t);
 for(const extra of [{epochRows:[]},{epochRows:[x.f.claim,x.f.claim]},{epochRows:[{...x.f.claim,details_json:x.f.claim.details_json+' '}]},{originalReleaseRaw:x.originalReleaseRaw+' '},{cpuSnapshot:'{}'},{cpuSnapshot:'x'.repeat(1024*1024)},{now:at-1},{until:at-1},{until:at+27*3600},{phase:'pilot-start'},{sql:'SELECT 1'},{ownerReview:true}])await assert.rejects(proposePilotResumeCandidate(input(x,extra)));
});
