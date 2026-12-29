import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setupCalibrationLifecycle } from './lifecycle-helpers.mjs';
import { stopCalibration, validateStopLineage } from '../../scripts/calibration/stop.mjs';
import { loadPreparedCalibration } from '../../scripts/calibration/control.mjs';
import { CPU_RECORD_ID } from '../../src/worker/usage.ts';

async function setup(t,prefix=7) {
  const f = await setupCalibrationLifecycle(t,{active:true});
  const c = await loadPreparedCalibration(f.stopOptions), plan = c.plan;
  const phases = ['activation-intent','secret-sync-intent','secret-synced','switch-intent','worker-enabled','active','dispatcher-installed'];
  // Construct partial-start fixtures from genuine writer output; no result or ledger changes.
  for (const phase of phases.slice(prefix)) f.db.prepare('DELETE FROM audit_events WHERE id=?').run(`${plan.approvalJournalId}-${phase}`);
  const rows = f.db.prepare('SELECT id,event_type,subject_id,created_at,details_json FROM audit_events WHERE subject_id=? ORDER BY created_at,id')
    .all(plan.approvalId).map(row=>({...row}));
  const owned = validateStopLineage(c,rows);
  f.remote.version=f.remote.latest=owned.worker.version; f.remote.bindings=structuredClone(owned.worker.bindings);
  f.remote.schedules=owned.dispatcherInstalled?[{cron:'*/15 * * * *'}]:[];
  f.db.prepare('UPDATE businesses SET enabled=? WHERE id=?').run(Number(owned.active),plan.businessId);
  f.db.prepare('UPDATE operational_control SET scans_paused=?').run(Number(!owned.active));
  f.remote.writes=[];
  return {...f,c,rows,plan,run:c.run,options:f.stopOptions};
}
const count=(f,kind)=>f.remote.writes.filter(value=>value===kind).length;

test('stops an active calibration without credentials or fresh approval and preserves all work/accounting', async t => {
  const f = await setup(t), beforeJobs = f.db.prepare('SELECT * FROM jobs ORDER BY id').all();
  const beforeScans = f.db.prepare('SELECT * FROM scans').all(), beforeBudgets = f.db.prepare('SELECT * FROM monthly_budgets').all();
  const result = await stopCalibration(f.options);
  assert.equal(result.state,'stopped'); assert.equal(result.launchApproved,false); assert.equal(result.terminalJobs,0);
  assert.equal(result.workerVersion,f.remote.version); assert.equal(count(f,'disable-worker'),1); assert.equal(count(f,'remove-cron'),1);
  assert.deepEqual(f.remote.schedules,[]);
  assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused,1);
  assert.equal(f.db.prepare('SELECT enabled FROM businesses').get().enabled,0);
  assert.deepEqual(f.db.prepare('SELECT * FROM jobs ORDER BY id').all(),beforeJobs);
  assert.deepEqual(f.db.prepare('SELECT * FROM scans').all(),beforeScans);
  assert.deepEqual(f.db.prepare('SELECT * FROM monthly_budgets').all(),beforeBudgets);
  assert.equal(f.db.prepare("SELECT enabled FROM spending_phases WHERE id='production'").get().enabled,0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM schedules').get().n,0);
  assert.deepEqual(JSON.parse(await readFile(join(f.options.outputDir,'result.json'),'utf8')),result);
  const stopped = f.db.prepare("SELECT details_json FROM audit_events WHERE event_type='calibration_stopped'").get();
  assert.deepEqual(JSON.parse(stopped.details_json),result);
});

test('every confirmed partial-start prefix can be contained without assuming later phases happened', async t => {
  for (const prefix of [0,1,2,3,4,5,6]) {
    const f = await setup(t,prefix), result = await stopCalibration(f.options);
    assert.equal(result.state,'stopped'); assert.equal(count(f,'disable-worker'),prefix>=5?1:0); assert.equal(count(f,'remove-cron'),0);
    assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused,1);
    assert.equal(f.db.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get().n,7500);
  }
});

