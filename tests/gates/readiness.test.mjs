import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyManifest } from '../../scripts/infra/reconcile.mjs';
import { expectedSchema } from '../../scripts/gates/restore-artifact.mjs';
import { readiness,initialPauseReadiness,custodyReadiness,archiveQualificationReadiness,diagnosticReadiness,pilotPlanReadiness,main } from '../../scripts/gates/readiness.mjs';
import { fileURLToPath } from 'node:url';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { runStatusDiagnostic,statusDiagnosticPreflight,statusDiagnosticFailure } from '../../scripts/gates/status-diagnostic-runner.mjs';
import { runInitialPause } from '../../scripts/gates/initial-pause-runner.mjs';
const ROOT=fileURLToPath(new URL('../..',import.meta.url));
const NOW=Date.parse('2026-12-30T06:00:00Z')/1000, START=NOW-21600;
const COMMIT='a'.repeat(40), ACCOUNT='a'.repeat(32), TOKEN='synthetic-cloud-token', GH='synthetic-github-token';
const VERSION='00000000-0000-4000-8000-000000000001', RID='123456', ATTEMPT='1';
const OWNER='private-owner@example.test', CLIENT='private-client-id', SECRET='private-client-secret';
const env={
  GITHUB_ACTIONS:'true',GITHUB_REPOSITORY:'niobium-nz/tallyman',GITHUB_REF:'refs/heads/main',
  GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_WORKFLOW_REF:'niobium-nz/tallyman/.github/workflows/staging-readiness.yml@refs/heads/main',
  GITHUB_JOB:'readiness',GITHUB_SHA:COMMIT,GITHUB_RUN_ID:'999',GITHUB_RUN_ATTEMPT:'1',GH_TOKEN:GH,
  CLOUDFLARE_ACCOUNT_ID:ACCOUNT,CLOUDFLARE_API_TOKEN:TOKEN,TALLYMAN_ACCESS_EMAILS:OWNER,
  ACCESS_SERVICE_TOKEN_ID:CLIENT,ACCESS_SERVICE_TOKEN_SECRET:SECRET,
};
const migrations=['0001_initial.sql','0002_accounting_guards.sql','0003_recovery_controls.sql'];
function manifest(environment) {
  const s=emptyManifest(environment), staging=environment==='staging';
  s.ownership.workerCreated=true;s.database.id=environment+'-db-id';s.queue.id=(staging?'b':'c').repeat(32);
  s.access.applicationId=environment+'-app-id';s.access.policyId=environment+'-owner-policy';
  s.access.servicePolicyId=environment+'-machine-policy';s.access.audience=environment+'-audience-id';
  s.access.issuer='https://synthetic.cloudflareaccess.com';s.domain.id=environment+'-domain-id';return s;
}
async function fixture(custodyMode=false) {
  const state=manifest('staging'),peer=manifest('production'), account='/accounts/'+ACCOUNT,worker=account+'/workers/scripts/'+state.workerName;
  if(custodyMode){state.database.id='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';peer.database.id='bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee';}
  const epochRows=[];
  const schema=(await expectedSchema(ROOT,{migrations:migrations.map(path=>({path}))})).map(({type,name,tbl_name})=>({type,name,tbl_name}));
  const bindings=[
    {name:'DB',type:'d1',id:state.database.id},{name:'JOBS',type:'queue',queue_name:state.queue.name},
    ...Object.entries({SCANS_ENABLED:'false',LOCAL_IDENTITY:'false',ENVIRONMENT:'staging',APPLICATION_VERSION:COMMIT,
      PROVIDER_MODE:'fixture',ACCESS_ISSUER:state.access.issuer,ACCESS_AUDIENCE:state.access.audience})
      .map(([name,text])=>({name,text,type:'plain_text'})),
  ];
  const consumer={type:'worker',consumer_id:'synthetic-consumer-id',script:state.workerName,
    settings:{batch_size:1,max_concurrency:2,max_retries:3,max_wait_time_ms:1000,retry_delay:60}};
  // The actual bootstrap omits delivery_paused; readiness reports unknown.
  const queue={queue_id:state.queue.id,queue_name:state.queue.name,settings:{delivery_delay:0,message_retention_period:86400},
    producers:[{type:'worker',script:state.workerName}],consumers:[consumer]};
  const controls={scans_paused:1,recovery_active:0,production_enabled:0,development_enabled:1,development_cap:1000000,
    enabled_businesses:0,schedules:0,unfinished:0,unfinished_scans:0,unknown_jobs:0,unreviewed_recovery_jobs:0};
  const record={schemaVersion:1,environment:'staging',state:'passed',scansPaused:true,commit:COMMIT,
    deployedVersion:VERSION,runId:RID,runAttempt:ATTEMPT,artifactDigest:'d'.repeat(64),smokeCoverage:'empty',
    previousVersion:'private-previous-version',bookmark:'private-bookmark'};
  const rows={schema,migrations:migrations.map(name=>({name})),controls:[controls],releaseId:'release-'+RID+'-'+ATTEMPT+'-staging'};
  const status={service:'paused',scansEnabled:false,applicationVersion:COMMIT,schemaVersion:'3',
    checkedAt:new Date(NOW*1000).toISOString(),unknownJobs:0,unfinishedScans:0,staleBusinesses:0,privateField:'private-body-ignored'};
  const gh={ main:{name:'main',commit:{sha:COMMIT}},environment:{name:'staging',deployment_branch_policy:{custom_branch_policies:true,protected_branches:false}},
    branches:{total_count:1,branch_policies:[{name:'main',type:'branch'}]},
    workflow:{id:17,name:'Release',path:'.github/workflows/release.yml',state:'active'},
    run:{id:Number(RID),run_attempt:Number(ATTEMPT),workflow_id:17,name:'Release',path:'.github/workflows/release.yml',
      status:'completed',conclusion:'success',head_branch:'main',head_sha:COMMIT,event:'push',
      repository:{id:71,full_name:'niobium-nz/tallyman'},head_repository:{id:71,full_name:'niobium-nz/tallyman'}},
    jobs:{total_count:3,jobs:['build','staging','production'].map((name,index)=>({id:index+10,name,run_id:Number(RID),run_attempt:Number(ATTEMPT),head_sha:COMMIT,status:'completed',conclusion:'success'}))},
    artifacts:{total_count:3,artifacts:['release','staging','production'].map((k,i)=>({id:i+10,name:`tallyman-${k}-${COMMIT}-1`,expired:false,workflow_run:{id:Number(RID),repository_id:71,head_repository_id:71,head_branch:'main',head_sha:COMMIT}}))}};
  const calls=[];let version=VERSION;
  const api={
    write(){assert.fail('readiness must never call write');},
    async get(path){
      calls.push(['GET',path]);
      if(path===account+'/subscriptions')return [{state:'Provisioned',price:0,rate_plan:{id:'teams_free'}}];
      if(custodyMode&&path===account+'/d1/database/'+state.database.id)return {uuid:state.database.id,name:state.database.name};
      if(custodyMode&&path===account+'/workers/services/'+state.workerName)return {id:state.workerName,default_environment:{script:{id:state.workerName,tag:'fictional_service-tag',tags:[state.ownership.marker]}}};
      if(path===worker+'/settings')return {bindings:structuredClone(bindings)};
      if(path===worker+'/schedules')return {schedules:[]};
      if(path===worker+'/subdomain')return {enabled:false,previews_enabled:false};
      if(path===worker+'/deployments')return {deployments:[{created_on:'2026-12-30',versions:[{percentage:100,version_id:version}]}]};
      if(path===account+'/access/apps/'+state.access.applicationId)return {domain:state.hostname,type:'self_hosted',aud:state.access.audience};
      if(path===account+'/queues/'+state.queue.id)return structuredClone(queue);
      assert.fail('unexpected metadata request');
    },
    async list(path){
      calls.push(['GET',path]);
      if(path===account+'/workers/domains')return [{id:state.domain.id,hostname:state.hostname,service:state.workerName}];
      if(path===account+'/access/apps/'+state.access.applicationId+'/policies')return [
        {id:state.access.policyId,decision:'allow',precedence:1,include:[{email:{email:OWNER}}]},
        {id:state.access.servicePolicyId,name:state.workerName+'-machine',decision:'non_identity',precedence:2,
          include:[{service_token:{token_id:'synthetic-token-resource-id'}}]},
      ];
      if(path===account+'/access/service_tokens')return [{id:'synthetic-token-resource-id',client_id:CLIENT,enabled:true,duration:'forever'}];
      if(path===account+'/queues/'+state.queue.id+'/consumers')return [structuredClone(consumer)];
      assert.fail('unexpected inventory request');
    },
    async request(method,path,body){
      calls.push([method,path,body?.sql]);
      if(method==='POST'){
        assert.equal(path,account+'/d1/database/'+state.database.id+'/query');
        assert.ok(body.sql.startsWith('SELECT '));assert.doesNotMatch(body.sql,/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|PRAGMA)\b/i);
        let result;
        if(body.sql.includes('FROM sqlite_master'))result=rows.schema;
        else if(body.sql.includes('FROM d1_migrations'))result=rows.migrations;
        else if(body.sql.includes('FROM operational_control'))result=rows.controls;
        else if(body.sql.includes("event_type='release_record'")) {
          assert.deepEqual(body.params,[version]);result=[{id:rows.releaseId,details_json:JSON.stringify(record)}];
        } else if(custodyMode&&body.sql.includes('WHERE id IN (?,?) OR event_type IN (?,?)'))result=epochRows;
        else assert.fail('not a fixed read query');
        return {success:true,result:[{success:true,results:structuredClone(result)}]};
      }
      assert.equal(method,'GET');assert.equal(body,undefined);
      if(path===account+'/d1/database')return {result:[{uuid:state.database.id,name:state.database.name,file_size:12288},
        {uuid:peer.database.id,name:peer.database.name,file_size:12288}],result_info:{total_count:2,count:2,page:1,total_pages:1}};
      if(path===account+'/d1/insights/databases')return {result:[],result_info:{count:0,order_by:'rows_read',
        query_window:{from:new Date(START*1000).toISOString(),to:new Date(NOW*1000).toISOString()}}};
      if(path===account+'/workers/observability/usage')return {result:{breakdown:[],events:0}};
      assert.fail('unexpected usage request');
    },
  };
  const ghFetch=async(url,options)=>{
    if(custodyMode&&url==='https://api.github.com/repos/niobium-nz/tallyman')return Response.json({id:71,full_name:'niobium-nz/tallyman',default_branch:'main'});
    assert.ok(url.startsWith('https://api.github.com/repos/niobium-nz/tallyman/'));
    assert.equal(options.redirect,'error');assert.equal(options.headers.Authorization,'Bearer '+GH);
    calls.push(['GITHUB',url]);
    if(url.endsWith('branches/main'))return Response.json(gh.main);
    if(url.endsWith('environments/staging'))return Response.json(gh.environment);
    if(url.includes('deployment-branch-policies'))return Response.json(gh.branches);
    if(url.endsWith('actions/workflows/staging-status-diagnostic.yml'))return Response.json(gh.diagnosticWorkflow);
    if(url.endsWith('actions/runs/999/attempts/1'))return Response.json(gh.diagnosticRun);
    if(url.endsWith('actions/runs/999/attempts/1/jobs?per_page=100'))return Response.json(gh.diagnosticJobs);
    if(url.endsWith('actions/workflows/release.yml'))return Response.json(gh.workflow);
    if(url.endsWith('actions/runs/'+RID))return Response.json(gh.run);
    if(url.includes('actions/runs/'+RID+'/attempts/'+ATTEMPT+'/jobs?'))return Response.json(gh.jobs);
    if(url.includes('actions/runs/'+RID+'/artifacts?'))return Response.json(gh.artifacts);
    assert.fail('unexpected GitHub request');
  };
  const statusFetch=async(url,options)=>{
    assert.equal(url,'https://staging.tallyman.niobium.co.nz/api/v1/status');
    assert.equal(options.redirect,'manual');assert.equal(options.headers['CF-Access-Client-Id'],CLIENT);
    calls.push(['STATUS',url]);return Response.json(status);
  };
  const analyticsFetch=async(url,opts)=>{
    assert.equal(url,'https://api.cloudflare.com/client/v4/graphql');assert.equal(opts.method,'POST');
    calls.push(['ANALYTICS',url]);return new Response('private permission result',{status:403});
  };
  const run=(overrides={})=>readiness({env,api,ghFetch,statusFetch,analyticsFetch,now:()=>NOW,
    load:async()=>({state,peer}),...overrides});
  const initialEnv={...env,GITHUB_WORKFLOW_REF:'niobium-nz/tallyman/.github/workflows/initial-pause.yml@refs/heads/main',GITHUB_JOB:'initial-pause'};
  const initial=(overrides={})=>initialPauseReadiness({env:initialEnv,api,ghFetch,statusFetch,now:()=>NOW,
    load:async()=>({state,peer}),...overrides});
  const custodyEnv={...env,GITHUB_WORKFLOW_REF:'niobium-nz/tallyman/.github/workflows/original-custody.yml@refs/heads/main',GITHUB_JOB:'original-custody',TALLYMAN_STAGING_GATE_HOLD:'unclaimed-v1'};
  const custody=(overrides={})=>custodyReadiness({env:custodyEnv,api,ghFetch,statusFetch,now:()=>NOW,load:async()=>({state,peer}),...overrides});
  return {custody,custodyEnv,epochRows,run,initial,initialEnv,api,ghFetch,statusFetch,state,peer,bindings,queue,controls,record,rows,status,gh,calls,setVersion:v=>{version=v;}};
}

