import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile, readFile, lstat, mkdir, chmod } from 'node:fs/promises';
import { setupQueueCaptureClose, setupClosedQueueCapture } from './close-queue-capture-fixture.mjs';
import { beginQueueCaptureClose, finishQueueCaptureClose, loadQueueCaptureContext, inspectQueueCaptureState,
  queueCloseIds, argumentsFor } from '../../scripts/gates/close-queue-capture.mjs';
import { validateQueueLossFacts } from '../../scripts/gates/queue-workload.mjs';
import { reserveDeliveryOperations } from '../../src/worker/dispatcher.ts';

function immutable(f) {
  return JSON.stringify(['jobs','scans','configs','keywords','grid_points','businesses','monthly_budgets','spending_phases',
    'recovery_control','recovery_reservations','recovery_evidence','recovery_slots']
    .map(table => [table, f.db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()]));
}
function closureRows(f) {
  return f.db.prepare('SELECT * FROM audit_events WHERE id IN(?,?,?) ORDER BY id').all(...Object.values(queueCloseIds(f.prepared.approvalId)));
}
test('begin pauses D1, removes only dispatcher and pauses Queue without changing version or implying quiescence', async t => {
  const f = await setupQueueCaptureClose(t), before = immutable(f), settings = structuredClone(f.remote.settings), version = f.remote.version;
  const run = await beginQueueCaptureClose(f.options);
  assert.deepEqual(run, await f.read('result.json')); assert.equal(run.quiescenceVerified, false);
  assert.deepEqual(f.remote.closeWrites, ['database','cron','queue','paused']);
  assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  assert.deepEqual(f.remote.cron, []); assert.equal(f.remote.queue.settings.delivery_paused, true);
  assert.equal(run.context.source.worker.latestVersion, version);
  assert.ok(run.context.source.worker.observedAt <= run.createdAt);
  assert.equal(immutable(f), before); assert.equal(f.remote.version, version); assert.deepEqual(f.remote.settings, settings);
  assert.equal(closureRows(f).length, 2);
  for (const name of ['intent.json','database-result.json','cron-intent.json','cron-result.json','queue-intent.json','queue-result.json','result.json']) {
    assert.equal((await lstat(join(f.outputDir, name))).mode & 0o777, 0o600);
  }
  assert.equal((await lstat(f.outputDir)).mode & 0o777, 0o700);
});
test('sink drift cannot prevent exact owned Queue pause and Cron removal; no acceptance promotion or setting mutation', async t => {
  const f=await setupQueueCaptureClose(t),before=immutable(f),version=f.remote.version;
  f.remote.settings.logpush=true;const settings=structuredClone(f.remote.settings);
  const result=await beginQueueCaptureClose(f.options);
  assert.equal(result.state,'paused');assert.equal(result.quiescenceVerified,false);assert.equal(Object.hasOwn(result,'gateAdmission'),false);
  assert.deepEqual(f.remote.closeWrites,['database','cron','queue','paused']);assert.deepEqual(f.remote.cron,[]);
  assert.equal(f.remote.queue.settings.delivery_paused,true);assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused,1);
  assert.equal(f.remote.version,version);assert.deepEqual(f.remote.settings,settings);assert.equal(immutable(f),before);
});
test('known exceptional aggregate does not block safe owned closure; actual capture qualification is separate',async t=>{
 const f=await setupQueueCaptureClose(t);
 f.db.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)').run('queue-anomaly','queue_unreserved_delivery','queue-accounting',f.activation.createdAt,'{}');
 const result=await beginQueueCaptureClose(f.options);
 assert.equal(result.state,'paused');assert.deepEqual(f.remote.closeWrites,['database','cron','queue','paused']);
 assert.equal(f.remote.queue.settings.delivery_paused,true);assert.deepEqual(f.remote.cron,[]);
});
test('fresh owner quiescence closes an exact fixed capture window and passes full private facts consistency', async t => {
  const f = await setupClosedQueueCapture(t), closed = f.closed;
  assert.deepEqual(closed, await f.read('result.json', true));
  assert.equal(closed.from, f.resume.createdAt * 1000); assert.equal(closed.to, f.finishOptions.quiescenceObservedAt * 1000);
  assert.equal(closed.quiescenceVerified, true); assert.equal(closed.worker.latestVersion, f.activation.activatedVersion);
  const c = await loadQueueCaptureContext({ ...f.options, runFile: f.runFile });
  const snapshot = await inspectQueueCaptureState(c, { paused: true });
  const ids = queueCloseIds(f.prepared.approvalId);
  const closure = Object.fromEntries(Object.entries(ids).map(([key,id]) => [key, snapshot.extra.closure.find(row => row.id === id)]));
  const facts = { schemaVersion: 1, operation: 'capture_queue_loss_facts', capturedAt: f.remote.now,
    target: f.prepared.target, prepared: f.prepared, claims: f.claims, activation: f.activation, resume: f.resume,
    source: f.paused.context.source, close: closed, rows: snapshot.rows, closure };
  await validateQueueLossFacts(facts, { now: f.remote.now * 1000 });
  assert.equal(closureRows(f).length, 3); assert.deepEqual(f.remote.closeWrites, ['database','cron','queue','paused','closed']);
});