test('finish requires all three terminal jobs before any mutation', async t => {
  const f = await setup(t);
  await assert.rejects(stopCalibration(f.options,{ requireTerminal:true }),{ code:'calibration_not_terminal' });
  assert.deepEqual(f.remote.writes,[]);
});

test('unknown and failed results remain visible when finishing; no launch approval is created', async t => {
  const f = await setup(t);
  f.db.prepare("UPDATE jobs SET state='failed',paid_attempts=1,claim_token=id,lease_until=?,started_at=?,finished_at=?,error_code='provider_error'")
    .run(f.plan.createdAt+120,f.plan.createdAt+1,f.plan.createdAt+2);
  f.db.prepare("UPDATE jobs SET state='unknown',error_code='provider_timeout' WHERE id=?").run(f.plan.jobIds[0]);
  const before = f.db.prepare('SELECT * FROM jobs ORDER BY id').all();
  // The jobs may finish before ordinary finalization. Stop never invents a summary.
  const result = await stopCalibration(f.options,{ requireTerminal:true });
  assert.equal(result.terminalJobs,3); assert.equal(result.unknownJobs,1); assert.equal(result.failedJobs,2);
  assert.equal(result.launchApproved,false);
  assert.deepEqual(f.db.prepare('SELECT * FROM jobs ORDER BY id').all(),before);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM scan_summaries').get().n,0);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='release_approved'").get().n,0);
});

test('missing, conflicting or extra durable lineage is rejected before any mutation', async t => {
  for (const mode of ['gap','before-version','plan-digest','extra-field','extra-phase']) {
    const f=await setup(t), id=`${f.plan.approvalJournalId}-worker-enabled`;
    if(mode==='gap') f.db.prepare('DELETE FROM audit_events WHERE id=?').run(id);
    else if(mode==='extra-phase') f.db.prepare("INSERT INTO audit_events VALUES(?,'calibration_other',?,?,'{}')")
      .run(`${f.plan.approvalJournalId}-other`,f.plan.approvalId,f.remote.now);
    else {
      const value=JSON.parse(f.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(id).details_json);
      if(mode==='before-version') value.beforeVersion='00000000-0000-4000-8000-000000000099';
      if(mode==='plan-digest') value.planDigest='f'.repeat(64);
      if(mode==='extra-field') value.unapproved=true;
      f.db.prepare('UPDATE audit_events SET details_json=? WHERE id=?').run(JSON.stringify(value),id);
    }
    await assert.rejects(stopCalibration(f.options)); assert.deepEqual(f.remote.writes,[]);
  }
});

test('an ambiguous prior settings write cannot authorize adoption of an unjournaled Worker version', async t => {
  const f=await setup(t,3);
  f.remote.version=f.remote.latest='00000000-0000-4000-8000-000000000099';
  await assert.rejects(stopCalibration(f.options),{code:'calibration_worker_version_mismatch'});
  assert.deepEqual(f.remote.writes,[]);
  assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused,1);
});

test('an unrelated Cron or calibration cohort refuses containment mutations', async t => {
  for (const cron of [true,false]) {
    const f=await setup(t);
    if(cron) f.remote.schedules=[{cron:'45 * * * *'}];
    else f.db.exec("INSERT INTO businesses VALUES('other','Unrelated business',1)");
    await assert.rejects(stopCalibration(f.options)); assert.deepEqual(f.remote.writes,[]);
  }
});

test('a failed D1 attempt still independently hard-stops the known Worker and removes its Cron once', async t => {
  const f=await setup(t); let attempts=0;
  f.remote.beforeMutation=kind=>{if(kind==='calibration_stop_intent'){attempts++;throw new Error('synthetic D1 failure');}};
  await assert.rejects(stopCalibration(f.options),{code:'calibration_stop_incomplete_review_private_intent_no_retry'});
  assert.equal(attempts,1); assert.equal(count(f,'disable-worker'),1); assert.equal(count(f,'remove-cron'),1);
  assert.equal(f.remote.bindings.find(row=>row.name==='SCANS_ENABLED').text,'false');
  assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused,0);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='calibration_stopped'").get().n,0);
});

