import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {retainedFixture,target} from './fictional-retained-custody.mjs';
import {manifest} from '../release/helpers.mjs';
import {heldPreclaimReadiness,isVerifiedHeldPreclaimReadiness,unclaimedPreclaimReadback,isVerifiedUnclaimedPreclaimReadback} from '../../scripts/gates/held-preclaim-readiness.mjs';
import {isVerifiedGateController,isVerifiedPreclaimNative,sameVerifiedPreclaimNative,readPreclaimReportedStart} from '../../scripts/gates/controller-provenance.mjs';

async function fixture(t,canonicalInventory=false){
 const f=await retainedFixture(t,'1',canonicalInventory),source=f.source;source.versionId='11111111-2222-3333-4444-555555555555';
 const raw=JSON.stringify({schemaVersion:1,environment:'staging',state:'passed',scansPaused:true,commit:source.commit,runId:source.runId,runAttempt:source.runAttempt,artifactDigest:source.artifactDigest,deployedVersion:source.versionId,smokeCoverage:'empty'});
 const recordDigest=createHash('sha256').update(raw).digest('hex');f.intent.recordDigest=recordDigest;f.refreshIntent();
 const custody=await f.verify({recordDigest}),state=manifest('staging'),peer=manifest('production');
 state.database.id=target.databaseId;state.queue.id=target.queueId;
 if(canonicalInventory){peer.database.id='33333333-3333-3333-3333-333333333333';peer.queue.id='4'.repeat(32);}
 const root=await mkdtemp(join(tmpdir(),'held-readiness-fiction-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(join(root,'_github_workflow'));const eventPath=join(root,'_github_workflow','event.json'),flow='.github/workflows/staging-gate-epoch-claim.yml',repo={id:17,full_name:'niobium-nz/tallyman',default_branch:'main'};
 await writeFile(eventPath,JSON.stringify({ref:'main',repository:repo,workflow:flow,inputs:null}));
 const env={GITHUB_ACTIONS:'true',GITHUB_REPOSITORY:repo.full_name,GITHUB_REPOSITORY_ID:'17',GITHUB_REF:'refs/heads/main',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_RUN_ID:'103',GITHUB_RUN_ATTEMPT:'1',GITHUB_JOB:'epoch-claim',GITHUB_SHA:source.commit,GITHUB_WORKFLOW_SHA:source.commit,GITHUB_WORKFLOW_REF:repo.full_name+'/'+flow+'@refs/heads/main',GITHUB_SERVER_URL:'https://github.com',GITHUB_API_URL:'https://api.github.com',TARGET_ENVIRONMENT:'staging',TALLYMAN_STAGING_GATE_HOLD:'held-v1',GH_TOKEN:'fictional',RUNNER_TEMP:root,GITHUB_EVENT_PATH:eventPath,CLOUDFLARE_ACCOUNT_ID:target.accountId,CLOUDFLARE_API_TOKEN:'fictional',TALLYMAN_ACCESS_EMAILS:'fictional@example.invalid',ACCESS_SERVICE_TOKEN_ID:'fictional-client'};
 const routes={'':repo,'/environments/staging':{name:'staging',id:23,deployment_branch_policy:{custom_branch_policies:true,protected_branches:false},protection_rules:[{type:'branch_policy'}]},'/environments/staging/deployment-branch-policies?per_page=100':{total_count:1,branch_policies:[{type:'branch',name:'main'}]},'/actions/workflows/staging-gate-epoch-claim.yml':{id:34,path:flow,name:'Protected staging gate epoch claim',state:'active'},'/actions/runs/103/attempts/1':{id:103,path:flow,workflow_id:34,event:'workflow_dispatch',head_branch:'main',head_sha:source.commit,run_attempt:1,display_title:'Tallyman staging gate epoch claim',status:'in_progress',conclusion:null,repository:repo,head_repository:repo},'/actions/runs/103/attempts/1/jobs?per_page=100':{total_count:1,jobs:[{id:55,name:'epoch-claim',run_id:103,run_attempt:1,head_sha:source.commit,head_branch:'main',status:'in_progress',conclusion:null,steps:[{name:'Claim exact held staging gate epoch',status:'in_progress',conclusion:null}]}]},'/branches/main':{name:'main',protected:true,commit:{sha:source.commit}}};
 const run=routes['/actions/runs/103/attempts/1'],job=routes['/actions/runs/103/attempts/1/jobs?per_page=100'].jobs[0];
 Object.assign(run,{created_at:'2026-12-30T00:00:00Z',run_started_at:'2026-12-30T00:00:01Z'});Object.assign(job,{started_at:'2026-12-30T00:00:02Z'});Object.assign(job.steps[0],{number:4,started_at:'2026-12-30T00:00:03Z'});
 const ghFetch=async(u,o)=>{assert.equal(o.method,'GET');const key=u.slice('https://api.github.com/repos/niobium-nz/tallyman'.length);assert.ok(Object.hasOwn(routes,key));return Response.json(routes[key]);};
 const account='/accounts/'+target.accountId,w=account+'/workers/scripts/'+target.workerName,q=account+'/queues/'+target.queueId,db=account+'/d1/database/'+target.databaseId;
 const bindings=[{name:'DB',type:'d1',id:state.database.id},{name:'JOBS',type:'queue',queue_name:state.queue.name},...Object.entries({SCANS_ENABLED:'false',LOCAL_IDENTITY:'false',ENVIRONMENT:'staging',APPLICATION_VERSION:source.commit,PROVIDER_MODE:'fixture',ACCESS_ISSUER:state.access.issuer,ACCESS_AUDIENCE:state.access.audience}).map(([name,text])=>({name,text,type:'plain_text'}))];
 const consumer={type:'worker',consumer_id:'3'.repeat(32),script:target.workerName,settings:{batch_size:1,max_concurrency:2,max_retries:3,max_wait_time_ms:1000,retry_delay:60}};
 const queue={queue_id:target.queueId,queue_name:state.queue.name,settings:{delivery_delay:0,message_retention_period:86400,delivery_paused:true},producers:[{type:'worker',script:target.workerName}],consumers:[consumer]};
 const gets={[account+'/subscriptions']:[{state:'Provisioned',price:0,rate_plan:{id:'teams_free'}}],[account+'/access/apps/'+state.access.applicationId]:{domain:state.hostname,type:'self_hosted',aud:state.access.audience},[w+'/settings']:{bindings,logpush:false,observability:{enabled:true,head_sampling_rate:1,redact_query_string:true,issues:{enabled:false},logs:{enabled:true,head_sampling_rate:1,invocation_logs:true,persist:true,destinations:[]},traces:{enabled:false,destinations:[]}}},[w+'/subdomain']:{enabled:false,previews_enabled:false},[w+'/schedules']:{schedules:[]},[w+'/deployments']:{deployments:[{created_on:'2026-12-30',versions:[{percentage:100,version_id:source.versionId}]}]},[account+'/workers/services/'+target.workerName]:{id:target.workerName,default_environment:{script:{id:target.workerName,tag:target.workerTag,tags:[target.ownershipMarker]}}},[w+'/versions/'+source.versionId]:{id:source.versionId,resources:{bindings:structuredClone(bindings)}},[q]:queue,[db]:{uuid:target.databaseId,name:state.database.name}};
 gets[w+'/deployments?per_page=1']=structuredClone(gets[w+'/deployments']);gets[w+'/versions?per_page=1']={items:[{id:source.versionId}]};
 const lists={[account+'/workers/domains']:[{id:state.domain.id,hostname:state.hostname,service:state.workerName}],[account+'/access/apps/'+state.access.applicationId+'/policies']:[{id:state.access.policyId,decision:'allow',precedence:1,include:[{email:{email:'fictional@example.invalid'}}]},{id:state.access.servicePolicyId,name:state.workerName+'-machine',decision:'non_identity',precedence:2,include:[{service_token:{token_id:'fictional-token-id'}}]}],[account+'/access/service_tokens']:[{id:'fictional-token-id',client_id:env.ACCESS_SERVICE_TOKEN_ID,enabled:true,duration:'forever'}],[q+'/consumers']:[consumer]};
 const rows={controls:[{scans_paused:1,recovery_active:0,production_enabled:0,development_enabled:1,development_cap:1000000,enabled_businesses:0,schedules:0,summaries:0}],counts:[{scans:0,jobs:0,reservations:0,evidence:0,slots:0}],phases:[{id:'development',cumulative_cap_microusd:1000000,enabled:1},{id:'production',cumulative_cap_microusd:null,enabled:0}],months:[{month:'2026-12',cap_microusd:1000000,policy_revision:'fictional'}],release:[{id:'release-'+source.runId+'-'+source.runAttempt+'-staging',details_json:raw}],markers:[]};
 const calls=[],api={get:async p=>{assert.ok(Object.hasOwn(gets,p));return structuredClone(gets[p]);},list:async p=>{assert.ok(Object.hasOwn(lists,p));return structuredClone(lists[p]);},request:async(m,p,b)=>{assert.equal(m,'POST');assert.equal(p,db+'/query');assert.match(b.sql,/^SELECT /);assert.doesNotMatch(b.sql,/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE)\b/i);const key=b.sql.includes('FROM operational_control')?'controls':b.sql.includes('AS slots')?'counts':b.sql.includes('FROM spending_phases ORDER')?'phases':b.sql.includes('FROM monthly_budgets')?'months':b.sql.includes("event_type='release_record'")?'release':'markers';calls.push(key);return {success:true,result:[{success:true,results:structuredClone(rows[key]),meta:{served_by_colo:'LHR',rows_read:1,rows_written:0}}]};}};
 return {args:{custody,env,api,ghFetch,load:async()=>({state,peer})},rows,queue,gets,lists,routes,calls,w,q,sourceRoot:f.s.sourceRoot};
}
test('distinct held preclaim read-only brand requires real custody and native controller, repeated exact fixed readbacks',async t=>{
 const f=await fixture(t),r=await heldPreclaimReadiness(f.args);
 assert.equal(r.effectAuthority,false);assert.equal(r.gateAdmission,false);assert.ok(isVerifiedHeldPreclaimReadiness(r));assert.ok(isVerifiedGateController(r.controller));assert.equal(isVerifiedHeldPreclaimReadiness({...r}),false);assert.deepEqual(r.rows,[]);assert.equal(r.counts.scans,0);assert.equal(f.calls.length,12);assert.ok(!JSON.stringify(r).includes('LHR'));
 assert.throws(()=>{r.counts.scans=1;});await assert.rejects(()=>heldPreclaimReadiness({...f.args,custody:{...f.args.custody}}));
});
test('held preclaim refuses malformed or changed facts and all four envelope layers',async t=>{
 const f=await fixture(t),original=f.args.api.request;
 for(const change of [e=>e.success=false,e=>e.errors=[{}],e=>e.result[0].error='failure',e=>e.result[0].meta.truncated=true,e=>e.result_info={total_count:2},e=>e.result[0].result_info={truncated:true},e=>e.result[0].meta.rows_written=-0,e=>e.result[0].meta.served_by_colo='lhr',e=>e.result[0].meta.served_by_colo='LHR\n',e=>e.result[0].meta.served_by_colo=null,e=>e.result[0].meta.more='unexpected',e=>e.meta={errors:[{}]}]){
  f.args.api.request=async(...args)=>{const e=await original(...args);change(e);return e;};await assert.rejects(()=>heldPreclaimReadiness(f.args));
 }
 f.args.api.request=original;
 for(const [obj,key,bad] of [[f.rows.counts[0],'jobs',-0],[f.rows.controls[0],'schedules',1],[f.rows.months[0],'cap_microusd',5000001],[f.rows.release[0],'details_json','{}'],[f.queue.settings,'delivery_paused',false]]){
  const old=obj[key];obj[key]=bad;await assert.rejects(()=>heldPreclaimReadiness(f.args));obj[key]=old;
 }
 f.rows.markers.push({id:'fictional'});await assert.rejects(()=>heldPreclaimReadiness(f.args));f.rows.markers.pop();
 let n=0;f.args.api.request=async(...args)=>{const e=await original(...args);if(args[2].sql.includes('FROM monthly_budgets')&&++n===2)e.result[0].results[0].cap_microusd--;return e;};await assert.rejects(()=>heldPreclaimReadiness(f.args));
});

test('closed Queue projection refuses unknown metadata, aliased ownership, signed zero and latest/active drift',async t=>{
 const f=await fixture(t),{queue,gets,w,lists,q}=f,consumer=lists[q+'/consumers'][0];
 for(const [o,k,v] of [[queue,'unknown','fictional'],[queue.settings,'delivery_delay',-0],[queue.settings,'unknown','fictional'],[queue.producers[0],'script_name','other'],[queue.producers[0],'unknown','fictional'],[consumer,'script_name','other'],[consumer,'unknown','fictional'],[consumer.settings,'extra','fictional'],[queue,'id','other'],[queue,'consumers_total_count',2],[gets[w+'/versions?per_page=1'].items[0],'id','22222222-2222-3333-4444-555555555555'],[gets[w+'/deployments?per_page=1'].deployments[0].versions[0],'percentage',99]]){
  const had=Object.hasOwn(o,k),old=o[k];o[k]=v;await assert.rejects(()=>heldPreclaimReadiness(f.args));if(had)o[k]=old;else delete o[k];
 }
 queue.created_on='2026-12-30T00:00:00Z';consumer.modified_on='2026-12-30T00:01:00Z';const r=await heldPreclaimReadiness(f.args);
 assert.equal(Object.hasOwn(r.stableQueue.queue,'created_on'),false);assert.equal(Object.hasOwn(r.stableQueue.consumers[0],'modified_on'),false);
});
test('exact env is synchronously snapshotted, caller mutation refuses before any Cloudflare read',async t=>{
 const f=await fixture(t),fetcher=f.args.ghFetch;f.args.ghFetch=async(...a)=>{f.args.env.CLOUDFLARE_ACCOUNT_ID='9'.repeat(32);return fetcher(...a);};
 f.args.api.get=async()=>assert.fail('unexpected cloud read');await assert.rejects(()=>heldPreclaimReadiness(f.args),{code:'held_preclaim_readiness_unverified'});
});

// The held readback requires explicit staging logging metadata but does not
// establish actual native invocation ingestion or owner admission.
test('held candidate strictly reads current staging logging on both observations',async t=>{
 const f=await fixture(t),settings=Object.values(f.gets).find(v=>v?.observability?.logs);assert.ok(settings);
 const p=await heldPreclaimReadiness(f.args);assert.equal(p.logging.invocationLogs,true);assert.equal(p.logging.acceptance,'not_evaluated');assert.equal(p.effectAuthority,false);
 settings.observability.logs.persist=false;await assert.rejects(()=>heldPreclaimReadiness(f.args));
 settings.observability.logs.persist=true;settings.logpush=true;await assert.rejects(()=>heldPreclaimReadiness(f.args));
});

test('two genuine held readbacks and fixed background raw pages yield only a supplied-clock candidate; late or ambiguous observations refuse',async t=>{
 const {proposeHeldBackgroundObservation}=await import('../../scripts/gates/held-background-observation.mjs'),f=await fixture(t);
 const before=await heldPreclaimReadiness(f.args),after=await heldPreclaimReadiness(f.args),M=60000,beforeAt=1800000000000,afterAt=beforeAt+33*M,now=afterAt+4*M;
 const window={workerName:target.workerName,handlers:['scheduled','cron','queue'],allVersions:true,from:beforeAt,to:afterAt};
 const raw=(at,events=[])=>Buffer.from(JSON.stringify({schemaVersion:1,source:'cloudflare_worker_background_logs_candidate',window,queryStartedAt:at,capturedAt:at,pages:[{success:true,result:{run:{status:'COMPLETED'},events:{count:events.length,events}}}]},null,2)+'\n');
 const firstRaw=raw(afterAt+2*M),secondRaw=raw(now),args={custody:f.args.custody,before,after,beforeAt,afterAt,firstRaw,secondRaw,now};
 const p=proposeHeldBackgroundObservation(args);assert.equal(p.observedBackgroundInvocations,0);assert.equal(p.quiescenceVerified,false);assert.equal(p.effectAuthority,false);assert.equal(p.actualIngestionFinality,'not_evaluated');assert.equal(p.clockProvenance,'supplied_reference_only');assert.equal(p.invocationInterval,'not_evaluated');assert.equal(p.logCorrelation,'native_request_id_only');
 for(const change of [{before:{...before}},{after:before},{afterAt:beforeAt+30*M},{now:now+2*M+1},{secondRaw:firstRaw}])assert.throws(()=>proposeHeldBackgroundObservation({...args,...change}));
 const event={timestamp:beforeAt+1,$metadata:{id:'fictional-event',requestId:'fictional-request',type:'cf-worker-event'},$workers:{scriptName:target.workerName,scriptVersion:{id:before.source.versionId},eventType:'queue',outcome:'ok',cpuTimeMs:1,wallTimeMs:100}};
 const both=ev=>({...args,firstRaw:raw(afterAt+2*M,ev),secondRaw:raw(now,ev)});
 assert.equal(proposeHeldBackgroundObservation(both([event])).observedBackgroundInvocations,1);
 for(const mutate of [v=>v.timestamp=beforeAt+30*M,v=>v.$workers.scriptVersion.id='other-version',v=>v.$metadata.truncated=true,v=>v.$workers.sampleInterval=2,v=>v.$workers.requestId='contradiction',v=>v.$workers.outcome='exceededCpu',v=>v.$workers.wallTimeMs=15*M+1,v=>v.error='fictional',v=>v.$workers.error=null,v=>v.$cloudflare={error:'fictional'},v=>v.$metadata.error=null]){const v=structuredClone(event);mutate(v);assert.throws(()=>proposeHeldBackgroundObservation(both([v])));}
 const log={timestamp:beforeAt+2,$metadata:{id:'fictional-log',requestId:'fictional-request',type:'cf-worker-log'},$workers:{scriptName:target.workerName,scriptVersion:{id:before.source.versionId},eventType:'queue'}};
 assert.equal(proposeHeldBackgroundObservation(both([event,log])).observedBackgroundInvocations,1);
 for(const mutate of [v=>v.error=null,v=>v.$workers.error='fictional',v=>v.$cloudflare={error:null},v=>v.$workers.outcome='exception',v=>v.$workers.outcome=null]){
  const v=structuredClone(log);mutate(v);assert.throws(()=>proposeHeldBackgroundObservation(both([event,v])));
 }
 assert.throws(()=>proposeHeldBackgroundObservation({...both([event]),secondRaw:raw(now,[])}));
 for(const mutate of [v=>v.window.allVersions=false,v=>v.pages[0].result.events.count=1,v=>v.pages[0].result.events.series=[{data:[{sampleInterval:1,errors:1}]}],v=>v.pages[0].result.run.statistics={abr_level:2},v=>v.pages[0].result.events.truncated=true,v=>v.queryStartedAt=afterAt+1]){
  const v=JSON.parse(firstRaw);mutate(v);assert.throws(()=>proposeHeldBackgroundObservation({...args,firstRaw:Buffer.from(JSON.stringify(v,null,2)+'\n')}));
 }
 for(const where of ['page','result','run','events','result_info','statistics']){
  for(const field of ['error','has_more','total_count']){
   const v=JSON.parse(firstRaw),p=v.pages[0],r=p.result;
   const layer=where==='page'?p:where==='result'?r:where==='run'?r.run:where==='events'?r.events:(r[where]={});
   layer[field]=field==='error'?null:field==='has_more'?true:1;
   assert.throws(()=>proposeHeldBackgroundObservation({...args,firstRaw:Buffer.from(JSON.stringify(v,null,2)+'\n')}));
  }
 }
 for(const outer of ['page','result','run','events'])for(const inner of ['result_info','statistics']){
  const v=JSON.parse(firstRaw),p=v.pages[0],r=p.result,layer=outer==='page'?p:outer==='result'?r:outer==='run'?r.run:r.events;
  layer[inner]={error:'fictional'};assert.throws(()=>proposeHeldBackgroundObservation({...args,firstRaw:Buffer.from(JSON.stringify(v,null,2)+'\n')}));
 }
 for(const datum of [{count:1,sampleInterval:1},{aggregates:{_count:1,_interval:1}},{count:0,aggregates:{_count:1},sampleInterval:1}]){
  const v=JSON.parse(firstRaw);v.pages[0].result.events.series=[{data:[datum]}];
  assert.throws(()=>proposeHeldBackgroundObservation({...args,firstRaw:Buffer.from(JSON.stringify(v,null,2)+'\n')}));
 }
 const emptyErrorSeries=JSON.parse(firstRaw);emptyErrorSeries.pages[0].result.events.series=[{error:null,data:[]}];
 assert.throws(()=>proposeHeldBackgroundObservation({...args,firstRaw:Buffer.from(JSON.stringify(emptyErrorSeries,null,2)+'\n')}));
 delete emptyErrorSeries.pages[0].result.events.series[0].error;
 assert.equal(proposeHeldBackgroundObservation({...args,firstRaw:Buffer.from(JSON.stringify(emptyErrorSeries,null,2)+'\n')}).observedBackgroundInvocations,0);
 const contradiction=JSON.parse(firstRaw);contradiction.pages[0].result.run.timeframe={from:window.from+1,to:window.to};
 assert.throws(()=>proposeHeldBackgroundObservation({...args,firstRaw:Buffer.from(JSON.stringify(contradiction,null,2)+'\n')}));
 const zeroSeries=JSON.parse(firstRaw);zeroSeries.pages[0].result.events.series=[{data:[{count:0,sampleInterval:1,aggregates:{_count:0}}]}];
 zeroSeries.pages[0].result.events.has_more=false;zeroSeries.pages[0].result.run.timeframe={from:window.from,to:window.to};
 assert.equal(proposeHeldBackgroundObservation({...args,firstRaw:Buffer.from(JSON.stringify(zeroSeries,null,2)+'\n')}).observedBackgroundInvocations,0);
 const run=f.routes['/actions/runs/103/attempts/1'],job=f.routes['/actions/runs/103/attempts/1/jobs?per_page=100'].jobs[0],step=job.steps[0],iso=ms=>new Date(ms).toISOString();
 Object.assign(run,{created_at:iso(beforeAt-3000),run_started_at:iso(beforeAt-2000)});Object.assign(job,{started_at:iso(beforeAt-1000),completed_at:null});Object.assign(step,{number:4,started_at:iso(beforeAt),completed_at:null});
 const timedBefore=await heldPreclaimReadiness(f.args),timedAfter=await heldPreclaimReadiness(f.args);
 assert.equal(proposeHeldBackgroundObservation({...args,before:timedBefore,after:timedAfter}).reportedStartTiming,'reported_lower_bound_matched_only');
 f.routes['/environments/staging'].id++;const differentProjection=await heldPreclaimReadiness(f.args);assert.deepEqual(differentProjection.controller,timedBefore.controller);
 assert.throws(()=>proposeHeldBackgroundObservation({...args,before:timedBefore,after:differentProjection}));f.routes['/environments/staging'].id--;
 step.started_at=iso(beforeAt+1);const lateBefore=await heldPreclaimReadiness(f.args),lateAfter=await heldPreclaimReadiness(f.args);
 assert.throws(()=>proposeHeldBackgroundObservation({...args,before:lateBefore,after:lateAfter}));
});

test('canonical claim intent/result proposals bind exact candidate proof and receipt chain, no actual claim authority',async t=>{
 const {verifyGateController}=await import('../../scripts/gates/controller-provenance.mjs'),{proposeEpochClaimIntentEnvelope,readEpochClaimIntentEnvelope,proposeEpochClaimResultEnvelope,readEpochClaimResultEnvelope,verifyEpochClaimResultEnvelopeReadback,executeEpochClaimEnvelope}=await import('../../scripts/gates/epoch-claim-envelope.mjs'),{QUOTAS}=await import('../../scripts/gates/contract.mjs');
 const f=await fixture(t),custody=f.args.custody,readiness=await heldPreclaimReadiness(f.args),controller=await verifyGateController({env:f.args.env,fetcher:f.args.ghFetch});
 const createdAt=1800000600,at=createdAt*1000,hash=b=>createHash('sha256').update(b).digest('hex'),bytes=v=>Buffer.from(JSON.stringify(v)+'\n'),digest='a'.repeat(64);
 const binding={target:custody.target,targetDigest:custody.targetDigest,source:{...readiness.source,recordDigest:custody.recordDigest},custodyResultReceipt:custody.resultReceipt,hold:'unclaimed-v1',markerRowsDigest:hash('[]'),controller:{commit:controller.commit,runId:'999',runAttempt:'1',repositoryId:controller.repositoryId}};
 let parent=custody.resultReceipt.commit,seq=0;const observed=(name,value)=>{const raw=Buffer.isBuffer(value)?value:bytes(value),receipt={path:'gate-evidence/v1/cohort-'+custody.targetDigest.slice(0,32)+'/'+name+'.json',branch:'main',size:raw.length,sha256:hash(raw),blobSha:createHash('sha1').update('blob '+raw.length+'\0').update(raw).digest('hex'),...custody.privateIdentity,commit:hash('fictional-claim-envelope-'+(++seq)).slice(0,40)},out={receipt,parent,bytes:raw};parent=receipt.commit;return out;};
 const ownerProofs={intent:observed('preclaim/intent',{schemaVersion:1,state:'intent',binding,createdAt:at-60000})};
 ownerProofs.headroom=observed('preclaim/headroom',{schemaVersion:1,state:'candidate_retained',binding,capturedAt:at-20000,forecastReceiptDigest:digest,plannedJobs:245,quotas:Object.entries(QUOTAS).map(([id,q])=>({id,scope:q.scope,source:q.daily?'native_metered_utc':id==='account_access_seats'?'zero_trust_overview_aggregate':'native_d1_inventory',quality:'measured',coverage:'complete',used:1,plannedAdditional:id.endsWith('queue_operations')?7350:1,windowStart:q.daily?Math.floor(at/86400000)*86400000:at-30000,windowEnd:at-21000,observedAt:at-20500,proofSha256:digest}))});
 ownerProofs.quiescence=observed('preclaim/quiescence',{schemaVersion:1,state:'candidate_retained',binding,observedAt:at-50000,capturedAt:at-10000,markerRowsDigest:binding.markerRowsDigest,...Object.fromEntries(['beforeReceiptDigest','afterReceiptDigest','firstRawDigest','secondRawDigest','ingestionWitnessDigest','ledgerDigest','queueConfigDigest','workerConfigDigest'].map(k=>[k,digest]))});
 ownerProofs.review=observed('preclaim/review',{schemaVersion:1,state:'review_reference_retained',binding,reviewedAt:at-5000,headroomReceiptDigest:ownerProofs.headroom.receipt.sha256,quiescenceReceiptDigest:ownerProofs.quiescence.receipt.sha256,reviewAuthorityReceiptDigest:digest});
 ownerProofs.result=observed('preclaim/result',{schemaVersion:1,state:'retained',binding,completedAt:at-1000,intentReceipt:ownerProofs.intent.receipt,headroomReceipt:ownerProofs.headroom.receipt,quiescenceReceipt:ownerProofs.quiescence.receipt,reviewReceipt:ownerProofs.review.receipt,qualification:'not_evaluated'});
 const args={custody,readiness,controller,ownerProofs,createdAt},proposal=proposeEpochClaimIntentEnvelope(args),intent=readEpochClaimIntentEnvelope(proposal),i=JSON.parse(intent.bytes);
 f.routes['/environments/staging'].id++;const differentProjection=await verifyGateController({env:f.args.env,fetcher:f.args.ghFetch});assert.deepEqual(controller,differentProjection);
 assert.throws(()=>proposeEpochClaimIntentEnvelope({...args,controller:differentProjection}));f.routes['/environments/staging'].id--;
 assert.equal(proposal.effectAuthority,false);assert.deepEqual(i.ownerProofDigests,Object.fromEntries(['headroom','quiescence','review'].map(k=>[k,ownerProofs[k].receipt.sha256])));
 assert.equal(i.createdAt,createdAt);assert.equal(JSON.parse(intent.candidateRow.details_json).privateIntentDigest,hash(intent.bytes));
 const intentReadback=observed('epoch/claim-intent',intent.bytes),resultArgs={intent:proposal,intentReadback,rows:[intent.candidateRow],readbackRows:[intent.candidateRow]},result=proposeEpochClaimResultEnvelope(resultArgs),r=readEpochClaimResultEnvelope(result),parsed=JSON.parse(r.bytes);
 assert.equal(result.effectAuthority,false);assert.equal(parsed.claimDigest,hash(intent.candidateRow.details_json));
 const {verifyHeldEpochClaim}=await import('../../scripts/gates/held-epoch-contract.mjs');assert.equal(verifyHeldEpochClaim({hold:'held-v1',target:custody.target,rows:[intent.candidateRow],source:readiness.source,privateIntentDigest:hash(intent.bytes)}).claimDigest,parsed.claimDigest);assert.deepEqual(parsed.intentReceipt,intentReadback.receipt);
 assert.equal(verifyEpochClaimResultEnvelopeReadback(result,observed('epoch/claim-result',r.bytes)).effectAuthority,false);
 for(const patch of [{readiness:{...readiness}},{controller:{...controller}},{controller:readiness.controller},{ownerProofs:{headroom:digest,quiescence:digest,review:digest}},{createdAt:createdAt+3601},{ownerProofs:{...ownerProofs,review:{...ownerProofs.review,parent:'f'.repeat(40)}}},{ownerProofs:{...ownerProofs,headroom:{...ownerProofs.headroom,bytes:Buffer.from('{}')}}}])assert.throws(()=>proposeEpochClaimIntentEnvelope({...args,...patch}));
 for(const change of [{intent:{...proposal}},{rows:[]},{readbackRows:[{...intent.candidateRow,details_json:'{}'}]},{intentReadback:{...intentReadback,parent:'f'.repeat(40)}}])assert.throws(()=>proposeEpochClaimResultEnvelope({...resultArgs,...change}));
 assert.throws(()=>executeEpochClaimEnvelope(new Proxy({},{get(){assert.fail('unexpected actual read');}})),{code:'epoch_claim_actual_writer_unavailable'});
});

test('explicit held background acquisition shares strict verifier, fixed all-version event request and exact native cursor',async t=>{
 const {acquireHeldBackgroundCandidate,proposeHeldBackgroundObservation}=await import('../../scripts/gates/held-background-observation.mjs'),f=await fixture(t);
 const before=await heldPreclaimReadiness(f.args),after=await heldPreclaimReadiness(f.args),M=60000,beforeAt=1800000000000,afterAt=beforeAt+33*M;
 const event={timestamp:beforeAt+1,$metadata:{id:'fictional-event',requestId:'fictional-request',type:'cf-worker-event'},$workers:{scriptName:target.workerName,scriptVersion:{id:before.source.versionId},eventType:'queue',outcome:'ok',cpuTimeMs:1,wallTimeMs:100}};
 const log={timestamp:beforeAt+2,$metadata:{id:'fictional-log',requestId:'fictional-request',type:'cf-worker-log'},$workers:{scriptName:target.workerName,scriptVersion:{id:before.source.versionId},eventType:'queue'}};
 const page=(events,count=2)=>({success:true,result:{run:{status:'COMPLETED',timeframe:{from:beforeAt,to:afterAt}},events:{count,events}}});
 const base={custody:f.args.custody,before,after,beforeAt,afterAt,token:'fictional-token'};
 let wall=afterAt+2*M,mono=0,calls=[];
 const fetcher=async(url,init)=>{
  assert.equal(url,'https://api.cloudflare.com/client/v4/accounts/'+target.accountId+'/workers/observability/telemetry/query');
  assert.equal(init.method,'POST');assert.equal(init.redirect,'error');assert.equal(init.credentials,'omit');assert.equal(init.referrerPolicy,'no-referrer');assert.equal(init.headers.Authorization,'Bearer fictional-token');assert.ok(init.signal instanceof AbortSignal);
  const body=JSON.parse(init.body);assert.equal(body.dry,true);assert.equal(body.view,'events');assert.equal(body.limit,2000);assert.deepEqual(body.timeframe,{from:beforeAt,to:afterAt});
  assert.deepEqual(body.parameters,{filterCombination:'and',filters:[{key:'$workers.scriptName',operation:'eq',type:'string',value:target.workerName},{key:'$workers.eventType',operation:'in',type:'string',value:'scheduled,cron,queue'}]});
  if(calls.length%2===0){assert.equal(Object.hasOwn(body,'offset'),false);}else{assert.equal(body.queryId,calls.at(-1).queryId);assert.equal(body.offset,'fictional-event');assert.equal(body.offsetDirection,'next');}
  calls.push(body);wall+=125;mono+=125;
  return Response.json(page(calls.length%2?[event]:[log]));
 };
 const args={...base,fetcher,wallNow:()=>wall,monotonicNow:()=>mono};
 const first=await acquireHeldBackgroundCandidate(args);assert.equal(first.monotonicElapsedMs,250);assert.equal(first.clockProvenance,'supplied_bracket_only');assert.equal(first.effectAuthority,false);assert.equal(first.quiescenceVerified,false);assert.equal(first.actualIngestionFinality,'not_evaluated');assert.equal(first.physicalBacklog,'not_evaluated');
 wall+=2*M;mono+=2*M;const second=await acquireHeldBackgroundCandidate(args);
 assert.equal(calls.length,4);assert.notEqual(calls[0].queryId,calls[2].queryId);
 const verified=proposeHeldBackgroundObservation({custody:base.custody,before,after,beforeAt,afterAt,firstRaw:first.rawBytes,secondRaw:second.rawBytes,now:wall}); // token must not be passed to pure verifier
 assert.equal(verified.observedBackgroundInvocations,1);assert.equal(verified.quiescenceVerified,false);
 assert.equal(verified.firstRawDigest,first.rawDigest);assert.equal(verified.secondRawDigest,second.rawDigest);
});

test('held background acquisition fails closed before request or next page on brand, target, native response, paging, size or clock faults',async t=>{
 const {acquireHeldBackgroundCandidate}=await import('../../scripts/gates/held-background-observation.mjs'),f=await fixture(t);
 const before=await heldPreclaimReadiness(f.args),after=await heldPreclaimReadiness(f.args),M=60000,beforeAt=1800000000000,afterAt=beforeAt+33*M;
 let wall=afterAt+2*M,mono=10,calls=0,lastSignal;
 const event=(i=0)=>({timestamp:beforeAt+1,$metadata:{id:'fictional-event-'+i,requestId:'fictional-request-'+i,type:'cf-worker-event'},$workers:{scriptName:target.workerName,scriptVersion:{id:before.source.versionId},eventType:'queue',outcome:'ok',cpuTimeMs:1,wallTimeMs:100}});
 const page=(events=[],count=events.length)=>({success:true,result:{run:{status:'COMPLETED'},events:{count,events}}});
 const base={custody:f.args.custody,before,after,beforeAt,afterAt,token:'fictional-token',wallNow:()=>wall,monotonicNow:()=>mono};
 const reset=()=>{wall=afterAt+2*M;mono=10;calls=0;lastSignal=undefined;};
 const invoke=async(respond,patch={})=>acquireHeldBackgroundCandidate({...base,fetcher:async(url,init)=>{calls++;lastSignal=init.signal;return respond(calls);},...patch});
 for(const patch of [{before:{...before}},{after:before},{custody:{...base.custody}},{workerName:'other'},{accountId:'other'},{token:''},{fetcher:undefined},{monotonicNow:undefined},{beforeAt:beforeAt+M},{wallNow:()=>afterAt+2*M-1},{wallNow:()=>afterAt+10*M+1}]){
  reset();await assert.rejects(()=>invoke(()=>assert.fail('unexpected read'),patch));assert.equal(calls,0);
 }
 for(const respond of [
  ()=>{throw Error('fictional secret transport failure');},
  ()=>new Response('fictional',{status:503}),
  ()=>({status:200,redirected:true,body:new Response('{}').body}),
  ()=>new Response('{'),
  ()=>new Response(Uint8Array.from([255,254])),
  ()=>new Response('x'.repeat(8*1024**2+1)),
  ()=>Response.json(page([],1)),
  ()=>Response.json(page([event()],0)),
  ()=>{const p=page([event()],2);p.result.events.next_cursor='external';return Response.json(p);},
  ()=>{const p=page([event()],2);p.result.events.series=[{data:[{errors:1,sampleInterval:1}]}];return Response.json(p);},
  ()=>{const p=page([event()],2);p.result.statistics={abr_level:2};return Response.json(p);},
  ()=>{const e=event();e.$workers.scriptVersion.id='older-version';return Response.json(page([e],2));},
  ()=>{const e=event();e.$workers.scriptName='other';return Response.json(page([e],2));},
  ()=>{const e=event();e.$workers.eventType='fetch';return Response.json(page([e],2));},
  ()=>{const e=event();e.timestamp=beforeAt+30*M;return Response.json(page([e],2));},
  ()=>{const e=event();e.$metadata.truncated=true;return Response.json(page([e],2));},
  ()=>{wall--;return Response.json(page());},
  ()=>{mono--;return Response.json(page());},
  ()=>{wall+=3*M+1;mono+=3*M+1;return Response.json(page());},
  ()=>{wall+=30001;mono+=30001;return Response.json(page());},
  ()=>{wall+=1001;return Response.json(page());}
 ]){
  reset();await assert.rejects(()=>invoke(respond),{code:'held_background_candidate_unverified'});assert.equal(calls,1);assert.equal(lastSignal.aborted,true);
 }
 for(const respond of [n=>Response.json(page([event()],2)),n=>Response.json(page([event(n)],n===1?2:3)),n=>Response.json(page(n===1?[event()]:[],2))]){
  reset();await assert.rejects(()=>invoke(respond));assert.equal(calls,2);assert.equal(lastSignal.aborted,true);
 }
 reset();await assert.rejects(()=>invoke(n=>Response.json(page([event(n)],6))));assert.equal(calls,5);assert.equal(lastSignal.aborted,true);
 reset();const empty=await invoke(()=>Response.json(page()));assert.equal(calls,1);assert.equal(empty.quiescenceVerified,false);assert.equal(JSON.parse(empty.rawBytes).pages[0].result.events.count,0);
});

test('held background native response wire duplicate keys refuse before any following page, including escaped equivalent and nested identity',async t=>{
 const {acquireHeldBackgroundCandidate}=await import('../../scripts/gates/held-background-observation.mjs'),f=await fixture(t);
 const before=await heldPreclaimReadiness(f.args),after=await heldPreclaimReadiness(f.args),M=60000,beforeAt=1800000000000,afterAt=beforeAt+33*M;
 const e={timestamp:beforeAt+1,$metadata:{id:'fictional-event',requestId:'fictional-request',type:'cf-worker-event'},$workers:{scriptName:target.workerName,scriptVersion:{id:before.source.versionId},eventType:'queue',outcome:'ok',cpuTimeMs:1,wallTimeMs:100}};
 const body=JSON.stringify({success:true,result:{run:{status:'COMPLETED'},events:{count:2,events:[e]}}});
 const args={custody:f.args.custody,before,after,beforeAt,afterAt,token:'fictional-token',wallNow:()=>afterAt+2*M,monotonicNow:()=>1};
 for(const change of [
  x=>x.replace('"count":2','"count":9,"count":2'),
  x=>x.replace('"status":"COMPLETED"','"status":"FAILED","status":"COMPLETED"'),
  x=>x.replace('"success":true','"success":false,"success":true'),
  x=>x.replace('"success":true','"errors":[{"code":9}],"errors":[],"success":true'),
  x=>x.replace('"requestId":"fictional-request"','"requestId":"contradiction","requestId":"fictional-request"'),
  x=>x.replace('"count":2','"co\\u0075nt":9,"count":2'),
  x=>x.replace('"requestId":"fictional-request"','"request\\u0049d":"contradiction","requestId":"fictional-request"'),
  x=>x.replace('"scriptVersion":{','"scriptVersion":{"id":"other-version",'),
  x=>x.replace('"outcome":"ok"','"outcome":"exception","outcome":"ok"')
 ]){
  let calls=0,signal;const raw=change(body);assert.notEqual(raw,body);
  // Each contradictory response would otherwise parse as a first page
  // compatible with the expected identity and request another cursor.
  await assert.rejects(()=>acquireHeldBackgroundCandidate({...args,fetcher:async(u,o)=>{calls++;signal=o.signal;return new Response(raw);}}));
  assert.equal(calls,1);assert.equal(signal.aborted,true);
 }
 const good=structuredClone(e);good.source={message:'fictional: "count": 2',messageAgain:'fictional: "count": 2',nested:{message:'same'},other:{message:'same'}};
 const valid=JSON.stringify({success:true,result:{run:{status:'COMPLETED'},events:{count:1,events:[good]}}});
 let calls=0;const got=await acquireHeldBackgroundCandidate({...args,fetcher:async()=>{calls++;return new Response(valid);}});
 assert.equal(calls,1);assert.equal(got.quiescenceVerified,false);
});

async function coordinatorFixture(t){
 const f=await fixture(t),M=60000,start=1800000000000;
 let wall=start,mono=100,reads=0,nextReadDelay=0;const advance=n=>{wall+=n;mono+=n;};
 const waits=[],queries=[],original=f.args.api.request;
 f.args.api.request=async(...a)=>{const v=await original(...a);reads++;advance(10+nextReadDelay);nextReadDelay=0;return v;};
 const page=(events=[])=>Response.json({success:true,result:{run:{status:'COMPLETED'},events:{count:events.length,events}}});
 const args={...f.args,wallNow:()=>wall,monotonicNow:()=>mono,wait:async(n,signal)=>{assert.ok(signal instanceof AbortSignal);waits.push(n);advance(n);},
  fetcher:async(url,init)=>{assert.equal(url,'https://api.cloudflare.com/client/v4/accounts/'+target.accountId+'/workers/observability/telemetry/query');assert.equal(init.headers.Authorization,'Bearer '+f.args.env.CLOUDFLARE_API_TOKEN);queries.push(JSON.parse(init.body));advance(125);return page();}};
 return {f,args,M,start,waits,queries,advance,page,reads:()=>reads,delayNextRead:n=>{nextReadDelay=n;},rollback:()=>{wall--;},drift:()=>{mono+=1001;}};
}
test('held background coordinator derives two genuine read-completion windows, two exact acquisitions and final independent readback; no authority',async t=>{
 const {coordinateHeldBackgroundCandidate,isHeldBackgroundCoordinatorCandidate,readHeldBackgroundCoordinatorCaptures}=await import('../../scripts/gates/held-background-coordinator.mjs'),x=await coordinatorFixture(t);
 const v=await coordinateHeldBackgroundCandidate(x.args);
 assert.ok(isHeldBackgroundCoordinatorCandidate(v));assert.equal(isHeldBackgroundCoordinatorCandidate({...v}),false);assert.equal(v.quiescenceVerified,false);assert.equal(v.effectAuthority,false);assert.equal(v.continuousHold,'not_evaluated');assert.equal(v.actualIngestionFinality,'not_evaluated');
 assert.equal(v.beforeCompletedAt,x.start+120);assert.equal(v.afterCompletedAt,v.beforeCompletedAt+33*x.M+120);
 assert.equal(v.finalCompletedAt,v.afterCompletedAt+4*x.M+250+120);assert.equal(v.monotonicElapsedMs,v.finalCompletedAt-x.start);assert.equal(v.beforeMonotonicElapsedMs,120);assert.equal(v.afterMonotonicElapsedMs,v.afterCompletedAt-x.start);assert.equal(v.firstAcquisitionElapsedMs,125);assert.equal(v.secondAcquisitionElapsedMs,125);
 assert.deepEqual(x.waits,[33*x.M,2*x.M,2*x.M]);assert.equal(x.reads(),36);assert.equal(x.queries.length,2);
 assert.deepEqual(x.queries[0].timeframe,{from:v.beforeCompletedAt,to:v.afterCompletedAt});assert.deepEqual(x.queries[1].timeframe,x.queries[0].timeframe);assert.notEqual(x.queries[0].queryId,x.queries[1].queryId);
 assert.equal(v.observation.observedBackgroundInvocations,0);assert.equal(v.observation.quiescenceVerified,false);
 const a=readHeldBackgroundCoordinatorCaptures(v);assert.equal(createHash('sha256').update(a.firstRaw).digest('hex'),v.observation.firstRawDigest);
 a.firstRaw.fill(0);assert.equal(createHash('sha256').update(readHeldBackgroundCoordinatorCaptures(v).firstRaw).digest('hex'),v.observation.firstRawDigest);
 assert.throws(()=>readHeldBackgroundCoordinatorCaptures({...v}));
});
test('held background coordinator refuses drift, early wait, changed controls/identity, failed/partial second capture and final readback drift without retry',async t=>{
 const {coordinateHeldBackgroundCandidate}=await import('../../scripts/gates/held-background-coordinator.mjs');
 for(const change of [
  x=>{x.args.wait=async()=>{};},
  x=>{x.args.wait=async n=>{x.advance(n);x.rollback();};},
  x=>{x.args.wait=async n=>{x.advance(n);x.drift();};},
  x=>{x.args.wait=async n=>x.advance(n+60001);},
  x=>{x.args.wait=async n=>{x.advance(n);x.f.rows.months[0].cap_microusd--;};},
  x=>{x.args.wait=async n=>{x.advance(n);x.f.routes['/actions/runs/103/attempts/1/jobs?per_page=100'].jobs[0].id++;};},
  x=>{x.args.wait=async n=>{x.advance(n);x.f.routes['/environments/staging'].id++;};},
  x=>{x.args.wait=async n=>{x.advance(n);x.f.args.env.CLOUDFLARE_ACCOUNT_ID='9'.repeat(32);};},
  x=>{x.args.fetcher=undefined;},
  x=>{x.args.custody={...x.args.custody};},
  x=>{x.args.token='unrequested';}
 ]){
  const x=await coordinatorFixture(t);change(x);await assert.rejects(()=>coordinateHeldBackgroundCandidate(x.args));assert.equal(x.queries.length,0);
 }
 for(const mode of ['failed-second','partial-second','changed-events','oversize-second','final-drift','final-identity','final-too-late']){
  const x=await coordinatorFixture(t),fetcher=x.args.fetcher;
  x.args.fetcher=async(...a)=>{
   const r=await fetcher(...a);if(x.queries.length!==2)return r;
   if(mode==='failed-second')return new Response('failure',{status:503});
   if(mode==='partial-second')return Response.json({success:true,result:{run:{status:'COMPLETED'},events:{count:1,events:[]}}});
   if(mode==='oversize-second')return new Response('x'.repeat(8*1024**2+1));
   if(mode==='changed-events'){
    const v={timestamp:x.start+121,$metadata:{id:'fictional-event',requestId:'fictional-request',type:'cf-worker-event'},$workers:{scriptName:target.workerName,scriptVersion:{id:x.f.args.custody.source.versionId},eventType:'queue',outcome:'ok',cpuTimeMs:1,wallTimeMs:100}};
    return x.page([v]);
   }
   if(mode==='final-drift')x.f.rows.months[0].cap_microusd--;
   if(mode==='final-identity')x.f.routes['/branches/main'].commit.sha='f'.repeat(40);
   if(mode==='final-too-late')x.delayNextRead(2*x.M+1);
   return r;
  };
  await assert.rejects(()=>coordinateHeldBackgroundCandidate(x.args));assert.equal(x.queries.length,2);
 }
});

async function unclaimedFixture(t,canonicalInventory=false){
 const f=await fixture(t,canonicalInventory),c=f.args.custody,sha=c.source.commit,repo={id:c.repositoryId,full_name:'niobium-nz/tallyman',default_branch:'main'};
 // Construct a fresh fictional native-only boundary, not a filtered held or
 // evidence-writing context. Cloud identity metadata and adapter are separate.
 const root=await mkdtemp(join(tmpdir(),'unclaimed-native-fiction-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(join(root,'_github_workflow'));const eventPath=join(root,'_github_workflow','event.json'),flow='.github/workflows/staging-gate-preclaim.yml';
 const event={ref:'main',repository:repo,workflow:flow,inputs:null};await writeFile(eventPath,JSON.stringify(event));
 const nativeEnv={GITHUB_ACTIONS:'true',GITHUB_REPOSITORY:repo.full_name,GITHUB_REPOSITORY_ID:String(repo.id),GITHUB_REF:'refs/heads/main',
  GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_RUN_ID:'9901',GITHUB_RUN_ATTEMPT:'1',GITHUB_JOB:'preclaim',GITHUB_SHA:sha,
  GITHUB_WORKFLOW_SHA:sha,GITHUB_WORKFLOW_REF:repo.full_name+'/'+flow+'@refs/heads/main',GITHUB_SERVER_URL:'https://github.com',GITHUB_API_URL:'https://api.github.com',
  TARGET_ENVIRONMENT:'staging',TALLYMAN_STAGING_GATE_HOLD:'unclaimed-v1',GH_TOKEN:'fictional-native-only',RUNNER_TEMP:root,GITHUB_EVENT_PATH:eventPath};
 const routes={'':repo,'/environments/staging':{name:'staging',id:23,deployment_branch_policy:{custom_branch_policies:true,protected_branches:false},protection_rules:[{type:'branch_policy'}]},
  '/environments/staging/deployment-branch-policies?per_page=100':{total_count:1,branch_policies:[{type:'branch',name:'main'}]},
  '/actions/workflows/staging-gate-preclaim.yml':{id:34,path:flow,name:'Protected staging gate preclaim',state:'active'},
  '/actions/runs/9901/attempts/1':{id:9901,path:flow,workflow_id:34,event:'workflow_dispatch',head_branch:'main',head_sha:sha,run_attempt:1,display_title:'Tallyman staging gate preclaim',
   status:'in_progress',conclusion:null,repository:repo,head_repository:repo,created_at:'2026-12-30T00:00:00Z',run_started_at:'2026-12-30T00:00:01Z'},
  '/actions/runs/9901/attempts/1/jobs?per_page=100':{total_count:1,jobs:[{id:55,name:'preclaim',run_id:9901,run_attempt:1,head_sha:sha,head_branch:'main',status:'in_progress',conclusion:null,
   started_at:'2026-12-30T00:00:02Z',completed_at:null,steps:[{name:'Retain exact unclaimed staging gate preclaim evidence',number:3,status:'in_progress',conclusion:null,started_at:'2026-12-30T00:00:03Z',completed_at:null}]}]},
  '/branches/main':{name:'main',protected:true,commit:{sha}}};
 const nativeCalls=[],ghFetch=async(u,o)=>{assert.equal(o.method,'GET');assert.equal(o.headers.Authorization,'Bearer fictional-native-only');const k=u.slice('https://api.github.com/repos/niobium-nz/tallyman'.length);nativeCalls.push(k);assert.ok(Object.hasOwn(routes,k));return Response.json(routes[k]);};
 const args={custody:c,nativeEnv,ghFetch,api:f.args.api,load:f.args.load,ownerClient:{ownerEmail:'fictional@example.invalid',clientId:'fictional-client'}};
 return {f,args,routes,nativeCalls,event,eventPath};
}
test('distinct unclaimed native-only readback reuses exact closed facts and two matched native fences, never held authority',async t=>{
 const x=await unclaimedFixture(t),p=await unclaimedPreclaimReadback(x.args);
 assert.ok(isVerifiedUnclaimedPreclaimReadback(p)&&isVerifiedPreclaimNative(p.controller));assert.equal(isVerifiedHeldPreclaimReadiness(p),false);assert.equal(isVerifiedGateController(p.controller),false);
 assert.equal(isVerifiedUnclaimedPreclaimReadback({...p}),false);assert.equal(p.gateAdmission,false);assert.equal(p.effectAuthority,false);assert.equal(p.holdDelivery,'unclaimed_snapshot_only');
 assert.equal(p.actualAcquisitionTiming,'not_evaluated');assert.equal(p.physicalBacklog,'not_evaluated');assert.equal(p.headroom,'not_qualified');assert.equal(p.quiescence,'not_evaluated');
 assert.deepEqual(p.rows,[]);assert.deepEqual(x.f.calls,['controls','counts','phases','months','release','markers','controls','counts','phases','months','release','markers']);
 assert.equal(x.nativeCalls.length,28);assert.ok(Object.isFrozen(p));assert.ok(!JSON.stringify(p).includes('fictional-native-only'));
 const held=await heldPreclaimReadiness(x.f.args);
 for(const k of ['target','targetDigest','source','recordDigest','custodyResultReceipt','controls','counts','phases','months','rows','originalReleaseRaw','stableQueue','bindings','logging'])assert.deepEqual(p[k],held[k]);
 assert.ok(!sameVerifiedPreclaimNative(p.controller,held.controller));assert.equal(sameVerifiedPreclaimNative(p.controller,p.controller),false);
 assert.equal(readPreclaimReportedStart(p.controller).stepNumber,3);
 await assert.rejects(heldPreclaimReadiness({...x.f.args,env:x.args.nativeEnv,ghFetch:x.args.ghFetch}));
});
test('unclaimed rejects forged/held native input, wrong scope or identity, hidden credential context and arbitrary arguments before fixed SELECTs',async t=>{
 for(const patch of [
  x=>({custody:{...x.args.custody}}),x=>({nativeEnv:x.f.args.env}),x=>({nativeEnv:{...x.args.nativeEnv,TALLYMAN_STAGING_GATE_HOLD:'held-v1'}}),
  x=>({nativeEnv:{...x.args.nativeEnv,CLOUDFLARE_API_TOKEN:'fictional'}}),x=>({nativeEnv:{...x.args.nativeEnv,GITHUB_JOB:'epoch-claim'}}),
  x=>({nativeEnv:{...x.args.nativeEnv,GITHUB_SHA:'b'.repeat(40),GITHUB_WORKFLOW_SHA:'b'.repeat(40)}}),
  x=>({ownerClient:{...x.args.ownerClient,token:'fictional'}}),x=>({ownerClient:{...x.args.ownerClient,ownerEmail:'other@example.invalid'}}),
  x=>({ownerClient:{...x.args.ownerClient,clientId:'other-client'}}),x=>({ownerClient:{...x.args.ownerClient,clientId:'invalid client'}}),
  x=>({api:{request:async()=>assert.fail('unexpected cloud call')}}),x=>({accountId:'other'}),x=>({sql:'SELECT 1'}),x=>({mode:'held'}),
 ]){const x=await unclaimedFixture(t);await assert.rejects(unclaimedPreclaimReadback({...x.args,...patch(x)}));assert.equal(x.f.calls.length,0);}
});
test('unclaimed refuses exact closed D1/Queue/Worker/release/marker mismatches and repeated fact drift',async t=>{
 const x=await unclaimedFixture(t),f=x.f;
 for(const [o,k,v] of [[f.queue.settings,'delivery_paused',false],[f.rows.counts[0],'jobs',1],[f.rows.controls[0],'schedules',1],[f.rows.months[0],'cap_microusd',5000001],
  [f.rows.release[0],'details_json','{}'],[f.gets[f.w+'/versions?per_page=1'].items[0],'id','other-version'],[f.gets[f.w+'/settings'].observability.logs,'persist',false]]){
   const old=o[k];o[k]=v;await assert.rejects(unclaimedPreclaimReadback(x.args));o[k]=old;
 }
 f.rows.markers.push({id:'fictional'});await assert.rejects(unclaimedPreclaimReadback(x.args));f.rows.markers.pop();
 const request=x.args.api.request;
 for(const change of [e=>e.errors=[{}],e=>e.result[0].meta.truncated=true,e=>e.result[0].meta.rows_written=1,e=>e.result_info={total_count:2}]){
  x.args.api.request=async(...args)=>{const e=await request(...args);change(e);return e;};await assert.rejects(unclaimedPreclaimReadback(x.args));
 }
 let n=0;x.args.api.request=async(...args)=>{const e=await request(...args);if(args[2].sql.includes('FROM monthly_budgets')&&++n===2)e.result[0].results[0].cap_microusd--;return e;};
 await assert.rejects(unclaimedPreclaimReadback(x.args));x.args.api.request=request;
 const load=x.args.load;await assert.rejects(unclaimedPreclaimReadback({...x.args,load:async()=>{const v=await load();v.state.database.id=v.peer.database.id;return v;}}));
});
test('unclaimed rejects changed metadata, adapter methods and native environment/protection/timing across the two fact read groups',async t=>{
 for(const change of [
  x=>x.args.ownerClient.clientId='other-client',x=>x.args.nativeEnv.TALLYMAN_STAGING_GATE_HOLD='held-v1',
  x=>x.args.api.get=async()=>assert.fail('unexpected replaced adapter method'),
  x=>x.routes['/environments/staging'].id++,x=>x.routes['/branches/main'].protected=false,
  x=>x.routes['/actions/runs/9901/attempts/1/jobs?per_page=100'].jobs[0].steps[0].started_at='2026-12-30T00:00:04Z',
 ]){const x=await unclaimedFixture(t),original=x.args.api.request;let n=0;
  x.args.api.request=async(...args)=>{const r=await original(...args);if(++n===12)change(x);return r;};
  await assert.rejects(unclaimedPreclaimReadback(x.args),{code:'unclaimed_preclaim_readback_unverified'});
 }
});

async function unclaimedBackgroundFixture(t,canonicalInventory=false){
 const x=await unclaimedFixture(t,canonicalInventory),start=1800000000000,M=60000;
 const state={wall:start,mono:100,queries:[],waits:[],lastSignal:null};
 const event={timestamp:start+1,$metadata:{id:'unclaimed-fictional-event',requestId:'unclaimed-fictional-request',type:'cf-worker-event'},
  $workers:{scriptName:target.workerName,scriptVersion:{id:x.args.custody.source.versionId},eventType:'queue',outcome:'ok',cpuTimeMs:1,wallTimeMs:100}};
 const page=(events=[event],count=events.length)=>({success:true,result:{run:{status:'COMPLETED',timeframe:{from:start,to:start+33*M}},events:{count,events}}});
 const telemetryFetch=async(url,opts)=>{
  assert.equal(url,'https://api.cloudflare.com/client/v4/accounts/'+target.accountId+'/workers/observability/telemetry/query');
  assert.equal(opts.method,'POST');assert.equal(opts.redirect,'error');assert.equal(opts.credentials,'omit');assert.equal(opts.referrerPolicy,'no-referrer');
  assert.deepEqual(opts.headers,{'Content-Type':'application/json'});assert.ok(opts.signal instanceof AbortSignal);
  const q=JSON.parse(opts.body);state.queries.push(q);state.lastSignal=opts.signal;
  assert.match(q.queryId,/^tallyman-private-unclaimed-background-/);assert.deepEqual(q.timeframe,{from:start,to:start+33*M});
  assert.equal(q.dry,true);assert.equal(q.view,'events');assert.equal(q.limit,2000);
  assert.deepEqual(q.parameters,{filterCombination:'and',filters:[{key:'$workers.scriptName',operation:'eq',type:'string',value:target.workerName},{key:'$workers.eventType',operation:'in',type:'string',value:'scheduled,cron,queue'}]});
  state.wall+=125;state.mono+=125;return Response.json(page());
 };
 const wait=async(ms,signal)=>{assert.ok(signal instanceof AbortSignal);state.waits.push(ms);state.wall+=ms;state.mono+=ms;};
 const args={...x.args,telemetryFetch,wait,wallNow:()=>state.wall,monotonicNow:()=>state.mono};
 return {x,state,args,event,page,start,M};
}
test('unclaimed background candidate internally performs three genuine readbacks and two fixed raw queries with supplied clocks, no authority',async t=>{
 const {coordinateUnclaimedBackgroundCandidate,isUnclaimedBackgroundCoordinatorCandidate,isHeldBackgroundCoordinatorCandidate,readUnclaimedBackgroundCoordinatorCaptures,readHeldBackgroundCoordinatorCaptures}=await import('../../scripts/gates/held-background-coordinator.mjs');
 const {proposeHeldBackgroundObservation,proposeUnclaimedBackgroundObservation,acquireUnclaimedBackgroundCandidate,acquireHeldBackgroundCandidate}=await import('../../scripts/gates/held-background-observation.mjs');
 const {x,args,state,start,M}=await unclaimedBackgroundFixture(t),p=await coordinateUnclaimedBackgroundCandidate(args);
 assert.ok(isUnclaimedBackgroundCoordinatorCandidate(p));assert.equal(isHeldBackgroundCoordinatorCandidate(p),false);assert.equal(isUnclaimedBackgroundCoordinatorCandidate({...p}),false);
 assert.equal(p.effectAuthority,false);assert.equal(p.quiescenceVerified,false);assert.equal(p.ownerReviewVerified,false);assert.equal(p.headroomQualified,false);
 assert.equal(p.observation.reportedStartTiming,'reported_lower_bound_matched_only');assert.equal(p.observation.observedBackgroundInvocations,1);
 assert.deepEqual(state.waits,[33*M,2*M,2*M]);assert.equal(state.queries.length,2);assert.notEqual(state.queries[0].queryId,state.queries[1].queryId);
 assert.equal(x.f.calls.length,36);assert.equal(x.nativeCalls.length,84);
 const raw=readUnclaimedBackgroundCoordinatorCaptures(p),hash=b=>createHash('sha256').update(b).digest('hex');
 assert.equal(hash(raw.firstRaw),p.observation.firstRawDigest);assert.equal(hash(raw.secondRaw),p.observation.secondRawDigest);
 assert.equal(JSON.parse(raw.firstRaw).source,'cloudflare_worker_background_logs_candidate');
 raw.firstRaw[0]^=1;assert.equal(hash(readUnclaimedBackgroundCoordinatorCaptures(p).firstRaw),p.observation.firstRawDigest);
 assert.throws(()=>readHeldBackgroundCoordinatorCaptures(p));assert.throws(()=>readUnclaimedBackgroundCoordinatorCaptures({...p}));
 const before=await unclaimedPreclaimReadback(x.args),after=await unclaimedPreclaimReadback(x.args);
 const pair={custody:x.args.custody,before,after,beforeAt:start,afterAt:start+33*M,...readUnclaimedBackgroundCoordinatorCaptures(p),now:state.wall};
 assert.equal(proposeUnclaimedBackgroundObservation(pair).firstRawDigest,p.observation.firstRawDigest);
 assert.throws(()=>proposeHeldBackgroundObservation(pair));
 const heldBefore=await heldPreclaimReadiness(x.f.args),heldAfter=await heldPreclaimReadiness(x.f.args);
 assert.throws(()=>proposeUnclaimedBackgroundObservation({...pair,before:heldBefore,after:heldAfter}));
 const acquisition={custody:x.args.custody,beforeAt:start,afterAt:start+33*M,wallNow:()=>state.wall,monotonicNow:()=>state.mono};
 await assert.rejects(acquireUnclaimedBackgroundCandidate({...acquisition,before:heldBefore,after:heldAfter,telemetryFetch:async()=>assert.fail('unexpected query')}));
 await assert.rejects(acquireHeldBackgroundCandidate({...acquisition,before,after,token:'fictional',fetcher:async()=>assert.fail('unexpected query')}));
});
test('proposed before/after private receipt candidates project only the three genuine completed fictional readbacks',async t=>{
 const {coordinateUnclaimedBackgroundCandidate,readUnclaimedBackgroundControlReceiptCandidates,coordinateHeldBackgroundCandidate}=await import('../../scripts/gates/held-background-coordinator.mjs');
 const {x,args,state,start,M}=await unclaimedBackgroundFixture(t),p=await coordinateUnclaimedBackgroundCandidate(args);
 const calls=[x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length];
 const r=readUnclaimedBackgroundControlReceiptCandidates(p),b=JSON.parse(r.beforeBytes),a=JSON.parse(r.afterBytes);
 const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
 assert.deepEqual(Object.keys(b),['schemaVersion','role','binding','observation']);
 assert.deepEqual(Object.keys(a),['schemaVersion','role','binding','observation','finalObservation']);
 assert.equal(b.schemaVersion,1);assert.equal(a.schemaVersion,1);
 assert.equal(b.role,'before_readback');assert.equal(a.role,'after_readback');
 assert.deepEqual(b.binding,a.binding);
 assert.deepEqual(b.binding,{target:x.args.custody.target,targetDigest:x.args.custody.targetDigest,
  source:{...x.args.custody.source,bytesDigest:x.args.custody.release.bytesDigest,recordDigest:x.args.custody.recordDigest},
  custodyResultReceipt:x.args.custody.resultReceipt,hold:'unclaimed-v1',markerRowsDigest:hash(Buffer.from('[]')),
  controller:{commit:x.args.custody.source.commit,runId:'9901',runAttempt:'1',repositoryId:x.args.custody.repositoryId}});
 assert.equal(b.observation.completedAtMs,start);assert.equal(a.observation.completedAtMs,start+33*M);
 assert.equal(a.finalObservation.completedAtMs,p.finalCompletedAt);
 assert.equal(b.observation.monotonicElapsedMs,p.beforeMonotonicElapsedMs);
 assert.equal(a.observation.monotonicElapsedMs,p.afterMonotonicElapsedMs);
 assert.equal(a.finalObservation.monotonicElapsedMs,p.monotonicElapsedMs);
 assert.equal(b.observation.reportedStepStartedAtMs,a.observation.reportedStepStartedAtMs);
 assert.equal(a.observation.reportedStepStartedAtMs,a.finalObservation.reportedStepStartedAtMs);
 assert.deepEqual(Object.keys(b.observation),['completedAtMs','monotonicElapsedMs','reportedStepStartedAtMs','facts']);
 assert.deepEqual(Object.keys(b.observation.facts),['controls','counts','phases','months','rows','originalReleaseRaw','stableQueue','bindings','logging']);
 assert.deepEqual(b.observation.facts,a.observation.facts);assert.deepEqual(a.observation.facts,a.finalObservation.facts);
 assert.deepEqual(b.observation.facts.rows,[]);
 assert.equal(r.observedAt,p.beforeCompletedAt);assert.equal(r.capturedAt,p.finalCompletedAt);
 assert.equal(r.beforeDigest,hash(r.beforeBytes));assert.equal(r.afterDigest,hash(r.afterBytes));assert.notEqual(r.beforeDigest,r.afterDigest);
 assert.equal(r.beforeBytes.toString(),JSON.stringify(b,null,2)+'\n');assert.equal(r.afterBytes.toString(),JSON.stringify(a,null,2)+'\n');
 for(const key of ['effectAuthority','quiescenceVerified','headroomQualified','ownerReviewVerified'])assert.equal(r[key],false);
 assert.equal(r.disposition,'control_receipt_candidates_only');
 for(const forbidden of ['nativeEnv','ownerEmail','clientId','CLOUDFLARE_API_TOKEN','GITHUB_TOKEN','telemetryFetch'])assert.ok(!Object.hasOwn(b.observation,forbidden));
 r.beforeBytes[0]^=1;r.afterBytes[0]^=1;
 const reread=readUnclaimedBackgroundControlReceiptCandidates(p);
 assert.equal(hash(reread.beforeBytes),r.beforeDigest);assert.equal(hash(reread.afterBytes),r.afterDigest);
 assert.deepEqual([x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],calls);
 assert.throws(()=>readUnclaimedBackgroundControlReceiptCandidates({...p}));assert.throws(()=>readUnclaimedBackgroundControlReceiptCandidates(b));
 const held=await coordinatorFixture(t),hp=await coordinateHeldBackgroundCandidate(held.args);
 assert.throws(()=>readUnclaimedBackgroundControlReceiptCandidates(hp));
});
test('proposed forecast receipt checks exact fictional nested bytes, binding, full headroom projection and distinct proof digest only',async t=>{
 const {coordinateUnclaimedBackgroundCandidate,readUnclaimedBackgroundControlReceiptCandidates}=await import('../../scripts/gates/held-background-coordinator.mjs');
 const {derivePreclaimForecastReceiptCandidate:derive}=await import('../../scripts/gates/preclaim-forecast-receipt-candidate.mjs');
 const {QUOTAS}=await import('../../scripts/gates/contract.mjs');
 const {x,args,state,start}=await unclaimedBackgroundFixture(t),p=await coordinateUnclaimedBackgroundCandidate(args),control=readUnclaimedBackgroundControlReceiptCandidates(p);
 const calls=[x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length];
 const binding=JSON.parse(control.beforeBytes).binding,pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n'),hash=b=>createHash('sha256').update(b).digest('hex');
 const referenceMs=control.capturedAt+1000,midnight=Math.floor(referenceMs/86400000)*86400000;
 const forecast={schemaVersion:1,source:'owner_reviewed_measured_forecast',targetDigest:binding.targetDigest,sourceCommit:binding.source.commit,observedAt:start,
  forecastProofSha256:'a'.repeat(64),quotas:Object.entries(QUOTAS).map(([id,q])=>({id,scope:q.scope,plannedAdditional:id.endsWith('queue_operations')?7350:1}))};
 const headroom={schemaVersion:1,state:'candidate_retained',binding,capturedAt:control.capturedAt,forecastReceiptDigest:'',plannedJobs:245,
  quotas:forecast.quotas.map(q=>({...q,source:QUOTAS[q.id].daily?'native_metered_utc':q.id==='account_access_seats'?'zero_trust_overview_aggregate':'native_d1_inventory',
   quality:'measured',coverage:'complete',used:1,windowStart:QUOTAS[q.id].daily?midnight:start,windowEnd:control.capturedAt-1,observedAt:control.capturedAt,proofSha256:'b'.repeat(64)}))};
 function input(f=forecast,h=headroom,{link=true}={}){
  const forecastBytes=pretty(f),forecastSha256=hash(forecastBytes),receipt=pretty({schemaVersion:1,role:'forecast',binding,forecastSha256,forecast:f});
  h=structuredClone(h);if(link)h.forecastReceiptDigest=hash(receipt);
  const headroomBytes=pretty(h);
  return [{coordinator:p,forecastBytes,forecastSha256,headroomBytes,headroomSha256:hash(headroomBytes),referenceMs},receipt];
 }
 const [params,expected]=input(),r=derive(params);
 assert.equal(r.disposition,'forecast_receipt_candidate_only');assert.deepEqual(r.forecastReceiptBytes,expected);
 assert.equal(r.forecastReceiptDigest,hash(expected));assert.equal(r.forecastSha256,params.forecastSha256);assert.equal(r.headroomSha256,params.headroomSha256);
 assert.notEqual(r.forecastReceiptDigest,forecast.forecastProofSha256);
 for(const key of ['effectAuthority','quiescenceVerified','headroomQualified','ownerReviewVerified'])assert.equal(r[key],false);
 assert.equal(r.inputMeasurement,'not_evaluated');r.forecastReceiptBytes[0]^=1;assert.deepEqual(derive(params).forecastReceiptBytes,expected);
 for(const mutate of [
  f=>f.source='optimistic_planning',f=>f.targetDigest='c'.repeat(64),f=>f.sourceCommit='c'.repeat(40),f=>f.forecastProofSha256='wrong',
  f=>f.quotas.pop(),f=>f.quotas[0]=f.quotas[1],f=>f.quotas[0].scope='database',f=>f.quotas[0].plannedAdditional=0,
  f=>f.quotas.find(q=>q.id==='account_queue_operations').plannedAdditional=7349,f=>f.observedAt=referenceMs-3600001,
 ]){const f=structuredClone(forecast);mutate(f);assert.throws(()=>derive(input(f)[0]),{code:'preclaim_forecast_receipt_candidate_unverified'});}
 for(const mutate of [
  h=>h.binding.targetDigest='c'.repeat(64),h=>h.plannedJobs=244,h=>h.quotas.pop(),h=>h.quotas[0]=h.quotas[1],h=>h.quotas[0].plannedAdditional++,
  h=>h.quotas[0].quality='estimated',h=>h.quotas[0].coverage='partial',h=>h.quotas[0].used=100000,
  h=>h.quotas[0].windowStart=midnight-86400000,h=>h.quotas[0].proofSha256='wrong',
 ]){const h=structuredClone(headroom);mutate(h);assert.throws(()=>derive(input(forecast,h)[0]),{code:'preclaim_forecast_receipt_candidate_unverified'});}
 const h=structuredClone(headroom);h.forecastReceiptDigest=forecast.forecastProofSha256;assert.throws(()=>derive(input(forecast,h,{link:false})[0]));
 const bad=Buffer.from(params.forecastBytes.toString().replace('"schemaVersion": 1','"schemaVersion": 1, "schemaVersion": 1'));
 assert.throws(()=>derive({...params,forecastBytes:bad,forecastSha256:hash(bad)}));
 assert.throws(()=>derive({...params,forecastSha256:'a'.repeat(64)}));assert.throws(()=>derive({...params,headroomSha256:'a'.repeat(64)}));
 assert.throws(()=>derive({...params,coordinator:{...p}}));assert.throws(()=>derive({...params,referenceMs:start}));
 assert.deepEqual([x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],calls);
});
test('version 2 forecast candidate binds exact risk-reviewed plans, partial/unknown quota proofs and legacy separation without effects',async t=>{
 const {coordinateUnclaimedBackgroundCandidate,readUnclaimedBackgroundControlReceiptCandidates}=await import('../../scripts/gates/held-background-coordinator.mjs');
 const {derivePreclaimForecastReceiptCandidate:derive}=await import('../../scripts/gates/preclaim-forecast-receipt-candidate.mjs');
 const {QUOTAS,CAPACITY_POLICY}=await import('../../scripts/gates/contract.mjs');
 const {x,args,state,start}=await unclaimedBackgroundFixture(t),p=await coordinateUnclaimedBackgroundCandidate(args),control=readUnclaimedBackgroundControlReceiptCandidates(p);
 const calls=[x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length];
 const binding=JSON.parse(control.beforeBytes).binding,pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n'),hash=b=>createHash('sha256').update(b).digest('hex');
 const referenceMs=control.capturedAt+1000,midnight=Math.floor(referenceMs/86400000)*86400000;
 const forecast={schemaVersion:2,capacityPolicy:CAPACITY_POLICY,source:'owner_reviewed_risk_managed_forecast',targetDigest:binding.targetDigest,sourceCommit:binding.source.commit,observedAt:start,
  forecastProofSha256:'a'.repeat(64),quotas:Object.entries(QUOTAS).map(([id,q])=>({id,scope:q.scope,plannedAdditional:id.endsWith('queue_operations')?7350:1}))};
 const h={schemaVersion:2,capacityPolicy:CAPACITY_POLICY,state:'candidate_retained',binding,capturedAt:control.capturedAt,forecastReceiptDigest:'',plannedJobs:245,
  quotas:forecast.quotas.map(q=>({...q,source:'unavailable',quality:'unknown',coverage:'unknown',reason:'not_collected',used:null,
   windowStart:null,windowEnd:null,observedAt:null,proofSha256:null}))};
 Object.assign(h.quotas[0],{source:'cloudflare_graphql_workers',quality:'estimated',coverage:'partial',reason:null,used:12.5,
  windowStart:midnight,windowEnd:control.capturedAt-1,observedAt:control.capturedAt,proofSha256:'b'.repeat(64)});
 function input(f=forecast,headroom=h,{link=true}={}){
  const forecastBytes=pretty(f),forecastSha256=hash(forecastBytes),receipt=pretty({schemaVersion:f.schemaVersion,role:'forecast',binding,forecastSha256,forecast:f});
  headroom=structuredClone(headroom);if(link)headroom.forecastReceiptDigest=hash(receipt);const headroomBytes=pretty(headroom);
  return [{coordinator:p,forecastBytes,forecastSha256,headroomBytes,headroomSha256:hash(headroomBytes),referenceMs},receipt];
 }
 const [params,expected]=input(),r=derive(params);
 assert.deepEqual(r.forecastReceiptBytes,expected);assert.equal(r.forecastReceiptDigest,hash(expected));assert.notEqual(r.forecastReceiptDigest,forecast.forecastProofSha256);
 for(const key of ['effectAuthority','quiescenceVerified','headroomQualified','ownerReviewVerified'])assert.equal(r[key],false);
 assert.equal(r.inputMeasurement,'not_evaluated');
 for(const mutate of [f=>f.schemaVersion=1,f=>f.source='owner_reviewed_measured_forecast',f=>delete f.capacityPolicy,f=>f.targetDigest='a'.repeat(64),
  f=>f.quotas[1].plannedAdditional=1,f=>f.quotas[0].plannedAdditional++,f=>f.forecastProofSha256='wrong']){
  const f=structuredClone(forecast);mutate(f);assert.throws(()=>derive(input(f)[0]));
 }
 for(const mutate of [v=>v.schemaVersion=1,v=>delete v.capacityPolicy,v=>v.quotas[1].used=0,v=>v.quotas[1].proofSha256='a'.repeat(64),
  v=>v.quotas[0].proofSha256=null,v=>v.quotas[0].used=99999.5,v=>v.quotas[0].source='cloudflare_graphql_d1',v=>v.quotas[0].plannedAdditional++,
  v=>v.binding.targetDigest='a'.repeat(64),v=>v.plannedJobs=244]){
  const one=structuredClone(h);mutate(one);assert.throws(()=>derive(input(forecast,one)[0]));
 }
 assert.throws(()=>derive(input(forecast,h,{link:false})[0]));assert.throws(()=>derive({...params,coordinator:{...p}}));
 assert.deepEqual([x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],calls);
});
test('proposed Queue config receipt projects only exact fictional stable metadata and before/after byte links; no pause or backlog claim',async t=>{
 const {coordinateUnclaimedBackgroundCandidate,readUnclaimedBackgroundControlReceiptCandidates,coordinateHeldBackgroundCandidate}=await import('../../scripts/gates/held-background-coordinator.mjs');
 const {derivePreclaimQueueConfigReceiptCandidate:derive}=await import('../../scripts/gates/preclaim-queue-config-receipt-candidate.mjs');
 const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n'),hash=b=>createHash('sha256').update(b).digest('hex');
 for(const jurisdiction of [undefined,'eu']){
  const {x,args,state}=await unclaimedBackgroundFixture(t);if(jurisdiction!==undefined)x.f.queue.jurisdiction=jurisdiction;
  const p=await coordinateUnclaimedBackgroundCandidate(args),c=readUnclaimedBackgroundControlReceiptCandidates(p);
  const calls=[x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length];
  const b=JSON.parse(c.beforeBytes),a=JSON.parse(c.afterBytes),q=b.observation.facts.stableQueue,r=derive({coordinator:p});
  assert.deepEqual(q,a.observation.facts.stableQueue);assert.deepEqual(q,a.finalObservation.facts.stableQueue);
  const expected={schemaVersion:1,role:'queue_config',binding:b.binding,beforeReceiptDigest:c.beforeDigest,afterReceiptDigest:c.afterDigest,stableQueue:q};
  assert.deepEqual(r.queueConfigReceiptBytes,pretty(expected));assert.equal(r.queueConfigReceiptDigest,hash(pretty(expected)));
  assert.notEqual(r.queueConfigReceiptDigest,c.beforeDigest);assert.notEqual(r.queueConfigReceiptDigest,c.afterDigest);
  assert.equal(r.beforeReceiptDigest,c.beforeDigest);assert.equal(r.afterReceiptDigest,c.afterDigest);
  assert.equal(Object.hasOwn(q.queue,'jurisdiction'),jurisdiction!==undefined);assert.equal(q.queue.jurisdiction,jurisdiction);
  assert.deepEqual(Object.keys(q.queue.settings),['delivery_delay','message_retention_period']);
  assert.equal(Object.hasOwn(q.queue.settings,'delivery_paused'),false);assert.equal(x.f.queue.settings.delivery_paused,true);
  for(const key of ['effectAuthority','quiescenceVerified','headroomQualified','ownerReviewVerified'])assert.equal(r[key],false);
  for(const key of ['actualPause','physicalBacklog','continuousHold','actualIngestionFinality'])assert.equal(r[key],'not_evaluated');
  assert.equal(r.disposition,'queue_config_receipt_candidate_only');
  r.queueConfigReceiptBytes[0]^=1;assert.deepEqual(derive({coordinator:p}).queueConfigReceiptBytes,pretty(expected));
  assert.throws(()=>derive({coordinator:{...p}}));assert.throws(()=>derive({coordinator:p,role:'other'}));
  assert.throws(()=>derive({coordinator:p,stableQueue:q}));assert.throws(()=>derive({coordinator:p,beforeReceiptDigest:c.afterDigest}));
  assert.deepEqual([x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],calls);
 }
 const held=await coordinatorFixture(t),hp=await coordinateHeldBackgroundCandidate(held.args);
 assert.throws(()=>derive({coordinator:hp}));
});
test('proposed Worker config receipt preserves only fixed fictional sorted bindings and categorical logging; no raw settings or actual evidence',async t=>{
 const {coordinateUnclaimedBackgroundCandidate,readUnclaimedBackgroundControlReceiptCandidates,coordinateHeldBackgroundCandidate}=await import('../../scripts/gates/held-background-coordinator.mjs');
 const {derivePreclaimWorkerConfigReceiptCandidate:derive}=await import('../../scripts/gates/preclaim-worker-config-receipt-candidate.mjs');
 const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n'),hash=b=>createHash('sha256').update(b).digest('hex');
 for(const assets of [false,true]){
  const {x,args,state}=await unclaimedBackgroundFixture(t);
  if(assets){x.f.gets[x.f.w+'/settings'].bindings.push({name:'ASSETS',type:'assets'});
   x.f.gets[x.f.w+'/versions/'+x.args.custody.source.versionId].resources.bindings.push({name:'ASSETS',type:'assets'});}
  const p=await coordinateUnclaimedBackgroundCandidate(args),c=readUnclaimedBackgroundControlReceiptCandidates(p);
  const calls=[x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length];
  const b=JSON.parse(c.beforeBytes),a=JSON.parse(c.afterBytes),{bindings,logging}=b.observation.facts,r=derive({coordinator:p});
  assert.deepEqual(bindings,a.observation.facts.bindings);assert.deepEqual(bindings,a.finalObservation.facts.bindings);
  assert.deepEqual(logging,a.observation.facts.logging);assert.deepEqual(logging,a.finalObservation.facts.logging);
  const expected={schemaVersion:1,role:'worker_config',binding:b.binding,beforeReceiptDigest:c.beforeDigest,afterReceiptDigest:c.afterDigest,bindings,logging};
  assert.deepEqual(r.workerConfigReceiptBytes,pretty(expected));assert.equal(r.workerConfigReceiptDigest,hash(pretty(expected)));
  assert.notEqual(r.workerConfigReceiptDigest,c.beforeDigest);assert.notEqual(r.workerConfigReceiptDigest,c.afterDigest);
  assert.equal(r.beforeReceiptDigest,c.beforeDigest);assert.equal(r.afterReceiptDigest,c.afterDigest);
  assert.equal(bindings.some(v=>v.name==='ASSETS'),assets);assert.equal(bindings.length,assets?10:9);
  assert.deepEqual(bindings.map(v=>v.name),bindings.map(v=>v.name).sort((a,b)=>a.localeCompare(b)));
  assert.equal(logging.acceptance,'not_evaluated');assert.equal(logging.externalSinkReadback,'none_reported');
  for(const key of ['effectAuthority','quiescenceVerified','headroomQualified','ownerReviewVerified'])assert.equal(r[key],false);
  for(const key of ['actualConfiguration','physicalBacklog','continuousHold','actualIngestionFinality'])assert.equal(r[key],'not_evaluated');
  assert.equal(r.disposition,'worker_config_receipt_candidate_only');assert.ok(!r.workerConfigReceiptBytes.toString().includes('fictional-native-only'));
  r.workerConfigReceiptBytes[0]^=1;assert.deepEqual(derive({coordinator:p}).workerConfigReceiptBytes,pretty(expected));
  assert.throws(()=>derive({coordinator:{...p}}));assert.throws(()=>derive({coordinator:p,role:'other'}));
  assert.throws(()=>derive({coordinator:p,bindings}));assert.throws(()=>derive({coordinator:p,afterReceiptDigest:c.beforeDigest}));
  assert.deepEqual([x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],calls);
 }
 const held=await coordinatorFixture(t),hp=await coordinateHeldBackgroundCandidate(held.args);
 assert.throws(()=>derive({coordinator:hp}));
});
test('six exact proposed quiescence candidate links match the existing record shape without ledger, ingestion or actual proof',async t=>{
 const {coordinateUnclaimedBackgroundCandidate,readUnclaimedBackgroundControlReceiptCandidates,coordinateHeldBackgroundCandidate}=await import('../../scripts/gates/held-background-coordinator.mjs');
 const {derivePreclaimQueueConfigReceiptCandidate}=await import('../../scripts/gates/preclaim-queue-config-receipt-candidate.mjs');
 const {derivePreclaimWorkerConfigReceiptCandidate}=await import('../../scripts/gates/preclaim-worker-config-receipt-candidate.mjs');
 const {verifyPreclaimQuiescenceCandidateLinks:verify}=await import('../../scripts/gates/preclaim-quiescence-candidate-links.mjs');
 const {x,args,state}=await unclaimedBackgroundFixture(t),p=await coordinateUnclaimedBackgroundCandidate(args),c=readUnclaimedBackgroundControlReceiptCandidates(p);
 const queue=derivePreclaimQueueConfigReceiptCandidate({coordinator:p}),worker=derivePreclaimWorkerConfigReceiptCandidate({coordinator:p});
 const calls=[x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],binding=JSON.parse(c.beforeBytes).binding;
 const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n'),hash=b=>createHash('sha256').update(b).digest('hex');
 const q={schemaVersion:1,state:'candidate_retained',binding,observedAt:c.observedAt,capturedAt:c.capturedAt,markerRowsDigest:binding.markerRowsDigest,
  beforeReceiptDigest:c.beforeDigest,afterReceiptDigest:c.afterDigest,firstRawDigest:p.observation.firstRawDigest,secondRawDigest:p.observation.secondRawDigest,
  ingestionWitnessDigest:'e'.repeat(64),ledgerDigest:'f'.repeat(64),queueConfigDigest:queue.queueConfigReceiptDigest,workerConfigDigest:worker.workerConfigReceiptDigest};
 const input=(value=q)=>{const quiescenceBytes=pretty(value);return {coordinator:p,quiescenceBytes,quiescenceSha256:hash(quiescenceBytes)};};
 const params=input(),r=verify(params),known=['beforeReceiptDigest','afterReceiptDigest','firstRawDigest','secondRawDigest','queueConfigDigest','workerConfigDigest'];
 assert.equal(r.disposition,'six_candidate_links_only');assert.equal(r.quiescenceSha256,params.quiescenceSha256);assert.equal(r.candidateLinkCount,6);
 assert.deepEqual(r.candidateRoles,known);assert.deepEqual(r.unresolvedRoles,['ingestionWitnessDigest','ledgerDigest']);
 for(const key of ['effectAuthority','quiescenceVerified','headroomQualified','ownerReviewVerified'])assert.equal(r[key],false);
 for(const key of ['actualRoleAssociation','actualIngestionFinality','actualLedger','continuousHold','physicalBacklog'])assert.equal(r[key],'not_evaluated');
 for(const key of known){const bad=structuredClone(q);bad[key]='a'.repeat(64);assert.throws(()=>verify(input(bad)),{code:'preclaim_quiescence_candidate_links_unverified'});}
 for(const mutate of [
  v=>[v.beforeReceiptDigest,v.afterReceiptDigest]=[v.afterReceiptDigest,v.beforeReceiptDigest],v=>v.observedAt++,v=>v.capturedAt--,
  v=>v.binding.targetDigest='c'.repeat(64),v=>v.markerRowsDigest='c'.repeat(64),v=>v.state='verified',v=>v.schemaVersion=2,
  v=>delete v.secondRawDigest,v=>v.extra=true,v=>v.ledgerDigest='not-a-digest',v=>delete v.ingestionWitnessDigest,
 ]){const bad=structuredClone(q);mutate(bad);assert.throws(()=>verify(input(bad)),{code:'preclaim_quiescence_candidate_links_unverified'});}
 // Valid-looking unknown references prove nothing, including whether they
 // refer to the same or different bytes. Do not invent role semantics.
 const unknown={...q,ledgerDigest:q.firstRawDigest,ingestionWitnessDigest:q.firstRawDigest};
 assert.deepEqual(verify(input(unknown)).unresolvedRoles,r.unresolvedRoles);assert.equal(verify(input(unknown)).effectAuthority,false);
 const duplicate=Buffer.from(params.quiescenceBytes.toString().replace('"schemaVersion": 1','"schemaVersion": 1, "schemaVersion": 1'));
 assert.throws(()=>verify({...params,quiescenceBytes:duplicate,quiescenceSha256:hash(duplicate)}));
 assert.throws(()=>verify({...params,quiescenceSha256:'a'.repeat(64)}));assert.throws(()=>verify({...params,coordinator:{...p}}));
 assert.throws(()=>verify({...params,role:'ledger'}));assert.deepEqual([x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],calls);
 const held=await coordinatorFixture(t),hp=await coordinateHeldBackgroundCandidate(held.args);
 assert.throws(()=>verify({...params,coordinator:hp}));
});
test('proposed supplied independent ledger snapshots require full exact fictional inventories and candidate digest; no actual row provenance or replay claim',async t=>{
 const {coordinateUnclaimedBackgroundCandidate,readUnclaimedBackgroundControlReceiptCandidates,coordinateHeldBackgroundCandidate}=await import('../../scripts/gates/held-background-coordinator.mjs');
 const {derivePreclaimQueueConfigReceiptCandidate}=await import('../../scripts/gates/preclaim-queue-config-receipt-candidate.mjs');
 const {derivePreclaimWorkerConfigReceiptCandidate}=await import('../../scripts/gates/preclaim-worker-config-receipt-candidate.mjs');
 const {verifyPreclaimLedgerReceiptCandidate:verify}=await import('../../scripts/gates/preclaim-ledger-receipt-candidate.mjs');
 const {x,args,state}=await unclaimedBackgroundFixture(t),p=await coordinateUnclaimedBackgroundCandidate(args),c=readUnclaimedBackgroundControlReceiptCandidates(p);
 const queue=derivePreclaimQueueConfigReceiptCandidate({coordinator:p}),worker=derivePreclaimWorkerConfigReceiptCandidate({coordinator:p});
 const calls=[x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],b=JSON.parse(c.beforeBytes),a=JSON.parse(c.afterBytes),binding=b.binding;
 const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n'),hash=b=>createHash('sha256').update(b).digest('hex');
 // Independently supplied invented rows in this fixture; do not derive
 // empty arrays from the scalar counts in any actual readback.
 const inventory={totals:[],policies:structuredClone(x.f.rows.months),developmentCap:1000000,evidence:[],slots:[]};
 const values=[['before',b.observation],['after',a.observation],['final',a.finalObservation]].map(([phase,observation])=>({
  schemaVersion:1,role:'preclaim_ledger_snapshot',binding,phase,readbackCompletedAtMs:observation.completedAtMs,inventory:structuredClone(inventory)}));
 const q={schemaVersion:1,state:'candidate_retained',binding,observedAt:c.observedAt,capturedAt:c.capturedAt,markerRowsDigest:binding.markerRowsDigest,
  beforeReceiptDigest:c.beforeDigest,afterReceiptDigest:c.afterDigest,firstRawDigest:p.observation.firstRawDigest,secondRawDigest:p.observation.secondRawDigest,
  ingestionWitnessDigest:'e'.repeat(64),ledgerDigest:'f'.repeat(64),queueConfigDigest:queue.queueConfigReceiptDigest,workerConfigDigest:worker.workerConfigReceiptDigest};
 function input(v=values,qq=q,{link=true}={}){
  const snapshots=v.map(value=>{const bytes=pretty(value);return {sha256:hash(bytes),bytes};});
  const expected=pretty({schemaVersion:1,role:'ledger',binding,beforeReceiptDigest:c.beforeDigest,afterReceiptDigest:c.afterDigest,
   snapshots:v.map((snapshot,i)=>({sha256:snapshots[i].sha256,snapshot}))});
  qq=structuredClone(qq);if(link)qq.ledgerDigest=hash(expected);
  const quiescenceBytes=pretty(qq);
  return [{coordinator:p,snapshots,quiescenceBytes,quiescenceSha256:hash(quiescenceBytes)},expected];
 }
 const [params,expected]=input(),r=verify(params);
 assert.equal(r.disposition,'ledger_receipt_candidate_only');assert.equal(r.suppliedLedgerCandidateLinkMatches,true);assert.equal(r.suppliedSnapshotCount,3);
 assert.deepEqual(r.ledgerReceiptBytes,expected);assert.equal(r.ledgerReceiptDigest,hash(expected));assert.equal(r.quiescenceSha256,params.quiescenceSha256);
 assert.deepEqual(r.unresolvedEvidence,['actualLedgerOrigin','actualIngestionFinality']);
 for(const key of ['effectAuthority','quiescenceVerified','headroomQualified','ownerReviewVerified'])assert.equal(r[key],false);
 for(const key of ['actualRoleAssociation','actualLedger','actualNoPaidReplay','actualIngestionFinality','physicalBacklog','continuousHold'])assert.equal(r[key],'not_evaluated');
 r.ledgerReceiptBytes[0]^=1;assert.deepEqual(verify(params).ledgerReceiptBytes,expected);
 for(const mutate of [
  v=>v.pop(),v=>[v[0],v[1]]=[v[1],v[0]],v=>v[1]=v[0],v=>v[0].phase='final',v=>v[1].readbackCompletedAtMs++,
  v=>v[0].binding.targetDigest='c'.repeat(64),v=>v[0].role='other',v=>v[0].schemaVersion=2,
  v=>delete v[0].inventory.totals,v=>delete v[1].inventory.evidence,v=>delete v[2].inventory.slots,
  v=>v[0].inventory.totals.push({kind:'phase',group_key:'development',reserved_microusd:1}),
  v=>v[1].inventory.evidence.push({id:'fictional',scan_id:'fictional',state:'succeeded',started_at:1,provider_task_id:null}),
  v=>v[2].inventory.slots.push({business_id:'fictional',schedule_slot:'fictional'}),
  v=>v[0].inventory.policies.pop(),v=>v[1].inventory.policies[0].cap_microusd--,v=>v[1].inventory.policies.push(v[1].inventory.policies[0]),
  v=>v[2].inventory.developmentCap--,v=>v[0].inventory.extra=true,
 ]){const bad=structuredClone(values);mutate(bad);assert.throws(()=>verify(input(bad)[0]),{code:'preclaim_ledger_receipt_candidate_unverified'});}
 assert.throws(()=>verify(input(values,q,{link:false})[0]));assert.throws(()=>verify({...params,coordinator:{...p}}));
 assert.throws(()=>verify({...params,role:'ledger'}));
 const sparse=[...params.snapshots];delete sparse[1];assert.throws(()=>verify({...params,snapshots:sparse}));
 const extraArray=[...params.snapshots];extraArray.extra=true;assert.throws(()=>verify({...params,snapshots:extraArray}));
 for(const invalid of [{...params.snapshots[0],sha256:'a'.repeat(64)},{...params.snapshots[0],extra:true},{sha256:'a'.repeat(64)},
  {bytes:Buffer.alloc(8*1024**2+1),sha256:'a'.repeat(64)}]){
  assert.throws(()=>verify({...params,snapshots:[invalid,...params.snapshots.slice(1)]}));
 }
 const duplicate=Buffer.from(params.snapshots[0].bytes.toString().replace('"schemaVersion": 1','"schemaVersion": 1, "schemaVersion": 1'));
 assert.throws(()=>verify({...params,snapshots:[{bytes:duplicate,sha256:hash(duplicate)},...params.snapshots.slice(1)]}));
 assert.deepEqual([x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],calls);
 const held=await coordinatorFixture(t),hp=await coordinateHeldBackgroundCandidate(held.args);
 assert.throws(()=>verify({...params,coordinator:hp}));
});
test('existing recovery SELECT projections independently supply fictional preclaim ledger rows from actual SQLite schema, not counts',async t=>{
 const {DatabaseSync}=await import('node:sqlite'),{readFileSync,readdirSync}=await import('node:fs');
 const {coordinateUnclaimedBackgroundCandidate,readUnclaimedBackgroundControlReceiptCandidates}=await import('../../scripts/gates/held-background-coordinator.mjs');
 const {derivePreclaimQueueConfigReceiptCandidate}=await import('../../scripts/gates/preclaim-queue-config-receipt-candidate.mjs');
 const {derivePreclaimWorkerConfigReceiptCandidate}=await import('../../scripts/gates/preclaim-worker-config-receipt-candidate.mjs');
 const {verifyPreclaimLedgerReceiptCandidate:verify}=await import('../../scripts/gates/preclaim-ledger-receipt-candidate.mjs');
 const {x,args,state}=await unclaimedBackgroundFixture(t),p=await coordinateUnclaimedBackgroundCandidate(args),c=readUnclaimedBackgroundControlReceiptCandidates(p),
  queue=derivePreclaimQueueConfigReceiptCandidate({coordinator:p}),worker=derivePreclaimWorkerConfigReceiptCandidate({coordinator:p});
 const calls=[x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],b=JSON.parse(c.beforeBytes),a=JSON.parse(c.afterBytes),binding=b.binding;
 const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n'),hash=bytes=>createHash('sha256').update(bytes).digest('hex');
 // Test-only exact source literal extraction. Never invoke prepareRecovery,
 // a native transport, or any operational method. Refuse unsupported SQL
 // source drift before executing the fixed SELECTs on a fictional memory DB.
 const source=readFileSync(new URL('../../scripts/ops/control.mjs',import.meta.url),'utf8'),tick=String.fromCharCode(96);
 function sql(name,quote,suffix,expected){
  const start='const '+name+' = await this.query('+quote,end=quote+suffix;
  assert.equal(source.split(start).length,2);const from=source.indexOf(start)+start.length,to=source.indexOf(end,from);
  assert.ok(to>from);const value=source.slice(from,to);
  assert.equal(value.replace(/\s+/g,' ').trim(),expected);
  return value;
 }
 const selects={
  totals:sql('totals',tick,');',"SELECT kind,group_key,SUM(amount) AS reserved_microusd FROM ( SELECT 'month' AS kind,budget_month AS group_key,SUM(reserved_microusd) AS amount FROM scans GROUP BY budget_month UNION ALL SELECT 'phase',spend_phase,SUM(reserved_microusd) FROM scans GROUP BY spend_phase UNION ALL SELECT kind,group_key,amount_microusd FROM recovery_reservations) GROUP BY kind,group_key ORDER BY kind,group_key LIMIT 1001"),
  policies:sql('policies',"'",');','SELECT month,cap_microusd,policy_revision FROM monthly_budgets ORDER BY month LIMIT 1001'),
  phase:sql('phase','"',');',"SELECT cumulative_cap_microusd FROM spending_phases WHERE id='development'"),
  evidence:sql('observed',tick,', [now - 7 * 86400]);',"SELECT id,scan_id,state,started_at,provider_task_id FROM jobs WHERE paid_attempts=1 AND (started_at>=? OR state IN ('request_started','unknown')) UNION ALL SELECT job_id AS id,scan_id,prior_state AS state,started_at,provider_task_id FROM recovery_evidence ORDER BY id LIMIT 5001"),
  slots:sql('slots',tick,');',"SELECT business_id,schedule_slot FROM scans UNION SELECT business_id,schedule_slot FROM recovery_slots ORDER BY business_id,schedule_slot LIMIT 10001")
 };
 function database(extra){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());db.exec('PRAGMA foreign_keys=ON');
  const dir=new URL('../../migrations/',import.meta.url);
  for(const name of readdirSync(dir).filter(n=>n.endsWith('.sql')).sort())db.exec(readFileSync(new URL(name,dir),'utf8'));
  for(const row of x.f.rows.months)db.prepare('INSERT INTO monthly_budgets(month,cap_microusd,policy_revision) VALUES(?,?,?)').run(row.month,row.cap_microusd,row.policy_revision);
  db.prepare("UPDATE spending_phases SET cumulative_cap_microusd=? WHERE id='development'").run(x.f.rows.controls[0].development_cap);
  if(extra)db.exec(extra);
  db.exec('PRAGMA query_only=ON');
  assert.equal(db.prepare('PRAGMA query_only').get().query_only,1);
  return db;
 }
 function inventory(db,reference){
  const changes=db.prepare('SELECT total_changes() AS n').get().n,
   state={...db.prepare('SELECT * FROM recovery_control WHERE id=1').get()},phase=db.prepare(selects.phase).all();
  assert.equal(phase.length,1);
  const value={totals:db.prepare(selects.totals).all(),policies:db.prepare(selects.policies).all(),developmentCap:phase[0].cumulative_cap_microusd,
   evidence:db.prepare(selects.evidence).all(Math.floor(reference/1000)-7*86400),slots:db.prepare(selects.slots).all()};
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n,changes);
  assert.deepEqual({...db.prepare('SELECT * FROM recovery_control WHERE id=1').get()},state);
  return JSON.parse(JSON.stringify(value));
 }
 function supplied(db){
  const values=[['before',b.observation],['after',a.observation],['final',a.finalObservation]].map(([phase,observation])=>({
   schemaVersion:1,role:'preclaim_ledger_snapshot',binding,phase,readbackCompletedAtMs:observation.completedAtMs,
   inventory:inventory(db,observation.completedAtMs)}));
  const snapshots=values.map(value=>{const bytes=pretty(value);return {sha256:hash(bytes),bytes};});
  const expected=pretty({schemaVersion:1,role:'ledger',binding,beforeReceiptDigest:c.beforeDigest,afterReceiptDigest:c.afterDigest,
   snapshots:values.map((snapshot,i)=>({sha256:snapshots[i].sha256,snapshot}))});
  const q={schemaVersion:1,state:'candidate_retained',binding,observedAt:c.observedAt,capturedAt:c.capturedAt,markerRowsDigest:binding.markerRowsDigest,
   beforeReceiptDigest:c.beforeDigest,afterReceiptDigest:c.afterDigest,firstRawDigest:p.observation.firstRawDigest,secondRawDigest:p.observation.secondRawDigest,
   ingestionWitnessDigest:'e'.repeat(64),ledgerDigest:hash(expected),queueConfigDigest:queue.queueConfigReceiptDigest,workerConfigDigest:worker.workerConfigReceiptDigest};
  const quiescenceBytes=pretty(q);
  return {values,params:{coordinator:p,snapshots,quiescenceBytes,quiescenceSha256:hash(quiescenceBytes)},expected};
 }
 const good=supplied(database());
 assert.ok(good.values.every(v=>v.inventory.totals.length===0&&v.inventory.evidence.length===0&&v.inventory.slots.length===0));
 assert.ok(good.values.every(v=>v.inventory.policies.length===x.f.rows.months.length));
 const r=verify(good.params);assert.deepEqual(r.ledgerReceiptBytes,good.expected);
 assert.equal(r.actualLedger,'not_evaluated');assert.equal(r.actualNoPaidReplay,'not_evaluated');assert.equal(r.effectAuthority,false);
 for(const [kind,statement] of [
  ['totals',"INSERT INTO recovery_reservations VALUES('fictional-recovery','phase','development',0,1)"],
  ['evidence',"INSERT INTO recovery_evidence(recovery_id,job_id,scan_id,prior_state,started_at,provider_task_id) VALUES('fictional-recovery','fictional-job','fictional-scan','unknown',1,NULL)"],
  ['slots',"INSERT INTO recovery_slots VALUES('fictional-business','fictional-slot','fictional-recovery')"]
 ]){
  const bad=supplied(database(statement));
  assert.ok(bad.values.every(v=>v.inventory[kind].length===1),kind+' was not independently read');
  assert.throws(()=>verify(bad.params),{code:'preclaim_ledger_receipt_candidate_unverified'});
 }
 assert.deepEqual([x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],calls);
});
test('unclaimed background rejects wrong native hold/credential, arbitrary adapter flags, early/late wait and clock drift, no query',async t=>{
 const {coordinateUnclaimedBackgroundCandidate}=await import('../../scripts/gates/held-background-coordinator.mjs');
 for(const change of [
  x=>({nativeEnv:x.x.f.args.env}),x=>({nativeEnv:{...x.args.nativeEnv,CLOUDFLARE_API_TOKEN:'fictional'}}),
  x=>({token:'fictional'}),x=>({workerName:'other'}),x=>({versionId:'other'}),x=>({telemetryFetch:undefined}),
  x=>({wait:async(ms)=>{x.state.wall+=ms-1;x.state.mono+=ms-1;}}),
  x=>({wait:async(ms)=>{x.state.wall+=ms+60001;x.state.mono+=ms+60001;}}),
  x=>({wait:async(ms)=>{x.state.wall+=ms+1001;x.state.mono+=ms;}}),
  x=>({wait:async()=>{x.state.wall--;x.state.mono--;}}),
  x=>({wait:async(ms)=>{x.state.wall+=ms;x.state.mono+=ms;x.args.nativeEnv.TALLYMAN_STAGING_GATE_HOLD='held-v1';}}),
 ]){const x=await unclaimedBackgroundFixture(t);await assert.rejects(coordinateUnclaimedBackgroundCandidate({...x.args,...change(x)}),{code:'unclaimed_background_coordinator_unverified'});assert.equal(x.state.queries.length,0);}
});
test('unclaimed background stops on malformed, duplicate, foreign-version or incomplete native capture without query replay',async t=>{
 const {coordinateUnclaimedBackgroundCandidate}=await import('../../scripts/gates/held-background-coordinator.mjs');
 for(const response of [
  x=>new Response(null,{status:403}),
  x=>new Response(JSON.stringify(x.page()).replace('{"success":true','{"success":false,"success":true')),
  x=>{const e=structuredClone(x.event);e.$workers.scriptVersion.id='foreign';return Response.json(x.page([e]));},
  x=>Response.json(x.page([x.event,x.event])),
  x=>Response.json(x.page([],1)),
 ]){const x=await unclaimedBackgroundFixture(t);let n=0;await assert.rejects(coordinateUnclaimedBackgroundCandidate({...x.args,telemetryFetch:async()=>{n++;return response(x);}}));assert.equal(n,1);}
});
test('unclaimed background rejects final closed/native drift and second partial capture, no candidate or extra queries',async t=>{
 const {coordinateUnclaimedBackgroundCandidate}=await import('../../scripts/gates/held-background-coordinator.mjs');
 for(const change of [
  x=>{x.x.f.rows.counts[0].jobs=1;},
  x=>{x.x.routes['/environments/staging'].id++;},
  x=>{x.x.routes['/actions/runs/9901/attempts/1/jobs?per_page=100'].jobs[0].steps[0].started_at='2026-12-30T00:00:04Z';},
 ]){const x=await unclaimedBackgroundFixture(t),get=x.args.telemetryFetch;await assert.rejects(coordinateUnclaimedBackgroundCandidate({...x.args,telemetryFetch:async(...a)=>{const r=await get(...a);if(x.state.queries.length===2)change(x);return r;}}));assert.equal(x.state.queries.length,2);}
 const x=await unclaimedBackgroundFixture(t),get=x.args.telemetryFetch;await assert.rejects(coordinateUnclaimedBackgroundCandidate({...x.args,telemetryFetch:async(...a)=>{const r=await get(...a);if(x.state.queries.length===2)return Response.json(x.page([],1));return r;}}));assert.equal(x.state.queries.length,2);
});
test('proposed positive ingestion receipt matches one independently supplied fictional native invocation and status receipt without actual acquisition or finality',async t=>{
 const {coordinateUnclaimedBackgroundCandidate,readUnclaimedBackgroundControlReceiptCandidates,coordinateHeldBackgroundCandidate}=await import('../../scripts/gates/held-background-coordinator.mjs');
 const {derivePreclaimQueueConfigReceiptCandidate}=await import('../../scripts/gates/preclaim-queue-config-receipt-candidate.mjs');
 const {derivePreclaimWorkerConfigReceiptCandidate}=await import('../../scripts/gates/preclaim-worker-config-receipt-candidate.mjs');
 const {verifyPreclaimIngestionWitnessCandidate:verify}=await import('../../scripts/gates/preclaim-ingestion-witness-candidate.mjs');
 const {x,args,state}=await unclaimedBackgroundFixture(t),p=await coordinateUnclaimedBackgroundCandidate(args),c=readUnclaimedBackgroundControlReceiptCandidates(p),
  queue=derivePreclaimQueueConfigReceiptCandidate({coordinator:p}),worker=derivePreclaimWorkerConfigReceiptCandidate({coordinator:p});
 const calls=[x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],binding=JSON.parse(c.beforeBytes).binding;
 const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n'),hash=b=>createHash('sha256').update(b).digest('hex'),M=60000;
 const HEADER='x-tallyman-observation-id',URL='https://staging.tallyman.niobium.co.nz/api/v1/status',correlationId='1234567890abcdef'.repeat(2);
 const start=p.observation.quietTailFrom+100,end=start+500,query=p.observation.to+2*M;
 const status={service:'paused',scansEnabled:false,applicationVersion:binding.source.commit,schemaVersion:'3',checkedAt:new Date(end).toISOString(),
  unknownJobs:0,unfinishedScans:0,staleBusinesses:0,lastDispatcherAt:null};
 // Two separate supplied fictional records. Neither was acquired by any
 // actual transport, and no native event is generated from a real request.
 const request={schemaVersion:1,role:'preclaim_ingestion_request',binding,method:'GET',url:URL,correlationId,requestStartedAtMs:start,
  requestCompletedAtMs:end,responseStatus:200,statusBody:JSON.stringify(status)};
 const window={workerName:binding.target.workerName,allVersions:true,handler:'fetch',eventType:'cf-worker-event',fromMs:p.observation.quietTailFrom,
  toMs:p.observation.to,headerName:HEADER,correlationId};
 const event={timestamp:start+200,sampleInterval:1,$metadata:{id:'fictional-native-event',requestId:'fictional-native-request',type:'cf-worker-event',
  rayId:'fictional-not-a-correlation-key'},$workers:{scriptName:binding.target.workerName,scriptVersion:{id:binding.source.versionId},eventType:'fetch',
  outcome:'ok',requestId:'fictional-native-request',event:{request:{method:'GET',url:URL,headers:{[HEADER]:correlationId,'unrelated':'fictional-private-header'}},
   response:{status:200}}}};
 const native={schemaVersion:1,role:'preclaim_ingestion_native_capture',binding,window,queryStartedAtMs:query,capturedAtMs:query+100,
  page:{success:true,result:{run:{status:'COMPLETED',timeframe:{from:window.fromMs,to:window.toMs}},events:{count:1,events:[event],has_more:false}}}};
 const q={schemaVersion:1,state:'candidate_retained',binding,observedAt:c.observedAt,capturedAt:c.capturedAt,markerRowsDigest:binding.markerRowsDigest,
  beforeReceiptDigest:c.beforeDigest,afterReceiptDigest:c.afterDigest,firstRawDigest:p.observation.firstRawDigest,secondRawDigest:p.observation.secondRawDigest,
  ingestionWitnessDigest:'e'.repeat(64),ledgerDigest:'f'.repeat(64),queueConfigDigest:queue.queueConfigReceiptDigest,workerConfigDigest:worker.workerConfigReceiptDigest};
 const wrap=value=>{const bytes=Buffer.isBuffer(value)?value:pretty(value);return {bytes,sha256:hash(bytes)};};
 function input(r=request,n=native,qq=q,{link=true}={}){
  const requestReceipt=wrap(r),nativeCapture=wrap(n),expected=pretty({schemaVersion:1,role:'ingestion_witness',binding,beforeReceiptDigest:c.beforeDigest,
   afterReceiptDigest:c.afterDigest,requestReceiptSha256:requestReceipt.sha256,nativeCaptureSha256:nativeCapture.sha256,
   correlationSha256:hash(correlationId),nativeRequestIdSha256:hash(event.$metadata.requestId),nativeEventIdSha256:hash(event.$metadata.id)});
  qq=structuredClone(qq);if(link)qq.ingestionWitnessDigest=hash(expected);
  const quiescenceBytes=pretty(qq);
  return [{coordinator:p,requestReceipt,nativeCapture,quiescenceBytes,quiescenceSha256:hash(quiescenceBytes)},expected];
 }
 const [params,expected]=input(),r=verify(params);
 assert.equal(r.disposition,'ingestion_witness_candidate_only');assert.equal(r.suppliedIngestionCandidateLinkMatches,true);
 assert.equal(r.suppliedPositiveInvocationCount,1);assert.deepEqual(r.ingestionWitnessReceiptBytes,expected);
 assert.equal(r.ingestionWitnessReceiptDigest,hash(expected));assert.equal(r.quiescenceSha256,params.quiescenceSha256);
 for(const key of ['effectAuthority','quiescenceVerified','headroomQualified','ownerReviewVerified'])assert.equal(r[key],false);
 for(const key of ['actualRoleAssociation','actualRequestOrigin','actualNativeCaptureOrigin','actualHeaderShape','actualIngestionFinality',
  'actualLedger','physicalBacklog','continuousHold','currentness'])assert.equal(r[key],'not_evaluated');
 for(const text of [correlationId,'fictional-native-event','fictional-native-request','fictional-private-header',URL])assert.ok(!r.ingestionWitnessReceiptBytes.toString().includes(text));
 r.ingestionWitnessReceiptBytes[0]^=1;assert.deepEqual(verify(params).ingestionWitnessReceiptBytes,expected);
 const refused=(r,n)=>assert.throws(()=>verify(input(r,n)[0]),{code:'preclaim_ingestion_witness_candidate_unverified'});
 for(const mutate of [
  v=>v.role='ledger',v=>v.schemaVersion=2,v=>v.binding.targetDigest='c'.repeat(64),v=>v.method='POST',v=>v.url=URL+'?q=fictional',
  v=>v.correlationId='0'.repeat(32),v=>v.correlationId=correlationId.toUpperCase(),v=>v.correlationId='a'.repeat(32),
  v=>v.responseStatus=201,v=>v.requestStartedAtMs=window.fromMs-1,v=>v.requestCompletedAtMs=window.toMs+1,
  v=>v.requestCompletedAtMs=v.requestStartedAtMs,v=>v.requestCompletedAtMs=v.requestStartedAtMs+10001,v=>v.extra='forbidden',
  v=>v.statusBody=JSON.stringify({...status,scansEnabled:true}),v=>v.statusBody=JSON.stringify({...status,service:'healthy'}),
  v=>v.statusBody=JSON.stringify({...status,schemaVersion:'1'}),v=>v.statusBody=JSON.stringify({...status,applicationVersion:'foreign'}),
  v=>v.statusBody=JSON.stringify({...status,unknownJobs:1}),v=>v.statusBody=JSON.stringify({...status,staleBusinesses:1}),
  v=>v.statusBody=JSON.stringify({...status,unfinishedScans:1}),v=>v.statusBody=JSON.stringify({...status,extra:0}),
  v=>v.statusBody=JSON.stringify({...status,checkedAt:new Date(end+300001).toISOString()}),v=>v.statusBody=JSON.stringify({...status,lastDispatcherAt:'malformed'}),
  v=>v.statusBody=v.statusBody.replace('"unknownJobs":0','"unknownJobs":0,"unknownJobs":0'),v=>v.statusBody+=' ',
 ]){const bad=structuredClone(request);mutate(bad);refused(bad,native);}
 for(const mutate of [
  v=>v.role='ledger',v=>v.schemaVersion=2,v=>v.binding.targetDigest='c'.repeat(64),v=>v.extra=true,v=>v.window.allVersions=false,
  v=>v.window.correlationId='b'.repeat(32),v=>v.window.workerName='other',v=>v.window.fromMs++,v=>v.window.toMs++,v=>v.window.handler='queue',
  v=>v.window.eventType='cf-worker-log',v=>v.window.headerName='cf-ray',v=>v.queryStartedAtMs=window.toMs+2*M-1,
  v=>v.capturedAtMs=v.queryStartedAtMs+3*M+1,v=>v.capturedAtMs=c.capturedAt+1,v=>v.page.success=false,
  v=>v.page.result.run.status='IN_PROGRESS',v=>v.page.result.run.timeframe.to++,v=>v.page.result.events.count=0,
  v=>v.page.result.events.events=[],v=>v.page.result.events.events.push(structuredClone(event)),
  v=>v.page.result.events.count=2,v=>v.page.result.events.has_more=true,v=>v.page.result.events.cursor='fictional',
  v=>v.page.result.statistics={abr_level:2},v=>v.page.result.events.truncated=true,v=>v.page.result.events.series=[{data:[{sampleInterval:2}]}],
  v=>v.page.result.events.series=[{data:[{sampleInterval:1,errors:1}]}],v=>v.page.result.events.series=[{data:[{sampleInterval:1,count:2}]}],
 ]){const bad=structuredClone(native);mutate(bad);refused(request,bad);}
 for(const mutate of [
  v=>v.timestamp=start-1,v=>v.timestamp=end+1,v=>v.sampleInterval=2,v=>v.truncated=true,v=>v.error=null,v=>v.$metadata.error=null,
  v=>v.$metadata.id='',v=>v.$metadata.requestId='',v=>v.$metadata.id=v.$metadata.requestId,v=>v.$metadata.type='cf-worker-log',
  v=>v.$metadata.level='error',v=>v.$workers.requestId='different',v=>v.$workers.scriptName='other',v=>v.$workers.scriptVersion.id='other',
  v=>v.$workers.eventType='queue',v=>v.$workers.outcome='exception',v=>v.$workers.event.response.status=201,
  v=>delete v.$workers.event.response.status,v=>v.$workers.event.request.url=URL+'?x=fictional',v=>v.$workers.event.request.method='POST',
  v=>delete v.$workers.event.request.headers,v=>v.$workers.event.request.headers={[HEADER]:[correlationId]},
  v=>v.$workers.event.request.headers={[HEADER]:correlationId+','+correlationId},v=>v.$workers.event.request.headers={[HEADER]:'REDACTED'},
  v=>v.$workers.event.request.headers={[HEADER.toUpperCase()]:correlationId},v=>v.$workers.event.request.headers[HEADER.toUpperCase()]=correlationId,
  v=>v.$workers.event.request.headers={'cf-ray':correlationId},v=>v.$workers.event.request.headers={[HEADER]:'a'.repeat(32)},
 ]){const bad=structuredClone(native);mutate(bad.page.result.events.events[0]);refused(request,bad);}
 // Rehash every supplied wrapper and outer link after mutations. A
 // contradictory nested native envelope must refuse on its own facts,
 // not just because the previous digest happened to change.
 for(const layer of ['event','request','response']){
  for(const [field,value] of [['error',null],['errors',[{}]],['errors',1],['truncated',true],['sampleInterval',2]]){
   const bad=structuredClone(native),details=bad.page.result.events.events[0].$workers.event;
   (layer==='event'?details:details[layer])[field]=value;refused(request,bad);
  }
 }
 for(const [field,value] of [['error',null],['errors',[{}]],['errors',1],['truncated',true],['sampleInterval',2]]){
  const bad=structuredClone(native);bad.page.result.events.series=[{data:[{sampleInterval:1,count:1,errors:0,
   aggregates:{_count:1,_interval:1,[field]:value}}]}];refused(request,bad);
 }
 const clean=structuredClone(native),details=clean.page.result.events.events[0].$workers.event;
 for(const v of [details,details.request,details.response])Object.assign(v,{errors:[],truncated:false,sampleInterval:1});
 // An unrelated header is not native response metadata.
 details.request.headers.error='fictional ordinary header';
 clean.page.result.events.series=[{data:[{sampleInterval:1,count:1,errors:0,aggregates:{_count:1,_interval:1,
  errors:[],truncated:false,sampleInterval:1}}]}];
 assert.equal(verify(input(request,clean)[0]).suppliedPositiveInvocationCount,1);
 const bothBad=structuredClone(native);bothBad.page.result.events.events[0].$workers.event.response.status=201;
 refused({...request,responseStatus:201},bothBad);
 const duplicate=Buffer.from(params.nativeCapture.bytes.toString().replace('"'+HEADER+'": "'+correlationId+'"','"'+HEADER+'": "'+correlationId+'", "'+HEADER+'": "'+correlationId+'"'));
 refused(request,duplicate);
 const duplicateRequest=Buffer.from(params.requestReceipt.bytes.toString().replace('"responseStatus": 200','"responseStatus": 200, "responseStatus": 200'));
 refused(duplicateRequest,native);
 assert.throws(()=>verify(input(request,native,q,{link:false})[0]));
 const substituted={...q,ledgerDigest:hash(expected)};assert.throws(()=>verify(input(request,native,substituted)[0]));
 for(const bad of [{...params.requestReceipt,sha256:'a'.repeat(64)},{...params.requestReceipt,extra:true},params.nativeCapture,
  {bytes:Buffer.alloc(65537),sha256:'a'.repeat(64)}])assert.throws(()=>verify({...params,requestReceipt:bad}));
 assert.throws(()=>verify({...params,nativeCapture:{bytes:Buffer.alloc(8*1024**2+1),sha256:'a'.repeat(64)}}));
 assert.throws(()=>verify({...params,coordinator:{...p}}));assert.throws(()=>verify({...params,role:'ingestion'}));
 assert.deepEqual([x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],calls);
 const held=await coordinatorFixture(t),hp=await coordinateHeldBackgroundCandidate(held.args);assert.throws(()=>verify({...params,coordinator:hp}));
});
test('three D1 inventory quota candidate receipt digests link exact independent fictional inventory and original source; nine roles remain unknown',async t=>{
 const {coordinateUnclaimedBackgroundCandidate,readUnclaimedBackgroundControlReceiptCandidates,coordinateHeldBackgroundCandidate}=await import('../../scripts/gates/held-background-coordinator.mjs');
 const {verifyPreclaimD1QuotaReceiptCandidates:verify}=await import('../../scripts/gates/preclaim-d1-quota-receipt-candidates.mjs');
 const {QUOTAS}=await import('../../scripts/gates/contract.mjs'),{writeFile,readFile}=await import('node:fs/promises');
 const {x,args,state,start}=await unclaimedBackgroundFixture(t,true),p=await coordinateUnclaimedBackgroundCandidate(args),c=readUnclaimedBackgroundControlReceiptCandidates(p);
 const calls=[x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],binding=JSON.parse(c.beforeBytes).binding;
 const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n'),hash=b=>createHash('sha256').update(b).digest('hex');
 const referenceMs=c.capturedAt+1000,midnight=Math.floor(referenceMs/86400000)*86400000,observedAt=c.capturedAt-100;
 const rows=[{uuid:target.databaseId,name:'tallyman-staging',file_size:100},{uuid:'33333333-3333-3333-3333-333333333333',name:'tallyman-production',file_size:200},
  {uuid:'55555555-5555-5555-5555-555555555555',name:'fictional-unrelated-private-name',file_size:300}];
 const observation={schemaVersion:1,source:'cloudflare_inventory_candidate',accountId:target.accountId,targetDigest:binding.targetDigest,sourceCommit:binding.source.commit,
  d1:{observedAt,envelope:{success:true,errors:[],messages:[],result:rows,result_info:{count:3,page:1,total_count:3,total_pages:1,per_page:50}}},access:null};
 const forecast={schemaVersion:1,source:'owner_reviewed_measured_forecast',targetDigest:binding.targetDigest,sourceCommit:binding.source.commit,
  observedAt:start,forecastProofSha256:'a'.repeat(64),quotas:Object.entries(QUOTAS).map(([id,q])=>({id,scope:q.scope,plannedAdditional:id.endsWith('queue_operations')?7350:1}))};
 const roles=['account_d1_databases','account_d1_bytes','database_bytes'],uses={account_d1_databases:3,account_d1_bytes:600,database_bytes:100};
 // Supplied fictional headroom declarations are not derived as measured
 // evidence from the three partial candidates. All nine other candidate
 // proof digests are opaque unknowns and must stay so.
 const headroom={schemaVersion:1,state:'candidate_retained',binding,capturedAt:c.capturedAt,forecastReceiptDigest:'',plannedJobs:245,
  quotas:forecast.quotas.map(q=>({...q,source:QUOTAS[q.id].daily?'native_metered_utc':q.id==='account_access_seats'?'zero_trust_overview_aggregate':'native_d1_inventory',
   quality:'measured',coverage:'complete',used:uses[q.id]??1,windowStart:QUOTAS[q.id].daily?midnight:observedAt,windowEnd:observedAt,observedAt,proofSha256:'b'.repeat(64)}))};
 function input(o=observation,f=forecast,h=headroom,{link=true,substitute=null}={}){
  const observationBytes=Buffer.isBuffer(o)?o:pretty(o),observationSha256=hash(observationBytes);
  const forecastBytes=pretty(f),forecastSha256=hash(forecastBytes),forecastReceiptDigest=hash(pretty({schemaVersion:1,role:'forecast',binding,forecastSha256,forecast:f}));
  h=structuredClone(h);h.forecastReceiptDigest=forecastReceiptDigest;
  const receipts=roles.map(quotaId=>{
   const q=h.quotas.find(v=>v.id===quotaId);
   const bytes=pretty({schemaVersion:1,role:'preclaim_d1_inventory_quota',binding,quotaId,scope:q.scope,
    source:'point_in_time_inventory_candidate',observationSha256,forecastSha256,forecastReceiptDigest,
    observedAt:q.observedAt,windowStart:q.windowStart,windowEnd:q.windowEnd,used:q.used,plannedAdditional:q.plannedAdditional});
   const sha256=hash(bytes);if(link)q.proofSha256=sha256;return {quotaId,sha256,bytes};
  });
  if(substitute)substitute(h,receipts);
  const headroomBytes=pretty(h);
  return [{coordinator:p,custody:args.custody,sourceRoot:x.f.sourceRoot,observationBytes,observationSha256,forecastBytes,forecastSha256,
   headroomBytes,headroomSha256:hash(headroomBytes),referenceMs},receipts];
 }
 const [params,expected]=input(),r=await verify(params);
 assert.equal(r.disposition,'d1_quota_receipt_candidates_only');assert.equal(r.candidateQuotaLinkCount,3);
 assert.deepEqual(r.candidateQuotaRoles,roles);assert.deepEqual(r.unqualifiedQuotaRoles,Object.keys(QUOTAS).filter(k=>!roles.includes(k)));
 assert.equal(r.unqualifiedQuotaRoles.length,9);assert.deepEqual(r.receipts,expected);
 assert.equal(new Set(r.receipts.map(x=>x.sha256)).size,3);
 assert.equal(r.knownQuotaCount,0);assert.equal(r.activationReady,false);
 for(const key of ['effectAuthority','quiescenceVerified','headroomQualified','ownerReviewVerified'])assert.equal(r[key],false);
 for(const key of ['actualRoleAssociation','actualNativeOrigin','actualCoverage','actualMeasurement','currentness'])assert.equal(r[key],'not_evaluated');
 for(const row of r.receipts){assert.equal(hash(row.bytes),row.sha256);assert.ok(!row.bytes.toString().includes('fictional-unrelated-private-name'));}
 r.receipts[0].bytes[0]^=1;assert.deepEqual((await verify(params)).receipts,expected);
 // Snapshot inputs before the existing asynchronous no-fetch source check.
 const mutable=input()[0],pending=verify(mutable);
 mutable.observationBytes[0]^=1;mutable.forecastBytes[0]^=1;mutable.headroomBytes[0]^=1;
 assert.deepEqual((await pending).receipts,expected);
 const refused=v=>assert.rejects(()=>verify(v),{code:'preclaim_d1_quota_receipt_candidates_unverified'});
 for(const mutate of [
  v=>v.source='other',v=>v.accountId='foreign',v=>v.targetDigest='c'.repeat(64),v=>v.sourceCommit='c'.repeat(40),
  v=>v.access={observedAt,envelope:{}},v=>v.d1=null,v=>v.extra=true,v=>v.d1.observedAt=0,v=>v.d1.observedAt=referenceMs-3600001,
  v=>v.d1.envelope.result_info.total_pages=2,v=>v.d1.envelope.result_info.total_count=4,v=>v.d1.envelope.result_info.next_cursor='other',
  v=>v.d1.envelope.errors=[{}],v=>v.d1.envelope.truncated=true,v=>v.d1.envelope.result[0].name='other',
  // input() recomputes the enclosing raw and each role digest; refusal
  // must follow the contradictory row, not a stale hash.
  v=>v.d1.envelope.result[0].error=null,v=>v.d1.envelope.result[2].error='fictional-error',
  v=>v.d1.envelope.result[1].success=false,v=>v.d1.envelope.result[2].success=null,
  v=>v.d1.envelope.result[1].uuid=v.d1.envelope.result[0].uuid,v=>v.d1.envelope.result[1].name='other',
  v=>v.d1.envelope.result[0].file_size=-1,v=>delete v.d1.envelope.result[2].file_size,v=>v.d1.envelope.result[2].file_size++,
  v=>v.d1.envelope.result[0].file_size=QUOTAS.database_bytes.limit,
 ]){const o=structuredClone(observation);mutate(o);await refused(input(o)[0]);}
 for(const mutate of [
  (v,q)=>q.scope='application',(v,q)=>q.source='native_metered_utc',(v,q)=>q.used++, (v,q)=>q.plannedAdditional++,
  (v,q)=>q.observedAt--,(v,q)=>q.windowStart--,(v,q)=>q.windowEnd--,(v,q)=>q.quality='estimated',(v,q)=>q.coverage='partial',
 ]){const h=structuredClone(headroom);mutate(h,h.quotas.find(q=>q.id==='account_d1_bytes'));await refused(input(observation,forecast,h)[0]);}
 const supported=structuredClone(observation);supported.d1.envelope.result[1].created_at='2026-12-30T00:00:00Z';supported.d1.envelope.result[0].success=true;
 assert.equal((await verify(input(supported)[0])).candidateQuotaLinkCount,3);
 const f=structuredClone(forecast);f.quotas.find(q=>q.id==='database_bytes').plannedAdditional=QUOTAS.database_bytes.limit-100;
 await refused(input(observation,f)[0]);
 await refused(input(observation,forecast,headroom,{link:false})[0]);
 for(const substitute of [
  (h,r)=>h.quotas.find(q=>q.id==='account_d1_databases').proofSha256=r[1].sha256,
  (h,r)=>h.quotas.find(q=>q.id==='account_access_seats').proofSha256=r[0].sha256,
  (h,r)=>h.quotas.find(q=>q.id==='account_requests').proofSha256=r[2].sha256,
 ])await refused(input(observation,forecast,headroom,{substitute})[0]);
 const reuse=structuredClone(forecast);reuse.forecastProofSha256=params.observationSha256;await refused(input(observation,reuse)[0]);
 const duplicate=Buffer.from(params.observationBytes.toString().replace('"schemaVersion": 1','"schemaVersion": 1, "schemaVersion": 1'));
 await refused(input(duplicate)[0]);await refused({...params,observationSha256:'a'.repeat(64)});
 await refused({...params,coordinator:{...p}});await refused({...params,custody:{...args.custody}});
 await refused({...params,role:'database_bytes'});await refused({...params,sourceRoot:x.f.sourceRoot+'/not-present'});
 const held=await coordinatorFixture(t),hp=await coordinateHeldBackgroundCandidate(held.args);await refused({...params,coordinator:hp});
 const foreign=await unclaimedBackgroundFixture(t,false);await refused({...params,custody:foreign.args.custody});
 const original=join(x.f.sourceRoot,'infra/environments/production.json'),raw=await readFile(original);
 try{await writeFile(original,Buffer.concat([raw,Buffer.from(' ')]));await refused(params);}finally{await writeFile(original,raw);}
 assert.deepEqual([x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],calls);
});

test('supplied daily D1 report independently repins and rederives four partial values without qualifying quota or origin',async t=>{
 const {coordinateUnclaimedBackgroundCandidate,readUnclaimedBackgroundControlReceiptCandidates,coordinateHeldBackgroundCandidate}=await import('../../scripts/gates/held-background-coordinator.mjs');
 const {verifyPreclaimD1DailyReportCandidate:verify}=await import('../../scripts/gates/preclaim-d1-daily-report-candidate.mjs');
 const {readFile,writeFile}=await import('node:fs/promises');
 const {x,args,state,start}=await unclaimedBackgroundFixture(t,true),p=await coordinateUnclaimedBackgroundCandidate(args),c=readUnclaimedBackgroundControlReceiptCandidates(p);
 const calls=[x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],binding=JSON.parse(c.beforeBytes).binding;
 const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n'),hash=b=>createHash('sha256').update(b).digest('hex');
 const referenceMs=c.capturedAt+1000,requestedAt=Math.floor((c.capturedAt-4000)/1000),observedAt=requestedAt+2;
 const day=Math.floor(requestedAt/86400)*86400,since=new Date(day*1000).toISOString(),until=new Date(requestedAt*1000).toISOString();
 const path='/accounts/'+target.accountId+'/d1/insights/databases';
 const row=(database_id,database_name,rows_read,rows_written,queries=1)=>({database_id,database_name,queries,rows_read,rows_written});
 const foreignId='abcdef12-3456-4567-89ab-abcdef123456',peerId='33333333-3333-3333-3333-333333333333';
 const response={success:true,errors:[],messages:[],result:[row(target.databaseId,'tallyman-staging',100,7),
  row(foreignId,'fictional-private-deleted-db',20,9),row(peerId,'tallyman-production',3,1)],
  result_info:{count:3,order_by:'rows_read',query_window:{from:since,to:until}}};
 const request={schemaVersion:1,role:'preclaim_d1_daily_report_request',binding,method:'GET',path,
  query:{since,until,order_by:'rows_read',limit:100},requestedAt,observedAt,responseStatus:200,reportSha256:''};
 const wrap=v=>{const bytes=Buffer.isBuffer(v)?v:pretty(v);return {bytes,sha256:hash(bytes)};};
 const params=(r=request,n=response,{link=true}={})=>{
  const reportResponse=wrap(n),requestReceipt=wrap(Buffer.isBuffer(r)?r:{...r,reportSha256:link?reportResponse.sha256:r.reportSha256});
  return {coordinator:p,custody:args.custody,sourceRoot:x.f.sourceRoot,referenceMs,requestReceipt,reportResponse};
 };
 const input=params(),values={d1RowsRead:100,d1RowsWritten:7,accountD1RowsRead:123,accountD1RowsWritten:17};
 const expected=pretty({schemaVersion:1,role:'preclaim_d1_daily_partial_report',binding,beforeReceiptDigest:c.beforeDigest,afterReceiptDigest:c.afterDigest,
  requestReceiptSha256:input.requestReceipt.sha256,reportResponseSha256:input.reportResponse.sha256,requestedAt,windowStart:day,windowEnd:requestedAt,observedAt,values});
 const result=await verify(input);
 assert.equal(result.disposition,'d1_daily_partial_report_candidate_only');assert.deepEqual(result.dailyReportReceiptBytes,expected);
 assert.equal(result.dailyReportReceiptDigest,hash(expected));assert.deepEqual(result.values,values);assert.equal(result.knownQuotaCount,0);
 for(const k of ['ownerReviewVerified','headroomQualified','quiescenceVerified','activationReady','effectAuthority'])assert.equal(result[k],false);
 for(const k of ['actualRoleAssociation','actualRequestOrigin','actualNativeOrigin','actualCoverage','actualMeasurement','currentness'])assert.equal(result[k],'not_evaluated');
 for(const s of [foreignId,'fictional-private-deleted-db',peerId,'tallyman-production',path,'proofSha256'])assert.ok(!result.dailyReportReceiptBytes.toString().includes(s));
 assert.equal(Object.hasOwn(result,'proofSha256'),false);assert.equal(Object.hasOwn(result,'quotas'),false);
 result.dailyReportReceiptBytes[0]^=1;result.values.d1RowsRead=999;assert.deepEqual((await verify(input)).dailyReportReceiptBytes,expected);
 const mutable=params(),pending=verify(mutable);mutable.requestReceipt.bytes[0]^=1;mutable.reportResponse.bytes[0]^=1;
 mutable.requestReceipt.sha256='a'.repeat(64);mutable.reportResponse.sha256='b'.repeat(64);assert.deepEqual((await pending).dailyReportReceiptBytes,expected);
 // Exact documented UTC spellings, no normalized query or rollover aliases.
 for(const fraction of ['Z','.0Z','.00Z']){
  const n=structuredClone(response);n.result_info.query_window.from=since.replace('.000Z',fraction);n.result_info.query_window.to=until.replace('.000Z',fraction);
  assert.deepEqual((await verify(params(request,n))).values,values);
 }
 const missing=structuredClone(response);missing.result.shift();missing.result_info.count=2;missing.result[0].database_name=null;
 assert.deepEqual((await verify(params(request,missing))).values,{d1RowsRead:null,d1RowsWritten:null,accountD1RowsRead:23,accountD1RowsWritten:10});
 const zero=structuredClone(response);zero.result=zero.result.map(r=>({...r,rows_read:0,rows_written:0,queries:0}));
 assert.deepEqual((await verify(params(request,zero))).values,{d1RowsRead:0,d1RowsWritten:0,accountD1RowsRead:0,accountD1RowsWritten:0});
 const big=structuredClone(response);big.result[0].rows_read=Number.MAX_SAFE_INTEGER;big.result[0].rows_written=Number.MAX_SAFE_INTEGER;
 assert.deepEqual((await verify(params(request,big))).values,{d1RowsRead:Number.MAX_SAFE_INTEGER,d1RowsWritten:Number.MAX_SAFE_INTEGER,
  accountD1RowsRead:null,accountD1RowsWritten:null});
 const independent=structuredClone(big);independent.result[0].rows_written=7;
 assert.deepEqual((await verify(params(request,independent))).values,{d1RowsRead:Number.MAX_SAFE_INTEGER,d1RowsWritten:7,accountD1RowsRead:null,accountD1RowsWritten:17});
 const refused=v=>assert.rejects(()=>verify(v),{code:'preclaim_d1_daily_report_candidate_unverified'});
 // All semantic controls include recomputation of both independent hashes
 // and the request/report cross-link; they cannot fail only on stale pins.
 for(const mutate of [
  r=>r.schemaVersion=2,r=>r.role='forecast',r=>r.binding.targetDigest='a'.repeat(64),r=>r.binding.target.accountId='9'.repeat(32),
  r=>r.binding.source.commit='a'.repeat(40),r=>r.binding.source.versionId='foreign',r=>r.method='POST',r=>r.path+='/extra',
  r=>r.path=r.path.replace(target.accountId,'9'.repeat(32)),r=>r.query.database_name='tallyman-staging',r=>r.query.exact=true,
  r=>r.query.limit=1000,r=>r.query.order_by='rows_written',r=>r.query.since=r.query.since.replace('.000Z','Z'),r=>r.query.until=r.query.until.replace('.000Z','Z'),
  r=>r.query.until=new Date((requestedAt+1)*1000).toISOString(),r=>r.responseStatus=201,r=>r.requestedAt=0,r=>r.requestedAt++,
  r=>r.observedAt=requestedAt-1,r=>r.observedAt=Math.floor(referenceMs/1000)+1,r=>r.observedAt=day+86400,
  r=>r.requestedAt=Number.MAX_SAFE_INTEGER,r=>r.observedAt=Number.MAX_SAFE_INTEGER,r=>r.requestedAt=day,r=>r.extra=true,
 ]){const r=structuredClone(request);mutate(r);await refused(params(r));}
 const stale=structuredClone(request);stale.requestedAt=requestedAt-3601;stale.observedAt=stale.requestedAt+1;
 stale.query.until=new Date(stale.requestedAt*1000).toISOString();
 const staleReport=structuredClone(response);staleReport.result_info.query_window.to=stale.query.until;
 await refused(params(stale,staleReport));
 const previous=structuredClone(request);previous.requestedAt=day-1;previous.observedAt=day-1;
 previous.query.since=new Date((day-86400)*1000).toISOString();previous.query.until=new Date(previous.requestedAt*1000).toISOString();
 const previousReport=structuredClone(response);previousReport.result_info.query_window={from:previous.query.since,to:previous.query.until};
 await refused(params(previous,previousReport));
 for(const mutate of [
  n=>n.success=false,n=>n.errors=[{}],n=>n.messages=[{}],n=>n.error=null,n=>n.truncated=false,n=>n.result_info.cursor='other',
  n=>n.result_info.has_more=true,n=>n.result_info.error=null,n=>n.result_info.order_by='rows_written',n=>n.result_info.count=2,
  n=>n.result_info.query_window.extra=true,n=>n.result_info.query_window.from='2026-02-30T00:00:00Z',
  n=>n.result_info.query_window.to=until.replace('Z','+00:00'),n=>n.result_info.query_window.to=new Date((requestedAt+1)*1000).toISOString(),
  n=>n.result=[],n=>n.result=Array.from({length:100},(_,i)=>row(String(i).padStart(8,'0')+'-3333-3333-3333-333333333333',null,0,0)),
  n=>delete n.result[0].queries,n=>n.result[0].success=false,n=>n.result[1].error=null,n=>n.result[2].errors=[],
  n=>n.result[1].sampleInterval=2,n=>n.result[1].rows_read=-1,n=>n.result[1].rows_written=Number.MAX_SAFE_INTEGER+1,
  n=>n.result[1].queries=1.5,n=>n.result[0].database_name='foreign',n=>n.result[2].database_name='foreign',
  n=>n.result[1].database_id='bad',n=>n.result[2].database_id=foreignId.toUpperCase(),n=>n.result.reverse(),n=>n.result[1].database_name='',
 ]){const n=structuredClone(response);mutate(n);await refused(params(request,n));}
 const allUnknown=structuredClone(big);allUnknown.result.shift();allUnknown.result[0].rows_read=Number.MAX_SAFE_INTEGER;
 allUnknown.result[0].rows_written=Number.MAX_SAFE_INTEGER;allUnknown.result_info.count=2;await refused(params(request,allUnknown));
 const alias=structuredClone(response);alias.result[1].database_id=foreignId.toUpperCase();assert.deepEqual((await verify(params(request,alias))).values,values);
 // Canonical byte representation is distinct from original HTTP wire; no
 // duplicate/shadowed keys, alternate number spellings or malformed UTF-8.
 for(const raw of [Buffer.from(input.reportResponse.bytes.toString().replace('"success": true','"success": false, "success": true')),
  Buffer.from(input.reportResponse.bytes.toString().replace('"rows_written": 7','"rows_written": 7.0')),
  Buffer.from(input.reportResponse.bytes.toString().replace('"queries": 1','"queries": 1, "queries": 1')),
  Buffer.concat([input.reportResponse.bytes,Buffer.from(' ')]),Buffer.from([0xff]),Buffer.alloc(1048577)])await refused(params(request,raw));
 const rawRequest=Buffer.from(input.requestReceipt.bytes.toString().replace('"responseStatus": 200','"responseStatus": 200, "responseStatus": 200'));
 await refused(params(rawRequest));await refused(params(Buffer.alloc(65537)));
 await refused(params({...request,reportSha256:'a'.repeat(64)},response,{link:false}));
 for(const bad of [{...input,requestReceipt:input.reportResponse},{...input,requestReceipt:{...input.requestReceipt,sha256:'a'.repeat(64)}},
  {...input,reportResponse:{...input.reportResponse,sha256:'b'.repeat(64)}},{...input,requestReceipt:{...input.requestReceipt,extra:true}},
  {...input,referenceMs:c.capturedAt-1},{...input,referenceMs:start+3600001},{...input,referenceMs:Number.MAX_SAFE_INTEGER},
  {...input,coordinator:{...p}},{...input,custody:{...args.custody}},{...input,sourceRoot:x.f.sourceRoot+'/absent'},{...input,proofSha256:'a'.repeat(64)}])await refused(bad);
 const held=await coordinatorFixture(t),hp=await coordinateHeldBackgroundCandidate(held.args);await refused({...input,coordinator:hp});
 const other=await unclaimedBackgroundFixture(t,false);await refused({...input,custody:other.args.custody});
 const original=join(x.f.sourceRoot,'infra/environments/production.json'),raw=await readFile(original);
 try{await writeFile(original,Buffer.concat([raw,Buffer.from(' ')]));await refused(input);}finally{await writeFile(original,raw);}
 assert.deepEqual([x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],calls);
});

test('supplied Zero Trust overview aggregate links one exact fictional point-time Access role only, no actual seat or plan proof',async t=>{
 const {coordinateUnclaimedBackgroundCandidate,readUnclaimedBackgroundControlReceiptCandidates,coordinateHeldBackgroundCandidate}=await import('../../scripts/gates/held-background-coordinator.mjs');
 const {verifyPreclaimAccessAggregateReceiptCandidate:verify}=await import('../../scripts/gates/preclaim-access-aggregate-receipt-candidate.mjs');
 const {QUOTAS}=await import('../../scripts/gates/contract.mjs'),role='account_access_seats';
 const {x,args,state,start}=await unclaimedBackgroundFixture(t),p=await coordinateUnclaimedBackgroundCandidate(args),c=readUnclaimedBackgroundControlReceiptCandidates(p);
 const calls=[x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],binding=JSON.parse(c.beforeBytes).binding;
 const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n'),hash=b=>createHash('sha256').update(b).digest('hex');
 const referenceMs=c.capturedAt+1000,midnight=Math.floor(referenceMs/86400000)*86400000,observedAt=c.capturedAt-100;
 const overview={schemaVersion:1,role:'preclaim_access_overview_aggregate',binding,source:'cloudflare_one_overview_global_status',
  accountId:target.accountId,observedAt,totalSeats:50,usedSeats:12,unusedSeats:38};
 const forecast={schemaVersion:1,source:'owner_reviewed_measured_forecast',targetDigest:binding.targetDigest,sourceCommit:binding.source.commit,
  observedAt:start,forecastProofSha256:'a'.repeat(64),quotas:Object.entries(QUOTAS).map(([id,q])=>({id,scope:q.scope,plannedAdditional:id.endsWith('queue_operations')?7350:1}))};
 // All other eleven measured/complete labels are supplied hypothetical
 // declaration coordinates, never inferred or filled by this Access reader.
 const headroom={schemaVersion:1,state:'candidate_retained',binding,capturedAt:c.capturedAt,forecastReceiptDigest:'',plannedJobs:245,
  quotas:forecast.quotas.map(q=>({...q,source:QUOTAS[q.id].daily?'native_metered_utc':q.id===role?'zero_trust_overview_aggregate':'native_d1_inventory',
   quality:'measured',coverage:'complete',used:q.id===role?overview.usedSeats:1,windowStart:QUOTAS[q.id].daily?midnight:observedAt,
   windowEnd:observedAt,observedAt,proofSha256:'b'.repeat(64)}))};
 function input(o=overview,f=forecast,h=headroom,{link=true,substitute=null}={}){
  const overviewBytes=Buffer.isBuffer(o)?o:pretty(o),overviewSha256=hash(overviewBytes),forecastBytes=pretty(f),forecastSha256=hash(forecastBytes);
  const forecastReceiptDigest=hash(pretty({schemaVersion:1,role:'forecast',binding,forecastSha256,forecast:f}));
  h=structuredClone(h);h.forecastReceiptDigest=forecastReceiptDigest;const q=h.quotas.find(v=>v.id===role);
  const v=Buffer.isBuffer(o)?overview:o;
  const expected=pretty({schemaVersion:1,role:'preclaim_access_aggregate_quota',binding,quotaId:role,scope:'account',source:'overview_aggregate_candidate',
   overviewSha256,forecastSha256,forecastReceiptDigest,observedAt:v.observedAt,windowStart:v.observedAt,windowEnd:v.observedAt,
   totalSeats:v.totalSeats,usedSeats:v.usedSeats,unusedSeats:v.unusedSeats,plannedAdditional:q.plannedAdditional}),sha=hash(expected);
  if(link)q.proofSha256=sha;if(substitute)substitute(h,sha);
  const headroomBytes=pretty(h);
  return [{coordinator:p,custody:args.custody,overviewBytes,overviewSha256,forecastBytes,forecastSha256,headroomBytes,
   headroomSha256:hash(headroomBytes),referenceMs},expected];
 }
 const [params,expected]=input(),result=verify(params);
 assert.equal(result.disposition,'access_aggregate_receipt_candidate_only');assert.equal(result.candidateQuotaRole,role);assert.equal(result.candidateQuotaLinkCount,1);
 assert.deepEqual(result.unqualifiedQuotaRoles,Object.keys(QUOTAS).filter(k=>k!==role));assert.equal(result.unqualifiedQuotaRoles.length,11);
 assert.deepEqual(result.accessAggregateReceiptBytes,expected);assert.equal(result.accessAggregateReceiptDigest,hash(expected));assert.equal(result.knownQuotaCount,0);
 for(const k of ['ownerReviewVerified','headroomQualified','quiescenceVerified','activationReady','effectAuthority'])assert.equal(result[k],false);
 for(const k of ['actualRoleAssociation','actualNativeOrigin','actualPlan','actualCoverage','actualMeasurement','currentness'])assert.equal(result[k],'not_evaluated');
 assert.equal(Object.hasOwn(result,'users'),false);assert.equal(Object.hasOwn(result,'quotas'),false);assert.ok(!result.accessAggregateReceiptBytes.toString().includes('proofSha256'));
 result.accessAggregateReceiptBytes[0]^=1;assert.deepEqual(verify(params).accessAggregateReceiptBytes,expected);
 const zero={...overview,usedSeats:0,unusedSeats:50},zeroH=structuredClone(headroom);zeroH.quotas.find(q=>q.id===role).used=0;
 assert.equal(JSON.parse(verify(input(zero,forecast,zeroH)[0]).accessAggregateReceiptBytes).usedSeats,0);
 const refused=v=>assert.throws(()=>verify(v),{code:'preclaim_access_aggregate_receipt_candidate_unverified'});
 // Rehash each changed input and the candidate role link. Negative
 // controls test semantic scope and arithmetic, not merely stale pins.
 for(const mutate of [
  v=>v.schemaVersion=2,v=>v.role='preclaim_d1_inventory_quota',v=>v.source='access_users',v=>v.accountId='9'.repeat(32),
  v=>v.binding.targetDigest='c'.repeat(64),v=>v.binding.source.commit='c'.repeat(40),v=>v.observedAt=0,v=>v.observedAt=referenceMs+1,
  v=>v.observedAt=referenceMs-3600001,v=>v.totalSeats=51,v=>v.totalSeats=0,v=>v.totalSeats='50',v=>v.usedSeats=-1,
  v=>v.unusedSeats=-1,v=>v.usedSeats=1.5,v=>v.unusedSeats=37,v=>v.usedSeats=Number.MAX_SAFE_INTEGER,v=>v.unusedSeats=Number.MAX_SAFE_INTEGER,
  v=>delete v.unusedSeats,v=>v.usedSeats=null,v=>v.plan='free',v=>v.users=[{id:'fictional-user',access_seat:true}],
  v=>v.userId='fictional-personal-id',v=>v.extra='unexpected',
 ]){const o=structuredClone(overview);mutate(o);refused(input(o)[0]);}
 for(const mutate of [
  (h,q)=>q.scope='application',(h,q)=>q.source='native_d1_inventory',(h,q)=>q.source='access_users',
  (h,q)=>q.quality='estimated',(h,q)=>q.coverage='partial',(h,q)=>q.used++,(h,q)=>q.plannedAdditional++,
  (h,q)=>q.observedAt--,(h,q)=>q.windowStart--,(h,q)=>q.windowEnd--,
  (h,q)=>h.binding.targetDigest='d'.repeat(64),(h,q)=>h.capturedAt=observedAt-1,
 ]){const h=structuredClone(headroom);mutate(h,h.quotas.find(q=>q.id===role));refused(input(overview,forecast,h)[0]);}
 const f=structuredClone(forecast),h=structuredClone(headroom);f.quotas.find(q=>q.id===role).plannedAdditional=38;
 h.quotas.find(q=>q.id===role).plannedAdditional=38;refused(input(overview,f,h)[0]);
 const full={...overview,usedSeats:50,unusedSeats:0},fullH=structuredClone(headroom);fullH.quotas.find(q=>q.id===role).used=50;
 refused(input(full,forecast,fullH)[0]);
 const zeroPlan=structuredClone(forecast),zeroPlanH=structuredClone(headroom);zeroPlan.quotas.find(q=>q.id===role).plannedAdditional=0;
 zeroPlanH.quotas.find(q=>q.id===role).plannedAdditional=0;refused(input(overview,zeroPlan,zeroPlanH)[0]);
 refused(input(overview,forecast,headroom,{link:false})[0]);
 for(const other of ['account_d1_bytes','account_requests','database_bytes'])refused(input(overview,forecast,headroom,{substitute:(v,sha)=>v.quotas.find(q=>q.id===other).proofSha256=sha})[0]);
 const reused={...forecast,forecastProofSha256:params.overviewSha256};refused(input(overview,reused)[0]);
 for(const raw of [Buffer.from(params.overviewBytes.toString().replace('"usedSeats": 12','"usedSeats": 0, "usedSeats": 12')),
  Buffer.from(params.overviewBytes.toString().replace('"usedSeats": 12','"usedSeats": 12.0')),
  Buffer.from(params.overviewBytes.toString().replace('"usedSeats": 12','"usedSeats": -0')),
  Buffer.concat([params.overviewBytes,Buffer.from(' ')]),Buffer.from([0xff]),Buffer.alloc(65537)])refused(input(raw)[0]);
 for(const v of [{...params,overviewSha256:'a'.repeat(64)},{...params,forecastSha256:'b'.repeat(64)},{...params,headroomSha256:'c'.repeat(64)},
  {...params,coordinator:{...p}},{...params,custody:{...args.custody}},{...params,sourceRoot:'fictional'},{...params,api:{}},
  {...params,referenceMs:c.capturedAt-1},{...params,referenceMs:start+3600001}])refused(v);
 const held=await coordinatorFixture(t),hp=await coordinateHeldBackgroundCandidate(held.args);refused({...params,coordinator:hp});
 const other=await unclaimedBackgroundFixture(t,true);refused({...params,custody:other.args.custody});
 assert.deepEqual([x.f.calls.length,x.nativeCalls.length,state.queries.length,state.waits.length],calls);
});

test('held preclaim refuses identical public run with changed native environment projection across factual readbacks',async t=>{
 const f=await fixture(t),request=f.args.api.request;let changed=false;f.args.api.request=async(...args)=>{if(!changed){changed=true;f.routes['/environments/staging'].id++;}return request(...args);};
 await assert.rejects(heldPreclaimReadiness(f.args));
});
