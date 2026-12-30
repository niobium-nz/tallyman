// Fixed protected staging readback only. No output file, uploads, deployment,
// provider calls, Queue operations or D1 mutations. D1's HTTP query endpoint
// uses POST even for SELECT; the only SQL sent is closed and defined below.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { loadManifests } from '../release/artifact.mjs';
import { deploymentCredentials, inspectDeployment } from '../release/deploy.mjs';
import { verifyProtection, stagingReadinessContext, initialPauseContext } from '../release/protection.mjs';
import { isMain } from '../release/common.mjs';
import { inspectFixtureQueue } from './queue-readonly.mjs';
import { expectedSchema } from './schema-readonly.mjs';
import { captureUsage } from '../ops/usage-capture.mjs';
import { checkHealth } from '../ops/health.mjs';
import { verifyCustodyProtection, verifyArchiveQualificationProtection } from './custody-protection.mjs';
import { deriveEpochTargetDigest, verifyOrdinaryEpochGuard } from './epoch-guard.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const repository = 'niobium-nz/tallyman';
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const integer = v => Number.isSafeInteger(v) && v >= 0;
const naturalId = v => typeof v === 'string' && /^[1-9][0-9]{0,29}$/.test(v);
const matchesId = (a,b) => Number.isSafeInteger(a) && a > 0 && String(a) === b;
const sha = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
class ReadinessError extends Error {
  constructor(stage) { super(stage); this.stage = stage; }
}
function check(condition, stage) { if (!condition) throw new ReadinessError(stage); }
const failureStages = ['source','configuration','deployment','queue_inventory','database_inventory',
  'database_controls','release_record','release_artifacts','authenticated_status','usage','final_readback'];
async function phase(stage, work) {
  try { return await work(); }
  catch { throw new ReadinessError(stage); }
}

const SQL = Object.freeze({
  schema: `SELECT type,name,tbl_name FROM sqlite_master
    WHERE name NOT LIKE 'sqlite_%' AND name NOT IN ('d1_migrations','_cf_KV') AND sql IS NOT NULL
    ORDER BY type,name LIMIT 501`,
  migrations: 'SELECT name FROM d1_migrations ORDER BY name LIMIT 101',
  controls: `SELECT o.scans_paused,r.active AS recovery_active,p.enabled AS production_enabled,
    d.enabled AS development_enabled,d.cumulative_cap_microusd AS development_cap,
    (SELECT COUNT(*) FROM businesses WHERE enabled<>0) AS enabled_businesses,
    (SELECT COUNT(*) FROM schedules) AS schedules,
    (SELECT COUNT(*) FROM jobs WHERE state IN ('pending','claimed','request_started')) AS unfinished,
    (SELECT COUNT(*) FROM scans WHERE state IN ('planned','running')) AS unfinished_scans,
    (SELECT COUNT(*) FROM jobs WHERE state='unknown') AS unknown_jobs,
    (SELECT COUNT(*) FROM recovery_evidence WHERE review_state='unreviewed') AS unreviewed_recovery_jobs
    FROM operational_control o JOIN recovery_control r ON r.id=o.id
    JOIN spending_phases p ON p.id='production' JOIN spending_phases d ON d.id='development' WHERE o.id=1`,
  release: `SELECT id,details_json FROM audit_events WHERE event_type='release_record' AND subject_id='release'
    AND json_extract(details_json,'$.deployedVersion')=? LIMIT 2`,
});
async function fixedRead(api, accountId, state, key, params = []) {
  check(state.environment === 'staging' && Object.hasOwn(SQL,key) &&
    (key === 'release' ? params.length === 1 && /^[A-Za-z0-9-]{8,128}$/.test(params[0]) : params.length === 0), 'database_inventory');
  // Never pass a caller-supplied SQL string or remote database ID.
  const result = (await api.request('POST', `/accounts/${accountId}/d1/database/${state.database.id}/query`,
    { sql: SQL[key], params })).result;
  check(Array.isArray(result) && result.length === 1 && result[0].success === true &&
    Array.isArray(result[0].results), 'database_inventory');
  return result[0].results;
}