test('a failed Worker attempt leaves the confirmed durable pause and disabled own business intact', async t => {
  const f=await setup(t); let attempts=0;
  f.remote.beforeMutation=kind=>{if(kind==='disable-worker'){attempts++;throw new Error('synthetic Worker failure');}};
  await assert.rejects(stopCalibration(f.options),{code:'calibration_stop_incomplete_review_private_intent_no_retry'});
  assert.equal(attempts,1); assert.equal(count(f,'calibration_stop_intent'),1); assert.equal(count(f,'remove-cron'),0);
  assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused,1);
  assert.equal(f.db.prepare('SELECT enabled FROM businesses').get().enabled,0);
  assert.equal(f.remote.bindings.find(row=>row.name==='SCANS_ENABLED').text,'true');
});

test('lost accepted D1/settings/Cron responses remain incomplete and are never replayed', async t => {
  for (const kind of ['calibration_stop_intent','disable-worker','remove-cron']) {
    const f=await setup(t); f.remote.ambiguous=kind;
    await assert.rejects(stopCalibration(f.options),{code:'calibration_stop_incomplete_review_private_intent_no_retry'});
    assert.equal(count(f,kind),1);
    assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused,1);
    assert.equal(f.db.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get().n,7500);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='calibration_stopped'").get().n,0);
    if(kind==='disable-worker') {
      assert.equal(f.remote.bindings.find(row=>row.name==='SCANS_ENABLED').text,'false');
      assert.equal(count(f,'remove-cron'),0); // No adoption of the unknown post-write version.
    }
    const before=[...f.remote.writes];
    await assert.rejects(stopCalibration({...f.options,outputDir:join(f.dir,'second-stop')}));
    assert.deepEqual(f.remote.writes,before);
  }
});

test('expired review, malformed CPU and newly tightened budgets cannot prevent owned containment', async t => {
  const f=await setup(t); f.remote.now+=2*86400; f.remote.gatePassed=false;
  Object.defineProperty(f.env,'DATAFORSEO_APIKEY_BASE64',{enumerable:true,configurable:true,get(){throw new Error('secret read forbidden during stop');}});
  f.db.exec("UPDATE monthly_budgets SET cap_microusd=0; UPDATE recovery_control SET active=1");
  f.db.prepare("INSERT INTO audit_events VALUES(?,'cpu_signal','usage',?,'{}')").run(CPU_RECORD_ID,f.remote.now);
  const result=await stopCalibration({...f.options,evidenceFile:'/missing',headroomFile:'/missing',providerReviewFile:'/missing',providerProofFile:'/missing'});
  assert.equal(result.state,'stopped'); assert.equal(result.launchApproved,false);
  assert.equal(f.db.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get().n,7500);
  assert.equal(f.db.prepare('SELECT active FROM recovery_control').get().active,1);
});

test('a job advancing before the pause transaction invalidates its CAS but still permits independent hard stop', async t => {
  const f=await setup(t); let attempts=0;
  f.remote.beforeMutation=kind=>{
    if(kind==='calibration_stop_intent') {
      attempts++;
      f.db.prepare("UPDATE jobs SET state='claimed',claim_token='synthetic-claim',lease_until=? WHERE id=?")
        .run(f.remote.now+60,f.plan.jobIds[0]);
    }
  };
  await assert.rejects(stopCalibration(f.options),{code:'calibration_stop_incomplete_review_private_intent_no_retry'});
  assert.equal(attempts,1); assert.equal(count(f,'disable-worker'),1);
  assert.equal(f.db.prepare('SELECT state FROM jobs WHERE id=?').get(f.plan.jobIds[0]).state,'claimed');
  assert.equal(f.db.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get().n,7500);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='calibration_stop_intent'").get().n,0);
});