for (const [name, change] of [
  ['live credentials', f => { f.options.env.DATAFORSEO_APIKEY_BASE64 = 'synthetic-forbidden'; }],
  ['wrong current version', f => { f.remote.version = '00000000-0000-4000-8000-000000000099'; }],
  ['latest inactive version', f => { f.remote.latestVersion = '00000000-0000-4000-8000-000000000099'; }],
  ['changed profile binding', f => { f.remote.settings.bindings.find(b => b.name === 'FIXTURE_SCENARIO').text = 'ranked'; }],
  ['foreign Queue producer', f => { f.remote.queue.producers[0].script = 'foreign'; }],
  ['Queue already paused', f => { f.remote.queue.settings.delivery_paused = true; }],
  ['foreign Cron', f => { f.remote.cron = [{ cron: '45 * * * *' }]; }],
  ['missing Cron', f => { f.remote.cron = []; }],
  ['recovery active', f => { f.db.exec('UPDATE recovery_control SET active=1'); }],
  ['new enabled business', f => { f.db.exec("INSERT INTO businesses VALUES('new-run','New run',1)"); }],
  ['disabled old cohort', f => { f.db.exec('UPDATE businesses SET enabled=0'); }],
  ['wrong recorded outcome', f => { f.db.exec("UPDATE jobs SET error_code='transport_error' WHERE id=(SELECT id FROM jobs LIMIT 1)"); }],
  ['truncated job inventory', f => { f.remote.transformCloseSnapshot = value => value.rows.jobs.pop(); }],
  ['missing arm', f => { f.db.exec("DELETE FROM audit_events WHERE event_type='staging_fixture_loss_probe_armed'"); }],
  ['missing post-ack evidence', f => { f.db.exec("DELETE FROM audit_events WHERE event_type='staging_fixture_loss_probe_ack_observed'"); }],
  ['changed release', f => { f.db.exec("UPDATE audit_events SET details_json=json_set(details_json,'$.state','failed') WHERE event_type='release_record'"); }],
  ['tighter cap below reservation', f => { f.db.exec('UPDATE monthly_budgets SET cap_microusd=249999'); }],
  ['tampered sealed artifact', f => writeFile(join(f.artifactDir,'build/workers/default/bundle/index.js'),'changed')],
]) test(`begin refuses ${name} before any mutation`, async t => {
  const f = await setupQueueCaptureClose(t); await change(f);
  await assert.rejects(beginQueueCaptureClose(f.options)); assert.deepEqual(f.remote.closeWrites, []);
  assert.equal(closureRows(f).length, 0);
});
test('already-paused D1 can be contained without requiring new paid work or changing Worker settings', async t => {
  const f = await setupQueueCaptureClose(t); f.db.exec('UPDATE operational_control SET scans_paused=1');
  const result = await beginQueueCaptureClose(f.options);
  assert.equal(result.state, 'paused'); assert.equal(f.remote.queue.settings.delivery_paused, true);
});
for (const [name, change] of [
  ['cohort', f => f.db.exec("UPDATE jobs SET error_code='transport_error' WHERE id=(SELECT id FROM jobs LIMIT 1)")],
  ['control', f => f.db.exec("UPDATE operational_control SET reason='changed'")],
  ['source', f => f.db.exec("UPDATE audit_events SET details_json='{}' WHERE event_type='release_record'")],
]) test(`atomic initial ${name} race cannot insert a close intent or pause`, async t => {
  const f = await setupQueueCaptureClose(t);
  f.remote.beforeCloseMutation = phase => { if (phase === 'database') change(f); };
  await assert.rejects(beginQueueCaptureClose(f.options)); assert.deepEqual(f.remote.closeWrites, ['database']);
  assert.equal(closureRows(f).length, 0); assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 0);
  assert.equal(f.remote.closeCronWrites, 0); assert.equal(f.remote.closeQueueWrites, 0);
});
for (const phase of ['database','cron','queue','paused']) test(`${phase} accepted response loss is not replayed or automatically rolled back`, async t => {
  const f = await setupQueueCaptureClose(t), initialVersion = f.remote.version; f.remote.ambiguousClose = phase;
  await assert.rejects(beginQueueCaptureClose(f.options)); const writes = [...f.remote.closeWrites];
  assert.equal(writes.filter(value => value === phase).length, 1);
  assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  assert.equal(f.remote.version, initialVersion); await assert.rejects(f.read('result.json'), { code: 'ENOENT' });
  await assert.rejects(beginQueueCaptureClose({ ...f.options, outputDir: join(f.privateDir,'retry') }));
  assert.deepEqual(f.remote.closeWrites, writes);
});
for (const [phase, change] of [
  ['database', f => { f.remote.version = '00000000-0000-4000-8000-000000000099'; }],
  ['cron', f => { f.remote.queue.producers[0].script = 'new-run'; }],
  ['queue', f => { f.db.exec("UPDATE jobs SET error_code='transport_error' WHERE id=(SELECT id FROM jobs LIMIT 1)"); }],
]) test(`ownership or cohort drift after ${phase} stops the next mutation`, async t => {
  const f = await setupQueueCaptureClose(t);
  f.remote.afterCloseMutation = at => { if (at === phase) change(f); };
  await assert.rejects(beginQueueCaptureClose(f.options));
  assert.equal(f.remote.closeWrites.at(-1), phase); await assert.rejects(f.read('result.json'), { code: 'ENOENT' });
});
for (const event of ['staging_fixture_loss_probe_armed','staging_fixture_profile','staging_fixture_queue_resume_intent'])
  test(`extra ${event} evidence cannot be omitted by the bounded snapshot`, async t => {
    const f = await setupQueueCaptureClose(t);
    f.db.prepare(`INSERT INTO audit_events SELECT 'extra-'||id,event_type,subject_id,created_at,details_json FROM audit_events WHERE event_type=? LIMIT 1`).run(event);
    await assert.rejects(beginQueueCaptureClose(f.options)); assert.deepEqual(f.remote.closeWrites, []);
  });

