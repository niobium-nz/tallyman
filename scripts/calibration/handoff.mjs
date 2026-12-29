// Private authorization crosses the local/Actions boundary through D1, never public artifacts.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { loadManifests } from '../release/artifact.mjs';
import { deploymentCredentials } from '../release/deploy.mjs';
import { RemoteOperations } from '../ops/control.mjs';
import { parseCpuSignal,sameUsageTarget,USAGE_MAX_BYTES } from '../../src/worker/usage.ts';
import { inspectCalibrationTarget } from './preflight.mjs';
import { inspectCalibrationState } from './state.mjs';
import { writePrivateJSON } from '../gates/private-files.mjs';
import { check,exact,digest,targetOf,approvalRow,phaseRow,insertJournal,confirmJournal,privateOutput,
  refreshApproval,loadPreparedCalibration,loadPreparedValue } from './control.mjs';
const root=fileURLToPath(new URL('../..',import.meta.url)), SECRET='DATAFORSEO_APIKEY_BASE64';
const sha=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const time=value=>Number.isSafeInteger(value)&&value>0;
const run=value=>typeof value==='string'&&/^\d{1,30}$/.test(value);
const AUTH_KEYS=['schemaVersion','operation','state','createdAt','approvalId','planDigest','target','sourceVersion','sourceBindings',
  'evidenceSha256','providerReviewSha256','providerProofSha256','quiescenceVerified','prepared','expiresAt','cpuSnapshot'];
const withSecret=bindings=>[...bindings.filter(row=>row.name!==SECRET),{name:SECRET,type:'secret_text'}];

/** Synchronous; expired authorizations remain inspectable for continuation/containment. */
export function validateAuthorization(c,row,{requireFresh=false}={}) {
  check(typeof requireFresh==='boolean'&&row&&typeof row.details_json==='string'&&Buffer.byteLength(row.details_json)<=65536,
    'calibration_authorization_invalid');
  let value;try{value=JSON.parse(row.details_json);}catch{check(false,'calibration_authorization_invalid');}
  check(exact(value,AUTH_KEYS)&&value.schemaVersion===1&&value.operation==='start_production_calibration'&&value.state==='intent'&&
    value.approvalId===c.plan.approvalId&&value.planDigest===c.run.planDigest&&same(value.target,targetOf(c))&&
    value.sourceVersion===c.run.sourceVersion&&same(value.sourceBindings,c.run.sourceBindings)&&same(value.prepared,c.run)&&
    value.evidenceSha256===c.run.evidenceSha256&&value.evidenceSha256===c.evidenceSha256&&
    sha(value.providerReviewSha256)&&sha(value.providerProofSha256)&&value.quiescenceVerified===true&&
    time(value.createdAt)&&value.createdAt>=c.run.completedAt&&value.createdAt<=c.now()&&time(value.expiresAt)&&
    value.expiresAt>value.createdAt&&value.expiresAt<=value.createdAt+900&&value.expiresAt<=c.plan.expected.deadlineAt-1200&&
    same(row,phaseRow(c,'activation-intent',value,value.createdAt)), 'calibration_authorization_invalid');
  check(value.cpuSnapshot===null||(typeof value.cpuSnapshot==='string'&&Buffer.byteLength(value.cpuSnapshot)<=USAGE_MAX_BYTES),
    'calibration_authorization_cpu_invalid');
  if(value.cpuSnapshot!==null){
    let signal;try{signal=parseCpuSignal(JSON.parse(value.cpuSnapshot),value.createdAt);}catch{check(false,'calibration_authorization_cpu_invalid');}
    check(sameUsageTarget(signal,targetOf(c))&&signal.reviewedAt!==null,'calibration_authorization_cpu_invalid');
  }
  if(requireFresh)check(c.now()<value.expiresAt,'calibration_authorization_expired');
  return value;
}
async function paused(c,journals,cpu,worker={version:c.run.sourceVersion,bindings:c.run.sourceBindings}) {
  const target=await inspectCalibrationTarget(c,{expectedVersion:worker.version,expectedBindings:worker.bindings});
  check(same(target.queueSnapshot,c.run.queueSnapshot),'calibration_queue_changed');
  const database=await inspectCalibrationState(c,{phase:'prepared',expectedCpu:cpu,expectedJournalRows:journals});
  return {worker:target,database};
}

