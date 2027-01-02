import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile, writeFile, lstat } from 'node:fs/promises';
import { setupPreparedRetention, NOW } from './retention-helpers.mjs';
import { startRetentionMaintenance, finishRetentionMaintenance, startRetentionOperations, stopRetentionWindow,
  firstOperationsTick, argumentsFor } from '../../scripts/gates/retention-window.mjs';

const MAINTENANCE = '*/15 * * * *', OPERATIONS = '45 * * * *', HOUR = 3600;
async function setup(t, until = NOW + 6 * 86400) {
  const f = await setupPreparedRetention(t);
  const maintenanceDir = join(f.privateDir, 'maintenance'), finishDir = join(f.privateDir, 'finish'), operationsDir = join(f.privateDir, 'operations');
  return { ...f, maintenanceDir, finishDir, operationsDir,
    maintenanceFile: join(maintenanceDir, 'result.json'), finishedFile: join(finishDir, 'result.json'), operationsFile: join(operationsDir, 'result.json'),
    maintenanceOptions: { ...f.options, preparedFile: f.preparedFile, until, outputDir: maintenanceDir } };
}
const json = path => readFile(path, 'utf8').then(JSON.parse);
function paused(f) {
  assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  assert.equal(f.remote.settings.bindings.find(b => b.name === 'SCANS_ENABLED').text, 'false');
  assert.equal(f.remote.queue.settings.delivery_paused, true); assert.equal(f.remote.queueWrites, 0);
}
const held = f => f.db.prepare('SELECT SUM(reserved_microusd) AS held FROM scans').get().held;
// Synthetic terminal-state fixture for controller tests only. Actual handler transitions have separate runtime tests.
function terminalize(f) {
  for (const [index, id] of f.prepared.scanIds.entries()) {
    const at = NOW + (index + 1) * 900;
    f.db.exec('BEGIN');
    f.db.prepare("UPDATE jobs SET state='cancelled',finished_at=?,error_code='scan_deadline' WHERE scan_id=?").run(at, id);
    f.db.prepare("INSERT INTO audit_events VALUES(?,'scan_deadline',?,?,'{}')").run(`deadline:${id}`, id, at);
    f.db.prepare('INSERT INTO scan_summaries SELECT scan_id,keyword_id,COUNT(*),0,0,0,0,? FROM jobs WHERE scan_id=? GROUP BY scan_id,keyword_id').run(at + 1, id);
    f.db.prepare("UPDATE scans SET state='cancelled',finished_at=? WHERE id=?").run(at + 1, id);
    f.db.exec('COMMIT');
  }
  f.remote.now = NOW + 2 * HOUR;
}
const finishOptions = f => ({ ...f.options, maintenanceFile: f.maintenanceFile, outputDir: f.finishDir });
const operationsOptions = f => ({ ...f.options, maintenanceFile: f.maintenanceFile, finishedFile: f.finishedFile, outputDir: f.operationsDir });
const stopOptions = (f, runFile = f.operationsFile, suffix = 'stop') => ({ ...f.options, runFile, outputDir: join(f.privateDir, suffix) });
async function finished(t, until) {
  const f = await setup(t, until); await startRetentionMaintenance(f.maintenanceOptions); terminalize(f);
  await finishRetentionMaintenance(finishOptions(f)); await f.refreshHeadroom(); return f;
}

