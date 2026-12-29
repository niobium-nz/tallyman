import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile,writeFile,readdir } from 'node:fs/promises';
import { setupCalibrationLifecycle } from './lifecycle-helpers.mjs';
import { prepareCalibration } from '../../scripts/calibration/control.mjs';
import { startCalibration } from '../../scripts/calibration/start.mjs';
import { stopCalibration } from '../../scripts/calibration/stop.mjs';

test('preparation uses one guarded transaction, exact three jobs and no provider secret access',async t=>{
  const f=await setupCalibrationLifecycle(t),result=await prepareCalibration(f.options);
  assert.equal(result.state,'prepared');assert.equal(f.remote.secretReads,0);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM jobs').get().n,3);
  assert.equal(f.db.prepare('SELECT SUM(reserved_microusd) n FROM scans').get().n,7500);
  assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused,1);
  assert.equal(f.remote.bindings.find(row=>row.name==='SCANS_ENABLED').text,'false');
  assert.equal(f.remote.writes.length,1);assert.deepEqual(f.remote.schedules,[]);
});
test('activation synchronizes one protected secret and enables only the approved ordinary cohort',async t=>{
  const f=await setupCalibrationLifecycle(t,{prepared:true}),result=await startCalibration(f.startOptions);
  assert.equal(result.state,'active');assert.equal(f.remote.secretReads,1);
  assert.equal(f.remote.writes.filter(kind=>kind==='secret').length,1);
  assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused,0);
  assert.equal(f.db.prepare('SELECT SUM(enabled) n FROM businesses').get().n,1);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM schedules').get().n,0);
  assert.equal(f.db.prepare("SELECT enabled FROM spending_phases WHERE id='production'").get().enabled,0);
  assert.deepEqual(f.remote.schedules,[{cron:'*/15 * * * *'}]);
  assert.equal(f.db.prepare('SELECT SUM(paid_attempts) n FROM jobs').get().n,0);
});
test('owned stop preserves pending jobs and reservations while confirming both stops and zero Cron',async t=>{
  const f=await setupCalibrationLifecycle(t,{active:true}),before=f.db.prepare('SELECT * FROM jobs ORDER BY id').all();
  const result=await stopCalibration(f.stopOptions);
  assert.equal(result.scansPaused,true);assert.equal(result.workerHardOff,true);
  assert.deepEqual(f.db.prepare('SELECT * FROM jobs ORDER BY id').all(),before);
  assert.equal(f.db.prepare('SELECT SUM(reserved_microusd) n FROM scans').get().n,7500);
  assert.deepEqual(f.remote.schedules,[]);assert.equal(f.remote.secretReads,1);
});

test('failed gate and real synthetic evidence reject preparation before cloud or credential access',async t=>{
  const f=await setupCalibrationLifecycle(t);f.remote.gatePassed=false;
  await assert.rejects(prepareCalibration(f.options),{code:'calibration_free_gate_not_passed'});
  const options={...f.options};delete options.verifyGateEvidence;
  await assert.rejects(prepareCalibration(options));
  assert.deepEqual(f.remote.writes,[]);assert.equal(f.remote.secretReads,0);assert.equal(f.remote.reads,0);
});
test('changed gate or source blocks activation without synchronizing credentials',async t=>{
  const f=await setupCalibrationLifecycle(t,{prepared:true}),writes=[...f.remote.writes];
  f.remote.gatePassed=false;await assert.rejects(startCalibration(f.startOptions));
  f.remote.gatePassed=true;f.remote.version=f.remote.latest='00000000-0000-4000-8000-000000000099';
  await assert.rejects(startCalibration(f.startOptions));
  assert.deepEqual(f.remote.writes,writes);assert.equal(f.remote.secretReads,0);
});
test('atomic preparation race cannot reserve jobs or manufacture approval',async t=>{
  const f=await setupCalibrationLifecycle(t);
  f.remote.beforeMutation=kind=>{if(kind==='prepare')f.db.exec('UPDATE operational_control SET scans_paused=0');};
  await assert.rejects(prepareCalibration(f.options));
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM scans').get().n,0);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE event_type='calibration_approved'").get().n,0);
  assert.equal(f.remote.secretReads,0);
});
test('accepted preparation response loss remains reserved and cannot be replayed from a fresh directory',async t=>{
  const f=await setupCalibrationLifecycle(t);f.remote.ambiguous='prepare';
  await assert.rejects(prepareCalibration(f.options));
  assert.equal(f.db.prepare('SELECT SUM(reserved_microusd) n FROM scans').get().n,7500);
  f.remote.ambiguous=null;await assert.rejects(prepareCalibration({...f.options,outputDir:join(f.dir,'prepare-again')}));
  assert.deepEqual(f.remote.writes,['prepare']);assert.equal(f.remote.secretReads,0);
});
for(const phase of ['calibration_activation_intent','secret','calibration_secret_synced','calibration_switch_intent',
  'enable-worker','calibration_worker_enabled','calibration_active','install-cron','calibration_dispatcher_installed'])
test(`ambiguous ${phase} is never retried and leaves collection contained`,async t=>{
  const f=await setupCalibrationLifecycle(t,{prepared:true});f.remote.ambiguous=phase;
  await assert.rejects(startCalibration(f.startOptions));
  assert.equal(f.remote.writes.filter(kind=>kind===phase).length,1);
  assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused,1);
  assert.equal(f.db.prepare('SELECT SUM(paid_attempts) n FROM jobs').get().n,0);
  assert.equal(f.db.prepare('SELECT SUM(reserved_microusd) n FROM scans').get().n,7500);
  f.remote.ambiguous=null;const writes=[...f.remote.writes];
  await assert.rejects(startCalibration({...f.startOptions,outputDir:join(f.dir,'start-again')}));
  assert.deepEqual(f.remote.writes,writes);
});
test('private receipts never contain the provider credential and altered receipts cannot activate',async t=>{
  const f=await setupCalibrationLifecycle(t,{active:true});
  async function inspect(directory){for(const item of await readdir(directory,{withFileTypes:true})){
    if(item.isDirectory())await inspect(join(directory,item.name));else if(item.name.endsWith('.json')){
      const text=await readFile(join(directory,item.name),'utf8');assert.ok(!text.includes(f.credential));
      assert.ok(!text.includes('SYNTHETIC-PASSWORD'));
    }
  }}
  await inspect(join(f.dir,'prepare'));await inspect(join(f.dir,'start'));
  const prepared=await f.read('result.json');prepared.plan.expected.reservedMicrousd=0;
  await writeFile(f.preparedFile,JSON.stringify(prepared));const writes=[...f.remote.writes];
  await assert.rejects(startCalibration({...f.startOptions,outputDir:join(f.dir,'altered-start')}));
  assert.deepEqual(f.remote.writes,writes);
});
test('an immediate consumer pause after Cron installation cannot be reported as active',async t=>{
  const f=await setupCalibrationLifecycle(t,{prepared:true});
  f.remote.afterMutation=kind=>{if(kind==='install-cron')f.db.exec("UPDATE operational_control SET scans_paused=1,reason='provider_cost'");};
  await assert.rejects(startCalibration(f.startOptions),{code:'calibration_paused_during_activation'});
  assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused,1);
  assert.equal(f.remote.bindings.find(row=>row.name==='SCANS_ENABLED').text,'false');
  assert.deepEqual(f.remote.schedules,[]);
  await assert.rejects(f.read('result.json','start'),{code:'ENOENT'});
});
