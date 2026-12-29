import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { buildFixtureBatch } from '../../scripts/gates/fixture.mjs';

const NOW = Date.parse('2027-01-06T12:00:00Z') / 1000;
const COMMIT = 'abcdef1234'.repeat(4);
const opened = [];
function database() {
  const db = new DatabaseSync(':memory:'); opened.push(db);
  for (const file of readdirSync('migrations').filter(file => file.endsWith('.sql')).sort()) db.exec(readFileSync(`migrations/${file}`, 'utf8'));
  return db;
}
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
const build = (overrides = {}) => buildFixtureBatch({ runId: 'fixture-run', stage: 'pilot', scheduledAt: NOW, sourceCommit: COMMIT, now: NOW, ...overrides });
function execute(db, batch) {
  db.exec('BEGIN IMMEDIATE');
  try { for (const statement of batch.statements) db.prepare(statement.sql).all(...statement.params); db.exec('COMMIT'); }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
function snapshot(db) {
  return JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map(({ name }) => [name, db.prepare(`SELECT * FROM ${name}`).all().map(row => JSON.stringify(row)).sort()]));
}
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
function cancelUnspentFixture(db) {
  db.exec("UPDATE jobs SET state='cancelled',finished_at=1800000000 WHERE state='pending' AND paid_attempts=0; UPDATE scans SET state='cancelled',finished_at=1800000000 WHERE state='planned';");
}

