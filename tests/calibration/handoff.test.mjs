import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile,stat,writeFile } from 'node:fs/promises';
import { setupCalibrationLifecycle } from './lifecycle-helpers.mjs';
import { authorizeCalibration,loadSecretSyncContext,syncCalibrationSecret,validateAuthorization } from '../../scripts/calibration/handoff.mjs';
import { loadPreparedCalibration,prepareCalibration } from '../../scripts/calibration/control.mjs';
import { CPU_RECORD_ID } from '../../src/worker/usage.ts';
const syncOptions=(f,extra={})=>({...f.syncOptions,outputDir:undefined,...extra});
const phases=f=>f.db.prepare("SELECT event_type FROM audit_events WHERE event_type LIKE 'calibration_%' ORDER BY created_at,id").all().map(r=>r.event_type);
const stopped=f=>{
  assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused,1);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM businesses WHERE enabled<>0').get().n,0);
  assert.equal(f.db.prepare('SELECT SUM(paid_attempts) n FROM jobs').get().n,0);
  assert.equal(f.db.prepare('SELECT SUM(reserved_microusd) n FROM scans').get().n,7500);
  assert.equal(f.remote.bindings.find(row=>row.name==='SCANS_ENABLED').text,'false');assert.deepEqual(f.remote.schedules,[]);
};
test('authorization retains private source association without reading secret or changing Worker',async t=>{
  const f=await setupCalibrationLifecycle(t,{prepared:true}),version=f.remote.version;
  const result=await authorizeCalibration(f.authorizeOptions);
  assert.equal(result.state,'authorized');assert.equal(result.scansPaused,true);assert.equal(result.workerHardOff,true);
  assert.deepEqual(result.authorization.prepared,f.prepared);
  assert.equal(result.authorization.expiresAt-result.authorization.createdAt,900);assert.equal(result.authorization.cpuSnapshot,null);
  const c=await loadPreparedCalibration(f.startOptions,{activation:true});
  assert.deepEqual(validateAuthorization(c,result.authorizationRow,{requireFresh:true}),result.authorization);
  assert.equal(f.remote.secretReads,0);assert.equal(f.remote.version,version);
  assert.deepEqual(f.remote.writes,['prepare','calibration_activation_intent']);stopped(f);
  assert.equal((await stat(join(f.dir,'authorize'))).mode&0o077,0);
  assert.equal((await stat(join(f.dir,'authorize','result.json'))).mode&0o077,0);
  assert.ok(!(await readFile(join(f.dir,'authorize','result.json'),'utf8')).includes(f.credential));
});
test('sync needs no local proof files, writes secret once and retains both stops',async t=>{
  const f=await setupCalibrationLifecycle(t,{authorized:true});
  for(const file of [f.options.evidenceFile,f.options.providerProofFile,f.options.providerReviewFile,f.options.headroomFile])await writeFile(file,'unreadable private proof');
  const options=syncOptions(f,{outputDir:join(f.dir,'sync-private')}),before=await loadSecretSyncContext(options);
  assert.equal(f.remote.secretReads,0);assert.equal(before.authorizationDigest.length,64);
  assert.deepEqual(await syncCalibrationSecret(options),{ok:true,secretSynced:true,scansPaused:true,workerHardOff:true});
  assert.equal(f.remote.secretReads,1);assert.equal(f.remote.writes.filter(v=>v==='secret').length,1);
  assert.deepEqual(phases(f),['calibration_approved','calibration_activation_intent','calibration_secret_sync_intent','calibration_secret_synced']);stopped(f);
  const receipt=JSON.parse(await readFile(join(f.dir,'sync-private','result.json'),'utf8'));
  assert.equal(receipt.secret.beforeVersion,f.prepared.sourceVersion);assert.equal(receipt.secret.version,f.remote.version);
  assert.equal(receipt.attempt.authorizationDigest,before.authorizationDigest);
  assert.equal((await stat(join(f.dir,'sync-private','result.json'))).mode&0o077,0);assert.ok(!JSON.stringify(receipt).includes(f.credential));
  await assert.rejects(syncCalibrationSecret(syncOptions(f)));assert.equal(f.remote.secretReads,1);
  assert.equal(f.remote.writes.filter(v=>v==='secret').length,1);
});