test('readiness verifies actual paused release, migration/index inventory and authenticated status; no activation/evidence claim',async()=>{
  const f=await fixture(), r=await f.run();
  assert.deepEqual(r,{ok:true,operation:'staging_readiness',activationReady:false,source:'current_main_verified',
    deployment:'paused_original_release',releaseArtifacts:'metadata_available_not_downloaded',
    isolation:'verified_staging_bindings_and_policies',queue:'owned_configuration_verified',queueDelivery:'unknown',
    database:'paused_idle_inventory_match',migrationCount:3,indexCount:f.rows.schema.filter(row=>row.type==='index').length,
    unknownJobs:0,unreviewedRecoveryJobs:0,authenticatedStatus:'paused_current_release',healthAlertCount:0,
    usage:{measuredMetrics:2,estimatedMetrics:0,partialMetrics:0,unknownMetrics:11,
      queueOperations:'permission_denied',accountQueueOperations:'permission_denied',quotaHeadroom:'not_qualified'},
    durableEvidence:'not_created',deployedAcceptance:'not_evaluated'});
  assert.equal(f.calls.filter(call=>call[0]==='ANALYTICS').length,1);
  assert.equal(f.calls.filter(call=>call[0]==='STATUS').length,1);
  assert.ok(f.calls.filter(call=>call[0]==='POST').every(call=>call[2].startsWith('SELECT')));
  const printed=JSON.stringify(r);
  for(const secret of [ACCOUNT,TOKEN,GH,VERSION,CLIENT,SECRET,OWNER,COMMIT,'private-bookmark','private-body',f.state.queue.id])
    assert.equal(printed.includes(secret),false);
});
test('rejects untrusted context, stale main, permissive environment and provider variables before cloud access',async()=>{
  for(const modify of [
    f=>({env:{...env,GITHUB_EVENT_NAME:'pull_request'}}),
    f=>({env:{...env,GITHUB_WORKFLOW_REF:'other@refs/heads/main'}}),
    f=>({env:{...env,GITHUB_JOB:'production'}}),
    f=>{f.gh.main.commit.sha='b'.repeat(40);return{};},
    f=>{f.gh.environment.deployment_branch_policy.custom_branch_policies=false;return{};},
    f=>({env:{...env,DATAFORSEO_APIKEY_BASE64:'private-provider'}}),
  ]) {
    const f=await fixture(), overrides=modify(f);
    await assert.rejects(f.run(overrides),/source|configuration/);
    assert.ok(f.calls.every(c=>c[0]==='GITHUB'));
  }
  await assert.rejects(main(['readiness','--environment','production'],env),/source/);
});
test('fails closed on missing/stale release, bad manifest binding, Cron, provider or DB state; no probe beyond stage',async()=>{
  for(const [mutate,stage] of [
    [f=>{f.bindings.find(b=>b.name==='DB').id=f.peer.database.id;},'deployment'],
    [f=>{f.bindings.push({name:'DATAFORSEO_SANDBOX_APIKEY_BASE64',type:'secret_text'});},'deployment'],
    [f=>{f.bindings.find(b=>b.name==='APPLICATION_VERSION').text='b'.repeat(40);},'deployment'],
    [f=>{f.queue.queue_id=f.peer.queue.id;},'queue_inventory'],
    [f=>{f.queue.settings.delivery_paused=null;},'queue_inventory'],
    [f=>{f.rows.schema.pop();},'database_inventory'],
    [f=>{f.rows.migrations.pop();},'database_inventory'],
    [f=>{f.controls.scans_paused=0;},'database_controls'],
    [f=>{f.controls.production_enabled=1;},'database_controls'],
    [f=>{f.controls.unfinished=1;},'database_controls'],
    [f=>{f.record.state='deployed';},'release_record'],
    [f=>{f.setVersion('another-version');},'release_record'],
    [f=>{f.gh.run.conclusion='failure';},'release_artifacts'],
    [f=>{f.gh.artifacts.artifacts[1].expired=true;},'release_artifacts'],
    [f=>{f.status.applicationVersion='b'.repeat(40);},'authenticated_status'],
    [f=>{f.status.scansEnabled=true;},'authenticated_status'],
  ]) {
    const f=await fixture();mutate(f);
    await assert.rejects(f.run(),error=>error.message===stage);
    assert.equal(f.calls.filter(call=>call[0]==='ANALYTICS').length,0);
  }
});
test('explicit Queue pause status is reported without inferring quiescence; final version and main change fail closed',async()=>{
  for(const [value,label] of [[true,'paused'],[false,'unpaused']]) {
    const f=await fixture();f.queue.settings.delivery_paused=value;
    assert.equal((await f.run()).queueDelivery,label);
  }
  const f=await fixture();const get=f.api.get;let n=0;
  f.api.get=async path=>{if(path.endsWith('/deployments') && ++n===2)f.setVersion('new-private-version');return get(path);};
  await assert.rejects(f.run(),/final_readback/);
  const journal=await fixture(), original=journal.api.request; let reads=0;
  journal.api.request=async (method,path,body)=>{
    if(method==='POST' && body.sql.includes("event_type='release_record'") && ++reads===2)
      journal.record.artifactDigest='e'.repeat(64);
    return original(method,path,body);
  };
  await assert.rejects(journal.run(),/final_readback/);
  const moved=await fixture();
  const analyticsFetch=async()=>{moved.gh.main.commit.sha='b'.repeat(40);return new Response(null,{status:403});};
  await assert.rejects(moved.run({analyticsFetch}),/final_readback/);
});

