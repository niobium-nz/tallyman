import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { buildCalibrationPlan } from '../../scripts/calibration/plan.mjs';
import { prepareConfig } from '../../src/db/config.ts';
import pilot from '../../docs/design/contracts/pilot.example.json' with { type: 'json' };

const NOW = Date.parse('2027-03-06T12:00:00Z') / 1000, COMMIT = 'a'.repeat(40), opened = [];
const request = changes => ({ approvalId: 'three-points', pilotConfig: structuredClone(pilot), keyword: 'dumplings',
  outerPointIndexes: [0, 48], sourceCommit: COMMIT, artifactDigest: 'b'.repeat(64), bytesDigest: 'c'.repeat(64),
  gateEvidenceSha256: 'd'.repeat(64), now: NOW, ...changes });
const build = changes => buildCalibrationPlan(request(changes));
function database() {
  const db = new DatabaseSync(':memory:'); opened.push(db); db.exec('PRAGMA foreign_keys=ON');
  for (const name of readdirSync('migrations').filter(name => name.endsWith('.sql')).sort()) db.exec(readFileSync(`migrations/${name}`, 'utf8'));
  return db;
}
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
function execute(db, plan) {
  db.exec('BEGIN IMMEDIATE');
  try { for (const statement of plan.statements) db.prepare(statement.sql).all(...statement.params); db.exec('COMMIT'); }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
function snapshot(db) {
  return JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map(({ name }) => [name, db.prepare(`SELECT * FROM ${name}`).all().map(row => JSON.stringify(row)).sort()]));
}
function unchangedFailure(db, plan, pattern = /constraint|malformed JSON|budget_exceeded/) {
  const before = snapshot(db); assert.throws(() => execute(db, plan), pattern); assert.equal(snapshot(db), before);
}
async function addPilot(db, value = pilot, revision = 1) {
  const prepared = await prepareConfig(value, { id: `prior-${revision}`, revision, sourceCommit: COMMIT, createdAt: NOW - 1 });
  db.prepare('INSERT INTO businesses VALUES(?,?,0) ON CONFLICT(id) DO NOTHING').run(value.business.id, value.business.name);
  db.prepare('INSERT INTO configs VALUES(?,?,?,?,?,?)').run(prepared.id, value.business.id, revision, JSON.stringify(prepared.config), COMMIT, NOW - 1);
  return prepared;
}
function finishUnpaid(db, plan) {
  db.prepare("UPDATE jobs SET state='cancelled',finished_at=?,error_code='scan_deadline' WHERE scan_id=?").run(plan.expected.deadlineAt, plan.scanId);
  db.prepare("UPDATE scans SET state='cancelled',finished_at=? WHERE id=?").run(plan.expected.deadlineAt, plan.scanId);
}