test('pilot imports exactly 245 synthetic pending jobs with disabled businesses and no schedules', async () => {
  const db = database(), batch = await build(); execute(db, batch);
  assert.deepEqual(batch.expected.scans.map(scan => [scan.jobs, scan.points, scan.keywords]), [[245, 49, 5]]);
  assert.equal(batch.expected.reservedMicrousd, 612500); assert.equal(batch.expected.fixtureScenario, 'near_limit');
  assert.equal(count(db, 'jobs'), 245); assert.equal(count(db, 'grid_points'), 49); assert.equal(count(db, 'keywords'), 5);
  assert.equal(count(db, 'schedules'), 0); assert.equal(db.prepare('SELECT enabled FROM businesses').get().enabled, 0);
  assert.equal(db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state='pending' AND paid_attempts=0 AND started_at IS NULL").get().n, 245);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM scans WHERE state='planned' AND spend_phase='development' AND deadline_at=scheduled_at+86400").get().n, 1);
  const config = JSON.parse(db.prepare('SELECT config_json FROM configs').get().config_json);
  assert.equal(config.enabled, false); assert.equal(config.business.target.value, 'synthetic-place-pilot');
  assert.deepEqual(config.business.centre, { latitude: -36.85, longitude: 174.76 });
  assert.ok(config.keywords.every(keyword => keyword.startsWith('synthetic phrase')));
  const audit = db.prepare('SELECT * FROM audit_events WHERE id=?').get(batch.approvalId);
  assert.equal(audit.event_type, 'staging_fixture_prepared'); assert.equal(JSON.parse(audit.details_json).sourceCommit, COMMIT);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type IN ('calibration_approved','release_approved')").get().n, 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.ok(batch.statements.every(statement => statement.params.length <= 100));
});
test('oversized adds 81-point one-keyword and first-19-point fixtures within the existing phase ledger', async () => {
  const db = database(), pilot = await build(), oversized = await build({ stage: 'oversized', now: NOW + 86400, scheduledAt: NOW + 86400 });
  execute(db, pilot); cancelUnspentFixture(db); execute(db, oversized);
  assert.deepEqual(oversized.expected.scans.map(scan => [scan.jobs, scan.points, scan.keywords]), [[81, 81, 1], [19, 19, 1]]);
  assert.equal(oversized.expected.reservedMicrousd, 250000); assert.equal(count(db, 'jobs'), 345);
  assert.equal(db.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get().n, 862500);
  const points = db.prepare('SELECT point_index FROM grid_points WHERE config_id=? ORDER BY point_index').all(oversized.configIds[1]);
  assert.deepEqual(points.map(row => row.point_index), Array.from({ length: 19 }, (_, index) => index));
  assert.equal(JSON.parse(db.prepare('SELECT config_json FROM configs WHERE id=?').get(oversized.configIds[0]).config_json).grid.size, 9);
  assert.equal(count(db, 'schedules'), 0); assert.equal(db.prepare('SELECT SUM(enabled) AS n FROM businesses').get().n, 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});
test('repeated preparation cannot reset paid intent, rewrite immutable configuration or change approval', async () => {
  const db = database(), batch = await build(); execute(db, batch);
  db.prepare("UPDATE jobs SET state='unknown',paid_attempts=1,started_at=? WHERE id=(SELECT id FROM jobs ORDER BY id LIMIT 1)").run(NOW);
  const before = snapshot(db);
  assert.throws(() => execute(db, batch), /constraint/i); assert.equal(snapshot(db), before);
  const changedCommit = await build({ sourceCommit: 'f'.repeat(40) });
  assert.deepEqual(changedCommit.configIds, batch.configIds); assert.equal(changedCommit.approvalId, batch.approvalId);
  assert.throws(() => execute(db, changedCommit), /constraint/i); assert.equal(snapshot(db), before);
  assert.throws(() => db.exec('UPDATE configs SET revision=2'), /config_immutable/);
  assert.throws(() => db.exec('DELETE FROM scans'), /scan_accounting_permanent/);
});
test('pause, recovery, phase and missing-control failures leave every table unchanged', async () => {
  for (const alter of [
    db => db.exec('UPDATE operational_control SET scans_paused=0'),
    db => db.exec('DELETE FROM operational_control'),
    db => db.exec('UPDATE recovery_control SET active=1'),
    db => db.exec('DROP TRIGGER recovery_control_no_delete; DELETE FROM recovery_control'),
    db => db.exec("UPDATE spending_phases SET enabled=1 WHERE id='production'"),
    db => db.exec("DROP TRIGGER phase_no_delete; DELETE FROM spending_phases WHERE id='production'"),
    db => db.exec("UPDATE spending_phases SET enabled=0 WHERE id='development'"),
    db => db.exec('DROP TRIGGER reserve_scan_budget'),
  ]) {
    const db = database(); alter(db); const before = snapshot(db);
    const batch = await build();
    assert.throws(() => execute(db, batch), /constraint/i); assert.equal(snapshot(db), before);
  }
});
test('existing schedules and deterministic identity collisions fail without adopting or modifying data', async () => {
  const batch = await build();
  for (const arrange of [
    db => db.prepare("INSERT INTO businesses VALUES(?,'Existing identity',0)").run(batch.businessIds[0]),
    db => db.prepare("INSERT INTO audit_events VALUES(?,'unrelated','existing',1,'{}')").run(batch.approvalId),
  ]) {
    const db = database(); arrange(db); const before = snapshot(db);
    assert.throws(() => execute(db, batch), /constraint/i); assert.equal(snapshot(db), before);
  }
  const db = database(); execute(db, batch);
  db.prepare("INSERT INTO schedules VALUES(?,?,'Pacific/Auckland','2027-01-13',?)").run(batch.businessIds[0], batch.configIds[0], NOW + 604800);
  const second = await build({ runId: 'other-run' }), before = snapshot(db);
  assert.throws(() => execute(db, second), /constraint/i); assert.equal(snapshot(db), before);
});
test('tighter monthly/development caps are preserved and insufficient caps roll back the whole preparation', async () => {
  const db = database();
  db.exec("INSERT INTO monthly_budgets VALUES('2027-01',900000,'existing-tight-policy'); UPDATE spending_phases SET cumulative_cap_microusd=950000 WHERE id='development';");
  execute(db, await build()); cancelUnspentFixture(db); execute(db, await build({ stage: 'oversized' }));
  assert.deepEqual({ ...db.prepare('SELECT * FROM monthly_budgets').get() }, { month: '2027-01', cap_microusd: 900000, policy_revision: 'existing-tight-policy' });
  assert.equal(db.prepare("SELECT cumulative_cap_microusd FROM spending_phases WHERE id='development'").get().cumulative_cap_microusd, 950000);
  for (const setup of [
    "INSERT INTO monthly_budgets VALUES('2027-01',612499,'too-tight')",
    "UPDATE spending_phases SET cumulative_cap_microusd=612499 WHERE id='development'",
  ]) {
    const limited = database(); limited.exec(setup); const before = snapshot(limited), batch = await build();
    assert.throws(() => execute(limited, batch), /budget_exceeded/); assert.equal(snapshot(limited), before);
  }
});
test('recovery accounting participates in admission and a second-scan failure rolls back the first oversized scan', async () => {
  for (const kind of ['phase', 'month']) {
    const db = database(); execute(db, await build()); cancelUnspentFixture(db);
    if (kind === 'month') db.exec("UPDATE monthly_budgets SET cap_microusd=1000000 WHERE month='2027-01'");
    db.prepare('INSERT INTO recovery_reservations VALUES(?,?,?,?,?)').run('incident', kind, kind === 'phase' ? 'development' : '2027-01', 140000, NOW);
    const before = snapshot(db), batch = await build({ stage: 'oversized' });
    assert.throws(() => execute(db, batch), /budget_exceeded/); assert.equal(snapshot(db), before);
    assert.equal(count(db, 'jobs'), 245); assert.equal(count(db, 'scans'), 1);
  }
});
test('a recovered slot or blocked timestamp cannot be used by new fixture work', async () => {
  const db = database(), batch = await build();
  db.prepare('UPDATE recovery_control SET blocked_before=? WHERE id=1').run(NOW);
  const before = snapshot(db);
  assert.throws(() => execute(db, batch), /recovery_barrier_active/); assert.equal(snapshot(db), before);
  const slots = database();
  slots.prepare('INSERT INTO recovery_slots VALUES(?,?,?)').run(batch.businessIds[0], 'fixture:fixture-run:pilot:pilot', 'old-incident');
  const previous = snapshot(slots);
  assert.throws(() => execute(slots, batch), /recovery_barrier_active/); assert.equal(snapshot(slots), previous);
});
test('Auckland month uses the scheduled time and every allowed run ID maps to distinct valid synthetic slugs', async () => {
  const at = Date.parse('2027-01-31T12:00:00Z') / 1000;
  const boundary = await build({ scheduledAt: at, now: at });
  assert.equal(boundary.expected.budgetMonth, '2027-02');
  for (const runId of ['a-', 'a--b', 'a'.repeat(32)]) {
    const db = database(), batch = await build({ runId }); execute(db, batch);
    assert.ok(batch.businessIds.every(id => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) && id.length <= 80));
    assert.ok(batch.configIds.every(id => id.length <= 100));
  }
  assert.notDeepEqual((await build({ runId: 'a-b' })).businessIds, (await build({ runId: 'a--b' })).businessIds);
});
test('invalid scope, arbitrary inputs and past/unbounded/non-quarter-hour times fail before producing statements', async () => {
  for (const change of [
    { runId: '' }, { runId: 'UPPER' }, { runId: '-a' }, { runId: 'a'.repeat(33) },
    { stage: 'production' }, { stage: 'weekly' }, { sourceCommit: 'abcdef1' }, { sourceCommit: 'x'.repeat(40) },
    { now: NOW + 1 }, { scheduledAt: NOW - 900 }, { scheduledAt: NOW + 86401 }, { scheduledAt: NOW + 1 },
    { scheduledAt: NaN }, { identity: 'arbitrary-private-input' },
  ]) await assert.rejects(build(change));
  assert.equal((await build({ scheduledAt: NOW + 86400 })).expected.scans[0].scheduledAt, NOW + 86400);
});
test('unfinished jobs atomically block another preparation even if a prior external preflight was clear', async () => {
  for (const state of ['pending', 'claimed', 'request_started']) {
    const db = database(); execute(db, await build());
    const id = db.prepare('SELECT id FROM jobs ORDER BY id LIMIT 1').get().id;
    db.prepare("UPDATE jobs SET state='cancelled',finished_at=? WHERE id<>?").run(NOW, id);
    if (state === 'claimed') db.prepare("UPDATE jobs SET state='claimed',claim_token='fixture-owner',lease_until=? WHERE id=?").run(NOW + 60, id);
    if (state === 'request_started') db.prepare("UPDATE jobs SET state='request_started',paid_attempts=1,started_at=?,claim_token='fixture-owner' WHERE id=?").run(NOW, id);
    const before = snapshot(db), oversized = await build({ stage: 'oversized' });
    assert.throws(() => execute(db, oversized), /constraint/i); assert.equal(snapshot(db), before);
  }
});
