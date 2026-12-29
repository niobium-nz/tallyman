import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { buildRetentionFixture } from '../../scripts/gates/retention-fixture.mjs';
import { buildFixtureBatch } from '../../scripts/gates/fixture.mjs';

const NOW = Date.parse('2027-03-06T12:00:00Z') / 1000, COMMIT = 'a'.repeat(40), opened = [];
function database() {
  const db = new DatabaseSync(':memory:'); opened.push(db); db.exec('PRAGMA foreign_keys=ON');
  for (const name of readdirSync('migrations').filter(name => name.endsWith('.sql')).sort()) db.exec(readFileSync(`migrations/${name}`, 'utf8'));
  return db;
}
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
const build = changes => buildRetentionFixture({ runId: 'retention-test', sourceCommit: COMMIT, now: NOW, ...changes });
function execute(db, batch) {
  db.exec('BEGIN IMMEDIATE');
  try { for (const statement of batch.statements) db.prepare(statement.sql).all(...statement.params); db.exec('COMMIT'); }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
function snapshot(db) {
  return JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map(({ name }) => [name, db.prepare(`SELECT * FROM ${name}`).all().map(row => JSON.stringify(row)).sort()]));
}

test('seeds 50 pending unpaid aged jobs with current creation times and no fabricated results or summaries', async () => {
  const db = database(), batch = await build(); execute(db, batch);
  assert.equal(batch.expected.jobs, 50); assert.equal(batch.expected.reservedMicrousd, 125000);
  assert.equal(batch.expected.scanCount, 5); assert.equal(batch.expected.summariesAfterDeadlineMaintenance, 50);
  assert.equal(batch.statements.length, 32); assert.ok(batch.statements.every(statement => statement.params.length <= 100));
  assert.equal(batch.expected.syntheticScheduledAt, Date.parse('2026-01-01T00:00:00Z') / 1000);
  assert.equal(batch.expected.importedAt, NOW); assert.equal(batch.expected.budgetMonth, '2026-01');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 50);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM scan_summaries').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM schedules').get().n, 0);
  assert.equal(db.prepare('SELECT SUM(enabled) AS n FROM businesses').get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state='pending' AND paid_attempts=0 AND started_at IS NULL AND finished_at IS NULL AND outcome IS NULL AND observed_at IS NULL AND provider_task_id IS NULL").get().n, 50);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM scans WHERE state='planned' AND created_at=? AND scheduled_at=? AND deadline_at=? AND expected_jobs=10 AND unit_reservation_microusd=2500 AND reserved_microusd=25000 AND spend_phase='development'")
    .get(NOW, batch.expected.syntheticScheduledAt, batch.expected.deadlineAt).n, 5);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM configs WHERE created_at=? AND source_commit=?').get(NOW, COMMIT).n, 5);
  assert.deepEqual(db.prepare('SELECT id FROM jobs ORDER BY id').all().map(row => row.id), [...batch.jobIds].sort());
  for (const row of db.prepare('SELECT config_json FROM configs').all()) {
    const config = JSON.parse(row.config_json); assert.equal(config.enabled, false);
    assert.equal(config.keywords.length, 10); assert.equal(config.grid.size, 3); assert.equal(config.grid.excludedPointIndexes.length, 8);
    assert.match(config.business.identityProvenance, /Synthetic retention-only/);
  }
  const marker = db.prepare('SELECT * FROM audit_events WHERE id=?').get(batch.approvalId);
  assert.equal(marker.created_at, NOW); assert.equal(marker.event_type, 'staging_retention_prepared');
  assert.deepEqual(JSON.parse(marker.details_json), batch.audit); assert.equal(batch.audit.historicalProviderObservations, false);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('existing monthly policy is retained and all month/phase recovery holds count', async () => {
  for (const failure of ['month', 'phase', 'month_recovery', 'phase_recovery']) {
    const db = database(), batch = await build();
    db.prepare('INSERT INTO monthly_budgets VALUES(?,?,?)').run(batch.expected.budgetMonth,
      failure === 'month' ? 124999 : failure === 'month_recovery' ? 125000 : 5000000, 'existing-policy');
    if (failure === 'phase') db.exec("UPDATE spending_phases SET cumulative_cap_microusd=124999 WHERE id='development'");
    if (failure === 'month_recovery') db.prepare("INSERT INTO recovery_reservations VALUES('old-recovery','month',?,1,?)").run(batch.expected.budgetMonth, NOW);
    if (failure === 'phase_recovery') db.prepare("INSERT INTO recovery_reservations VALUES('old-recovery','phase','development',875001,?)").run(NOW);
    const before = snapshot(db); assert.throws(() => execute(db, batch), /budget_exceeded/); assert.equal(snapshot(db), before);
  }
  const db = database(), batch = await build();
  db.prepare('INSERT INTO monthly_budgets VALUES(?,?,?)').run(batch.expected.budgetMonth, 125000, 'existing-policy');
  db.prepare("INSERT INTO recovery_reservations VALUES('old-recovery','phase','development',875000,?)").run(NOW);
  execute(db, batch);
  assert.deepEqual({ ...db.prepare('SELECT * FROM monthly_budgets').get() }, { month: batch.expected.budgetMonth, cap_microusd: 125000, policy_revision: 'existing-policy' });
  assert.equal(db.prepare("SELECT SUM(reserved_microusd)+(SELECT SUM(amount_microusd) FROM recovery_reservations WHERE kind='phase') AS n FROM scans").get().n, 1000000);
});

