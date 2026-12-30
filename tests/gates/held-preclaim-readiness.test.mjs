import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {retainedFixture,target} from './fictional-retained-custody.mjs';
import {manifest} from '../release/helpers.mjs';
import {heldPreclaimReadiness,isVerifiedHeldPreclaimReadiness} from '../../scripts/gates/held-preclaim-readiness.mjs';
import {isVerifiedGateController} from '../../scripts/gates/controller-provenance.mjs';

async function fixture(t){
 const f=await retainedFixture(t),source=f.source;source.versionId='11111111-2222-3333-4444-555555555555';
 const raw=JSON.stringify({schemaVersion:1,environment:'staging',state:'passed',scansPaused:true,commit:source.commit,runId:source.runId,runAttempt:source.runAttempt,artifactDigest:source.artifactDigest,deployedVersion:source.versionId,smokeCoverage:'empty'});
 const recordDigest=createHash('sha256').update(raw).digest('hex');f.intent.recordDigest=recordDigest;f.refreshIntent();
 const custody=await f.verify({recordDigest}),state=manifest('staging'),peer=manifest('production');
 state.database.id=target.databaseId;state.queue.id=target.queueId;
 const root=await mkdtemp(join(tmpdir(),'held-readiness-fiction-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(join(root,'_github_workflow'));const eventPath=join(root,'_github_workflow','event.json'),flow='.github/workflows/staging-gate-epoch-claim.yml',repo={id:17,full_name:'niobium-nz/tallyman',default_branch:'main'};
 await writeFile(eventPath,JSON.stringify({ref:'main',repository:repo,workflow:flow,inputs:null}));
 const env={GITHUB_ACTIONS:'true',GITHUB_REPOSITORY:repo.full_name,GITHUB_REPOSITORY_ID:'17',GITHUB_REF:'refs/heads/main',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_RUN_ID:'103',GITHUB_RUN_ATTEMPT:'1',GITHUB_JOB:'epoch-claim',GITHUB_SHA:source.commit,GITHUB_WORKFLOW_SHA:source.commit,GITHUB_WORKFLOW_REF:repo.full_name+'/'+flow+'@refs/heads/main',GITHUB_SERVER_URL:'https://github.com',GITHUB_API_URL:'https://api.github.com',TARGET_ENVIRONMENT:'staging',TALLYMAN_STAGING_GATE_HOLD:'held-v1',GH_TOKEN:'fictional',RUNNER_TEMP:root,GITHUB_EVENT_PATH:eventPath,CLOUDFLARE_ACCOUNT_ID:target.accountId,CLOUDFLARE_API_TOKEN:'fictional',TALLYMAN_ACCESS_EMAILS:'fictional@example.invalid',ACCESS_SERVICE_TOKEN_ID:'fictional-client'};
 const routes={'':repo,'/environments/staging':{name:'staging',id:23,deployment_branch_policy:{custom_branch_policies:true,protected_branches:false},protection_rules:[{type:'branch_policy'}]},'/environments/staging/deployment-branch-policies?per_page=100':{total_count:1,branch_policies:[{type:'branch',name:'main'}]},'/actions/workflows/staging-gate-epoch-claim.yml':{id:34,path:flow,name:'Protected staging gate epoch claim',state:'active'},'/actions/runs/103/attempts/1':{id:103,path:flow,workflow_id:34,event:'workflow_dispatch',head_branch:'main',head_sha:source.commit,run_attempt:1,display_title:'Tallyman staging gate epoch claim',status:'in_progress',conclusion:null,repository:repo,head_repository:repo},'/actions/runs/103/attempts/1/jobs?per_page=100':{total_count:1,jobs:[{id:55,name:'epoch-claim',run_id:103,run_attempt:1,head_sha:source.commit,head_branch:'main',status:'in_progress',conclusion:null,steps:[{name:'Claim exact held staging gate epoch',status:'in_progress',conclusion:null}]}]},'/branches/main':{name:'main',protected:true,commit:{sha:source.commit}}};
 const ghFetch=async(u,o)=>{assert.equal(o.method,'GET');const key=u.slice('https://api.github.com/repos/niobium-nz/tallyman'.length);assert.ok(Object.hasOwn(routes,key));return Response.json(routes[key]);};
 const account='/accounts/'+target.accountId,w=account+'/workers/scripts/'+target.workerName,q=account+'/queues/'+target.queueId,db=account+'/d1/database/'+target.databaseId;
 const bindings=[{name:'DB',type:'d1',id:state.database.id},{name:'JOBS',type:'queue',queue_name:state.queue.name},...Object.entries({SCANS_ENABLED:'false',LOCAL_IDENTITY:'false',ENVIRONMENT:'staging',APPLICATION_VERSION:source.commit,PROVIDER_MODE:'fixture',ACCESS_ISSUER:state.access.issuer,ACCESS_AUDIENCE:state.access.audience}).map(([name,text])=>({name,text,type:'plain_text'}))];
 const consumer={type:'worker',consumer_id:'3'.repeat(32),script:target.workerName,settings:{batch_size:1,max_concurrency:2,max_retries:3,max_wait_time_ms:1000,retry_delay:60}};
 const queue={queue_id:target.queueId,queue_name:state.queue.name,settings:{delivery_delay:0,message_retention_period:86400,delivery_paused:true},producers:[{type:'worker',script:target.workerName}],consumers:[consumer]};
 const gets={[account+'/subscriptions']:[{state:'Provisioned',price:0,rate_plan:{id:'teams_free'}}],[account+'/access/apps/'+state.access.applicationId]:{domain:state.hostname,type:'self_hosted',aud:state.access.audience},[w+'/settings']:{bindings,logpush:false,observability:{enabled:true,head_sampling_rate:1,redact_query_string:true,issues:{enabled:false},logs:{enabled:true,head_sampling_rate:1,invocation_logs:true,persist:true,destinations:[]},traces:{enabled:false,destinations:[]}}},[w+'/subdomain']:{enabled:false,previews_enabled:false},[w+'/schedules']:{schedules:[]},[w+'/deployments']:{deployments:[{created_on:'2026-12-30',versions:[{percentage:100,version_id:source.versionId}]}]},[account+'/workers/services/'+target.workerName]:{id:target.workerName,default_environment:{script:{id:target.workerName,tag:target.workerTag,tags:[target.ownershipMarker]}}},[w+'/versions/'+source.versionId]:{id:source.versionId,resources:{bindings:structuredClone(bindings)}},[q]:queue,[db]:{uuid:target.databaseId,name:state.database.name}};
 gets[w+'/deployments?per_page=1']=structuredClone(gets[w+'/deployments']);gets[w+'/versions?per_page=1']={items:[{id:source.versionId}]};
 const lists={[account+'/workers/domains']:[{id:state.domain.id,hostname:state.hostname,service:state.workerName}],[account+'/access/apps/'+state.access.applicationId+'/policies']:[{id:state.access.policyId,decision:'allow',precedence:1,include:[{email:{email:'fictional@example.invalid'}}]},{id:state.access.servicePolicyId,name:state.workerName+'-machine',decision:'non_identity',precedence:2,include:[{service_token:{token_id:'fictional-token-id'}}]}],[account+'/access/service_tokens']:[{id:'fictional-token-id',client_id:env.ACCESS_SERVICE_TOKEN_ID,enabled:true,duration:'forever'}],[q+'/consumers']:[consumer]};
 const rows={controls:[{scans_paused:1,recovery_active:0,production_enabled:0,development_enabled:1,development_cap:1000000,enabled_businesses:0,schedules:0,summaries:0}],counts:[{scans:0,jobs:0,reservations:0,evidence:0,slots:0}],phases:[{id:'development',cumulative_cap_microusd:1000000,enabled:1},{id:'production',cumulative_cap_microusd:null,enabled:0}],months:[{month:'2026-12',cap_microusd:1000000,policy_revision:'fictional'}],release:[{id:'release-'+source.runId+'-'+source.runAttempt+'-staging',details_json:raw}],markers:[]};
 const calls=[],api={get:async p=>{assert.ok(Object.hasOwn(gets,p));return structuredClone(gets[p]);},list:async p=>{assert.ok(Object.hasOwn(lists,p));return structuredClone(lists[p]);},request:async(m,p,b)=>{assert.equal(m,'POST');assert.equal(p,db+'/query');assert.match(b.sql,/^SELECT /);assert.doesNotMatch(b.sql,/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE)\b/i);const key=b.sql.includes('FROM operational_control')?'controls':b.sql.includes('AS slots')?'counts':b.sql.includes('FROM spending_phases ORDER')?'phases':b.sql.includes('FROM monthly_budgets')?'months':b.sql.includes("event_type='release_record'")?'release':'markers';calls.push(key);return {success:true,result:[{success:true,results:structuredClone(rows[key]),meta:{rows_read:1,rows_written:0}}]};}};
 return {args:{custody,env,api,ghFetch,load:async()=>({state,peer})},rows,queue,gets,lists,routes,calls,w,q};
}
test('distinct held preclaim read-only brand requires real custody and native controller, repeated exact fixed readbacks',async t=>{
 const f=await fixture(t),r=await heldPreclaimReadiness(f.args);
 assert.equal(r.effectAuthority,false);assert.equal(r.gateAdmission,false);assert.ok(isVerifiedHeldPreclaimReadiness(r));assert.ok(isVerifiedGateController(r.controller));assert.equal(isVerifiedHeldPreclaimReadiness({...r}),false);assert.deepEqual(r.rows,[]);assert.equal(r.counts.scans,0);assert.equal(f.calls.length,12);
 assert.throws(()=>{r.counts.scans=1;});await assert.rejects(()=>heldPreclaimReadiness({...f.args,custody:{...f.args.custody}}));
});
test('held preclaim refuses malformed or changed facts and all four envelope layers',async t=>{
 const f=await fixture(t),original=f.args.api.request;
 for(const change of [e=>e.success=false,e=>e.errors=[{}],e=>e.result[0].error='failure',e=>e.result[0].meta.truncated=true,e=>e.result_info={total_count:2},e=>e.result[0].result_info={truncated:true},e=>e.result[0].meta.rows_written=-0,e=>e.meta={errors:[{}]}]){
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