test('workflow is fixed, main-only, serialized and does not expose secrets or evidence artifacts',async()=>{
  const {readFile}=await import('node:fs/promises');
  const yaml=await readFile(new URL('../../.github/workflows/staging-readiness.yml',import.meta.url),'utf8');
  assert.match(yaml,/workflow_dispatch:/);
  assert.match(yaml,/group: tallyman-cloudflare/);
  assert.match(yaml,/cancel-in-progress: false/);
  assert.match(yaml,/environment: staging/);
  assert.match(yaml,/github.ref == 'refs\/heads\/main'/);
  assert.doesNotMatch(yaml,/pull_request:|push:|schedule:|inputs:|environment: production|DATAFORSEO|upload-artifact|download-artifact|npm ci/);
  assert.ok(yaml.indexOf('node scripts/release/protection.mjs')<yaml.indexOf('secrets.CLOUDFLARE_API_TOKEN'));
  assert.match(yaml,/run: node scripts\/gates\/readiness.mjs readiness/);
});

test('private initial readiness returns exact source and omitted Queue only under dedicated context, no analytics or public leakage',async()=>{
  const f=await fixture();const snapshot=await f.initial();
  assert.deepEqual(snapshot.source,{commit:COMMIT,runId:RID,runAttempt:ATTEMPT,artifactDigest:f.record.artifactDigest,versionId:VERSION});
  assert.equal(snapshot.queue.target.queueId,f.state.queue.id);
  assert.equal(f.calls.filter(c=>c[0]==='ANALYTICS').length,0);
  assert.equal(f.calls.filter(c=>c[0]==='GITHUB'&&c[1].includes('/jobs?')).length,1);
  await assert.rejects(f.initial({env}));
  assert.doesNotMatch(JSON.stringify(await f.run()),new RegExp(f.record.artifactDigest));
});
test('initial readiness refuses known pause, unknown work/recovery, incomplete jobs and actual health alerts',async()=>{
  for(const mutation of [
    f=>{f.queue.settings.delivery_paused=false;},f=>{f.queue.settings.delivery_paused=true;},
    f=>{f.controls.unknown_jobs=1;},f=>{f.controls.unreviewed_recovery_jobs=1;},
    f=>{f.gh.jobs.jobs[2].conclusion='skipped';},f=>{f.gh.jobs.jobs[2].run_id=999;},
    f=>{f.gh.jobs.jobs[2].head_sha='b'.repeat(40);},f=>{f.gh.jobs.jobs[2].run_attempt=2;},
    f=>{f.gh.jobs.jobs[2].id=f.gh.jobs.jobs[0].id;},f=>{f.gh.artifacts.artifacts[0].workflow_run.id=999;},
    f=>{f.gh.artifacts.artifacts[0].workflow_run.head_sha='b'.repeat(40);},f=>{f.status.staleBusinesses=1;},
  ]){
    const f=await fixture();mutation(f);await assert.rejects(f.initial());
  }
});