async function schemaInventory() {
  const paths = (await readdir(join(root,'migrations'))).sort();
  check(paths.length > 0 && paths.length <= 100 && paths.every((p,i) =>
    new RegExp(`^${String(i+1).padStart(4,'0')}_[-_a-z0-9]+\\.sql$`).test(p)), 'database_inventory');
  // The existing restoration verifier creates the schema in memory. No
  // remote SQL writes or durable private evidence are produced by this.
  const expected = await expectedSchema(root, { migrations: paths.map(path=>({path})) });
  return { paths, objects: expected.map(({type,name,tbl_name})=>({type,name,tbl_name})) };
}
function normalizeInventory(rows) {
  check(Array.isArray(rows) && rows.length > 0 && rows.length <= 500 &&
    rows.every(row=>object(row) && Object.keys(row).length === 3 &&
      ['type','name','tbl_name'].every(key=>typeof row[key]==='string' && row[key].length > 0)), 'database_inventory');
  return rows.map(({type,name,tbl_name})=>({type,name,tbl_name}));
}
function validateControls(rows) {
  const c=rows[0];
  check(rows.length===1 && object(c) && c.scans_paused===1 && c.recovery_active===0 &&
    c.production_enabled===0 && c.development_enabled===1 && integer(c.development_cap) &&
    c.development_cap<=1_000_000 &&
    ['enabled_businesses','schedules','unfinished','unfinished_scans','unknown_jobs','unreviewed_recovery_jobs']
      .every(key=>integer(c[key])), 'database_controls');
  check(['enabled_businesses','schedules','unfinished','unfinished_scans'].every(key=>c[key]===0), 'database_controls');
  // Unresolved historical jobs can coexist with idle controls. They require
  // separate review, and the public result never exports individual rows.
  return { unknownJobs:c.unknown_jobs, unreviewedRecoveryJobs:c.unreviewed_recovery_jobs };
}
function releaseRecord(rows, version, commit) {
  check(rows.length===1 && typeof rows[0].details_json==='string' &&
    Buffer.byteLength(rows[0].details_json)<=65536, 'release_record');
  let r;
  try { r=JSON.parse(rows[0].details_json); } catch { check(false,'release_record'); }
  check(object(r) && r.schemaVersion===1 && r.environment==='staging' && r.state==='passed' &&
    r.scansPaused===true && r.commit===commit && r.deployedVersion===version &&
    naturalId(r.runId) && naturalId(r.runAttempt) && sha(r.artifactDigest) &&
    !Object.hasOwn(r,'restoration') && ['empty','grid','selectors'].includes(r.smokeCoverage) &&
    rows[0].id===`release-${r.runId}-${r.runAttempt}-staging`, 'release_record');
  return { runId:r.runId, runAttempt:r.runAttempt, commit:r.commit, artifactDigest:r.artifactDigest, smokeCoverage:r.smokeCoverage,
    // Private comparison only: final readback must detect any journal drift.
    recordDigest:createHash('sha256').update(rows[0].details_json).digest('hex') };
}
async function verifyReleaseMetadata(record, token, fetcher, initialPause = false) {
  const get = async path => {
    const response=await fetcher(`https://api.github.com/repos/${repository}/${path}`, {
      method:'GET', redirect:'error', signal:AbortSignal.timeout(15000),
      headers:{ Authorization:`Bearer ${token}`,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28' },
    });
    check(response.ok,'release_artifacts'); return response.json();
  };
  const workflow=await get('actions/workflows/release.yml');
  check(integer(workflow.id) && workflow.id>0 && workflow.name==='Release' &&
    workflow.path==='.github/workflows/release.yml' && workflow.state==='active','release_artifacts');
  const run=await get(`actions/runs/${record.runId}`);
  check(matchesId(run.id,record.runId) && matchesId(run.run_attempt,record.runAttempt) &&
    run.workflow_id===workflow.id && run.name==='Release' && run.path==='.github/workflows/release.yml' &&
    run.status==='completed' && run.conclusion==='success' && run.head_branch==='main' &&
    run.head_sha===record.commit && ['push','workflow_dispatch'].includes(run.event) &&
    run.repository?.full_name===repository && run.head_repository?.full_name===repository,'release_artifacts');
  if (initialPause) {
    const jobs = await get(`actions/runs/${record.runId}/attempts/${record.runAttempt}/jobs?per_page=100`);
    check(jobs.total_count === 3 && Array.isArray(jobs.jobs) && jobs.jobs.length === 3 &&
      ['build','staging','production'].every(name => jobs.jobs.filter(job => job.name === name &&
        integer(job.id) && job.id>0 && matchesId(job.run_id,record.runId) && job.head_sha===record.commit &&
        (job.run_attempt===undefined || matchesId(job.run_attempt,record.runAttempt)) &&
        job.status === 'completed' && job.conclusion === 'success').length === 1), 'release_artifacts');
    check(new Set(jobs.jobs.map(job=>job.id)).size===3,'release_artifacts');
  }
  // Only metadata. Exact sealed artifact/receipt bytes are not downloaded or
  // claimed as evidence by this readiness path.
  const list=await get(`actions/runs/${record.runId}/artifacts?per_page=100`);
  check(integer(list.total_count) && list.total_count>0 && list.total_count<=100 &&
    Array.isArray(list.artifacts) && list.artifacts.length===list.total_count,'release_artifacts');
  if(initialPause) check(list.total_count===3 && new Set(list.artifacts.map(item=>item.id)).size===3 &&
    integer(run.repository?.id) && run.repository.id>0 && run.head_repository?.id===run.repository.id &&
    list.artifacts.every(item=>matchesId(item.workflow_run?.id,record.runId) &&
      item.workflow_run.head_branch==='main' && item.workflow_run.head_sha===record.commit &&
      item.workflow_run.repository_id===run.repository.id && item.workflow_run.head_repository_id===run.repository.id),
    'release_artifacts');
  for(const kind of ['release','staging','production']) {
    const name=`tallyman-${kind}-${record.commit}-${record.runAttempt}`;
    const matches=list.artifacts.filter(item=>item.name===name);
    check(matches.length===1 && matches[0].expired===false && integer(matches[0].id) &&
      matches[0].id>0, 'release_artifacts');
  }
}
function summarizeUsage(observation) {
  const metrics=Object.values(observation.metrics);
  return {
    measuredMetrics:metrics.filter(m=>m.quality==='measured').length,
    estimatedMetrics:metrics.filter(m=>m.quality==='estimated').length,
    partialMetrics:metrics.filter(m=>m.coverage==='partial').length,
    unknownMetrics:metrics.filter(m=>m.quality==='unknown').length,
    queueOperations:observation.metrics.queueOperations.reason??'estimated_partial',
    accountQueueOperations:observation.metrics.accountQueueOperations.reason??'estimated_partial',
    quotaHeadroom:'not_qualified',
  };
}

/** Synthetic adapter injection for tests only; CLI accepts no arguments except readiness. */
async function observeReadiness({ env=process.env, api, ghFetch=fetch, statusFetch=fetch, analyticsFetch=fetch,
  now=()=>Math.floor(Date.now()/1000), load=()=>loadManifests(join(root,'infra/environments'),'staging') }={}, initialPause = false, custody = false, qualification=false) {
  const strict=initialPause||custody;
  const protectOriginal=qualification?verifyArchiveQualificationProtection:verifyCustodyProtection;
  const operation=initialPause?'initial-pause':'staging-readiness';
  const identity=await phase('source',async()=>{
    if(custody)return protectOriginal(env,ghFetch);
    const id=initialPause?initialPauseContext(env):stagingReadinessContext(env);
    await verifyProtection({environment:'staging',token:env.GH_TOKEN,fetcher:ghFetch,context:env,operation});
    return id;
  });
  const {state,peer,accountId,token,ownerEmail,clientId,clientSecret}=await phase('configuration',async()=>{
    check(!Object.keys(env).some(k=>k.toUpperCase().startsWith('DATAFORSEO')), 'configuration');
    const credential=deploymentCredentials(env), {state,peer}=await load();
    check(state.environment==='staging' && peer.environment==='production' &&
      typeof env.ACCESS_SERVICE_TOKEN_ID==='string' && env.ACCESS_SERVICE_TOKEN_ID.trim() &&
      typeof env.ACCESS_SERVICE_TOKEN_SECRET==='string' && env.ACCESS_SERVICE_TOKEN_SECRET.trim(), 'configuration');
    return {...credential,state,peer,clientId:env.ACCESS_SERVICE_TOKEN_ID,clientSecret:env.ACCESS_SERVICE_TOKEN_SECRET};
  });
  const connection=api??new CloudflareAPI(token);
  // Existing deployment/queue/usage validators cannot write through this
  // facade. Only fixedRead may use the D1 query POST defined above.
  const reads=Object.freeze({
    get:path=>connection.get(path), list:(path,query)=>connection.list(path,query),
    request:(method,path,body,query)=>{
      check(method==='GET' && body===undefined,'usage');
      return connection.request('GET',path,undefined,query);
    },
  });
  const inspect=async()=>{
    const result=await inspectDeployment(reads,accountId,state,peer,{after:true,commit:identity.commit,ownerEmail,clientId,nowMs:now()*1000});
    check(result.hardOff && typeof result.version==='string' && result.secretNames.length===0,'deployment');
    const settings=await reads.get(`/accounts/${accountId}/workers/scripts/${state.workerName}/settings`);
    check(Array.isArray(settings.bindings) && !settings.bindings.some(b=>
      b.name.toUpperCase().startsWith('DATAFORSEO') || b.name==='STAGING_BENCHMARK_UNTIL' || b.name==='FIXTURE_SCENARIO'), 'deployment');
    return result.version;
  };
  const version=await phase('deployment',inspect);
  const queue=await phase('queue_inventory',()=>inspectFixtureQueue({api:reads,accountId,state,allowUnknownPause:true}));
  if(initialPause) check(queue.currentPaused===null,'queue_inventory');
  if(custody)check(queue.currentPaused===true,'queue_inventory');
  const inventory=await phase('database_inventory',async()=>{
    const expected=await schemaInventory();
    const objects=normalizeInventory(await fixedRead(connection,accountId,state,'schema'));
    const migrations=await fixedRead(connection,accountId,state,'migrations');
    check(same(objects,expected.objects) && same(migrations.map(row=>row.name),expected.paths),'database_inventory');
    return { migrationCount:expected.paths.length,indexCount:objects.filter(row=>row.type==='index').length };
  });
  const controls=await phase('database_controls',async()=>validateControls(await fixedRead(connection,accountId,state,'controls')));
  if(strict) check(controls.unknownJobs===0 && controls.unreviewedRecoveryJobs===0,'database_controls');
  const record=await phase('release_record',async()=>releaseRecord(await fixedRead(connection,accountId,state,'release',[version]),version,identity.commit));
  await phase('release_artifacts',()=>verifyReleaseMetadata(record,env.GH_TOKEN,ghFetch,strict));
  const health=await phase('authenticated_status',()=>checkHealth({
    TALLYMAN_ENVIRONMENT:'staging', ACCESS_SERVICE_TOKEN_ID:clientId, ACCESS_SERVICE_TOKEN_SECRET:clientSecret,
  },statusFetch,now()*1000,{commit:identity.commit,schemaVersion:String(inventory.migrationCount)}));
  if(strict) check(health.ok===true && health.alerts.length===0,'authenticated_status');
  const epochTarget=async()=>{
    const service=await reads.get(`/accounts/${accountId}/workers/services/${state.workerName}`);
    const script=service?.default_environment?.script;
    check(service?.id===state.workerName&&script?.id===state.workerName&&Array.isArray(script.tags)&&script.tags.length===1&&script.tags[0]===state.ownership.marker,'deployment');
    const target={environment:'staging',accountId,workerName:state.workerName,workerTag:script.tag,ownershipMarker:state.ownership.marker,databaseId:state.database.id,queueId:state.queue.id};
    const targetDigest=deriveEpochTargetDigest(target);
    check(env.TALLYMAN_STAGING_GATE_HOLD==='unclaimed-v1','database_controls');
    await verifyOrdinaryEpochGuard({hold:env.TALLYMAN_STAGING_GATE_HOLD,target,query:async(sql,params)=>{
      const r=await connection.request('POST',`/accounts/${accountId}/d1/database/${state.database.id}/query`,{sql,params});
      check(r?.success===true&&Array.isArray(r.result)&&r.result.length===1&&r.result[0].success===true&&Array.isArray(r.result[0].results),'database_inventory');
      return r.result[0].results;
    }});
    return {target,targetDigest};
  };
  const epoch=custody?await phase('database_controls',epochTarget):null;
  const observation=strict?null:await phase('usage',()=>captureUsage({
    api:reads,accountId,manifest:state,peer,now,queueAnalytics:{token,fetcher:analyticsFetch},
  }));
  await phase('final_readback',async()=>{
    check(await inspect()===version,'final_readback');
    const finalQueue=await inspectFixtureQueue({api:reads,accountId,state,allowUnknownPause:true});
    check(same(finalQueue,queue),'final_readback');
    check(same(validateControls(await fixedRead(connection,accountId,state,'controls')),controls),'final_readback');
    check(same(releaseRecord(await fixedRead(connection,accountId,state,'release',[version]),version,identity.commit),record),'final_readback');
    if(custody){
      check(same(await epochTarget(),epoch),'database_controls');
      check(same(await protectOriginal(env,ghFetch),identity),'source');
    }else await verifyProtection({environment:'staging',token:env.GH_TOKEN,fetcher:ghFetch,context:env,operation});
  });
  if(strict) return {
    ...(custody?{...epoch,repositoryId:identity.repositoryId}:{}),
    source:{ commit:record.commit,runId:record.runId,runAttempt:record.runAttempt,artifactDigest:record.artifactDigest,versionId:version },
    recordDigest:record.recordDigest, state, peer, accountId, queue:queue.stableConfig, controls,
  };
  return {
    ok:true, operation:'staging_readiness', activationReady:false, source:'current_main_verified',
    deployment:'paused_original_release', releaseArtifacts:'metadata_available_not_downloaded',
    isolation:'verified_staging_bindings_and_policies', queue:'owned_configuration_verified',
    queueDelivery:queue.currentPaused===null?'unknown':queue.currentPaused?'paused':'unpaused', database:'paused_idle_inventory_match',
    ...inventory,...controls, authenticatedStatus:'paused_current_release', healthAlertCount:health.alerts.length,
    usage:summarizeUsage(observation), durableEvidence:'not_created', deployedAcceptance:'not_evaluated',
  };
}
// The public readiness entrypoint never returns private source or Queue fields.
export async function readiness(options) { return observeReadiness(options, false); }
// In-process protected initial-pause runner only; separate strict workflow context.
export async function initialPauseReadiness(options) { return observeReadiness(options, true); }
export async function custodyReadiness(options) { return observeReadiness(options, false, true); }
export async function archiveQualificationReadiness(options) { return observeReadiness(options, false, true, true); }
export async function main(argv=process.argv.slice(2),env=process.env) {
  check(argv.length===1 && argv[0]==='readiness','source');
  return readiness({env});
}
if(isMain(import.meta)) main().then(result=>console.log(JSON.stringify(result))).catch(error=>{
  // Whitelist stages chosen by this source. Never print API errors, SQL, IDs,
  // credentials, private data, names or stack traces.
  const stage=error instanceof ReadinessError && failureStages.includes(error.stage)?error.stage:'internal';
  console.error(JSON.stringify({ok:false,operation:'staging_readiness',activationReady:false,failedStage:stage}));
  process.exitCode=1;
});
