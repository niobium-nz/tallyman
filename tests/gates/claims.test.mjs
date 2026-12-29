import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { buildFixtureBatch } from '../../scripts/gates/fixture.mjs';
import { buildFixtureActivation } from '../../scripts/gates/activation.mjs';
import { buildFixtureClaims } from '../../scripts/gates/claims.mjs';
import { claimJobStatement } from '../../src/db/claim.ts';

const NOW = Date.parse('2027-01-06T12:00:00Z') / 1000, DAY = 86400, UNTIL = NOW + 26 * 3600;
const COMMIT = 'a'.repeat(40), ARTIFACT = 'b'.repeat(64), BYTES = 'c'.repeat(64);
const TARGET = { environment: 'staging', workerName: 'tallyman-staging', databaseId: 'staging-database', queueId: 'staging-queue' };
const opened = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
function execute(db, batch) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = batch.statements.map(({ sql, params }) => db.prepare(sql).all(...params)); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
async function setup({ stage = 'oversized', runId = 'claims-test' } = {}) {
  const db = new DatabaseSync(':memory:'); opened.push(db);
  for (const file of readdirSync('migrations').filter(file => file.endsWith('.sql')).sort()) db.exec(readFileSync(`migrations/${file}`, 'utf8'));
  const batch = await buildFixtureBatch({ runId, stage, scheduledAt: NOW, sourceCommit: COMMIT, now: NOW }); execute(db, batch);
  const prepared = { schemaVersion: 1, operation: 'prepare_staging_fixtures', state: 'prepared', createdAt: NOW,
    request: { schemaVersion: 1, environment: 'staging', runId, stage, scheduledAt: NOW,
      release: { commit: COMMIT, runId: '123', runAttempt: '1', artifactDigest: ARTIFACT, versionId: 'staging-version' } },
    target: { ...TARGET }, artifactDigest: ARTIFACT, bytesDigest: BYTES, expected: batch.expected,
    scanIds: batch.scanIds, configIds: batch.configIds, businessIds: batch.businessIds, approvalId: batch.approvalId,
    completedAt: NOW, scansPaused: true, workerHardOff: true };
  return { db, prepared };
}
const claims = (prepared, change = {}) => buildFixtureClaims({ prepared, now: NOW, until: UNTIL, cpuSnapshot: null, ...change });
const activation = (prepared, claimReceipt, change = {}) => buildFixtureActivation({ prepared, now: NOW + 60, until: UNTIL,
  cpuSnapshot: null, claimReceipt, ...change });
function snapshot(db, tables) {
  return JSON.stringify((tables ?? db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map(row => row.name)).map(name => [name, db.prepare(`SELECT * FROM ${name}`).all().map(row => JSON.stringify(row)).sort()]));
}
function unchangedFailure(db, batch) {
  const before = snapshot(db); assert.throws(() => execute(db, batch)); assert.equal(snapshot(db), before);
}
function marker(db, id) { return db.prepare('SELECT * FROM audit_events WHERE id=?').get(id); }