for (const mode of ['missing review','before pause','same completed second','future observation'])
  test(`finish rejects ${mode} without any new mutation`, async t => {
    const f = await setupQueueCaptureClose(t), run = await f.start(), writes = [...f.remote.closeWrites];
    if (mode === 'missing review') f.finishOptions.quiescenceVerified = false;
    if (mode === 'before pause') f.finishOptions.quiescenceObservedAt = run.queuePausedAt - 1;
    if (mode === 'same completed second') f.finishOptions.quiescenceObservedAt = run.completedAt;
    if (mode === 'future observation') f.finishOptions.quiescenceObservedAt = f.remote.now + 1;
    await assert.rejects(f.finish()); assert.deepEqual(f.remote.closeWrites, writes); assert.equal(closureRows(f).length, 2);
  });
test('legitimate in-flight duplicate deliveries can append before reviewed quiescence without shifting the window', async t => {
  const f = await setupQueueCaptureClose(t), run = await f.start();
  const job = f.db.prepare('SELECT id FROM jobs ORDER BY id LIMIT 1').get();
  const pub = f.db.prepare("SELECT id FROM audit_events WHERE event_type='queue_publication' AND subject_id=? ORDER BY created_at DESC LIMIT 1").get(job.id);
  await reserveDeliveryOperations(f.repository, job.id, run.completedAt + 10, pub.id);
  const closed = await f.finish(); assert.equal(closed.to, f.finishOptions.quiescenceObservedAt * 1000);
  const context = await loadQueueCaptureContext({ ...f.options, runFile: f.runFile });
  assert.equal((await inspectQueueCaptureState(context, { paused: true })).baselineDeliveries.length, run.baselineDeliveries.length + 1);
});
test('a delivery recorded after the claimed quiescence contradicts closure and cannot be cropped out', async t => {
  const f = await setupQueueCaptureClose(t); await f.start();
  const job = f.db.prepare('SELECT id FROM jobs ORDER BY id LIMIT 1').get();
  const pub = f.db.prepare("SELECT id FROM audit_events WHERE event_type='queue_publication' AND subject_id=? LIMIT 1").get(job.id);
  f.remote.now += 5; await reserveDeliveryOperations(f.repository, job.id, f.remote.now, pub.id);
  await assert.rejects(f.finish(), { code: 'queue_close_quiescence_contradicted' }); assert.equal(closureRows(f).length, 2);
});
test('a disappeared baseline delivery cannot be silently omitted at finish', async t => {
  const f = await setupQueueCaptureClose(t), run = await f.start();
  const dropDelivery = f.db.prepare("SELECT json_extract(details_json,'$.deliveryId') id FROM audit_events WHERE event_type='staging_fixture_loss_probe_drop_intent'").get().id;
  const duplicate = run.baselineDeliveries.find(row => row.subject_id === f.armed.arm.jobId && row.id !== dropDelivery &&
    JSON.parse(row.details_json).publicationId === f.armed.arm.publicationId);
  assert.ok(duplicate);
  f.db.prepare('DELETE FROM audit_events WHERE id=?').run(duplicate.id);
  await assert.rejects(f.finish(), { code: 'queue_close_cohort_changed' }); assert.equal(closureRows(f).length, 2);
});
for (const [name, change] of [
  ['new version', f => { f.remote.version = '00000000-0000-4000-8000-000000000099'; }],
  ['active Queue', f => { f.remote.queue.settings.delivery_paused = false; }],
  ['active Cron', f => { f.remote.cron = [{ cron: '*/15 * * * *' }]; }],
  ['new enabled cohort', f => { f.db.exec("INSERT INTO businesses VALUES('new-run','Other run',1)"); }],
  ['removed durable begin intent', f => f.db.prepare('DELETE FROM audit_events WHERE id=?').run(queueCloseIds(f.prepared.approvalId).beginIntent)],
]) test(`stale finish refuses ${name} before any mutation`, async t => {
  const f = await setupQueueCaptureClose(t); await f.start(); const writes = [...f.remote.closeWrites]; await change(f);
  await assert.rejects(f.finish()); assert.deepEqual(f.remote.closeWrites, writes);
});
test('finish after fixture expiry remains a bounded cleanup with the same source version', async t => {
  const f = await setupQueueCaptureClose(t); await f.start(); f.remote.now = f.activation.until + 100;
  f.finishOptions.quiescenceObservedAt = f.remote.now;
  const observedAt = f.finishOptions.quiescenceObservedAt;
  const close = await f.finish(); assert.equal(close.worker.latestVersion, f.activation.activatedVersion);
  assert.equal(close.to, observedAt * 1000);
});
test('finish snapshot race rolls back its journal without replaying pause or Cron writes', async t => {
  const f = await setupQueueCaptureClose(t); await f.start();
  f.remote.beforeCloseMutation = phase => { if (phase === 'closed') f.db.exec("UPDATE operational_control SET reason='concurrent'"); };
  await assert.rejects(f.finish()); assert.equal(closureRows(f).length, 2);
  assert.equal(f.remote.closeCronWrites, 1); assert.equal(f.remote.closeQueueWrites, 1);
});
test('ambiguous accepted finish leaves the private intent and blocks another closing write', async t => {
  const f = await setupQueueCaptureClose(t); await f.start(); f.remote.ambiguousClose = 'closed';
  await assert.rejects(f.finish()); assert.equal(closureRows(f).length, 3);
  await assert.rejects(f.read('result.json', true), { code: 'ENOENT' });
  const writes = [...f.remote.closeWrites];
  await assert.rejects(finishQueueCaptureClose({ ...f.finishOptions, outputDir: join(f.privateDir,'finish-retry') }));
  assert.deepEqual(f.remote.closeWrites, writes);
});

