import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyManifest } from '../../scripts/infra/reconcile.mjs';
import { expectedSchema } from '../../scripts/gates/restore-artifact.mjs';
import { readiness,main } from '../../scripts/gates/readiness.mjs';
import { fileURLToPath } from 'node:url';
const ROOT=fileURLToPath(new URL('../..',import.meta.url));
const NOW=Date.parse('2026-12-30T06:00:00Z')/1000, START=NOW-21600;
const COMMIT='a'.repeat(40), ACCOUNT='a'.repeat(32), TOKEN='synthetic-cloud-token', GH='synthetic-github-token';
const VERSION='synthetic-private-version-id', RID='123456', ATTEMPT='1';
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
async function fixture() {
  const state=manifest('staging'),peer=manifest('production'), account='/accounts/'+ACCOUNT,worker=account+'/workers/scripts/'+state.workerName;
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
  const gh={ main:{name:'main',commit:{sha:COMMIT}},environment:{name:'staging',deployment_branch_policy:{custom_branch_policies:true}},
    branches:{total_count:1,branch_policies:[{name:'main',type:'branch'}]},
    workflow:{id:17,name:'Release',path:'.github/workflows/release.yml',state:'active'},
    run:{id:Number(RID),run_attempt:Number(ATTEMPT),workflow_id:17,name:'Release',path:'.github/workflows/release.yml',
      status:'completed',conclusion:'success',head_branch:'main',head_sha:COMMIT,event:'push',
      repository:{full_name:'niobium-nz/tallyman'},head_repository:{full_name:'niobium-nz/tallyman'}},
    artifacts:{total_count:3,artifacts:['release','staging','production'].map((k,i)=>({id:i+10,name:`tallyman-${k}-${COMMIT}-1`,expired:false}))}};
  const calls=[];let version=VERSION;
  const api={
    write(){assert.fail('readiness must never call write');},
    async get(path){
      calls.push(['GET',path]);
      if(path===account+'/subscriptions')return [{state:'Provisioned',price:0,rate_plan:{id:'teams_free'}}];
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
        } else assert.fail('not a fixed read query');
        return {result:[{success:true,results:structuredClone(result)}]};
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
    assert.ok(url.startsWith('https://api.github.com/repos/niobium-nz/tallyman/'));
    assert.equal(options.redirect,'error');assert.equal(options.headers.Authorization,'Bearer '+GH);
    calls.push(['GITHUB',url]);
    if(url.endsWith('branches/main'))return Response.json(gh.main);
    if(url.endsWith('environments/staging'))return Response.json(gh.environment);
    if(url.includes('deployment-branch-policies'))return Response.json(gh.branches);
    if(url.endsWith('actions/workflows/release.yml'))return Response.json(gh.workflow);
    if(url.endsWith('actions/runs/'+RID))return Response.json(gh.run);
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
  return {run,api,state,peer,bindings,queue,controls,record,rows,status,gh,calls,setVersion:v=>{version=v;}};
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