test('creates exactly three ordinary pending jobs and a scope-bound approval while keeping collection stopped', async () => {
  const db = database(), plan = await build(), controls = db.prepare('SELECT * FROM operational_control').get();
  execute(db, plan);
  assert.equal(plan.environment, 'production'); assert.equal(plan.createdAt, NOW);
  assert.equal(plan.statements.length, 10); assert.ok(plan.statements.every(statement => statement.params.length <= 100));
  assert.deepEqual(db.prepare('SELECT id FROM jobs ORDER BY id').all().map(row => row.id), [...plan.jobIds].sort());
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE state='pending' AND paid_attempts=0 AND claim_token IS NULL
    AND lease_until IS NULL AND last_enqueued_at IS NULL AND started_at IS NULL AND finished_at IS NULL AND outcome IS NULL
    AND rank IS NULL AND observed_at IS NULL AND provider_task_id IS NULL AND provider_cost_microusd IS NULL AND error_code IS NULL`).get().n, 3);
  assert.deepEqual({ ...db.prepare('SELECT * FROM audit_events').get() }, { id: plan.approvalJournalId,
    event_type: 'calibration_approved', subject_id: plan.approvalId, created_at: NOW, details_json: JSON.stringify(plan.audit) });
  assert.deepEqual(db.prepare('SELECT * FROM operational_control').get(), controls);
  assert.equal(db.prepare('SELECT SUM(enabled) AS n FROM businesses').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM schedules').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM scan_summaries').get().n, 0);
  assert.equal(db.prepare("SELECT enabled FROM spending_phases WHERE id='production'").get().enabled, 0);
  const scan = db.prepare('SELECT * FROM scans').get();
  assert.equal(scan.expected_jobs, 3); assert.equal(scan.reserved_microusd, 7500); assert.equal(scan.unit_reservation_microusd, 2500);
  assert.equal(scan.spend_phase, 'development'); assert.equal(scan.schedule_slot, `manual:${plan.approvalId}`);
  assert.equal(scan.scheduled_at, NOW); assert.equal(scan.deadline_at, NOW + 86400); assert.equal(scan.budget_month, '2027-03');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('preserves original point coordinates and target with a distinct calibration series', async () => {
  const plan = await build(), full = await prepareConfig(pilot, { id: 'full-pilot', revision: 1, sourceCommit: COMMIT, createdAt: NOW });
  assert.equal(full.expectedJobs, 245);
  assert.deepEqual(plan.configuration.points, full.points.filter(point => [0, 24, 48].includes(point.pointIndex)));
  assert.deepEqual(plan.configuration.config.business, full.config.business);
  assert.equal(plan.configuration.config.business.referenceCid, '11400809443112171936');
  assert.equal(plan.configuration.config.enabled, false); assert.deepEqual(plan.configuration.config.keywords, ['dumplings']);
  assert.notEqual(plan.configuration.keywords[0].seriesKey, full.keywords[0].seriesKey);
  assert.deepEqual(await build({ outerPointIndexes: [48, 0] }), plan);
  const promiseInput = request(), promise = buildCalibrationPlan(promiseInput);
  promiseInput.keyword = 'bao buns'; promiseInput.pilotConfig.business.name = 'Changed after call';
  assert.deepEqual(await promise, plan);
});

test('closed inputs reject changed pilot measurements, identity, missing data and expanded point scope', async () => {
  const invalid = [
    { extra: true }, { approvalId: '../approval' }, { approvalId: 'a'.repeat(33) }, { sourceCommit: 'main' },
    { artifactDigest: 'bad' }, { bytesDigest: 'x'.repeat(64) }, { gateEvidenceSha256: null }, { now: NaN },
    { now: 0 }, { now: NOW + .5 }, { keyword: 'unapproved' }, { keyword: ' dumplings' },
    { outerPointIndexes: [0] }, { outerPointIndexes: [0, 0] }, { outerPointIndexes: [0, 24] },
    { outerPointIndexes: [8, 48] }, { outerPointIndexes: [-1, 48] }, { outerPointIndexes: [0, 49] },
    { outerPointIndexes: [0, 48, 42] }, { outerPointIndexes: [0, '48'] },
  ];
  for (const change of invalid) await assert.rejects(build(change));
  const missing = request(); delete missing.bytesDigest; await assert.rejects(buildCalibrationPlan(missing));
  for (const change of [
    value => { value.business.target.value = 'another-place-id'; }, value => { value.business.id = 'other-business'; },
    value => { value.business.referenceCid = '123'; }, value => { value.business.centre.latitude += .001; },
    value => { value.business.name = 'Another branch'; }, value => { value.keywords[0] = 'new phrase'; },
    value => { value.grid.excludedPointIndexes = [1]; }, value => { value.grid.size = 5; },
    value => { value.grid.spacingMetres = 500; }, value => { value.search.zoom = 16; },
    value => { value.search.languageCode = 'fr'; }, value => { value.enabled = true; },
  ]) { const changed = structuredClone(pilot); change(changed); await assert.rejects(build({ pilotConfig: changed })); }
});

test('adopts only an unchanged disabled pilot business and allocates the next immutable revision', async () => {
  const db = database(), prior = await addPilot(db, pilot, 7), plan = await build();
  const existingBusiness = db.prepare('SELECT * FROM businesses').get(), existingConfig = db.prepare('SELECT * FROM configs').get();
  execute(db, plan);
  assert.deepEqual(db.prepare('SELECT * FROM businesses').get(), existingBusiness);
  assert.deepEqual(db.prepare('SELECT * FROM configs WHERE id=?').get(prior.id), existingConfig);
  assert.equal(db.prepare('SELECT revision FROM configs WHERE id=?').get(plan.configId).revision, 8);
  assert.equal(plan.configuration.revisionPolicy, 'next_business_revision');
  assert.equal(Object.hasOwn(plan.configuration, 'revision'), false);
  for (const change of [value => { value.business.name = 'Different owner'; }, value => { value.business.target.value = 'another-place-id'; }]) {
    const conflict = database(), changed = structuredClone(pilot); change(changed); await addPilot(conflict, changed);
    unchangedFailure(conflict, plan);
  }
});

test('repeat and conflicting approval IDs never reserve or rewrite a second scan', async () => {
  const db = database(), plan = await build(); execute(db, plan); finishUnpaid(db, plan);
  unchangedFailure(db, plan); unchangedFailure(db, await build({ keyword: 'bao buns' }));
  const other = database();
  other.prepare("INSERT INTO audit_events VALUES('some-other-business-approval','calibration_approved',?,?,'{}')").run(plan.approvalId, NOW - 1);
  unchangedFailure(other, plan);
});

test('uses stricter configuration caps without raising existing tighter policies', async () => {
  const restricted = structuredClone(pilot);
  restricted.limits.monthlyBudgetMicrousd = 8000; restricted.limits.developmentPhaseBudgetMicrousd = 9000;
  restricted.limits.maxProviderResponseBytes = 524288; restricted.limits.providerTimeoutSeconds = 10;
  const plan = await build({ pilotConfig: restricted }), db = database();
  db.prepare('INSERT INTO monthly_budgets VALUES(?,?,?)').run('2027-03', 7500, 'existing-policy');
  db.exec("UPDATE spending_phases SET cumulative_cap_microusd=8000 WHERE id='development'");
  execute(db, plan);
  assert.deepEqual({ ...db.prepare('SELECT * FROM monthly_budgets').get() }, { month: '2027-03', cap_microusd: 7500, policy_revision: 'existing-policy' });
  assert.equal(db.prepare("SELECT cumulative_cap_microusd FROM spending_phases WHERE id='development'").get().cumulative_cap_microusd, 8000);
  assert.deepEqual(JSON.parse(db.prepare('SELECT config_json FROM configs').get().config_json).limits, restricted.limits);
  const lower = database(); lower.prepare('INSERT INTO monthly_budgets VALUES(?,?,?)').run('2027-03', 5000000, 'old-policy');
  execute(lower, plan);
  assert.equal(lower.prepare('SELECT cap_microusd FROM monthly_budgets').get().cap_microusd, 8000);
  assert.equal(lower.prepare('SELECT policy_revision FROM monthly_budgets').get().policy_revision, 'old-policy');
  assert.equal(lower.prepare("SELECT cumulative_cap_microusd FROM spending_phases WHERE id='development'").get().cumulative_cap_microusd, 9000);
});

test('insufficient monthly/configuration/development budgets roll back even earlier approval and policy writes', async () => {
  for (const mode of ['month', 'phase', 'config-month', 'config-phase', 'month-recovery', 'phase-recovery']) {
    const db = database(), config = structuredClone(pilot);
    if (mode === 'config-month') config.limits.monthlyBudgetMicrousd = 7499;
    if (mode === 'config-phase') config.limits.developmentPhaseBudgetMicrousd = 7499;
    const plan = await build({ pilotConfig: config });
    db.prepare('INSERT INTO monthly_budgets VALUES(?,?,?)').run('2027-03', mode === 'month' ? 7499 : 7500, 'policy');
    if (mode === 'phase') db.exec("UPDATE spending_phases SET cumulative_cap_microusd=7499 WHERE id='development'");
    if (mode === 'month-recovery') db.prepare("INSERT INTO recovery_reservations VALUES('incident','month','2027-03',1,?)").run(NOW - 1);
    if (mode === 'phase-recovery') db.prepare("INSERT INTO recovery_reservations VALUES('incident','phase','development',992501,?)").run(NOW - 1);
    unchangedFailure(db, plan, /budget_exceeded/);
  }
});

test('held recovery reservations and prior month scans remain charged across approval IDs and month rollover', async () => {
  const db = database(), beforeMonth = Date.parse('2027-03-31T10:59:59Z') / 1000;
  const old = await build({ approvalId: 'old-month', now: beforeMonth });
  assert.equal(old.expected.budgetMonth, '2027-03'); execute(db, old); finishUnpaid(db, old);
  const next = await build({ approvalId: 'next-month', now: beforeMonth + 1 });
  assert.equal(next.expected.budgetMonth, '2027-04');
  db.prepare("INSERT INTO recovery_reservations VALUES('incident','phase','development',985000,?)").run(NOW);
  db.prepare("INSERT INTO monthly_budgets VALUES('2027-04',7500,'existing')").run();
  const oldScan = db.prepare('SELECT * FROM scans WHERE id=?').get(old.scanId), held = db.prepare('SELECT * FROM recovery_reservations').all();
  execute(db, next);
  assert.equal(db.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get().n, 15000);
  assert.deepEqual(db.prepare('SELECT * FROM scans WHERE id=?').get(old.scanId), oldScan);
  assert.deepEqual(db.prepare('SELECT * FROM recovery_reservations').all(), held);
  finishUnpaid(db, next);
  unchangedFailure(db, await build({ approvalId: 'new-month-no-reset', now: beforeMonth + 86400 * 32 }), /phase_budget_exceeded/);
});

test('unknown or overdrawn accounting outside the current month cannot be hidden by calibration', async () => {
  const plan = await build();
  for (const mode of ['missing-month', 'overdrawn-month', 'invalid-phase']) {
    const db = database();
    if (mode === 'overdrawn-month') db.exec("INSERT INTO monthly_budgets VALUES('2026-01',0,'prior')");
    db.prepare('INSERT INTO recovery_reservations VALUES(?,?,?,?,?)').run('incident', mode === 'invalid-phase' ? 'phase' : 'month',
      mode === 'invalid-phase' ? 'unknown-phase' : '2026-01', 1, NOW - 1);
    unchangedFailure(db, plan);
  }
});

test('execution-time pause, recovery, phases, unrelated work and missing trigger guards refuse every mutation', async () => {
  const plan = await build();
  for (const alter of [
    db => db.exec('UPDATE operational_control SET scans_paused=0'),
    db => db.exec('DELETE FROM operational_control'),
    db => db.exec('UPDATE recovery_control SET active=1'),
    db => db.prepare('UPDATE recovery_control SET blocked_before=?').run(NOW),
    db => db.exec("UPDATE spending_phases SET enabled=0 WHERE id='development'"),
    db => db.exec("UPDATE spending_phases SET enabled=1 WHERE id='production'"),
    db => db.exec("INSERT INTO businesses VALUES('another-business','Other',1)"),
    db => db.exec('DROP TRIGGER recovery_scan_guard'),
    db => db.prepare("INSERT INTO recovery_slots VALUES(?,?,'incident')").run(plan.businessId, plan.expected.scheduleSlot),
    db => db.prepare("INSERT INTO recovery_evidence VALUES('incident','prior-job','prior-scan','unknown',?,NULL,'unreviewed')").run(NOW - 1),
    async db => { const prior = await addPilot(db); db.prepare('INSERT INTO schedules VALUES(?,?,?,?,?)').run(plan.businessId, prior.id, 'Pacific/Auckland', '2027-03-10', NOW + 86400); },
    async db => { const old = await build({ approvalId: 'unrelated' }); execute(db, old); },
    async db => { const old = await build({ approvalId: 'unfinished-scan' }); execute(db, old); db.exec("UPDATE jobs SET state='cancelled'"); },
  ]) { const db = database(); await alter(db); unchangedFailure(db, plan); }
  const allowed = database(); allowed.prepare('UPDATE recovery_control SET blocked_before=?').run(NOW - 1); execute(allowed, plan);
  assert.equal(allowed.prepare('SELECT blocked_before FROM recovery_control').get().blocked_before, NOW - 1);
});

test('daily capacity counts the union of irreversible paid jobs and recovery evidence without double counting', async () => {
  for (const extra of [239, 240]) {
    const db = database(), prior = await build({ approvalId: 'prior-paid' }); execute(db, prior);
    // Synthetic prior intent rows exercise the real immutable accounting triggers.
    db.prepare("UPDATE jobs SET state='failed',paid_attempts=1,started_at=?,finished_at=?,error_code='provider_error' WHERE scan_id=?")
      .run(NOW - 10, NOW - 9, prior.scanId);
    db.prepare("UPDATE scans SET state='partial',finished_at=? WHERE id=?").run(NOW - 9, prior.scanId);
    const insert = db.prepare("INSERT INTO recovery_evidence VALUES('incident',?,'prior-scan','failed',?,NULL,'reviewed_known')");
    for (const id of prior.jobIds) insert.run(id, NOW - 10);
    for (let index = 0; index < extra; index++) insert.run(`lost-${index}`, NOW - 10);
    const paidBefore = db.prepare('SELECT * FROM jobs ORDER BY id').all(), recoveryBefore = db.prepare('SELECT * FROM recovery_evidence ORDER BY job_id').all();
    const next = await build({ approvalId: 'remaining-three' });
    if (extra === 240) unchangedFailure(db, next);
    else {
      execute(db, next);
      assert.deepEqual(db.prepare('SELECT * FROM jobs WHERE scan_id=? ORDER BY id').all(prior.scanId), paidBefore);
      assert.deepEqual(db.prepare('SELECT * FROM recovery_evidence ORDER BY job_id').all(), recoveryBefore);
      assert.equal(db.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get().n, 15000);
    }
  }
});

test('failure after job insertion rolls back approval, configuration, reservation and policy changes together', async () => {
  const db = database(), config = structuredClone(pilot);
  config.limits.developmentPhaseBudgetMicrousd = 9000;
  const plan = await build({ pilotConfig: config });
  const failing = { ...plan, statements: [...plan.statements, { sql: "SELECT json_extract('injected_write_failure','$')", params: [] }] };
  unchangedFailure(db, failing, /malformed JSON/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM scans').get().n, 0);
  assert.equal(db.prepare("SELECT cumulative_cap_microusd FROM spending_phases WHERE id='development'").get().cumulative_cap_microusd, 1000000);
});

test('competing prepared plans cannot both reserve while the first remains unfinished', async () => {
  const db = database(), first = await build({ approvalId: 'contender-one' }), second = await build({ approvalId: 'contender-two' });
  execute(db, first); unchangedFailure(db, second);
  assert.equal(db.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get().n, 7500);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 3);
});
