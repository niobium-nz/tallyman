import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { buildFixtureBatch } from '../../scripts/gates/fixture.mjs';
import { createHash } from 'node:crypto';
import { buildFixtureActivation, buildPilotQueueResumeAdmission, verifyPilotQueueResumeAdmission } from '../../scripts/gates/activation.mjs';

const NOW = Date.parse('2027-01-06T12:00:00Z') / 1000, DAY = 86400;
const COMMIT = 'a'.repeat(40), ARTIFACT = 'b'.repeat(64), BYTES = 'c'.repeat(64);
const TARGET = { environment: 'staging', workerName: 'tallyman-staging', databaseId: 'staging-database', queueId: 'staging-queue' };
const opened = [];
function database() {
  const db = new DatabaseSync(':memory:'); opened.push(db);
  for (const file of readdirSync('migrations').filter(file => file.endsWith('.sql')).sort()) db.exec(readFileSync(`migrations/${file}`, 'utf8'));
  return db;
}
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
function execute(db, batch) {
  db.exec('BEGIN IMMEDIATE');
  try { for (const { sql, params } of batch.statements) db.prepare(sql).all(...params); db.exec('COMMIT'); }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
function snapshot(db) {
  return JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map(({ name }) => [name, db.prepare(`SELECT * FROM ${name}`).all().map(row => JSON.stringify(row)).sort()]));
}
async function preparedFixture(db, { stage = 'pilot', runId = 'activation-test', createdAt = NOW, scheduledAt = NOW } = {}) {
  const batch = await buildFixtureBatch({ runId, stage, scheduledAt, sourceCommit: COMMIT, now: createdAt });
  execute(db, batch);
  return { schemaVersion: 1, operation: 'prepare_staging_fixtures', state: 'prepared', createdAt,
    request: { schemaVersion: 1, environment: 'staging', runId, stage, scheduledAt,
      release: { commit: COMMIT, runId: '123', runAttempt: '1', artifactDigest: ARTIFACT, versionId: 'staging-version' } },
    target: { ...TARGET }, artifactDigest: ARTIFACT, bytesDigest: BYTES, expected: batch.expected,
    scanIds: batch.scanIds, configIds: batch.configIds, businessIds: batch.businessIds, approvalId: batch.approvalId,
    completedAt: createdAt, scansPaused: true, workerHardOff: true };
}
const activation = (prepared, overrides = {}) => buildFixtureActivation({ prepared, now: NOW, until: NOW + 26 * 3600, cpuSnapshot: null, ...overrides });
function reviewedCpu() {
  return { version: 1, ...TARGET, metric: { quality: 'measured', source: 'cloudflare_workers_logs', scope: 'worker', coverage: 'complete',
    value: 1, windowStart: Math.floor(NOW / DAY) * DAY, windowEnd: NOW - 1, observedAt: NOW - 1, reason: null },
  reviewedAt: NOW, approvalId: 'owner-reviewed-cpu' };
}
function cpu(db, value) {
  db.prepare("INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',?,?) ON CONFLICT(id) DO UPDATE SET details_json=excluded.details_json")
    .run(NOW, typeof value === 'string' ? value : JSON.stringify(value));
}
function evidence(db, count, { startedAt = NOW, prefix = 'lost', recoveryId = 'incident' } = {}) {
  const insert = db.prepare("INSERT INTO recovery_evidence(recovery_id,job_id,scan_id,prior_state,started_at) VALUES(?,?,?,'unknown',?)");
  for (let index = 0; index < count; index++) insert.run(recoveryId, `${prefix}-${index}`, 'old-scan', startedAt);
}
function unchangedFailure(db, batch) {
  const before = snapshot(db);
  assert.throws(() => execute(db, batch), /constraint/i);
  assert.equal(snapshot(db), before);
}

