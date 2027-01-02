import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,writeFile,mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {retainedFixture,target,pub,priv,sha,blob} from './fictional-retained-custody.mjs';
import {verifyGateController} from '../../scripts/gates/controller-provenance.mjs';
import {verifyReviewedPilotPlan,isVerifiedReviewedPilotPlan} from '../../scripts/gates/reviewed-pilot-plan.mjs';
import {USAGE_METRICS} from '../../src/worker/usage.ts';
import {buildPilotCapacityReview,pilotLedgerDisposition} from '../../scripts/gates/pilot-capacity-plan.mjs';
const NOW=Date.parse('2027-01-02T06:00:00Z'),CAPTURE=NOW-60000,sec=CAPTURE/1000;
const iso=offset=>new Date(NOW+offset*1000).toISOString();
const failed={code:'reviewed_pilot_plan_unverified'};
async function setup(t){
 const initial=await retainedFixture(t),custody=await initial.verify(),source=custody.source;
 const repo={id:custody.repositoryId,full_name:'niobium-nz/tallyman',default_branch:'main'},main={name:'main',protected:true,commit:{sha:source.commit}};
 const root=await mkdtemp(join(tmpdir(),'reviewed-pilot-fiction-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(join(root,'_github_workflow'));const eventPath=join(root,'_github_workflow','event.json'),flow='.github/workflows/staging-gate-epoch-claim.yml';
 await writeFile(eventPath,JSON.stringify({ref:'main',repository:repo,workflow:flow,inputs:null}));
 const env={GITHUB_ACTIONS:'true',GITHUB_REPOSITORY:repo.full_name,GITHUB_REPOSITORY_ID:String(repo.id),GITHUB_REF:'refs/heads/main',
  GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_RUN_ID:'104',GITHUB_RUN_ATTEMPT:'1',GITHUB_JOB:'epoch-claim',GITHUB_SHA:source.commit,
  GITHUB_WORKFLOW_SHA:source.commit,GITHUB_WORKFLOW_REF:repo.full_name+'/'+flow+'@refs/heads/main',GITHUB_SERVER_URL:'https://github.com',GITHUB_API_URL:'https://api.github.com',
  TARGET_ENVIRONMENT:'staging',TALLYMAN_STAGING_GATE_HOLD:'held-v1',GH_TOKEN:'fictional-github',RUNNER_TEMP:root,GITHUB_EVENT_PATH:eventPath};
 const claimNative={'':repo,'/branches/main':main,'/environments/staging':{name:'staging',id:23,deployment_branch_policy:{custom_branch_policies:true,protected_branches:false},protection_rules:[{type:'branch_policy'}]},
  '/environments/staging/deployment-branch-policies?per_page=100':{total_count:1,branch_policies:[{type:'branch',name:'main'}]},
  '/actions/workflows/staging-gate-epoch-claim.yml':{id:34,path:flow,name:'Protected staging gate epoch claim',state:'active'},
  '/actions/runs/104/attempts/1':{id:104,path:flow,workflow_id:34,event:'workflow_dispatch',head_branch:'main',head_sha:source.commit,run_attempt:1,
   display_title:'Tallyman staging gate epoch claim',status:'in_progress',conclusion:null,repository:repo,head_repository:repo,created_at:iso(-25),run_started_at:iso(-24)},
  '/actions/runs/104/attempts/1/jobs?per_page=100':{total_count:1,jobs:[{id:55,name:'epoch-claim',run_id:104,run_attempt:1,head_sha:source.commit,head_branch:'main',
   status:'in_progress',conclusion:null,started_at:iso(-23),steps:[{name:'Claim exact held staging gate epoch',status:'in_progress',conclusion:null,number:1,started_at:iso(-20)}]}]}};
 const claimFetch=async(url,opt)=>{assert.equal(opt.method,'GET');assert.ok(Object.hasOwn(claimNative,url.slice(pub.length)));return Response.json(claimNative[url.slice(pub.length)]);};
 const controller=await verifyGateController({env,fetcher:claimFetch});
 const path='.github/workflows/staging-pilot-capacity.yml',workflow={id:35,path,name:'Protected staging pilot capacity preparation',state:'active'},
  native={id:103,workflow_id:workflow.id,path,event:'workflow_dispatch',head_branch:'main',head_sha:source.commit,run_attempt:1,status:'completed',conclusion:'success',repository:repo,head_repository:repo,
   created_at:iso(-90),run_started_at:iso(-87),updated_at:iso(-30)},
  job={id:56,name:'pilot-capacity',run_id:103,run_attempt:1,head_sha:source.commit,head_branch:'main',status:'completed',conclusion:'success',started_at:iso(-85),completed_at:iso(-35),
   steps:[{name:'Read and retain current pilot capacity plan',number:3,status:'completed',conclusion:'success',started_at:iso(-80),completed_at:iso(-36)}]};
 const identity={commit:source.commit,runId:'103',runAttempt:'1'},observation={version:1,environment:'staging',workerName:target.workerName,databaseId:target.databaseId,queueId:target.queueId,capturedAt:sec,
  metrics:Object.fromEntries(Object.entries(USAGE_METRICS).map(([name,scope])=>[name,{quality:'unknown',source:'unavailable',scope,coverage:'unknown',value:null,windowStart:null,windowEnd:null,observedAt:null,reason:'not_collected'}]))};
 const databaseInventory={unknown:'incomplete'},ledger={development_cap:1000000,development_reserved:0,monthly_cap:null,monthly_reserved:0,paid_attempts_today:0},
 planClock={observedAt:sec-10,day:Math.floor(sec/86400)*86400,plannedAt:Math.ceil((sec+60)/900)*900,month:'2027-01'};
 const calculated=buildPilotCapacityReview({observation,databaseInventory,now:CAPTURE});
 const report={schemaVersion:1,operation:'staging_pilot_capacity_preparation',identity,source:{...source,recordDigest:custody.recordDigest},targetDigest:custody.targetDigest,
  capturedAt:CAPTURE,observation,databaseInventory,planClock,ledger,capacity:calculated.review,counts:calculated.counts,ledgerReasons:pilotLedgerDisposition(ledger,planClock,sec),
  disposition:'pending_independent_review',headroomReviewed:false,activationReady:false,deployedAcceptance:'not_evaluated'};
 assert.deepEqual(report.ledgerReasons,[]);
 const creation='6'.repeat(40),parent='5'.repeat(40),fixedPath='gate-evidence/v1/proof-103/pilot-capacity-plan.json',
  privateRepo={...initial.p.repo},privateMain={name:'main',commit:{sha:'7'.repeat(40)}};
 const f={custody,controller,report,workflow,native,job,main,privateRepo,privateMain,history:[{sha:creation}],calls:[],now:NOW,
  detail:{sha:creation,parents:[{sha:parent}],commit:{author:{date:iso(-55)},committer:{date:iso(-55)}},files:[{filename:fixedPath,status:'added',sha:null}]}};
 const repin=(v=f.report)=>{
  f.bytes=Buffer.from(JSON.stringify(v,null,2)+'\n');f.pin=JSON.stringify({schemaVersion:1,decision:'reviewed_pilot_capacity',sourceCommit:source.commit,
   planRunId:'103',repositoryId:custody.privateIdentity.repositoryId,ownerId:custody.privateIdentity.ownerId,creationCommit:creation,
   blobSha:blob(f.bytes),sha256:sha(f.bytes),size:f.bytes.length});f.detail.files[0].sha=blob(f.bytes);f.current=Buffer.from(f.bytes);
 };repin();f.repin=repin;
 const ghFetch=async(url,opt)=>{
  f.calls.push(url);assert.equal(opt.method,'GET');assert.equal(opt.redirect,'error');assert.equal(opt.headers.Authorization,'Bearer fictional-github');
  const routes={'':repo,'/branches/main':f.main,'/actions/workflows/staging-pilot-capacity.yml':f.workflow,'/actions/runs/103/attempts/1':f.native,
   '/actions/runs/103/attempts/1/jobs?per_page=100':{total_count:1,jobs:[f.job]}};
  assert.ok(Object.hasOwn(routes,url.slice(pub.length)),url);const override=f.ghOverride?.(url,routes[url.slice(pub.length)]);return override??Response.json(routes[url.slice(pub.length)]);
 };
 const evidenceFetch=async(url,opt)=>{
  f.calls.push(url);assert.equal(opt.method,'GET');assert.equal(opt.redirect,'error');assert.equal(opt.headers.Authorization,'Bearer fictional-evidence');
  const u=new URL(url),suffix=u.pathname.slice(new URL(priv).pathname.length),override=f.privateOverride?.(suffix,u);if(override!==undefined)return override;
  if(suffix==='')return Response.json(f.privateRepo);if(suffix==='/branches/main')return Response.json(f.privateMain);
  if(suffix==='/commits'){assert.equal(u.searchParams.get('path'),fixedPath);assert.equal(u.searchParams.get('sha'),f.privateMain.commit.sha);return Response.json(f.history);}
  if(suffix==='/commits/'+creation)return Response.json(f.detail);
  if(suffix==='/contents/'+fixedPath){const ref=u.searchParams.get('ref');if(ref===parent)return new Response(null,{status:404});assert.ok([creation,'main'].includes(ref));
   const b=ref==='main'?f.current:f.bytes;return Response.json({type:'file',path:fixedPath,name:'pilot-capacity-plan.json',size:b.length,encoding:'base64',content:b.toString('base64'),sha:blob(b)});}
  assert.fail('unexpected private route '+url);
 };
 f.verify=patch=>verifyReviewedPilotPlan({pin:f.pin,custody,controller,ghToken:'fictional-github',evidenceToken:'fictional-evidence',ghFetch,evidenceFetch,now:()=>f.now,...patch});
 return f;
}
test('exact genuine retained custody and held controller, fixed current native and immutable independently pinned unqualified plan',async t=>{
 const f=await setup(t),v=await f.verify();assert.ok(isVerifiedReviewedPilotPlan(v));assert.ok(!isVerifiedReviewedPilotPlan({...v}));assert.equal(v.plan.counts.unknown,12);
 assert.equal(v.plan.headroomReviewed,false);assert.equal(v.externalIndependentReviewProvenance,'not_evaluated');assert.equal(v.gateAdmission,false);assert.equal(v.effectAuthority,false);assert.equal(v.pinDigest,sha(f.pin));
 assert.ok(Object.isFrozen(v.plan.observation.metrics));assert.equal(v.receipt.path,'gate-evidence/v1/proof-103/pilot-capacity-plan.json');
 const count=f.calls.length;
 for(const patch of [{custody:{...f.custody}},{controller:{...f.controller}},{pin:'{}'},{pin:f.pin.replace('"schemaVersion":1','"schemaVersion":1,"schemaVersion":1')},
  {pin:f.pin.replace('"103"','"102"')},{pin:f.pin+'\n'},{pin:f.pin.replace('reviewed_pilot_capacity','pending_independent_review')}])await assert.rejects(f.verify(patch),failed);
 assert.equal(f.calls.length,count);
});
test('native unsuccessful, wrong source, incomplete clock, incorrect attempt and current private integrity refuse',async t=>{
 const f=await setup(t);
 async function change(obj,key,other){const old=obj[key];obj[key]=other;await assert.rejects(f.verify(),failed);obj[key]=old;}
 await change(f.native,'conclusion','failure');await change(f.native,'run_attempt',2);await change(f.native,'head_sha','a'.repeat(40));
 await change(f.job.steps[0],'completed_at',iso(-58));await change(f.job.steps[0],'conclusion','skipped');await change(f.job,'completed_at',null);
 await change(f.main,'protected',false);
 await change(f.detail,'parents',{length:1,0:f.detail.parents[0]});await change(f.detail,'files',{length:1,0:f.detail.files[0]});await change(f.detail.files[0],'status','modified');await change(f.detail.commit.committer,'date',iso(-10));
 f.history.push({sha:'8'.repeat(40)});await assert.rejects(f.verify(),failed);f.history.pop();
 const original=f.current;f.current=Buffer.from('invented changed current bytes');await assert.rejects(f.verify(),failed);f.current=original;
 f.now=NOW+3600000;await assert.rejects(f.verify(),failed);
});
test('repinned wrong target, false producer claims, changed capacity/ledger or known pressure still refuse',async t=>{
 const f=await setup(t);
 for(const changes of [{targetDigest:'a'.repeat(64)},{headroomReviewed:true},{activationReady:true},{disposition:'blocked_known_pressure'},
  {counts:{...f.report.counts,unknown:0}},{planClock:{...f.report.planClock,plannedAt:f.report.planClock.plannedAt+900}},{ledger:{...f.report.ledger,development_reserved:12501}},{capturedAt:CAPTURE-600000},
  {observation:{...f.report.observation,databaseId:'wrong'}},{source:{...f.report.source,recordDigest:'b'.repeat(64)}}]){
  f.repin({...f.report,...changes});await assert.rejects(f.verify(),failed);
 }
 const observation=structuredClone(f.report.observation);Object.assign(observation.metrics.queueOperations,{quality:'estimated',source:'cloudflare_graphql_queues',coverage:'partial',reason:null,
  value:150,windowStart:Math.floor(sec/86400)*86400,windowEnd:sec,observedAt:sec});
 const c=buildPilotCapacityReview({observation,databaseInventory:f.report.databaseInventory,now:CAPTURE});assert.equal(c.disposition,'known_pressure');
 f.repin({...f.report,observation,capacity:c.review,counts:c.counts});await assert.rejects(f.verify(),failed);
});

test('strict native and Contents response ambiguity, pagination and repeated source drift refuse',async t=>{
 const f=await setup(t);
 f.ghOverride=(url,value)=>url.endsWith('/attempts/1')?new Response(JSON.stringify(value).replace('"run_attempt":1','"run_attempt":2,"run_attempt":1')):undefined;
 await assert.rejects(f.verify(),failed);delete f.ghOverride;
 f.privateOverride=(suffix,u)=>suffix.startsWith('/contents/')&&u.searchParams.get('ref')==='main'?new Response(JSON.stringify({type:'file',path:suffix.slice(10),name:'pilot-capacity-plan.json',size:f.current.length,sha:blob(f.current),encoding:'base64',content:f.current.toString('base64')}).replace('"type":"file"','"type":"symlink","type":"file"')):undefined;
 await assert.rejects(f.verify(),failed);delete f.privateOverride;
 f.privateOverride=suffix=>suffix==='/commits'?Response.json(f.history,{headers:{link:'<fictional-next>; rel="next"'}}):undefined;
 await assert.rejects(f.verify(),failed);delete f.privateOverride;
 let nativeCount=0;f.ghOverride=(url,value)=>url.endsWith('/attempts/1')&&++nativeCount===2?Response.json({...value,updated_at:iso(-29)}):undefined;
 await assert.rejects(f.verify(),failed);
});