test('authorization requires a passed gate, quiescence, untouched state and bounded expiry',async t=>{
  for(const mutate of [f=>{f.remote.gatePassed=false;},f=>{f.authorizeOptions.quiescenceVerified=false;},
    f=>{f.authorizeOptions.expiresAt=f.remote.now;},f=>{f.authorizeOptions.expiresAt=f.remote.now+901;},
    f=>f.db.exec('UPDATE jobs SET last_enqueued_at=1800000000'),f=>f.db.exec('UPDATE operational_control SET scans_paused=0')]){
    const f=await setupCalibrationLifecycle(t,{prepared:true});mutate(f);await assert.rejects(authorizeCalibration(f.authorizeOptions));
    assert.equal(f.remote.secretReads,0);assert.deepEqual(phases(f),['calibration_approved']);assert.equal(f.remote.writes.includes('secret'),false);
  }
});
test('the approval cannot be overwritten or renewed by reauthorization',async t=>{
  const f=await setupCalibrationLifecycle(t,{authorized:true});
  await assert.rejects(authorizeCalibration({...f.authorizeOptions,outputDir:join(f.dir,'authorize-again')}));
  assert.deepEqual(phases(f),['calibration_approved','calibration_activation_intent']);assert.equal(f.remote.secretReads,0);
});
test('expired authorization is readable for ownership but cannot synchronize',async t=>{
  const f=await setupCalibrationLifecycle(t,{authorized:true}),c=await loadPreparedCalibration(f.startOptions);
  const row=JSON.parse(JSON.stringify(f.db.prepare("SELECT * FROM audit_events WHERE event_type='calibration_activation_intent'").get()));
  f.remote.now=JSON.parse(row.details_json).expiresAt;
  assert.equal(validateAuthorization(c,row).approvalId,f.request.approvalId);
  assert.throws(()=>validateAuthorization(c,row,{requireFresh:true}),/expired/);
  await assert.rejects(loadSecretSyncContext(syncOptions(f)),/expired/);assert.equal(f.remote.secretReads,0);
});
test('the read-only loader enforces source Release and executing workflow provenance',async t=>{
  const f=await setupCalibrationLifecycle(t,{authorized:true});
  for(const override of [{sourceRelease:{runId:'other',runAttempt:'1'}},
    {sourceRelease:{...f.syncOptions.sourceRelease,runAttempt:'2'}},
    {workflow:{...f.syncOptions.workflow,commit:'f'.repeat(40)}},{workflow:{...f.syncOptions.workflow,runId:123}},
    {workflow:{...f.syncOptions.workflow,extra:true}},{sourceRelease:undefined}])
    await assert.rejects(loadSecretSyncContext(syncOptions(f,override)),/workflow_mismatch/);
  assert.equal(f.remote.secretReads,0);assert.equal(f.remote.writes.includes('secret'),false);
});

test('changed source, CPU, jobs, controls and Queue refuse before claim or secret access',async t=>{
  for(const mutate of [f=>f.db.prepare('UPDATE audit_events SET created_at=created_at+1 WHERE id=?').run(f.source.id),
    f=>f.db.prepare("INSERT INTO audit_events VALUES(?,'usage_cpu_signal','usage',?,'{}')").run(CPU_RECORD_ID,f.remote.now),
    f=>f.db.exec("UPDATE jobs SET state='claimed',claim_token='other',lease_until=1800000100"),
    f=>f.db.exec('UPDATE operational_control SET scans_paused=0'),f=>f.db.exec('UPDATE recovery_control SET active=1'),
    f=>{f.remote.queue.settings.delivery_paused=true;},f=>{f.remote.schedules=[{cron:'*/15 * * * *'}];},
    f=>{f.remote.bindings.find(row=>row.name==='SCANS_ENABLED').text='true';}]){
    const f=await setupCalibrationLifecycle(t,{authorized:true});mutate(f);
    await assert.rejects(syncCalibrationSecret(syncOptions(f)));assert.equal(f.remote.secretReads,0);
    assert.equal(phases(f).includes('calibration_secret_sync_intent'),false);
  }
});
test('a race at the atomic claim rolls back and never accesses the secret',async t=>{
  const f=await setupCalibrationLifecycle(t,{authorized:true});
  f.remote.beforeMutation=kind=>{if(kind==='calibration_secret_sync_intent')f.db.exec("UPDATE operational_control SET reason='raced'");};
  await assert.rejects(syncCalibrationSecret(syncOptions(f)));
  assert.equal(phases(f).includes('calibration_secret_sync_intent'),false);assert.equal(f.remote.secretReads,0);stopped(f);
});
test('a lost claim response consumes the attempt without sending a secret',async t=>{
  const f=await setupCalibrationLifecycle(t,{authorized:true});f.remote.ambiguous='calibration_secret_sync_intent';
  await assert.rejects(syncCalibrationSecret(syncOptions(f)));
  assert.equal(phases(f).includes('calibration_secret_sync_intent'),true);assert.equal(f.remote.secretReads,0);
  f.remote.ambiguous=null;await assert.rejects(syncCalibrationSecret(syncOptions(f)));
  assert.equal(f.remote.secretReads,0);assert.equal(f.remote.writes.filter(v=>v==='calibration_secret_sync_intent').length,1);stopped(f);
});
test('a lost secret response never retries or invents a confirmed version',async t=>{
  const f=await setupCalibrationLifecycle(t,{authorized:true});f.remote.ambiguous='secret';
  await assert.rejects(syncCalibrationSecret(syncOptions(f)));
  assert.equal(phases(f).includes('calibration_secret_synced'),false);assert.equal(f.remote.secretReads,1);
  f.remote.ambiguous=null;await assert.rejects(syncCalibrationSecret(syncOptions(f)));
  assert.equal(f.remote.writes.filter(v=>v==='secret').length,1);assert.equal(f.remote.secretReads,1);stopped(f);
});
test('successful secret readback is journaled when expiry passes during the PUT',async t=>{
  const f=await setupCalibrationLifecycle(t,{authorized:true});
  const auth=JSON.parse(f.db.prepare("SELECT details_json FROM audit_events WHERE event_type='calibration_activation_intent'").get().details_json);
  f.remote.now=auth.expiresAt-2;
  f.remote.afterMutation=kind=>{if(kind==='secret')f.remote.now=auth.expiresAt+1;};
  assert.equal((await syncCalibrationSecret(syncOptions(f))).secretSynced,true);
  assert.equal(phases(f).at(-1),'calibration_secret_synced');assert.equal(f.remote.writes.filter(v=>v==='secret').length,1);stopped(f);
});