test('a recovery barrier at or after the aged schedule refuses the whole seed without lowering it', async () => {
  const batch = await build();
  for (const boundary of [batch.expected.syntheticScheduledAt, NOW]) {
    const db = database(); db.prepare('UPDATE recovery_control SET blocked_before=?').run(boundary);
    const before = snapshot(db); assert.throws(() => execute(db, batch), /constraint/); assert.equal(snapshot(db), before);
  }
  const db = database(); db.prepare('UPDATE recovery_control SET blocked_before=?').run(batch.expected.syntheticScheduledAt - 1);
  execute(db, batch); assert.equal(db.prepare('SELECT blocked_before FROM recovery_control').get().blocked_before, batch.expected.syntheticScheduledAt - 1);
});

test('pause, phase, recovery, trigger and identity failures leave every row unchanged', async () => {
  const batch = await build();
  for (const alter of [
    db => db.exec('UPDATE operational_control SET scans_paused=0'),
    db => db.exec('DELETE FROM operational_control'),
    db => db.exec('UPDATE recovery_control SET active=1'),
    db => db.exec("UPDATE spending_phases SET enabled=1 WHERE id='production'"),
    db => db.exec("UPDATE spending_phases SET enabled=0 WHERE id='development'"),
    db => db.exec('DROP TRIGGER reserve_scan_budget'),
    db => db.exec('DROP TRIGGER freeze_paid_started_at'),
    db => db.exec("INSERT INTO businesses VALUES('enabled-business','Unrelated',1)"),
    db => db.prepare("INSERT INTO businesses VALUES(?,'Existing',0)").run(batch.businessIds[0]),
    db => db.prepare("INSERT INTO audit_events VALUES(?,'other','other',1,'{}')").run(batch.approvalId),
  ]) {
    const db = database(); alter(db); const before = snapshot(db);
    assert.throws(() => execute(db, batch), /constraint/); assert.equal(snapshot(db), before);
  }
});

test('existing unfinished work or schedules cannot be adopted by the retention seed', async () => {
  const batch = await build();
  for (const withSchedule of [false, true]) {
    const db = database(), prior = await buildFixtureBatch({ runId: 'prior', stage: 'pilot', sourceCommit: COMMIT, now: NOW, scheduledAt: NOW });
    execute(db, prior);
    if (withSchedule) {
      db.exec("UPDATE jobs SET state='cancelled'; UPDATE scans SET state='cancelled'");
      db.prepare("INSERT INTO schedules VALUES(?,?,'Pacific/Auckland','2027-03-10',?)").run(prior.businessIds[0], prior.configIds[0], NOW + 86400);
    }
    const before = snapshot(db); assert.throws(() => execute(db, batch), /constraint/); assert.equal(snapshot(db), before);
  }
});

test('duplicate identity cannot be reseeded after its unpaid jobs become terminal', async () => {
  const db = database(), batch = await build(); execute(db, batch);
  db.exec("UPDATE jobs SET state='cancelled'; UPDATE scans SET state='cancelled'");
  const before = snapshot(db); assert.throws(() => execute(db, batch), /constraint/); assert.equal(snapshot(db), before);
  assert.throws(() => db.exec('UPDATE scans SET scheduled_at=scheduled_at+1'), /scan_identity_immutable/);
  assert.throws(() => db.exec('DELETE FROM scans'), /scan_accounting_permanent/);
});

test('input is closed and historical dates cannot be supplied or substituted for the import clock', async () => {
  for (const change of [{ runId: 'UPPER' }, { sourceCommit: 'short' }, { now: 1 }, { now: 1.5 }, { now: Number.MAX_SAFE_INTEGER },
    { scheduledAt: NOW - 400 * 86400 }, { phase: 'production' }, { jobs: 100 }]) await assert.rejects(build(change));
  const batch = await build({ runId: 'safe--run-', now: Date.parse('2028-03-31T23:59:59Z') / 1000 });
  assert.ok(batch.expected.deadlineAt < Date.parse('2027-02-28T00:00:00Z') / 1000);
  assert.ok(batch.businessIds.every(id => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)));
});