// The end-to-end runner exercises real proof and journal constructors using
// only synthetic Cloudflare and GitHub metadata/Contents adapters.
async function runnerFixture(t) {
  const f=await fixture(), dir=await mkdtemp(join(tmpdir(),'tallyman-pause-runner-fixture-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const state of [f.state,f.peer])await writeFile(join(dir,state.environment+'.json'),JSON.stringify(state));
  const pin={schemaVersion:1,repositoryId:17,ownerId:21,runId:'777',runAttempt:1,headSha:'e'.repeat(40),creationCommit:'f'.repeat(40),
    blobSha:'6d7e17e121837643c4cfa9073dbe7c5cf2881e3c',sha256:'d0122ba06bbac876086812e3c99e5ba8272750111944fecf1d9f6bcdfa81334f',size:60};
  const historical={
    '.github/workflows/evidence-proof.yml':'42311aa68a8ee96947f61931325b4ce8ed0b94f1',
    'scripts/gates/evidence-proof.mjs':'b283fac236d2b291996cc7df2605648d69b06fa2',
    'scripts/gates/private-files.mjs':'f412b4552488a90b6f307d1a87b716bfac97e74c',
    'scripts/release/common.mjs':'981182fa0490bd03eb6b7c900af9e6b8ed186fe4',
    'scripts/gates/evidence-store.mjs':'704d7d28587cc0e8cc1536c4d5160a25319caef6',
    'scripts/release/protection.mjs':'a80e5e449a9bdf6104f15dee3fce962e095d27b2',
  };
  const timestamp=new Date(NOW*1000-60000).toISOString(),
    proofWorkflow={id:31,path:'.github/workflows/evidence-proof.yml',name:'Private evidence storage proof',state:'active'},
    proofRun={id:777,workflow_id:31,path:proofWorkflow.path,event:'workflow_dispatch',status:'completed',conclusion:'success',
      head_branch:'main',run_attempt:1,repository:{full_name:'niobium-nz/tallyman'},head_repository:{full_name:'niobium-nz/tallyman'},
      head_sha:pin.headSha,updated_at:timestamp},
    proofJobs={total_count:1,jobs:[{name:'evidence-proof',run_id:777,run_attempt:1,head_sha:pin.headSha,head_branch:'main',
      status:'completed',conclusion:'success',completed_at:timestamp,steps:[{name:'Prove private evidence write and readback',status:'completed',conclusion:'success'}]}]};
  const env={...f.initialEnv,TALLYMAN_GATE_EVIDENCE_TOKEN:'fiction-evidence',TALLYMAN_GATE_EVIDENCE_PROOF_PIN:JSON.stringify(pin)};
  const root='https://api.github.com/repos/niobium-nz/tallyman.evidence';
  const proofPath='gate-evidence/v1/proof-777/fictional-storage-proof.json', evidence=new Map([
    [proofPath,{bytes:Buffer.from('{"schemaVersion":1,"fictional":true,"proof":"storage-only"}\n'),commit:pin.creationCommit}],
  ]);
  const evidenceRepo={id:17,name:'tallyman.evidence',full_name:'niobium-nz/tallyman.evidence',owner:{login:'niobium-nz',type:'User',id:21},
    private:true,visibility:'private',fork:false,archived:false,disabled:false,default_branch:'main'};
  const metadata=(path,bytes)=>({type:'file',path,name:path.split('/').at(-1),size:bytes.length,sha:createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')});
  const calls={patches:0,repoWrites:0,proofReads:0};
  const evidenceFetch=async(url,opts)=>{
    assert.equal(opts.headers.Authorization,'Bearer fiction-evidence');assert.equal(opts.redirect,'error');
    if(url===root)return Response.json(evidenceRepo);
    assert.ok(url.startsWith(root+'/contents/gate-evidence/v1/'));
    const [path,ref]=url.slice((root+'/contents/').length).split('?ref=');
    if(opts.method==='PUT'){
      calls.repoWrites++;
      if(evidence.has(path))return new Response(null,{status:422});
      const body=JSON.parse(opts.body);assert.equal(Object.hasOwn(body,'sha'),false);
      const bytes=Buffer.from(body.content,'base64'),commit=(evidence.size+1).toString(16).padStart(40,'0');
      evidence.set(path,{bytes,commit});
      return Response.json({content:metadata(path,bytes),commit:{sha:commit}},{status:201});
    }
    if(path===proofPath)calls.proofReads++;
    const current=evidence.get(path);
    if(!current||!['main',current.commit].includes(ref))return new Response(null,{status:404});
    return Response.json({...metadata(path,current.bytes),encoding:'base64',content:current.bytes.toString('base64')});
  };
  const ghFetch=async(url,opts)=>{
    assert.equal(opts.headers.Authorization,'Bearer '+GH);
    if(url.endsWith('/actions/workflows/evidence-proof.yml'))return Response.json(proofWorkflow);
    if(url.endsWith('/actions/runs/777'))return Response.json(proofRun);
    if(url.endsWith('/actions/runs/777/attempts/1/jobs?per_page=100'))return Response.json(proofJobs);
    if(url.includes('/contents/')){
      const [path,ref]=url.split('/contents/')[1].split('?ref=');
      assert.equal(ref,pin.headSha);assert.ok(historical[path]);
      return Response.json({type:'file',path,sha:historical[path]});
    }
    return f.ghFetch(url,opts);
  };
  const get=f.api.get;
  f.api.get=async path=>{
    if(path.endsWith('/versions?per_page=1'))return {items:[{id:VERSION}]};
    if(path.endsWith('/deployments?per_page=1'))return {deployments:[{versions:[{version_id:VERSION,percentage:100}]}]};
    if(path.endsWith('/versions/'+VERSION))return {id:VERSION,resources:{bindings:structuredClone(f.bindings)}};
    return get(path);
  };
  f.api.write=async(method,path,body)=>{
    if(method==='POST'){
      assert.equal(path,'/accounts/'+ACCOUNT+'/d1/database/'+f.state.database.id+'/query');
      assert.match(body.sql,/^SELECT\s/);
      if(body.sql.includes('AS unfinished_jobs'))return [{success:true,results:[{enabled_businesses:0,schedules:0,
        unfinished_jobs:0,unfinished_scans:0,unreviewed_recovery:0,production_enabled:0}]}];
      assert.match(body.sql,/SELECT o.scans_paused,r.active/);
      return [{success:true,results:[{scans_paused:1,active:0}]}];
    }
    assert.equal(method,'PATCH');assert.equal(path,'/accounts/'+ACCOUNT+'/queues/'+f.state.queue.id);
    assert.deepEqual(body,{settings:{delivery_paused:true}});
    assert.equal([...evidence.keys()].filter(key=>key.endsWith('/initial-queue-pause/intent.json')).length,1);
    assert.ok(calls.proofReads>=4);
    calls.patches++;f.queue.settings.delivery_paused=true;return {};
  };
  const run=(overrides={})=>runInitialPause({env,api:f.api,ghFetch,evidenceFetch,statusFetch:f.statusFetch,now:()=>NOW*1000,
    manifestDir:dir,...overrides});
  return {...f,run,env,evidence,evidenceFetch,calls,proofRepo:evidenceRepo,proofPath,proofRun};
}
test('fixed runner verifies actual pinned proof and exact original release, one restrictive PATCH and durable result, generic output',async t=>{
  const f=await runnerFixture(t);
  const result=await f.run();
  assert.deepEqual(result,{ok:true,operation:'initial_staging_queue_pause',queueDelivery:'paused',durableEvidence:'verified',
    quiescence:'not_evaluated',headroom:'not_qualified',activationReady:false,deployedAcceptance:'not_evaluated'});
  assert.equal(f.calls.patches,1);assert.equal(f.calls.repoWrites,2);assert.equal(f.evidence.size,3);
  const records=[...f.evidence.values()].slice(1).map(item=>JSON.parse(item.bytes));
  assert.equal(records[0].record.beforePaused,null);assert.equal(records[1].record.currentPaused,true);
  assert.equal(records[0].record.quiescenceVerified,false);assert.equal(records[1].record.quiescenceVerified,false);
  assert.doesNotMatch(JSON.stringify(result),/fiction|a{40}|b{32}|00000000/);
});
test('fixed runner refuses invalid proof, foreign repo and actual readiness drift before a Queue effect',async t=>{
  for(const mutation of [
    f=>{f.env.TALLYMAN_GATE_EVIDENCE_PROOF_PIN='invalid';},
    f=>{f.proofRepo.id++;},f=>{f.proofRun.conclusion='failure';},
    f=>{f.controls.unknown_jobs=1;},f=>{f.status.staleBusinesses=1;},
    f=>{f.queue.settings.delivery_paused=false;},f=>{f.gh.jobs.jobs[2].conclusion='skipped';},
  ]){
    const f=await runnerFixture(t);mutation(f);await assert.rejects(f.run());
    assert.equal(f.calls.patches,0);assert.equal(f.calls.repoWrites,0);
  }
});

test('source drift after durable intent prevents PATCH and fixed remote slot blocks retry',async t=>{
  const f=await runnerFixture(t);
  const wrapper=async(url,opts)=>{
    const response=await f.evidenceFetch(url,opts);
    if(opts.method==='PUT'&&url.endsWith('/initial-queue-pause/intent.json'))f.gh.main.commit.sha='0'.repeat(40);
    return response;
  };
  await assert.rejects(f.run({evidenceFetch:wrapper}));
  assert.equal(f.calls.patches,0);assert.equal(f.calls.repoWrites,1);
  f.gh.main.commit.sha=COMMIT;
  await assert.rejects(f.run());
  assert.equal(f.calls.patches,0);assert.equal(f.calls.repoWrites,1);
});
test('main drift after accepted PATCH does not prevent independently verified durable result',async t=>{
  const f=await runnerFixture(t), write=f.api.write;
  f.api.write=async(...args)=>{
    const response=await write(...args);
    if(args[0]==='PATCH')f.gh.main.commit.sha='0'.repeat(40);
    return response;
  };
  const result=await f.run();
  assert.equal(result.durableEvidence,'verified');
  assert.equal(f.calls.patches,1);assert.equal(f.calls.repoWrites,2);
});
test('lost result write response leaves exact prior intent and no subsequent Queue replay',async t=>{
  const f=await runnerFixture(t);
  const wrapper=async(url,opts)=>{
    if(opts.method==='PUT'&&url.endsWith('/initial-queue-pause/result.json'))return new Response(null,{status:502});
    return f.evidenceFetch(url,opts);
  };
  await assert.rejects(f.run({evidenceFetch:wrapper}));
  assert.equal(f.calls.patches,1);assert.equal(f.evidence.size,2);
  delete f.queue.settings.delivery_paused;
  await assert.rejects(f.run());
  assert.equal(f.calls.patches,1);assert.equal(f.evidence.size,2);
});

test('custody private readiness requires explicit paused queue, current release, fixed empty global epoch rows and no cloud writes',async()=>{
  const f=await fixture(true);f.queue.settings.delivery_paused=true;
  const r=await f.custody();assert.equal(r.source.commit,COMMIT);assert.equal(r.target.workerTag,'fictional_service-tag');assert.equal(r.repositoryId,71);
  assert.equal(r.targetDigest.length,64);assert.ok(f.calls.filter(c=>c[0]==='POST').every(c=>c[2].startsWith('SELECT ')));
  assert.ok(!f.calls.some(c=>c[0]==='ANALYTICS'));
  f.epochRows.push({id:'staging-gate-epoch-v1-claim'});await assert.rejects(f.custody());
});
test('custody refuses omitted/unpaused queue, held metadata, wrong main and unsafe controls',async()=>{
  const f=await fixture(true);await assert.rejects(f.custody());
  f.queue.settings.delivery_paused=false;await assert.rejects(f.custody());
  f.queue.settings.delivery_paused=true;
  await assert.rejects(f.custody({env:{...f.custodyEnv,TALLYMAN_STAGING_GATE_HOLD:'held-v1'}}));
  f.controls.unknown_jobs=1;await assert.rejects(f.custody());
  f.controls.unknown_jobs=0;f.gh.main.commit.sha='f'.repeat(40);await assert.rejects(f.custody());
});

test('qualification uses distinct strict protected context and same paused idle empty epoch readback, with no evidence credentials',async()=>{
  const f=await fixture(true);f.queue.settings.delivery_paused=true;
  const qualificationEnv={...f.custodyEnv,GITHUB_WORKFLOW_REF:'niobium-nz/tallyman/.github/workflows/original-archive-qualification.yml@refs/heads/main',GITHUB_JOB:'original-archive-qualification'};
  const run=(overrides={})=>archiveQualificationReadiness({env:qualificationEnv,api:f.api,ghFetch:f.ghFetch,statusFetch:f.statusFetch,now:()=>NOW,load:async()=>({state:f.state,peer:f.peer}),...overrides});
  const r=await run();assert.equal(r.source.commit,COMMIT);assert.ok(f.calls.filter(c=>c[0]==='POST').every(c=>c[2].startsWith('SELECT ')));
  await assert.rejects(run({env:{...qualificationEnv,TALLYMAN_GATE_EVIDENCE_TOKEN:'fictional-forbidden'}}));
  await assert.rejects(run({env:{...qualificationEnv,GITHUB_JOB:'original-custody'}}));
  f.queue.settings.delivery_paused=false;await assert.rejects(run());
});

async function diagnosticFixture(){
 const f=await fixture(true);
 f.queue.settings.delivery_paused=true;f.gh.main.protected=true;delete f.status.privateField;f.status.lastDispatcherAt=null;
 const repository={id:71,full_name:'niobium-nz/tallyman'},path='.github/workflows/staging-status-diagnostic.yml';
 f.gh.diagnosticWorkflow={id:27,path,name:'Staging paused status diagnostic',state:'active'};
 f.gh.diagnosticRun={id:999,workflow_id:27,path,event:'workflow_dispatch',head_branch:'main',head_sha:COMMIT,run_attempt:1,
   status:'in_progress',conclusion:null,repository,head_repository:repository};
 f.gh.diagnosticJobs={total_count:1,jobs:[{id:199,name:'status-diagnostic',run_id:999,run_attempt:1,head_sha:COMMIT,head_branch:'main',
   status:'in_progress',conclusion:null,steps:[{name:'Verify current protected main and unclaimed staging hold',status:'completed',conclusion:'success'},
   {name:'Fixed paused status diagnostic',status:'in_progress',conclusion:null}]}]};
 const opts={env:{...env,TALLYMAN_STAGING_GATE_HOLD:'unclaimed-v1',GITHUB_WORKFLOW_REF:'niobium-nz/tallyman/.github/workflows/staging-status-diagnostic.yml@refs/heads/main',GITHUB_JOB:'status-diagnostic',GITHUB_REPOSITORY_ID:'71',GITHUB_WORKFLOW_SHA:COMMIT,GITHUB_SERVER_URL:'https://github.com',GITHUB_API_URL:'https://api.github.com'},api:f.api,ghFetch:f.ghFetch,statusFetch:f.statusFetch,
   load:async()=>({state:f.state,peer:f.peer}),wall:()=>NOW*1000,monotonic:()=>0};
 return {f,opts,run:(extra={})=>diagnosticReadiness({...opts,...extra})};
}
test('diagnostic uses dedicated native protected readiness, exactly eleven fixed paused status reads, no usage or effects',async()=>{
 const {f,run}=await diagnosticFixture();
 assert.deepEqual(await run(),{ok:true,operation:'staging_status_diagnostic',baselineReads:1,additionalReads:10,activationReady:false,quotaHeadroom:'not_qualified',deployedAcceptance:'not_evaluated',physicalQuiescence:'not_evaluated'});
 assert.equal(f.calls.filter(c=>c[0]==='STATUS').length,11);
 assert.ok(f.calls.every(c=>c[0]!=='ANALYTICS'));
 assert.equal(f.calls.filter(c=>c[0]==='POST'&&c[2].includes('WHERE id IN (?,?)')).length,2);
});
test('diagnostic refuses wrong context, unknown hold, absent pause, arbitrary inputs, marker and unsafe work before extra status reads',async()=>{
 for(const mutate of [
  ({opts})=>opts.env.TALLYMAN_STAGING_GATE_HOLD='held-v1',
  ({opts})=>opts.env.GITHUB_JOB='epoch-claim',
  ({opts})=>opts.route='/api/v1/businesses',
  ({opts})=>opts.count=1,
  ({f})=>delete f.queue.settings.delivery_paused,
  ({f})=>f.epochRows.push({id:'foreign'}),
  ({f})=>f.controls.unknown_jobs=1,
  ({f})=>f.state.hostname='elsewhere.example.test',
 ]){const x=await diagnosticFixture();mutate(x);await assert.rejects(x.run());assert.equal(x.f.calls.filter(c=>c[0]==='STATUS').length,0);}
});
test('diagnostic stops on first unsuccessful or ambiguous response and never retries',async()=>{
 for(const bad of [
  ()=>new Response(null,{status:503}),
  status=>Response.json({...status,service:'healthy'}),
  status=>Response.json({...status,applicationVersion:'b'.repeat(40)}),
  status=>Response.json({...status,unknownJobs:1}),
  status=>new Response(JSON.stringify(status).replace('{','{"unknownJobs":1,'),{headers:{'content-type':'application/json'}}),
  status=>new Response(JSON.stringify(status).slice(0,-1),{headers:{'content-type':'application/json'}}),
  status=>new Response('\uFEFF'+JSON.stringify(status),{headers:{'content-type':'application/json'}}),
  ()=>new Response(new Uint8Array([0xff]),{headers:{'content-type':'application/json'}}),
  ()=>new Response('x'.repeat(16385),{headers:{'content-type':'application/json'}}),
 ]){
  const {f,run}=await diagnosticFixture();let n=0;
  await assert.rejects(run({statusFetch:async(...args)=>{if(++n===4)return bad(f.status);return f.statusFetch(...args);}}),/authenticated_status/);
  assert.equal(n,4);
 }
});
test('diagnostic rejects changed final controls, version, hold markers, or current main',async()=>{
 for(const mutate of [f=>f.controls.development_cap=900000,f=>f.setVersion('different-version'),f=>f.epochRows.push({id:'foreign'}),f=>f.gh.main.commit.sha='b'.repeat(40)]){
  const {f,run}=await diagnosticFixture();let n=0;
  await assert.rejects(run({statusFetch:async(...args)=>{const r=await f.statusFetch(...args);if(++n===11)mutate(f);return r;}}));
  assert.equal(n,11);
 }
});
test('diagnostic accepts documented D1 colo metadata without emitting its value and keeps the no-write fence',async()=>{
 const {f,run}=await diagnosticFixture(),request=f.api.request;
 f.api.request=async(...args)=>{
  const r=await request(...args);
  if(args[0]==='POST'){
   r.result[0].meta={served_by:'fictional',served_by_region:'fictional',served_by_colo:'LHR',served_by_primary:true,
    timings:{sql_duration_ms:0.5},duration:0.5,changes:0,last_row_id:0,changed_db:false,size_after:100,rows_read:1,rows_written:0,total_attempts:1};
  }
  return r;
 };
 const result=await run();assert.equal(result.additionalReads,10);assert.ok(!JSON.stringify(result).includes('LHR'));
 assert.equal(f.calls.filter(c=>c[0]==='STATUS').length,11);
 for(const patch of [{served_by_colo:'lhr'},{served_by_colo:'LHR\n'},{served_by_colo:null},{served_by_colo:'LONG'},
  {served_by_colo:123},{rows_written:1},{changes:-0},{changed_db:true},{unexpected:true}]){
  const x=await diagnosticFixture(),original=x.f.api.request;
  x.f.api.request=async(...args)=>{
   const r=await original(...args);if(args[0]==='POST')r.result[0].meta={served_by_colo:'LHR',rows_written:0,changes:0,changed_db:false,...patch};
   return r;
  };
  await assert.rejects(x.run(),error=>statusDiagnosticFailure(error).failedStage==='database_inventory');
  assert.equal(x.f.calls.filter(c=>c[0]==='STATUS').length,0);
 }
});
test('diagnostic failure output contains only fixed phase and no external errors or arbitrary stage values',async()=>{
 const f=await diagnosticFixture();
 await assert.rejects(f.run({statusFetch:async()=>{throw Error('private external response');}}),error=>{
  const reported=statusDiagnosticFailure(error);
  assert.deepEqual(reported,{ok:false,operation:'staging_status_diagnostic',activationReady:false,quotaHeadroom:'not_qualified',deployedAcceptance:'not_evaluated',failure:'diagnostic_unavailable',failedStage:'authenticated_status'});return true;
 });
 const forged=Object.assign(Error('private message'),{stage:'database_inventory',code:'private code'});
 assert.equal(statusDiagnosticFailure(forged).failedStage,'internal');assert.ok(!JSON.stringify(statusDiagnosticFailure(forged)).includes('private'));
 await assert.rejects(runStatusDiagnostic(['other'],f.opts.env,f.opts),error=>statusDiagnosticFailure(error).failedStage==='native_preflight');
});
test('diagnostic rejects incomplete/ambiguous D1 envelope before any status call',async()=>{
 for(const extra of [{truncated:true},{errors:[{code:1}]},{result_info:{count:100}},{meta:{rows_written:1}}]){
  const {f,run}=await diagnosticFixture(),request=f.api.request;
  f.api.request=async(...args)=>{const r=await request(...args);return args[0]==='POST'?{...r,...extra}:r;};
  await assert.rejects(run());assert.equal(f.calls.filter(c=>c[0]==='STATUS').length,0);
 }
});
test('diagnostic refuses elapsed clock drift and changed source env, no next status',async()=>{
 for(const change of ['clock','env']){
  const {f,opts,run}=await diagnosticFixture();let n=0,wall=NOW*1000,mono=0;
  await assert.rejects(run({wall:()=>wall,monotonic:()=>mono,statusFetch:async(...args)=>{
   const r=await f.statusFetch(...args);if(++n===3){if(change==='clock')wall+=2000;else opts.env.TALLYMAN_STAGING_GATE_HOLD='held-v1';}return r;
  }}),/authenticated_status/);
  assert.equal(n,3);
 }
});

test('legacy wrappers refuse caller diagnostic selector before any adapter call',async()=>{
 const {f,opts}=await diagnosticFixture();
 for(const entry of [readiness,initialPauseReadiness,custodyReadiness,archiveQualificationReadiness]){
   await assert.rejects(entry({...opts,diagnostic:()=>NOW*1000}),/configuration/);
 }
 assert.equal(f.calls.length,0);
});
test('diagnostic requires protected native main both before and after sample',async()=>{
 for(const value of [false,undefined,'true']){
  const {f,run}=await diagnosticFixture();f.gh.main.protected=value;
  await assert.rejects(run(),/source/);assert.equal(f.calls.filter(c=>c[0]==='STATUS').length,0);
 }
 const {f,run}=await diagnosticFixture();let n=0;
 await assert.rejects(run({statusFetch:async(...args)=>{const r=await f.statusFetch(...args);if(++n===11)f.gh.main.protected=false;return r;}}),/final_readback/);
 assert.equal(n,11);
});
test('diagnostic initial and final supplied clock errors never expose callback details',async()=>{
 for(const key of ['wall','monotonic']){
  const {run}=await diagnosticFixture();
  await assert.rejects(run({[key]:()=>{throw Error('private-clock-value');}}),e=>e.message==='configuration');
 }
 const {f,run}=await diagnosticFixture();let final=false;
 const gh=f.ghFetch;
 await assert.rejects(run({ghFetch:async(url,opts)=>{const r=await gh(url,opts);if(url.endsWith('branches/main')&&f.calls.filter(c=>c[0]==='STATUS').length===11&&opts.method==='GET')final=true;return r;},
 wall:()=>{if(final)throw Error('private-clock-value');return NOW*1000;}}),e=>e.message==='configuration');
 assert.ok(final);
});

test('dedicated workflow runner preflight rejects wrong native context, hold and attempt before Cloudflare reads',async()=>{
 for(const changes of [
   {GITHUB_WORKFLOW_REF:env.GITHUB_WORKFLOW_REF,GITHUB_JOB:env.GITHUB_JOB},
   {GITHUB_WORKFLOW_REF:'niobium-nz/tallyman/.github/workflows/original-custody.yml@refs/heads/main'},
   {GITHUB_JOB:'epoch-claim'},{GITHUB_RUN_ATTEMPT:'2'},{GITHUB_RUN_ID:'0'},
   {GITHUB_REF:'refs/heads/other'},{GITHUB_REPOSITORY:'elsewhere/tallyman'},
   {GITHUB_EVENT_NAME:'push'},{TALLYMAN_STAGING_GATE_HOLD:'held-v1'},
   {TALLYMAN_STAGING_GATE_HOLD:''},{DATAFORSEO_TOKEN:'invented'},{MONITORING_ACCESS_SERVICE_TOKEN_ID:'invented'},
 ]){
   const {f,opts}=await diagnosticFixture();
   await assert.rejects(runStatusDiagnostic(['diagnostic'],{...opts.env,...changes},opts));
   assert.equal(f.calls.length,0);
 }
 for(const argv of [[],['diagnostic','/api/v1/businesses'],['preflight','10'],['other']]){
   const {f,opts}=await diagnosticFixture();await assert.rejects(runStatusDiagnostic(argv,opts.env,opts));
   assert.equal(f.calls.length,0);
 }
 const {f,opts}=await diagnosticFixture();
 const {CLOUDFLARE_API_TOKEN,CLOUDFLARE_ACCOUNT_ID,TALLYMAN_ACCESS_EMAILS,ACCESS_SERVICE_TOKEN_ID,ACCESS_SERVICE_TOKEN_SECRET,...preflightEnv}=opts.env;
 f.gh.diagnosticJobs.jobs[0].steps=[{name:'Verify current protected main and unclaimed staging hold',status:'in_progress',conclusion:null}];
 assert.deepEqual(await runStatusDiagnostic(['preflight'],preflightEnv,{ghFetch:f.ghFetch}),{ok:true,operation:'staging_status_diagnostic_preflight',activationReady:false});
 assert.ok(f.calls.every(c=>c[0]==='GITHUB'));
 f.gh.environment.deployment_branch_policy.protected_branches=true;
 await assert.rejects(statusDiagnosticPreflight(preflightEnv,f.ghFetch));
 assert.ok(f.calls.every(c=>c[0]==='GITHUB'));
});
test('dedicated runner executes only fixed source-only injected diagnostic and rejects legacy workflow context',async()=>{
 const {f,opts}=await diagnosticFixture();
 const result=await runStatusDiagnostic(['diagnostic'],opts.env,opts);
 assert.equal(result.additionalReads,10);
 assert.equal(f.calls.filter(c=>c[0]==='STATUS').length,11);
 assert.ok(f.calls.filter(c=>c[0]==='POST').every(c=>c[2].startsWith('SELECT ')));
 const legacy=await diagnosticFixture();
 await assert.rejects(legacy.run({env:{...legacy.opts.env,GITHUB_WORKFLOW_REF:env.GITHUB_WORKFLOW_REF,GITHUB_JOB:env.GITHUB_JOB}}),/source/);
 assert.equal(legacy.f.calls.length,0);
});
test('manual diagnostic workflow is fixed main/first attempt, staging, read-only, no other trigger or credential',async()=>{
 const {readFile}=await import('node:fs/promises');
 const yaml=await readFile(new URL('../../.github/workflows/staging-status-diagnostic.yml',import.meta.url),'utf8');
 assert.match(yaml,/on:\n  workflow_dispatch:\n\npermissions:\n  contents: read\n  actions: read/);
 assert.match(yaml,/group: tallyman-cloudflare\n  cancel-in-progress: false/);
 assert.match(yaml,/github.repository == 'niobium-nz\/tallyman'.*github.ref == 'refs\/heads\/main'.*github.event_name == 'workflow_dispatch'.*github.run_attempt == 1/);
 assert.match(yaml,/environment: staging/);assert.match(yaml,/ref: \$\{\{ github.sha \}\}/);
 assert.match(yaml,/persist-credentials: false/);
 assert.doesNotMatch(yaml,/inputs:|schedule:|pull_request:|upload-artifact|download-artifact|npm |DATAFORSEO|write:/);
 const [preflight,execution]=yaml.split('      - name: Fixed paused status diagnostic');
 assert.doesNotMatch(preflight,/CLOUDFLARE_API_TOKEN|ACCESS_SERVICE_TOKEN_ID|ACCESS_SERVICE_TOKEN_SECRET|TALLYMAN_ACCESS_EMAILS/);
 assert.match(preflight,/TALLYMAN_STAGING_GATE_HOLD: \$\{\{ secrets.TALLYMAN_STAGING_GATE_HOLD \}\}/);
 assert.deepEqual([...execution.matchAll(/secrets\.([A-Z_]+)/g)].map(m=>m[1]),['TALLYMAN_STAGING_GATE_HOLD','CLOUDFLARE_API_TOKEN','CLOUDFLARE_ACCOUNT_ID','TALLYMAN_ACCESS_EMAILS','ACCESS_SERVICE_TOKEN_ID','ACCESS_SERVICE_TOKEN_SECRET']);
 assert.match(execution,/run: node scripts\/gates\/status-diagnostic-runner.mjs diagnostic/);
});

test('diagnostic independent native readback rejects wrong workflow/run/attempt/job/step/repo/source before cloud access',async()=>{
 for(const mutate of [
   f=>f.gh.diagnosticWorkflow.path='.github/workflows/release.yml',
   f=>f.gh.diagnosticWorkflow.state='disabled',
   f=>f.gh.diagnosticRun.id=998,f=>f.gh.diagnosticRun.run_attempt=2,
   f=>f.gh.diagnosticRun.event='push',f=>f.gh.diagnosticRun.head_branch='other',
   f=>f.gh.diagnosticRun.head_sha='b'.repeat(40),f=>f.gh.diagnosticRun.status='completed',
   f=>f.gh.diagnosticRun.head_repository={id:72,full_name:'niobium-nz/tallyman'},
   f=>f.gh.diagnosticJobs.total_count=2,f=>f.gh.diagnosticJobs.jobs[0].name='other',
   f=>f.gh.diagnosticJobs.jobs[0].run_id=998,f=>f.gh.diagnosticJobs.jobs[0].run_attempt=2,
   f=>f.gh.diagnosticJobs.jobs[0].head_sha='b'.repeat(40),
   f=>f.gh.diagnosticJobs.jobs[0].steps[1].name='Other step',
   f=>f.gh.diagnosticJobs.jobs[0].steps[0].status='in_progress',
   f=>f.gh.diagnosticJobs.jobs[0].steps[1].status='completed',
 ]){
  const {f,opts}=await diagnosticFixture();mutate(f);
  await assert.rejects(runStatusDiagnostic(['diagnostic'],opts.env,opts));
  assert.ok(f.calls.every(c=>c[0]==='GITHUB'));
 }
});
test('diagnostic wrong named step refuses both direct helper and preflight; final native drift prevents result',async()=>{
 const x=await diagnosticFixture();
 await assert.rejects(runStatusDiagnostic(['preflight'],x.opts.env,x.opts));
 assert.ok(x.f.calls.every(c=>c[0]==='GITHUB'));
 const y=await diagnosticFixture();y.f.gh.diagnosticJobs.jobs[0].steps[1].name='Wrong';
 await assert.rejects(y.run(),/source/);assert.ok(y.f.calls.every(c=>c[0]==='GITHUB'));
 const {f,run}=await diagnosticFixture();let n=0;
 await assert.rejects(run({statusFetch:async(...args)=>{const r=await f.statusFetch(...args);if(++n===11)f.gh.diagnosticRun.status='completed';return r;}}),/final_readback/);
 assert.equal(n,11);
});
test('diagnostic native metadata is bounded and callback errors remain categorical',async()=>{
 for(const bad of [()=>new Response('x'.repeat(1024**2+1)),()=>{throw Error('private-native-response');}]){
   const {f,opts}=await diagnosticFixture(),ghFetch=async(url,options)=>url.endsWith('actions/workflows/staging-status-diagnostic.yml')?bad():f.ghFetch(url,options);
   await assert.rejects(runStatusDiagnostic(['diagnostic'],opts.env,{...opts,ghFetch}),e=>e.message==='status_diagnostic_native_unverified');
   assert.ok(f.calls.every(c=>c[0]==='GITHUB'));
 }
});

// Fixed pilot planning native lifecycle; only invented remote adapters.
async function pilotFixture(){
 const {f,opts}=await diagnosticFixture();
 const path='.github/workflows/staging-pilot-capacity.yml';
 f.gh.diagnosticWorkflow={...f.gh.diagnosticWorkflow,path,name:'Protected staging pilot capacity preparation'};
 f.gh.diagnosticRun.path=path;
 f.gh.diagnosticJobs.jobs[0].name='pilot-capacity';
 f.gh.diagnosticJobs.jobs[0].steps=[{name:'Read and retain current pilot capacity plan',status:'in_progress',conclusion:null}];
 const originalGh=f.ghFetch,originalRequest=f.api.request.bind(f.api);
 const ledger={development_cap:1000000,development_reserved:0,monthly_cap:null,monthly_reserved:0,paid_attempts_today:0};
 let reads=0;
 const api={...f.api,async request(method,url,body,query){
   if(method==='POST'&&body?.sql?.includes('AS development_reserved')){
    f.calls.push(['POST',url,body.sql]);assert.match(body.sql,/^SELECT/);assert.doesNotMatch(body.sql,/\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE)\b/i);
    assert.equal(body.params.length,7);reads++;return {success:true,result:[{success:true,results:[structuredClone(ledger)]}]};
   }
   const result=await originalRequest(method,url,body,query);
   return method==='GET'&&url.endsWith('/d1/database')?{success:true,...result}:result;
 }};
 const ghFetch=(url,options)=>originalGh(url.replace('actions/workflows/staging-pilot-capacity.yml','actions/workflows/staging-status-diagnostic.yml'),options);
 const pilotEnv={...opts.env,GITHUB_WORKFLOW_REF:'niobium-nz/tallyman/.github/workflows/staging-pilot-capacity.yml@refs/heads/main',GITHUB_JOB:'pilot-capacity'};
 const args={env:pilotEnv,api,ghFetch,statusFetch:f.statusFetch,analyticsFetch:async()=>new Response('invented permission unavailable',{status:403}),
  now:()=>NOW,load:opts.load};
 return {f,ledger,args,reads:()=>reads,run:extra=>pilotPlanReadiness({...args,...extra})};
}
test('pilot actual preparation reads exact native scope, explicit unclaimed/paused controls and current aggregate ledger; no effect',async()=>{
 const p=await pilotFixture(),r=await p.run();
 assert.equal(r.source.commit,COMMIT);assert.equal(r.source.runId,RID);assert.equal(r.observation.environment,'staging');
 assert.deepEqual(r.databaseInventory,{observedAt:NOW*1000,count:{lowerBound:2,complete:true},accountBytes:{lowerBound:24576,complete:true},databaseBytes:12288});
 assert.equal(p.f.calls.filter(c=>c[0]==='GET'&&c[1].endsWith('/d1/database')).length,1);assert.equal(p.reads(),2);assert.deepEqual(r.ledger,p.ledger);
 assert.equal(r.planClock.day,START);assert.equal(r.planClock.plannedAt,NOW+900);
 assert.equal(p.f.calls.filter(c=>c[0]==='STATUS').length,1);
});
test('pilot refuses wrong native step, actual held state, unpaused Queue and ledger drift; no alternative route',async()=>{
 for(const change of [p=>p.f.gh.diagnosticJobs.jobs[0].steps[0].name='wrong',p=>p.args.env.TALLYMAN_STAGING_GATE_HOLD='held-v1',p=>p.f.queue.settings.delivery_paused=false]){
  const p=await pilotFixture();change(p);await assert.rejects(p.run());assert.equal(p.reads(),0);
 }
 const p=await pilotFixture(),original=p.args.api.request;
 await assert.rejects(p.run({api:{...p.args.api,async request(...args){const r=await original(...args);if(p.reads()===1)p.ledger.monthly_reserved=1;return r;}}}),/final_readback/);
});

// Reuse actual fixed SELECT against an actual disposable migrated SQLite DB, not assumed aggregate counters.
test('pilot fixed aggregate ledger includes all development/month recovery offsets and distinct current UTC paid intents',async()=>{
 const {DatabaseSync}=await import('node:sqlite');const {readFile:read}=await import('node:fs/promises');
 const db=new DatabaseSync(':memory:');
 try{
  for(const m of migrations)db.exec(await read(join(ROOT,'migrations',m),'utf8'));
  db.exec("INSERT INTO monthly_budgets VALUES('2026-12',1000000,'fictional'); INSERT INTO recovery_reservations VALUES('inc','phase','development',1000,1); INSERT INTO recovery_reservations VALUES('inc','month','2026-12',1000,1)");
  db.prepare("INSERT INTO recovery_evidence(recovery_id,job_id,scan_id,prior_state,started_at,review_state) VALUES('inc','old-job','old-scan','unknown',?,'reviewed_unknown')").run(NOW-1);
  const p=await pilotFixture(),original=p.args.api.request;
  const r=await p.run({api:{...p.args.api,async request(...args){
   const response=await original(...args);const [method,,body]=args;
   if(method==='POST'&&body?.sql?.includes('AS development_reserved')){
    const rows=db.prepare(body.sql).all(...body.params);return {success:true,result:[{success:true,results:rows}]};
   }return response;
  }}});
  assert.deepEqual({...r.ledger},{development_cap:1000000,development_reserved:1000,monthly_cap:1000000,monthly_reserved:1000,paid_attempts_today:1});
 }finally{db.close();}
});

test('pilot migration inventory contradicting native success or write metadata refuses before health/usage',async()=>{
 for(const mutate of [e=>e.success=false,e=>e.truncated=true,e=>e.result[0].meta={rows_written:1}]){
  const p=await pilotFixture(),original=p.args.api.request;
  await assert.rejects(p.run({api:{...p.args.api,async request(...args){const r=await original(...args);if(args[2]?.sql?.includes('FROM d1_migrations'))mutate(r);return r;}}}),/database_inventory/);
  assert.equal(p.reads(),0);assert.equal(p.f.calls.filter(c=>c[0]==='STATUS').length,0);
 }
});
test('pilot one strict native storage read refuses contradictory low byte projection and preserves unknown',async()=>{
 const p=await pilotFixture(),original=p.args.api.request;
 const r=await p.run({api:{...p.args.api,async request(...args){const value=await original(...args);if(args[0]==='GET'&&args[1].endsWith('/d1/database')){value.errors=[{code:1}];value.result[0].file_size=1;}return value;}}});
 assert.deepEqual(r.databaseInventory,{unknown:'incomplete'});assert.equal(r.observation.metrics.databaseBytes.quality,'unknown');assert.equal(r.observation.metrics.accountDatabaseBytes.value,null);
 assert.equal(p.f.calls.filter(c=>c[0]==='GET'&&c[1].endsWith('/d1/database')).length,1);
});