test('authorization above the 65536-byte journal ceiling is refused before insertion',async t=>{
  const f=await setupCalibrationLifecycle(t);
  // A legal binding inventory below its own 64 KiB limit is repeated in the
  // authorization and embedded preparation receipt, so the journal must check its total bytes.
  f.remote.bindings.push({name:'UNUSED_SYNTHETIC_VALUE',type:'plain_text',text:'x'.repeat(40000)});
  await prepareCalibration(f.options);
  await assert.rejects(authorizeCalibration(f.authorizeOptions),/authorization_invalid/);
  assert.deepEqual(phases(f),['calibration_approved']);assert.equal(f.remote.secretReads,0);
  const body=' '.repeat(65537),c=await loadPreparedCalibration(f.startOptions);
  assert.throws(()=>validateAuthorization(c,{details_json:body}),/authorization_invalid/);
});
test('expired or changed CPU after a confirmed claim cannot reach secret access',async t=>{
  for(const kind of ['expiry','cpu']){
    const f=await setupCalibrationLifecycle(t,{authorized:true});
    const auth=JSON.parse(f.db.prepare("SELECT details_json FROM audit_events WHERE event_type='calibration_activation_intent'").get().details_json);
    f.remote.afterMutation=value=>{
      if(value!=='calibration_secret_sync_intent')return;
      if(kind==='expiry')f.remote.now=auth.expiresAt;
      else f.db.prepare("INSERT INTO audit_events VALUES(?,'usage_cpu_signal','usage',?,'{}')").run(CPU_RECORD_ID,f.remote.now);
    };
    await assert.rejects(syncCalibrationSecret(syncOptions(f)));assert.equal(f.remote.secretReads,0);
    assert.equal(phases(f).includes('calibration_secret_sync_intent'),true);assert.equal(f.remote.writes.includes('secret'),false);stopped(f);
  }
});
test('malformed credential after the claim is consumed without a PUT or disclosure',async t=>{
  const f=await setupCalibrationLifecycle(t,{authorized:true});
  Object.defineProperty(f.env,'DATAFORSEO_APIKEY_BASE64',{value:'not a credential',enumerable:true,configurable:true});
  await assert.rejects(syncCalibrationSecret(syncOptions(f)),/credential_shape_invalid/);
  assert.equal(phases(f).includes('calibration_secret_sync_intent'),true);assert.equal(f.remote.writes.includes('secret'),false);
  await assert.rejects(syncCalibrationSecret(syncOptions(f)));stopped(f);
});
test('duplicate authorization rows are rejected rather than selecting one',async t=>{
  const f=await setupCalibrationLifecycle(t,{authorized:true});
  f.db.prepare(`INSERT INTO audit_events SELECT id||'-duplicate',event_type,subject_id,created_at,details_json
    FROM audit_events WHERE event_type='calibration_activation_intent'`).run();
  await assert.rejects(loadSecretSyncContext(syncOptions(f)),/authorization_missing/);assert.equal(f.remote.secretReads,0);
});