/** Full gate validation stays local; this authorizes one secret write, never collection. */
export async function authorizeCalibration(options) {
  check(options.quiescenceVerified===true,'calibration_quiescence_review_required');
  const c=await loadPreparedCalibration(options,{activation:true}),journal=approvalRow(c.plan);
  const before=await paused(c,[journal]);
  const createdAt=c.now(),expiresAt=options.expiresAt??Math.min(createdAt+900,c.plan.expected.deadlineAt-1200);
  const authorization={schemaVersion:1,operation:'start_production_calibration',state:'intent',createdAt,
    approvalId:c.plan.approvalId,planDigest:c.run.planDigest,target:targetOf(c),sourceVersion:c.run.sourceVersion,
    sourceBindings:c.run.sourceBindings,evidenceSha256:c.evidenceSha256,providerReviewSha256:c.providerReviewSha256,
    providerProofSha256:c.providerProofSha256,quiescenceVerified:true,prepared:c.run,expiresAt,cpuSnapshot:before.database.cpuSnapshot};
  const row=phaseRow(c,'activation-intent',authorization,createdAt);validateAuthorization(c,row,{requireFresh:true});
  const output=await privateOutput(options.outputDir,['intent.json','result.json']);
  await writePrivateJSON(join(output,'intent.json'),authorization);
  await refreshApproval(c,options);
  const ready=await paused(c,[journal],authorization.cpuSnapshot);
  check(same(ready.worker,before.worker),'calibration_target_changed');validateAuthorization(c,row,{requireFresh:true});
  const result=await c.operator.batch([ready.database.guard,insertJournal(row)]);confirmJournal(result.at(-1),row);
  await paused(c,[journal,row],authorization.cpuSnapshot);
  const receipt={schemaVersion:1,operation:'authorize_calibration_secret_sync',state:'authorized',createdAt,completedAt:c.now(),
    authorization,authorizationRow:row,scansPaused:true,workerHardOff:true};
  await writePrivateJSON(join(output,'result.json'),receipt);return receipt;
}

/** Discover/rebuild the stored authorization without local proof files or provider credentials. */
export async function loadSecretSyncContext(options) {
  check(typeof options.approvalId==='string'&&/^[a-z0-9][a-z0-9-]{0,31}$/.test(options.approvalId),'calibration_sync_approval_invalid');
  const now=options.now??(()=>Math.floor(Date.now()/1000));check(typeof now==='function'&&time(now()),'calibration_clock_invalid');
  const {state}=await loadManifests(options.manifestDir??join(root,'infra/environments'),'production');
  const {accountId,token}=deploymentCredentials(options.env??process.env),api=options.api??new CloudflareAPI(token);
  const operator=new RemoteOperations({api,accountId,manifest:state,now});
  const rows=await operator.query(`SELECT id,event_type,subject_id,created_at,details_json FROM audit_events
    WHERE event_type='calibration_activation_intent' AND subject_id=? ORDER BY id LIMIT 2`,[options.approvalId]);
  check(rows.length===1&&typeof rows[0].details_json==='string'&&Buffer.byteLength(rows[0].details_json)<=65536,
    'calibration_sync_authorization_missing');
  let stored;try{stored=JSON.parse(rows[0].details_json);}catch{check(false,'calibration_authorization_invalid');}
  check(exact(stored,AUTH_KEYS)&&stored.approvalId===options.approvalId,'calibration_authorization_invalid');
  const c=await loadPreparedValue(stored.prepared,{...options,api,now},{activation:false});
  check(c.plan.approvalId===options.approvalId,'calibration_sync_approval_invalid');
  provenance(c,options);
  const authorization=validateAuthorization(c,rows[0],{requireFresh:true}),journals=[approvalRow(c.plan),rows[0]];
  const ready=await paused(c,journals,authorization.cpuSnapshot);
  return {...c,...ready,authorization,authorizationRow:rows[0],authorizationDigest:digest(authorization),journals};
}
function provenance(c,options) {
  const {workflow,sourceRelease}=options;
  check(exact(workflow,['commit','runId','runAttempt'])&&typeof workflow.commit==='string'&&/^[a-f0-9]{40}$/.test(workflow.commit)&&
    run(workflow.runId)&&typeof workflow.runAttempt==='string'&&/^\d{1,10}$/.test(workflow.runAttempt)&&
    exact(sourceRelease,['runId','runAttempt'])&&run(sourceRelease.runId)&&typeof sourceRelease.runAttempt==='string'&&/^\d{1,10}$/.test(sourceRelease.runAttempt)&&
    workflow.commit===c.release.commit&&sourceRelease.runId===c.release.runId&&sourceRelease.runAttempt===c.release.runAttempt,
  'calibration_sync_workflow_mismatch');
}
function secretValue(env) {
  check(!Object.keys(env).some(key=>key.startsWith('DATAFORSEO')&&key!==SECRET),'calibration_credential_shape_invalid');
  const value=env[SECRET];check(typeof value==='string'&&value.length>0&&value.length<=8192&&/^[A-Za-z0-9+/]+={0,2}$/.test(value),
    'calibration_credential_shape_invalid');
  const decoded=Buffer.from(value,'base64');check(decoded.toString('base64')===value&&decoded.every(byte=>byte>=0x20&&byte<0x7f),
    'calibration_credential_shape_invalid');
  const text=decoded.toString('ascii'),separator=text.indexOf(':');check(separator>0&&separator<text.length-1,'calibration_credential_shape_invalid');
  return value;
}