test('pilot activation enables only its cohort, clears pause last and preserves jobs, deadlines and accounting', async () => {
  const db = database(), prepared = await preparedFixture(db);
  db.exec("INSERT INTO businesses VALUES('other-disabled','Unrelated disabled business',0)");
  const jobs = db.prepare('SELECT * FROM jobs ORDER BY id').all(), scans = db.prepare('SELECT * FROM scans').all();
  const batch = await activation(prepared); execute(db, batch);
  assert.equal(batch.approvalId, `${prepared.approvalId}-activated`);
  assert.equal(batch.expected.jobs, 245); assert.equal(batch.expected.scansPaused, false);
  assert.equal(batch.expected.businessesEnabled, true); assert.equal(batch.expected.until, NOW + 26 * 3600);
  assert.equal(db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 0);
  assert.equal(db.prepare('SELECT enabled FROM businesses WHERE id=?').get(prepared.businessIds[0]).enabled, 1);
  assert.equal(db.prepare("SELECT enabled FROM businesses WHERE id='other-disabled'").get().enabled, 0);
  assert.deepEqual(db.prepare('SELECT * FROM jobs ORDER BY id').all(), jobs);
  assert.deepEqual(db.prepare('SELECT * FROM scans').all(), scans);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM schedules').get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type IN ('calibration_approved','release_approved')").get().n, 0);
  const audit = db.prepare('SELECT * FROM audit_events WHERE id=?').get(batch.approvalId);
  assert.equal(audit.event_type, 'staging_fixture_activated'); assert.equal(audit.subject_id, prepared.approvalId);
  assert.equal(JSON.parse(audit.details_json).until, NOW + 26 * 3600);
  assert.equal(JSON.parse(db.prepare('SELECT config_json FROM configs').get().config_json).enabled, false);
  assert.match(batch.statements.at(-1).sql, /^UPDATE operational_control/);
  assert.ok(batch.statements.every(statement => statement.params.length <= 100));
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('oversized activation enables both the 81-point and 19-point cohorts without extending their deadlines', async () => {
  const db = database(), prepared = await preparedFixture(db, { stage: 'oversized' });
  const batch = await activation(prepared, { now: NOW + 3600, until: NOW + DAY + 7200 }); execute(db, batch);
  assert.deepEqual(batch.expected.scans.map(scan => scan.jobs), [81, 19]);
  assert.equal(db.prepare('SELECT SUM(enabled) AS n FROM businesses').get().n, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 100);
  assert.ok(db.prepare('SELECT deadline_at FROM scans').all().every(scan => scan.deadline_at === NOW + DAY));
});

test('activation accepts a prepared future slot only once due and recomputes using its original preparation time', async () => {
  const db = database(), prepared = await preparedFixture(db, { createdAt: NOW - DAY, scheduledAt: NOW });
  execute(db, await activation(prepared, { now: NOW + DAY - 1, until: NOW + DAY }));
  assert.equal(db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 0);
});

test('closed preparation, release, target and deterministic identity validation reject tampered input', async () => {
  const db = database(), original = await preparedFixture(db);
  const mutations = [
    value => { value.extra = true; }, value => { delete value.completedAt; }, value => { value.state = 'intent'; },
    value => { value.operation = 'activate'; }, value => { value.scansPaused = false; }, value => { value.workerHardOff = false; },
    value => { value.request.environment = 'production'; }, value => { value.request.extra = 1; },
    value => { value.request.release.extra = 1; },
    value => { value.target.environment = 'production'; }, value => { value.target.workerName = 'another-worker'; },
    value => { value.target.extra = 1; }, value => { value.target.databaseId = 'bad'; },
    value => { value.artifactDigest = 'd'.repeat(64); }, value => { value.bytesDigest = 'bad'; },
    value => { value.expected.jobs--; }, value => { value.expected.scans[0].deadlineAt++; },
    value => { value.scanIds.push('extra'); }, value => { value.configIds.reverse(); value.configIds.push('extra'); },
    value => { value.businessIds[0] = 'different'; }, value => { value.approvalId += '-forged'; },
  ];
  for (const change of mutations) {
    const prepared = structuredClone(original); change(prepared);
    await assert.rejects(activation(prepared));
  }
  await assert.rejects(activation(original, { arbitrary: true }));
  const differentCommit = structuredClone(original); differentCommit.request.release.commit = 'f'.repeat(40);
  unchangedFailure(db, await activation(differentCommit));
});

test('activation rejects early, expired, fractional and unbounded windows before producing SQL', async () => {
  const db = database(), prepared = await preparedFixture(db);
  for (const change of [
    { now: NOW - 1 }, { now: NOW + DAY }, { now: NOW + 0.5 }, { now: NaN },
    { until: NOW }, { until: NOW + 26 * 3600 + 1 }, { until: Infinity }, { until: NOW + 0.5 },
  ]) await assert.rejects(activation(prepared, change), { code: 'invalid_fixture_activation_time' });
  for (const change of [
    { createdAt: NOW + 1 }, { completedAt: NOW + 1 }, { completedAt: NOW - 1 }, { createdAt: NOW - DAY - 1 },
  ]) await assert.rejects(activation({ ...prepared, ...change }));
});

test('CPU evidence must be valid, target-matched and owner-reviewed', async () => {
  const db = database(), prepared = await preparedFixture(db), signal = reviewedCpu();
  const raw = ` ${JSON.stringify(signal)} `; cpu(db, raw);
  execute(db, await activation(prepared, { cpuSnapshot: raw }));
  for (const value of [undefined, {}, '', '{invalid', 'x'.repeat(16001),
    JSON.stringify({ ...signal, reviewedAt: null, approvalId: null }),
    JSON.stringify({ ...signal, databaseId: 'another-database' }),
    JSON.stringify({ ...signal, reviewedAt: NOW + 1 }),
  ]) await assert.rejects(activation(prepared, { cpuSnapshot: value }));
});

test('CPU addition, deletion, semantic change and byte change after inspection each roll back activation', async () => {
  for (const scenario of ['added', 'deleted', 'changed', 'bytes']) {
    const db = database(), prepared = await preparedFixture(db), raw = JSON.stringify(reviewedCpu());
    if (scenario !== 'added') cpu(db, raw);
    const batch = await activation(prepared, { cpuSnapshot: scenario === 'added' ? null : raw });
    if (scenario === 'deleted') db.exec("DELETE FROM audit_events WHERE id='cloudflare-usage-cpu-signal'");
    else cpu(db, scenario === 'bytes' ? ` ${raw}` : { ...reviewedCpu(), approvalId: 'new-review' });
    unchangedFailure(db, batch);
  }
});

test('missing controls, recovery barriers, disabled development and enabled production fail atomically', async () => {
  for (const alter of [
    db => db.exec('UPDATE operational_control SET scans_paused=0'),
    db => db.exec('DELETE FROM operational_control'),
    db => db.exec('UPDATE recovery_control SET active=1'),
    db => db.exec(`UPDATE recovery_control SET blocked_before=${NOW}`),
    db => db.exec('DROP TRIGGER recovery_control_no_delete; DELETE FROM recovery_control'),
    db => db.exec("UPDATE spending_phases SET enabled=0 WHERE id='development'"),
    db => db.exec("UPDATE spending_phases SET enabled=1 WHERE id='production'"),
    db => db.exec("DROP TRIGGER phase_no_delete; DELETE FROM spending_phases WHERE id='production'"),
  ]) {
    const db = database(), prepared = await preparedFixture(db), batch = await activation(prepared); alter(db);
    unchangedFailure(db, batch);
  }
});

test('prepared marker and scan metadata must match the exact canonical cohort', async () => {
  for (const alter of [
    (db, p) => db.prepare('DELETE FROM audit_events WHERE id=?').run(p.approvalId),
    (db, p) => db.prepare("UPDATE audit_events SET event_type='calibration_approved' WHERE id=?").run(p.approvalId),
    (db, p) => db.prepare("UPDATE audit_events SET subject_id='wrong' WHERE id=?").run(p.approvalId),
    (db, p) => db.prepare('UPDATE audit_events SET created_at=created_at+1 WHERE id=?').run(p.approvalId),
    (db, p) => db.prepare("UPDATE audit_events SET details_json='{}' WHERE id=?").run(p.approvalId),
    db => db.exec("UPDATE scans SET state='running'"), db => db.exec(`UPDATE scans SET finished_at=${NOW}`),
    db => db.exec('DELETE FROM jobs WHERE id=(SELECT id FROM jobs LIMIT 1)'),
  ]) {
    const db = database(), prepared = await preparedFixture(db), batch = await activation(prepared); alter(db, prepared);
    unchangedFailure(db, batch);
  }
});

test('any touched cohort job blocks activation even when it remains pending and unpaid', async () => {
  for (const set of [
    "state='claimed',claim_token='owner'", "state='unknown',paid_attempts=1,started_at=" + NOW,
    "state='cancelled'", "claim_token='owner'", 'lease_until=1', 'last_enqueued_at=1', 'started_at=1', 'finished_at=1',
    'observed_at=1', "provider_task_id='task'", 'provider_cost_microusd=0', "error_code='touched'",
  ]) {
    const db = database(), prepared = await preparedFixture(db), batch = await activation(prepared);
    db.exec(`UPDATE jobs SET ${set} WHERE id=(SELECT id FROM jobs ORDER BY id LIMIT 1)`);
    unchangedFailure(db, batch);
  }
});

test('schedules, another enabled business and an already-enabled cohort are rejected', async () => {
  for (const alter of [
    (db, p) => db.prepare("INSERT INTO schedules VALUES(?,?,'Pacific/Auckland','2027-01-13',?)").run(p.businessIds[0], p.configIds[0], NOW + DAY),
    db => db.exec("INSERT INTO businesses VALUES('unrelated','Unrelated',1)"),
    db => db.exec('UPDATE businesses SET enabled=1'),
  ]) {
    const db = database(), prepared = await preparedFixture(db), batch = await activation(prepared); alter(db, prepared);
    unchangedFailure(db, batch);
  }
});

test('other pending, claimed or request-started work cannot be activated with this cohort', async () => {
  for (const state of ['pending', 'claimed', 'request_started']) {
    const db = database(), old = await preparedFixture(db, { runId: 'older', stage: 'oversized', createdAt: NOW - 900, scheduledAt: NOW - 900 });
    db.exec("UPDATE jobs SET state='cancelled'; UPDATE scans SET state='cancelled'");
    const prepared = await preparedFixture(db, { stage: 'oversized' }), batch = await activation(prepared);
    db.prepare(`UPDATE jobs SET state=?,paid_attempts=?,started_at=? WHERE id=(SELECT id FROM jobs WHERE scan_id=? LIMIT 1)`)
      .run(state, state === 'request_started' ? 1 : 0, state === 'request_started' ? NOW : null, old.scanIds[0]);
    unchangedFailure(db, batch);
  }
});

test('tighter caps may exactly cover existing reservations but are never raised', async () => {
  const db = database(), prepared = await preparedFixture(db);
  db.exec("UPDATE monthly_budgets SET cap_microusd=612500; UPDATE spending_phases SET cumulative_cap_microusd=612500 WHERE id='development'");
  execute(db, await activation(prepared));
  assert.equal(db.prepare('SELECT cap_microusd FROM monthly_budgets').get().cap_microusd, 612500);
  assert.equal(db.prepare("SELECT cumulative_cap_microusd FROM spending_phases WHERE id='development'").get().cumulative_cap_microusd, 612500);
  for (const sql of ["UPDATE monthly_budgets SET cap_microusd=612499",
    "UPDATE spending_phases SET cumulative_cap_microusd=612499 WHERE id='development'"]) {
    const limited = database(), input = await preparedFixture(limited), batch = await activation(input);
    limited.exec(sql); unchangedFailure(limited, batch);
  }
});

test('recovery offsets count against actual phase/month caps, including other ledger groups', async () => {
  for (const arrange of [
    db => db.exec("INSERT INTO recovery_reservations VALUES('lost','phase','development',387501,1)"),
    db => db.exec("UPDATE monthly_budgets SET cap_microusd=1000000; INSERT INTO recovery_reservations VALUES('lost','month','2027-01',387501,1)"),
    db => db.exec("INSERT INTO monthly_budgets VALUES('2026-12',100,'tight'); INSERT INTO recovery_reservations VALUES('lost','month','2026-12',101,1)"),
    db => db.exec("INSERT INTO recovery_reservations VALUES('lost','month','2026-12',1,1)"),
    db => db.exec("INSERT INTO recovery_reservations VALUES('lost','phase','missing',1,1)"),
  ]) {
    const db = database(), prepared = await preparedFixture(db), batch = await activation(prepared); arrange(db);
    unchangedFailure(db, batch);
  }
  const db = database(), prepared = await preparedFixture(db);
  db.exec("INSERT INTO recovery_reservations VALUES('lost','phase','development',387500,1)");
  execute(db, await activation(prepared));
});

test('today\'s lost intents count once across recovery incidents; UTC boundaries exclude other days', async () => {
  for (const count of [145, 146]) {
    const db = database(), prepared = await preparedFixture(db, { stage: 'oversized' });
    evidence(db, count); evidence(db, count, { recoveryId: 'second-incident' });
    evidence(db, 245, { prefix: 'yesterday', startedAt: Math.floor(NOW / DAY) * DAY - 1 });
    evidence(db, 245, { prefix: 'tomorrow', startedAt: Math.floor(NOW / DAY) * DAY + DAY });
    const batch = await activation(prepared);
    if (count === 145) execute(db, batch); else unchangedFailure(db, batch);
  }
  const db = database(), prepared = await preparedFixture(db); evidence(db, 1);
  unchangedFailure(db, await activation(prepared));
});

test('daily limit unions present paid jobs and restored evidence without double-counting', async () => {
  const db = database(), old = await preparedFixture(db, { runId: 'older', createdAt: NOW - 900, scheduledAt: NOW - 900 });
  const ids = db.prepare('SELECT id FROM jobs ORDER BY id LIMIT 145').all().map(row => row.id);
  for (const id of ids) db.prepare("UPDATE jobs SET state='unknown',paid_attempts=1,started_at=? WHERE id=?").run(NOW, id);
  db.exec("UPDATE jobs SET state='cancelled' WHERE state='pending'; UPDATE scans SET state='cancelled'");
  for (const id of ids) db.prepare("INSERT INTO recovery_evidence(recovery_id,job_id,scan_id,prior_state,started_at) VALUES('incident',?,?,'unknown',?)").run(id, old.scanIds[0], NOW);
  const prepared = await preparedFixture(db, { stage: 'oversized' }); execute(db, await activation(prepared));
  assert.equal(db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 0);
});

test('recovery evidence and recovered schedule slots prevent cohort replay even from an earlier day', async () => {
  for (const kind of ['job', 'slot']) {
    const db = database(), prepared = await preparedFixture(db), batch = await activation(prepared);
    if (kind === 'job') db.prepare("INSERT INTO recovery_evidence(recovery_id,job_id,scan_id,prior_state,started_at) SELECT 'incident',id,scan_id,'unknown',? FROM jobs LIMIT 1").run(NOW - DAY);
    else db.exec("INSERT INTO recovery_slots SELECT business_id,schedule_slot,'incident' FROM scans");
    unchangedFailure(db, batch);
  }
});

test('repeat activation and deterministic marker collisions cannot reset or resume existing work', async () => {
  const db = database(), prepared = await preparedFixture(db), batch = await activation(prepared); execute(db, batch);
  unchangedFailure(db, batch);
  db.exec('UPDATE operational_control SET scans_paused=1; UPDATE businesses SET enabled=0');
  unchangedFailure(db, batch);
  const other = database(), input = await preparedFixture(other), plan = await activation(input);
  other.prepare("INSERT INTO audit_events VALUES(?,'unrelated','other',?,'{}')").run(plan.approvalId, NOW);
  unchangedFailure(other, plan);
});

test('a failure in the final pause-clear statement rolls back both the marker and business activation', async () => {
  const db = database(), prepared = await preparedFixture(db), batch = await activation(prepared);
  db.exec(`CREATE TRIGGER activation_test_concurrent_cpu AFTER UPDATE OF enabled ON businesses WHEN NEW.enabled=1
    BEGIN INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',1,'{}'); END`);
  unchangedFailure(db, batch);
  assert.equal(db.prepare('SELECT enabled FROM businesses').get().enabled, 0);
  assert.equal(db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_events WHERE id=?').get(batch.approvalId).n, 0);
});

const releaseRecordId='release-123-1-staging';
const rawRelease=JSON.stringify({schemaVersion:1,environment:'staging',state:'passed',scansPaused:true,commit:COMMIT,runId:'123',runAttempt:'1',
  artifactDigest:ARTIFACT,bytesDigest:BYTES,deployedVersion:'staging-version',smokeCoverage:'empty'});
const recordHash=raw=>createHash('sha256').update(raw).digest('hex');
function seedOriginal(db,raw=rawRelease){db.prepare("INSERT INTO audit_events VALUES(?,'release_record','release',?,?)").run(releaseRecordId,NOW-1,raw);}
const selector=(prepared,overrides={})=>buildPilotQueueResumeAdmission({prepared,now:NOW,until:NOW+26*3600,cpuSnapshot:null,originalReleaseRaw:rawRelease,recordDigest:recordHash(rawRelease),...overrides});
function evaluateSelector(db,statement,expected){
  const before=snapshot(db);
  assert.match(statement.sql,/^SELECT CASE WHEN/);
  assert.doesNotMatch(statement.sql,/\b(?:INSERT|UPDATE|DELETE|REPLACE|PRAGMA|ATTACH|DROP)\b/i);
  const rows=db.prepare(statement.sql).all(...statement.params);
  assert.deepEqual(rows.map(r=>({...r})),[{admitted:expected?1:0}]);
  if(expected)assert.equal(verifyPilotQueueResumeAdmission(rows),true);
  else assert.throws(()=>verifyPilotQueueResumeAdmission(rows),{code:'pilot_resume_not_admitted'});
  assert.equal(snapshot(db),before);
}
test('pilot resume selector admits only canonical untouched 245-job paused original release, no effect',async()=>{
  const db=database(),prepared=await preparedFixture(db);seedOriginal(db);
  const statement=await selector(prepared);
  assert.ok(Object.isFrozen(statement)&&Object.isFrozen(statement.params)&&statement.params.length<=100);
  evaluateSelector(db,statement,true);
  db.exec("UPDATE monthly_budgets SET cap_microusd=612500; UPDATE spending_phases SET cumulative_cap_microusd=612500 WHERE id='development'");
  evaluateSelector(db,statement,true);
});
test('pilot resume selector rejects absent/ambiguous/malformed readback, never coerces string or boolean',()=>{
  for(const rows of [undefined,null,[],[{admitted:0}],[{admitted:1},{admitted:1}],[{admitted:'1'}],[{admitted:true}],[{admitted:1,extra:true}]])
    assert.throws(()=>verifyPilotQueueResumeAdmission(rows),{code:'pilot_resume_not_admitted'});
});
test('pilot resume selector cannot accept oversized or tampered original source/record/digest',async()=>{
  const db=database(),prepared=await preparedFixture(db);
  const wrong=JSON.stringify({...JSON.parse(rawRelease),deployedVersion:'wrong-version'});
  for(const overrides of [{originalReleaseRaw:wrong,recordDigest:recordHash(wrong)},{recordDigest:'0'.repeat(64)},
    {originalReleaseRaw:' '+rawRelease,recordDigest:recordHash(' '+rawRelease)},{prepared:{...prepared,bytesDigest:'0'.repeat(64)}},
    {prepared:{...prepared,request:{...prepared.request,release:{...prepared.request.release,commit:'0'.repeat(40)}}}},
    {prepared:{...prepared,request:{...prepared.request,release:{...prepared.request.release,runAttempt:'2'}}}},
    {prepared:{...prepared,request:{...prepared.request,release:{...prepared.request.release,versionId:'different-version'}}}},
    {extra:true}])await assert.rejects(selector(prepared,overrides));
  const other=database(),oversized=await preparedFixture(other,{stage:'oversized'});
  await assert.rejects(selector(oversized),{code:'pilot_resume_not_pilot'});
});
test('pilot resume selector exact D1 original passed record bytes, not another release or reinstated record',async()=>{
  for(const alter of [
    db=>db.prepare('DELETE FROM audit_events WHERE id=?').run(releaseRecordId),
    db=>db.prepare("UPDATE audit_events SET details_json=? WHERE id=?").run(rawRelease+' ',releaseRecordId),
    db=>db.prepare("UPDATE audit_events SET event_type='other' WHERE id=?").run(releaseRecordId),
    db=>db.prepare("UPDATE audit_events SET subject_id='other' WHERE id=?").run(releaseRecordId),
  ]){
    const db=database(),prepared=await preparedFixture(db);seedOriginal(db);const statement=await selector(prepared);
    alter(db);evaluateSelector(db,statement,false);
  }
});
test('pilot resume selector inherits activation control, prepared marker, touched jobs and budget refusals',async()=>{
  for(const alter of [
    db=>db.exec('UPDATE operational_control SET scans_paused=0'),
    db=>db.exec('DELETE FROM operational_control'),
    db=>db.exec('UPDATE recovery_control SET active=1'),
    db=>db.exec(`UPDATE recovery_control SET blocked_before=${NOW}`),
    db=>db.exec("UPDATE spending_phases SET enabled=0 WHERE id='development'"),
    db=>db.exec("UPDATE spending_phases SET enabled=1 WHERE id='production'"),
    db=>db.exec("UPDATE spending_phases SET cumulative_cap_microusd=612499 WHERE id='development'"),
    db=>db.exec("UPDATE monthly_budgets SET cap_microusd=612499"),
    (db,p)=>db.prepare("UPDATE audit_events SET details_json='{}' WHERE id=?").run(p.approvalId),
    (db,p)=>db.prepare("INSERT INTO audit_events VALUES('other-prepared','staging_fixture_prepared',?,?,'{}')").run(p.approvalId,NOW),
    db=>db.exec("UPDATE scans SET state='running'"),
    db=>db.exec("UPDATE businesses SET enabled=1"),
    db=>db.exec('DELETE FROM jobs WHERE id=(SELECT id FROM jobs LIMIT 1)'),
    db=>db.exec("UPDATE jobs SET last_enqueued_at=1 WHERE id=(SELECT id FROM jobs LIMIT 1)"),
    db=>db.exec("UPDATE jobs SET claim_token='touched' WHERE id=(SELECT id FROM jobs LIMIT 1)"),
    db=>db.exec("UPDATE jobs SET observed_at=1 WHERE id=(SELECT id FROM jobs LIMIT 1)"),
    db=>db.exec("UPDATE jobs SET provider_cost_microusd=0 WHERE id=(SELECT id FROM jobs LIMIT 1)"),
  ]){
    const db=database(),prepared=await preparedFixture(db);seedOriginal(db);const statement=await selector(prepared);
    alter(db,prepared);evaluateSelector(db,statement,false);
  }
});
test('wrong canonical job set refuses even with all counts and internally consistent job ID formula',async()=>{
  const db=database(),prepared=await preparedFixture(db);seedOriginal(db);const statement=await selector(prepared);
  // Fictional malicious/corrupt schema only: replace one keyword and all its
  // jobs with a different identity while preserving counts and ID formula.
  const id=db.prepare('SELECT id FROM keywords LIMIT 1').get().id;
  db.exec('PRAGMA foreign_keys=OFF; DROP TRIGGER freeze_job_identity; DROP TRIGGER keyword_no_update');
  db.prepare("UPDATE keywords SET id='substitute-keyword' WHERE id=?").run(id);
  db.prepare("UPDATE jobs SET keyword_id='substitute-keyword',id=scan_id||':substitute-keyword:'||point_index WHERE keyword_id=?").run(id);
  db.exec('PRAGMA foreign_keys=ON');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n,245);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id<>scan_id||':'||keyword_id||':'||point_index").get().n,0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  evaluateSelector(db,statement,false);
});
test('pilot resume selector refuses unrelated active scan/job, old unknown and any recovery residue',async()=>{
  for(const state of ['pending','claimed','request_started','unknown','running-scan']){
    const db=database(),old=await preparedFixture(db,{runId:'historical',stage:'oversized',createdAt:NOW-DAY,scheduledAt:NOW-DAY});
    db.exec("UPDATE jobs SET state='cancelled'; UPDATE scans SET state='cancelled'");
    const prepared=await preparedFixture(db);seedOriginal(db);const statement=await selector(prepared);
    if(state==='running-scan')db.prepare("UPDATE scans SET state='running' WHERE id=?").run(old.scanIds[0]);
    else db.prepare("UPDATE jobs SET state=?,paid_attempts=?,started_at=? WHERE id=(SELECT id FROM jobs WHERE scan_id=? LIMIT 1)")
      .run(state,['request_started','unknown'].includes(state)?1:0,['request_started','unknown'].includes(state)?NOW-DAY:null,old.scanIds[0]);
    evaluateSelector(db,statement,false);
  }
  for(const alter of [
    db=>evidence(db,1,{startedAt:NOW-DAY}),
    db=>db.exec("INSERT INTO recovery_reservations VALUES('lost','phase','development',1,1)"),
    db=>db.exec("INSERT INTO recovery_slots VALUES('historical','old-slot','incident')"),
  ]){
    const db=database(),prepared=await preparedFixture(db);seedOriginal(db);const statement=await selector(prepared);alter(db);evaluateSelector(db,statement,false);
  }
});
test('pilot resume selector binds CPU evidence exact bytes; null absence is not a CPU measurement',async()=>{
  const db=database(),prepared=await preparedFixture(db);seedOriginal(db);
  const raw=JSON.stringify(reviewedCpu());cpu(db,raw);
  const statement=await selector(prepared,{cpuSnapshot:raw});evaluateSelector(db,statement,true);
  db.exec("UPDATE audit_events SET event_type='other' WHERE id='cloudflare-usage-cpu-signal'");evaluateSelector(db,statement,false);
  db.exec("UPDATE audit_events SET event_type='usage_cpu_signal' WHERE id='cloudflare-usage-cpu-signal'");
  cpu(db,' '+raw);evaluateSelector(db,statement,false);
  db.exec("DELETE FROM audit_events WHERE id='cloudflare-usage-cpu-signal'");evaluateSelector(db,statement,false);
  evaluateSelector(db,await selector(prepared),true);
  cpu(db,raw);evaluateSelector(db,await selector(prepared),false);
});
test('missing actual D1 schema is an error, never a synthesized zero/positive row',async()=>{
  const db=new DatabaseSync(':memory:');opened.push(db);const existing=database(),prepared=await preparedFixture(existing),statement=await selector(prepared);
  assert.throws(()=>db.prepare(statement.sql).all(...statement.params),/no such table/i);
  assert.throws(()=>verifyPilotQueueResumeAdmission(undefined),{code:'pilot_resume_not_admitted'});
});