test('public output directory and existing private intent prevent every first-phase mutation', async t => {
  const f = await setupQueueCaptureClose(t); await mkdir(f.outputDir, { mode: 0o700 }); await chmod(f.outputDir, 0o755);
  await assert.rejects(beginQueueCaptureClose(f.options), { code: 'private_output_directory_required' });
  await chmod(f.outputDir, 0o700); await writeFile(join(f.outputDir,'intent.json'),'{}',{ mode: 0o600 });
  await assert.rejects(beginQueueCaptureClose(f.options), { code: 'queue_close_output_exists' });
  assert.deepEqual(f.remote.closeWrites, []);
});
test('strict CLI separates pausing from a new explicit post-pause owner observation', () => {
  const begin = ['begin','--apply','--environment','staging','--arm','/private/arm','--resume','/private/resume',
    '--artifact-dir','/sealed','--output-dir','/private/begin'];
  const finish = ['finish','--apply','--environment','staging','--run','/private/run','--artifact-dir','/sealed',
    '--quiescence-verified','--quiescence-observed-at','1800000000','--output-dir','/private/finish'];
  assert.equal(argumentsFor(begin).phase, 'begin'); assert.equal(argumentsFor(finish).phase, 'finish');
  for (const args of [begin.filter(value => value !== '--apply'), finish.filter(value => value !== '--quiescence-verified'),
    [...begin,'--quiescence-verified'], [...finish,'--apply'], finish.map(value => value === '1800000000' ? '1.5' : value),
    begin.map(value => value === 'staging' ? 'production' : value), [...finish,'--from','0'], finish.slice(0,-1)]) {
    assert.throws(() => argumentsFor(args));
  }
});