/** One insert-only claim and one secret PUT. Any lost response consumes this attempt. */
export async function syncCalibrationSecret(options) {
  const c=await loadSecretSyncContext(options);
  const output=options.outputDir===undefined?null:await privateOutput(options.outputDir,['intent.json','result.json']);
  const createdAt=c.now(),attempt={schemaVersion:1,operation:'attempt_calibration_secret_sync',createdAt,
    approvalId:c.plan.approvalId,planDigest:c.run.planDigest,authorizationDigest:c.authorizationDigest,
    sourceVersion:c.run.sourceVersion,workflow:structuredClone(options.workflow)};
  const row=phaseRow(c,'secret-sync-intent',attempt,createdAt);
  if(output)await writePrivateJSON(join(output,'intent.json'),attempt);
  validateAuthorization(c,c.authorizationRow,{requireFresh:true});provenance(c,options);
  const ready=await paused(c,c.journals,c.authorization.cpuSnapshot);
  check(same(ready.worker,c.worker),'calibration_target_changed');
  const claimed=await c.operator.batch([ready.database.guard,insertJournal(row)]);confirmJournal(claimed.at(-1),row);
  const journals=[...c.journals,row];
  // A successful/failed/ambiguous claim is never replayed. Verify everything again before reading the secret.
  validateAuthorization(c,c.authorizationRow,{requireFresh:true});
  await paused(c,journals,c.authorization.cpuSnapshot);
  const credential=secretValue(options.env??process.env);
  validateAuthorization(c,c.authorizationRow,{requireFresh:true});
  const response=await c.api.write('PUT',`${c.operator.worker}/secrets`,{name:SECRET,type:'secret_text',text:credential});
  check(response?.name===SECRET&&response.type==='secret_text','calibration_secret_write_unconfirmed');
  const worker=await inspectCalibrationTarget(c,{expectedBindings:withSecret(c.run.sourceBindings)});
  check(same(worker.queueSnapshot,c.run.queueSnapshot),'calibration_queue_changed');
  const secret={schemaVersion:1,operation:'sync_calibration_secret',createdAt:c.now(),approvalId:c.plan.approvalId,
    planDigest:c.run.planDigest,beforeVersion:c.run.sourceVersion,version:worker.version,bindings:worker.bindings};
  const secretRow=phaseRow(c,'secret-synced',secret,secret.createdAt);
  validateAuthorization(c,c.authorizationRow,{requireFresh:false});
  const saved=await paused(c,journals,c.authorization.cpuSnapshot,worker);
  const recorded=await c.operator.batch([saved.database.guard,insertJournal(secretRow)]);confirmJournal(recorded.at(-1),secretRow);
  await paused(c,[...journals,secretRow],c.authorization.cpuSnapshot,worker);
  if(output)await writePrivateJSON(join(output,'result.json'),{schemaVersion:1,operation:'sync_calibration_secret',state:'synced',
    createdAt,completedAt:c.now(),attempt,secret,scansPaused:true,workerHardOff:true});
  return {ok:true,secretSynced:true,scansPaused:true,workerHardOff:true};
}