test('claim preparation uses 25 ordinary transitions, actual now plus 60, and preserves all accounting and pause state', async () => {
  const { db, prepared } = await setup(), allJobs = db.prepare('SELECT * FROM jobs ORDER BY id').all();
  const tables = ['scans', 'monthly_budgets', 'spending_phases', 'businesses', 'configs', 'keywords', 'grid_points',
    'operational_control', 'recovery_control', 'recovery_reservations', 'recovery_evidence', 'recovery_slots'];
  const before = snapshot(db, tables), batch = await claims(prepared), receipt = batch.claimReceipt;
  assert.equal(batch.statements.length, 27); assert.equal(receipt.claimedAt, NOW); assert.equal(receipt.leaseUntil, NOW + 60);
  assert.equal(receipt.until, UNTIL); assert.equal(receipt.claims.length, 25); assert.equal(new Set(receipt.claims.map(c => c.token)).size, 25);
  assert.deepEqual(receipt.claims.map(c => c.jobId), allJobs.slice(0, 25).map(j => j.id));
  for (const [index, claim] of receipt.claims.entries()) {
    assert.deepEqual(batch.statements[index + 1], claimJobStatement({ id: claim.jobId, token: claim.token, now: NOW }));
  }
  const results = execute(db, batch);
  assert.deepEqual({ ...results.at(-1)[0] }, { claimedJobs: 25, pendingJobs: 75, scansPaused: 1 });
  assert.equal(snapshot(db, tables), before);
  const actual = db.prepare('SELECT * FROM jobs ORDER BY id').all();
  for (const [index, job] of actual.entries()) assert.deepEqual({ ...job }, index < 25
    ? { ...allJobs[index], state: 'claimed', claim_token: receipt.claims[index].token, lease_until: NOW + 60 } : { ...allJobs[index] });
  assert.equal(marker(db, batch.approvalId).event_type, 'staging_fixture_claims_prepared');
  assert.equal(marker(db, batch.approvalId).subject_id, prepared.approvalId);
  assert.equal(marker(db, batch.approvalId).created_at, NOW);
  assert.equal(marker(db, batch.approvalId).details_json, JSON.stringify(receipt));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM audit_events WHERE event_type IN('staging_fixture_activated','release_approved','calibration_approved')").get().n, 0);
  assert.equal(batch.expected.claimedJobs, 25); assert.equal(batch.expected.pendingJobs, 75); assert.equal(batch.expected.jobs, 100);
  assert.equal(batch.expected.reservedMicrousd, 250000); assert.equal(batch.expected.businessesEnabled, false);
  assert.ok(batch.statements.every(statement => statement.params.length <= 100));
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('claims are limited to oversized cohorts and need a full real lease before the finite window and scan deadline', async () => {
  const { prepared } = await setup(), pilot = await setup({ stage: 'pilot' });
  await assert.rejects(claims(pilot.prepared), { code: 'fixture_claims_require_oversized' });
  for (const change of [{ now: NOW - 1 }, { now: NOW + 0.5 }, { now: NOW + DAY }, { until: NOW + 60 },
    { now: NOW + DAY - 60 }, { arbitrary: true }]) await assert.rejects(claims(prepared, change));
  const last = await claims(prepared, { now: NOW + DAY - 61 });
  assert.equal(last.claimReceipt.leaseUntil, NOW + DAY - 1);
});

test('duplicate preparation or rebuilding the same claim ID never resets claims or replaces the original receipt', async () => {
  const { db, prepared } = await setup(), batch = await claims(prepared); execute(db, batch);
  unchangedFailure(db, batch);
  const rebuilt = await claims(prepared, { now: NOW + 1 });
  assert.notDeepEqual(rebuilt.claimReceipt.claims.map(c => c.token), batch.claimReceipt.claims.map(c => c.token));
  unchangedFailure(db, rebuilt);
  assert.equal(marker(db, batch.approvalId).details_json, JSON.stringify(batch.claimReceipt));
});

test('activation waits for natural lease expiry and preserves claims for the real scheduler to repair', async () => {
  const { db, prepared } = await setup(), batch = await claims(prepared); execute(db, batch);
  const before = snapshot(db, ['jobs', 'scans', 'monthly_budgets', 'spending_phases', 'recovery_evidence']);
  await assert.rejects(activation(prepared, batch.claimReceipt, { now: NOW + 59 }), { code: 'invalid_fixture_claim_receipt' });
  const active = await activation(prepared, batch.claimReceipt); execute(db, active);
  assert.equal(snapshot(db, ['jobs', 'scans', 'monthly_budgets', 'spending_phases', 'recovery_evidence']), before);
  assert.equal(db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 0);
  assert.equal(db.prepare('SELECT SUM(enabled) n FROM businesses').get().n, 2);
  assert.equal(active.expected.claimedJobs, 25); assert.equal(active.expected.pendingJobs, 75);
  assert.equal(JSON.parse(marker(db, active.approvalId).details_json).claimApprovalId, batch.approvalId);
  unchangedFailure(db, active);
});

test('receipt validation is closed and rejects changed IDs, order, time, counts, tokens or window', async () => {
  const { prepared } = await setup(), receipt = (await claims(prepared)).claimReceipt;
  for (const mutate of [
    value => { value.extra = true; }, value => { delete value.until; }, value => { value.schemaVersion = 2; },
    value => { value.runId = 'other'; }, value => { value.stage = 'pilot'; }, value => { value.preparedApprovalId += '-other'; },
    value => { value.claimApprovalId += '-other'; }, value => { value.claimedAt--; }, value => { value.leaseUntil--; },
    value => { value.until--; }, value => { value.claims.pop(); }, value => { value.claims.push(value.claims[0]); },
    value => { value.claims.reverse(); }, value => { value.claims[1].jobId = value.claims[0].jobId; },
    value => { value.claims[1].token = value.claims[0].token; }, value => { value.claims[0].token = 'not-uuid'; },
    value => { value.claims[0].leaseUntil--; }, value => { value.claims[0].extra = 1; },
  ]) {
    const changed = structuredClone(receipt); mutate(changed);
    await assert.rejects(activation(prepared, changed), { code: 'invalid_fixture_claim_receipt' });
  }
  await assert.rejects(activation(prepared, null), { code: 'invalid_fixture_claim_receipt' });
});

test('activation requires the exact immutable claim marker and refuses ordinary activation after claim preparation', async () => {
  for (const alter of [
    (db, id) => db.prepare('DELETE FROM audit_events WHERE id=?').run(id),
    (db, id) => db.prepare("UPDATE audit_events SET event_type='other' WHERE id=?").run(id),
    (db, id) => db.prepare("UPDATE audit_events SET subject_id='other' WHERE id=?").run(id),
    (db, id) => db.prepare('UPDATE audit_events SET created_at=created_at+1 WHERE id=?').run(id),
    (db, id) => db.prepare("UPDATE audit_events SET details_json='{}' WHERE id=?").run(id),
    (db, id) => db.prepare("UPDATE audit_events SET details_json=' '||details_json WHERE id=?").run(id),
    (db, _id, p) => db.prepare("INSERT INTO audit_events VALUES('duplicate-claim-marker','staging_fixture_claims_prepared',?,?,'{}')").run(p.approvalId, NOW),
  ]) {
    const { db, prepared } = await setup(), batch = await claims(prepared); execute(db, batch);
    alter(db, batch.approvalId, prepared); unchangedFailure(db, await activation(prepared, batch.claimReceipt));
  }
  const { db, prepared } = await setup(), batch = await claims(prepared); execute(db, batch);
  unchangedFailure(db, await activation(prepared, undefined));
  db.exec("UPDATE jobs SET state='pending',claim_token=NULL,lease_until=NULL WHERE state='claimed'");
  unchangedFailure(db, await activation(prepared, undefined));
  unchangedFailure(db, await activation(prepared, batch.claimReceipt));
});

test('missing, recovered, paid, retokened or otherwise touched claims and pending jobs reject activation atomically', async () => {
  for (const change of [
    "DELETE FROM jobs WHERE id=?", "UPDATE jobs SET state='pending',claim_token=NULL,lease_until=NULL WHERE id=?",
    "UPDATE jobs SET state='request_started',paid_attempts=1,started_at=1 WHERE id=?",
    "UPDATE jobs SET claim_token='another-owner' WHERE id=?", 'UPDATE jobs SET claim_token=NULL WHERE id=?',
    'UPDATE jobs SET lease_until=lease_until-1 WHERE id=?', 'UPDATE jobs SET last_enqueued_at=1 WHERE id=?',
    'UPDATE jobs SET started_at=1 WHERE id=?', 'UPDATE jobs SET provider_cost_microusd=0 WHERE id=?',
    "UPDATE jobs SET error_code='touched' WHERE id=?",
  ]) {
    const { db, prepared } = await setup(), batch = await claims(prepared); execute(db, batch);
    db.prepare(change).run(batch.claimReceipt.claims[0].jobId);
    unchangedFailure(db, await activation(prepared, batch.claimReceipt));
  }
  const { db, prepared } = await setup(), batch = await claims(prepared); execute(db, batch);
  db.exec("UPDATE jobs SET state='claimed',claim_token='unexpected',lease_until=1 WHERE id=(SELECT id FROM jobs WHERE state='pending' LIMIT 1)");
  unchangedFailure(db, await activation(prepared, batch.claimReceipt));
});

test('claim preparation shares pause, recovery, phase, schedule, untouched-cohort, CPU and actual budget guards', async () => {
  for (const alter of [
    db => db.exec('UPDATE operational_control SET scans_paused=0'),
    db => db.exec('UPDATE recovery_control SET active=1'),
    db => db.exec(`UPDATE recovery_control SET blocked_before=${NOW}`),
    db => db.exec("UPDATE spending_phases SET enabled=0 WHERE id='development'"),
    db => db.exec("UPDATE spending_phases SET enabled=1 WHERE id='production'"),
    db => db.exec('UPDATE businesses SET enabled=1'),
    db => db.exec("UPDATE jobs SET last_enqueued_at=1 WHERE id=(SELECT id FROM jobs LIMIT 1)"),
    db => db.exec("UPDATE spending_phases SET cumulative_cap_microusd=249999 WHERE id='development'"),
    db => db.exec('UPDATE monthly_budgets SET cap_microusd=249999'),
    db => db.exec("INSERT INTO recovery_reservations VALUES('old','phase','development',750001,1)"),
    db => db.exec("INSERT INTO recovery_reservations VALUES('old','month','2027-01',4750001,1)"),
    db => db.exec("INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',1,'{}')"),
    (db, p) => db.prepare("INSERT INTO schedules VALUES(?,?,'Pacific/Auckland','2027-01-13',?)").run(p.businessIds[0], p.configIds[0], NOW + DAY),
    (db, p) => db.prepare('DELETE FROM audit_events WHERE id=?').run(p.approvalId),
  ]) {
    const { db, prepared } = await setup(), batch = await claims(prepared); alter(db, prepared); unchangedFailure(db, batch);
  }
  const { db, prepared } = await setup();
  db.exec("UPDATE monthly_budgets SET cap_microusd=250000; UPDATE spending_phases SET cumulative_cap_microusd=250000 WHERE id='development'");
  execute(db, await claims(prepared));
  assert.equal(db.prepare('SELECT cap_microusd FROM monthly_budgets').get().cap_microusd, 250000);
});

test('restored daily intents count against the full 100-job cohort without double counting', async () => {
  for (const count of [145, 146]) {
    const { db, prepared } = await setup(), batch = await claims(prepared);
    for (const recovery of ['one', 'two']) for (let index = 0; index < count; index++) db.prepare(
      "INSERT INTO recovery_evidence(recovery_id,job_id,scan_id,prior_state,started_at) VALUES(?,?,?,'unknown',?)").run(recovery, `lost-${index}`, 'lost-scan', NOW);
    if (count === 145) execute(db, batch); else unchangedFailure(db, batch);
  }
});

test('partial claim failure or final assertion drift rolls back all 25 claims and their audit marker', async () => {
  for (const arrange of [
    (db, id) => db.exec(`CREATE TRIGGER ignore_one_claim BEFORE UPDATE OF state ON jobs WHEN NEW.id='${id}' AND NEW.state='claimed' BEGIN SELECT RAISE(IGNORE); END`),
    (db, id) => db.exec(`CREATE TRIGGER corrupt_one_claim AFTER UPDATE OF state ON jobs WHEN NEW.id='${id}' AND NEW.state='claimed' BEGIN UPDATE jobs SET claim_token=NULL WHERE id=NEW.id; END`),
    (db, id) => db.exec(`CREATE TRIGGER cpu_changes_after_claim AFTER UPDATE OF state ON jobs WHEN NEW.id='${id}' AND NEW.state='claimed' BEGIN INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',1,'{}'); END`),
  ]) {
    const { db, prepared } = await setup(), batch = await claims(prepared);
    arrange(db, batch.claimReceipt.claims[12].jobId); unchangedFailure(db, batch);
    assert.equal(marker(db, batch.approvalId), undefined);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs WHERE state='pending'").get().n, 100);
  }
});