test('paused maintenance -> explicit quiescence review -> 100-hour operations -> cleanup stop preserves held accounting', async t => {
  const f = await setup(t), source = f.db.prepare("SELECT details_json FROM audit_events WHERE event_type='release_record'").get().details_json;
  const started = await startRetentionMaintenance(f.maintenanceOptions);
  assert.equal(started.state, 'started'); assert.equal(started.measurementGate, 'not_evaluated');
  assert.deepEqual(f.remote.cron, [{ cron: MAINTENANCE }]); paused(f); assert.equal(held(f), 125000);
  const maintenance = await json(f.maintenanceFile), profileVersion = maintenance.profile.afterVersion;
  assert.equal(maintenance.executionVersion, profileVersion); assert.equal(f.remote.patches, 1);
  terminalize(f);
  const ended = await finishRetentionMaintenance(finishOptions(f));
  assert.equal(ended.quiescenceVerified, false); assert.equal(ended.ownerReviewRequired, true);
  assert.deepEqual(f.remote.cron, []); paused(f);
  await f.refreshHeadroom();
  const operations = await startRetentionOperations(operationsOptions(f));
  assert.equal(operations.state, 'started'); assert.deepEqual(f.remote.cron, [{ cron: OPERATIONS }]); paused(f);
  const record = await json(f.operationsFile);
  assert.equal(record.executionVersion, profileVersion); assert.equal(record.expectedInvocations, 100);
  assert.equal(record.captureToExclusive - record.captureFrom, 100 * HOUR);
  assert.ok(record.captureToExclusive <= record.until); assert.equal(f.remote.patches, 1);
  // Simulate already-completed eligible detail cleanup; stop must not require deleted jobs/summaries.
  f.db.exec('DELETE FROM jobs; DELETE FROM scan_summaries'); f.remote.now = record.until + HOUR;
  const stopped = await stopRetentionWindow(stopOptions(f));
  assert.equal(stopped.state, 'stopped'); assert.equal(stopped.quiescenceVerified, false); assert.equal(stopped.ownerReviewRequired, true);
  assert.deepEqual(f.remote.cron, []); paused(f); assert.equal(held(f), 125000);
  assert.equal(f.db.prepare("SELECT details_json FROM audit_events WHERE event_type='release_record'").get().details_json, source);
  const privateStop = await json(join(f.privateDir, 'stop/result.json'));
  assert.ok(privateStop.completedAt > privateStop.until); assert.equal(privateStop.measurementGate, 'not_evaluated');
});
test('external sink drift blocks new admission but cannot prevent owned expired maintenance finish or stop', async t => {
  const before = await setup(t); before.remote.settings.logpush = true;
  await assert.rejects(startRetentionMaintenance(before.maintenanceOptions), { code: 'staging_external_log_sink_unverified' });
  assert.deepEqual(before.remote.cron, []); paused(before);
  const f = await setup(t); await startRetentionMaintenance(f.maintenanceOptions); terminalize(f);
  f.remote.settings.logpush = true;
  const complete = await finishRetentionMaintenance(finishOptions(f));
  assert.equal(complete.state, 'finished'); assert.equal(complete.measurementGate, 'not_evaluated');
  assert.equal(complete.ownerReviewRequired, true); assert.deepEqual(f.remote.cron, []); paused(f);
  await f.refreshHeadroom();
  await assert.rejects(startRetentionOperations(operationsOptions(f)), { code: 'staging_external_log_sink_unverified' });
  assert.deepEqual(f.remote.cron, []); paused(f);
  // An already owned operations window can be stopped after drift without
  // adopting/modifying the foreign sink or accepting any new workload.
  delete f.remote.settings.logpush; await startRetentionOperations(operationsOptions(f));
  f.remote.settings.logpush = true;const expectedVersion=f.remote.version;
  const stopped = await stopRetentionWindow(stopOptions(f));
  assert.equal(stopped.state,'stopped');assert.equal(stopped.measurementGate,'not_evaluated');
  assert.equal(stopped.ownerReviewRequired,true);assert.deepEqual(f.remote.cron,[]);paused(f);
  assert.equal(f.remote.settings.logpush,true);assert.equal(f.remote.version,expectedVersion);assert.equal(held(f),125000);
  const expired = await setup(t);await startRetentionMaintenance(expired.maintenanceOptions);terminalize(expired);
  expired.remote.now=expired.maintenanceOptions.until+1;expired.remote.settings.logpush=true;
  assert.equal((await finishRetentionMaintenance(finishOptions(expired))).state,'finished');
  assert.deepEqual(expired.remote.cron,[]);paused(expired);
  assert.equal((await stopRetentionWindow(stopOptions(expired,expired.finishedFile))).measurementGate,'not_evaluated');
});
test('operations requires fresh explicit quiescence/headroom review and the actual finished maintenance receipt', async t => {
  const f = await finished(t), writes = f.remote.cronWrites;
  for (const extra of [{ quiescenceVerified: false }, { headroomReviewed: false }, { finishedFile: f.maintenanceFile }]) {
    await assert.rejects(startRetentionOperations({ ...operationsOptions(f), ...extra }));
    assert.equal(f.remote.cronWrites, writes); assert.deepEqual(f.remote.cron, []); paused(f);
  }
});
test('maintenance cannot finish before exact terminal jobs and summaries exist', async t => {
  const f = await setup(t); await startRetentionMaintenance(f.maintenanceOptions); const writes = f.remote.cronWrites;
  await assert.rejects(finishRetentionMaintenance(finishOptions(f))); assert.equal(f.remote.cronWrites, writes);
  assert.deepEqual(f.remote.cron, [{ cron: MAINTENANCE }]); paused(f);
});
test('expired maintenance can finish and its cleanup receipt remains valid for stop', async t => {
  const f = await setup(t); await startRetentionMaintenance(f.maintenanceOptions); terminalize(f);
  f.remote.now = f.maintenanceOptions.until + 1;
  await finishRetentionMaintenance(finishOptions(f));
  const record = await json(f.finishedFile); assert.ok(record.createdAt > record.until);
  await stopRetentionWindow(stopOptions(f, f.finishedFile)); assert.deepEqual(f.remote.cron, []); paused(f);
});
test('operations refuses an expiry that cannot contain a full 100-hour capture interval', async t => {
  const f = await finished(t), writes = f.remote.cronWrites;
  f.remote.now = f.maintenanceOptions.until - 99 * HOUR; await f.refreshHeadroom();
  await assert.rejects(startRetentionOperations(operationsOptions(f)), { code: 'retention_window_insufficient_capture_time' });
  assert.equal(f.remote.cronWrites, writes); assert.deepEqual(f.remote.cron, []); paused(f);
});
test('maintenance refuses an expiry too short for its ticks, handoff and operations before any profile PATCH', async t => {
  const f = await setup(t, NOW + 101 * HOUR);
  await assert.rejects(startRetentionMaintenance(f.maintenanceOptions), { code: 'retention_window_insufficient_capture_time' });
  assert.equal(f.remote.patches, 0); assert.equal(f.remote.cronWrites, 0); paused(f);
});
test('crossing :45 during Cron installation cannot silently omit the first representative operations tick', async t => {
  const f = await finished(t);
  f.remote.now = Math.floor(f.remote.now / HOUR) * HOUR + 45 * 60 - 5; await f.refreshHeadroom();
  const boundary = firstOperationsTick(f.remote.now), writes = f.remote.cronWrites;
  f.remote.afterCron = body => { if (body[0]?.cron === OPERATIONS) f.remote.now = boundary + 1; };
  await assert.rejects(startRetentionOperations(operationsOptions(f)));
  assert.equal((await json(join(f.operationsDir, 'intent.json'))).captureFrom, boundary);
  await assert.rejects(lstat(f.operationsFile), { code: 'ENOENT' });
  assert.deepEqual(f.remote.cron, []); assert.equal(f.remote.cronWrites, writes + 2); paused(f);
});
for (const permanent of [false, true]) test(`ambiguous Cron creation attempts one independent cleanup${permanent ? ' and reports ambiguous removal' : ''}`, async t => {
  const f = await setup(t);
  f.remote.afterCron = body => { f.remote.ambiguous = permanent || body.length ? 'cron' : undefined; };
  await assert.rejects(startRetentionMaintenance(f.maintenanceOptions));
  assert.equal(f.remote.cronWrites, 2); assert.deepEqual(f.remote.cron, []); paused(f);
  await assert.rejects(lstat(f.maintenanceFile), { code: 'ENOENT' });
  assert.equal(held(f), 125000); assert.equal(f.db.prepare("SELECT COUNT(*) n FROM jobs WHERE state='pending'").get().n, 50);
});
test('a lost started-journal response removes the installed Cron without replaying the journal', async t => {
  const f = await setup(t);
  f.remote.afterBatch = statements => {
    const last = statements.at(-1);
    if (last.sql.includes("'staging_retention_window'")) {
      const record = JSON.parse(last.params.at(-1)); if (record.state === 'started') f.remote.ambiguous = 'batch';
    }
  };
  await assert.rejects(startRetentionMaintenance(f.maintenanceOptions));
  assert.deepEqual(f.remote.cron, []); assert.equal(f.remote.cronWrites, 2); paused(f);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE event_type='staging_retention_window' AND json_extract(details_json,'$.state')='started'").get().n, 1);
  await assert.rejects(lstat(f.maintenanceFile), { code: 'ENOENT' });
});
test('stop recovers an ambiguous profile using the private outer intent even without a profile journal', async t => {
  const f = await setup(t); f.remote.ambiguous = 'profile';
  await assert.rejects(startRetentionMaintenance(f.maintenanceOptions)); f.remote.ambiguous = undefined;
  assert.equal(f.remote.patches, 1); assert.deepEqual(f.remote.cron, []);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE event_type='staging_retention_profile'").get().n, 0);
  await stopRetentionWindow(stopOptions(f, join(f.maintenanceDir, 'intent.json')));
  assert.equal(f.remote.patches, 1); assert.equal(f.remote.cronWrites, 0); paused(f);
});
test('stop cannot remove same-pattern Cron without this run’s exact durable window association', async t => {
  const f = await setup(t); await startRetentionMaintenance(f.maintenanceOptions);
  f.db.exec("DELETE FROM audit_events WHERE event_type='staging_retention_window'"); const writes = f.remote.cronWrites;
  await assert.rejects(stopRetentionWindow(stopOptions(f, f.maintenanceFile)));
  assert.equal(f.remote.cronWrites, writes); assert.deepEqual(f.remote.cron, [{ cron: MAINTENANCE }]); paused(f);
});
for (const kind of ['active version', 'source journal', 'preparation journal']) test(`stop preserves Cron when its ${kind} association is stale`, async t => {
  const f = await setup(t); await startRetentionMaintenance(f.maintenanceOptions); const writes = f.remote.cronWrites;
  if (kind === 'active version') f.remote.version = '00000000-0000-4000-8000-000000000099';
  if (kind === 'source journal') f.db.exec("UPDATE audit_events SET details_json=json_set(details_json,'$.changed',1) WHERE event_type='release_record'");
  if (kind === 'preparation journal') f.db.prepare('DELETE FROM audit_events WHERE id=?').run(f.prepared.approvalId);
  await assert.rejects(stopRetentionWindow(stopOptions(f, f.maintenanceFile)));
  assert.equal(f.remote.cronWrites, writes); assert.deepEqual(f.remote.cron, [{ cron: MAINTENANCE }]); paused(f);
});
test('a stale retention receipt cannot pause a newer active submission cohort', async t => {
  const f = await setup(t); await startRetentionMaintenance(f.maintenanceOptions);
  f.remote.version = '00000000-0000-4000-8000-000000000099';
  f.remote.settings.bindings.find(b => b.name === 'SCANS_ENABLED').text = 'true';
  f.db.exec("UPDATE operational_control SET scans_paused=0,reason='new_submission',updated_at=1800000010");
  const before = JSON.stringify(f.db.prepare('SELECT * FROM operational_control').get()), patches = f.remote.patches, crons = f.remote.cronWrites;
  await assert.rejects(stopRetentionWindow(stopOptions(f, f.maintenanceFile)));
  assert.equal(f.remote.patches, patches); assert.equal(f.remote.cronWrites, crons);
  assert.equal(f.remote.settings.bindings.find(b => b.name === 'SCANS_ENABLED').text, 'true');
  assert.equal(JSON.stringify(f.db.prepare('SELECT * FROM operational_control').get()), before);
});
test('stop never removes unrelated Cron or changes collection controls', async t => {
  const f = await setup(t); await startRetentionMaintenance(f.maintenanceOptions);
  f.remote.cron = [{ cron: '0 0 * * *' }]; const writes = f.remote.cronWrites;
  const control = JSON.stringify(f.db.prepare('SELECT * FROM operational_control').get());
  await assert.rejects(stopRetentionWindow(stopOptions(f, f.maintenanceFile)));
  assert.equal(f.remote.cronWrites, writes); assert.deepEqual(f.remote.cron, [{ cron: '0 0 * * *' }]); paused(f);
  assert.equal(JSON.stringify(f.db.prepare('SELECT * FROM operational_control').get()), control);
});
test('failed finish removal is attempted once, retained as an incident, and never replayed automatically', async t => {
  const f = await setup(t); await startRetentionMaintenance(f.maintenanceOptions); terminalize(f);
  const writes = f.remote.cronWrites;
  f.remote.beforeCron = body => { if (body.length === 0) throw new Error('synthetic removal failed before response'); };
  await assert.rejects(finishRetentionMaintenance(finishOptions(f)));
  assert.equal(f.remote.cronWrites, writes + 1); assert.deepEqual(f.remote.cron, [{ cron: MAINTENANCE }]); paused(f);
  await assert.rejects(lstat(f.finishedFile), { code: 'ENOENT' });
  assert.equal((await json(join(f.finishDir, 'intent.json'))).state, 'finish_intent');
  // A later explicit owner stop can use the retained intent after reviewing that incident.
  f.remote.beforeCron = undefined;
  await stopRetentionWindow(stopOptions(f, join(f.finishDir, 'intent.json')));
  assert.equal(f.remote.cronWrites, writes + 2); assert.deepEqual(f.remote.cron, []); paused(f);
});
test('Cron failure cleanup is independent of an incomplete D1 pause attempt', async t => {
  const f = await setup(t); let pauseAttempts = 0;
  f.remote.afterCron = body => { f.remote.ambiguous = body.length ? 'cron' : undefined; };
  f.remote.onQuery = body => { if (body.sql.startsWith('UPDATE operational_control')) { pauseAttempts++; throw new Error('synthetic D1 pause unavailable'); } };
  await assert.rejects(startRetentionMaintenance(f.maintenanceOptions));
  assert.equal(pauseAttempts, 1); assert.equal(f.remote.cronWrites, 2); assert.deepEqual(f.remote.cron, []);
  await assert.rejects(lstat(f.maintenanceFile), { code: 'ENOENT' });
});
test('private output collision prevents start and stop mutation', async t => {
  const f = await setup(t);
  await assert.rejects(startRetentionMaintenance({ ...f.maintenanceOptions, outputDir: f.options.outputDir }));
  assert.equal(f.remote.patches, 0); assert.equal(f.remote.cronWrites, 0);
  await startRetentionMaintenance(f.maintenanceOptions); const writes = f.remote.cronWrites;
  const control = JSON.stringify(f.db.prepare('SELECT * FROM operational_control').get());
  await assert.rejects(stopRetentionWindow({ ...stopOptions(f, f.maintenanceFile), outputDir: f.options.outputDir }));
  assert.equal(f.remote.cronWrites, writes); assert.equal(JSON.stringify(f.db.prepare('SELECT * FROM operational_control').get()), control);
});
test('stop rejects a private receipt targeting another database before mutation', async t => {
  const f = await setup(t); await startRetentionMaintenance(f.maintenanceOptions);
  const changed = await json(f.maintenanceFile); changed.prepared.target.databaseId = 'another-database';
  const path = join(f.privateDir, 'wrong-target.json'); await writeFile(path, JSON.stringify(changed), { mode: 0o600 });
  const writes = f.remote.cronWrites;
  await assert.rejects(stopRetentionWindow(stopOptions(f, path)));
  assert.equal(f.remote.cronWrites, writes); assert.deepEqual(f.remote.cron, [{ cron: MAINTENANCE }]);
});
test('first UTC operations tick is strictly after the supplied boundary', () => {
  const hour = Math.floor(NOW / HOUR) * HOUR;
  assert.equal(firstOperationsTick(hour + 44 * 60), hour + 45 * 60);
  assert.equal(firstOperationsTick(hour + 45 * 60), hour + HOUR + 45 * 60);
  assert.throws(() => firstOperationsTick(0)); assert.throws(() => firstOperationsTick(NOW + 0.5));
});
test('CLI requires explicit staging review for starts but no fabricated quiescence flag for finish/stop', () => {
  const shared = ['--apply', '--environment', 'staging', '--output-dir', '/private/output'];
  const maintenance = ['start-maintenance', ...shared, '--prepared', '/private/prepared', '--artifact-dir', '/artifact',
    '--headroom', '/private/headroom', '--until', String(NOW + 6 * 86400), '--quiescence-verified', '--headroom-reviewed'];
  assert.equal(argumentsFor(maintenance).command, 'start-maintenance');
  assert.equal(argumentsFor(['finish-maintenance', ...shared, '--maintenance', '/private/run']).command, 'finish-maintenance');
  assert.equal(argumentsFor(['stop', ...shared, '--run', '/private/run']).command, 'stop');
  for (const invalid of [maintenance.filter(value => value !== '--quiescence-verified'), maintenance.filter(value => value !== '--headroom-reviewed'),
    maintenance.map(value => value === 'staging' ? 'production' : value), [...maintenance, '--apply'],
    ['stop', ...shared, '--run', '/private/run', '--quiescence-verified'], ['start-operations', ...shared, '--maintenance', '/private/run']]) {
    assert.throws(() => argumentsFor(invalid));
  }
});
