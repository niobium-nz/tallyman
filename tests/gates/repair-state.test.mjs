import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteD1 } from '../db/sqlite-d1.ts';
import { buildFixtureBatch } from '../../scripts/gates/fixture.mjs';
import { buildFixtureClaims } from '../../scripts/gates/claims.mjs';
import { buildFixtureActivation } from '../../scripts/gates/activation.mjs';
import { expiredClaimRecoveryStatements } from '../../src/db/claim-recovery.ts';
import { dispatchPending } from '../../src/worker/dispatcher.ts';
import { inspectRepairReady } from '../../scripts/gates/repair-state.mjs';
import { resolveFixtureRelease } from '../../scripts/gates/release-record.mjs';

const NOW = 1800000000, UNTIL = NOW + 26 * 3600, COMMIT = 'a'.repeat(40), ARTIFACT = 'b'.repeat(64), BYTES = 'c'.repeat(64);
const TARGET = { environment: 'staging', workerName: 'tallyman-staging', databaseId: 'staging-database', queueId: 'staging-queue' };
const plain = value => JSON.parse(JSON.stringify(value));
async function execute(db, statements) { return db.batch(statements.map(({ sql, params }) => db.prepare(sql).bind(...params))); }
async function setup(t, { recovered = true, published = true, restored = false } = {}) {
  const db = new SqliteD1(); t.after(() => db.sqlite.close());
  const versionId = restored ? 'restored-version' : 'original-version';
  const batch = await buildFixtureBatch({ runId: 'repair-test', stage: 'oversized', scheduledAt: NOW, sourceCommit: COMMIT, now: NOW });
  await execute(db, batch.statements);
  const prepared = { schemaVersion: 1, operation: 'prepare_staging_fixtures', state: 'prepared', createdAt: NOW, completedAt: NOW,
    request: { schemaVersion: 1, environment: 'staging', runId: 'repair-test', stage: 'oversized', scheduledAt: NOW,
      release: { commit: COMMIT, runId: '123', runAttempt: '1', artifactDigest: ARTIFACT, versionId } },
    target: TARGET, artifactDigest: ARTIFACT, bytesDigest: BYTES, expected: batch.expected, scanIds: batch.scanIds,
    configIds: batch.configIds, businessIds: batch.businessIds, approvalId: batch.approvalId, scansPaused: true, workerHardOff: true };
  const originalId = 'release-123-1-staging', original = { schemaVersion: 1, environment: 'staging', commit: COMMIT, runId: '123', runAttempt: '1',
    artifactDigest: ARTIFACT, state: 'passed', scansPaused: true, deployedVersion: 'original-version' };
  db.sqlite.prepare("INSERT INTO audit_events VALUES(?,'release_record','release',?,?)").run(originalId, NOW, JSON.stringify(original));
  if (restored) db.sqlite.prepare("INSERT INTO audit_events VALUES(?,'release_record','release',?,?)").run(`${originalId}-restore-repair`, NOW,
    JSON.stringify({ ...original, bytesDigest: BYTES, deployedVersion: versionId,
      restoration: { id: 'repair', originalReleaseId: originalId, originalReleaseRecord: JSON.stringify(original) } }));
  const profile = { schemaVersion: 1, operation: 'configure_staging_fixture_profile', state: 'configured', createdAt: NOW,
    environment: 'staging', runId: 'repair-test', stage: 'oversized', until: UNTIL, fixtureScenario: 'oversized',
    artifactDigest: ARTIFACT, bytesDigest: BYTES, commit: COMMIT, releaseRunId: '123', releaseRunAttempt: '1', beforeVersion: versionId,
    journalId: 'staging-fixture-profile-repair-test-oversized', target: TARGET, scanIds: batch.scanIds, approvalId: batch.approvalId,
    quiescenceVerified: true, completedAt: NOW, afterVersion: '00000000-0000-4000-8000-000000000002', bindingsAfter: [], scansPaused: true, workerHardOff: true };
  const { bindingsAfter: _bindings, ...profileRecord } = profile;
  db.sqlite.prepare("INSERT INTO audit_events VALUES(?,'staging_fixture_profile',?,?,?)").run(profile.journalId, prepared.approvalId, NOW, JSON.stringify(profileRecord));
  const claimBatch = await buildFixtureClaims({ prepared, now: NOW, until: UNTIL, cpuSnapshot: null }); await execute(db, claimBatch.statements);
  const claims = { schemaVersion: 1, operation: 'prepare_staging_claims', state: 'claims_prepared', createdAt: NOW, completedAt: NOW,
    prepared, profile, claimReceipt: claimBatch.claimReceipt, queueSnapshot: { stableConfig: {}, currentPaused: true },
    artifactDigest: ARTIFACT, bytesDigest: BYTES, scansPaused: true, workerHardOff: true };
  const active = await buildFixtureActivation({ prepared, claimReceipt: claims.claimReceipt, now: NOW + 60, until: UNTIL, cpuSnapshot: null });
  await execute(db, active.statements);
  const activation = { schemaVersion: 1, operation: 'activate_staging_fixtures', state: 'activated', stage: 'oversized', request: prepared.request,
    target: TARGET, preparedApprovalId: prepared.approvalId, approvalId: active.approvalId, artifactDigest: ARTIFACT, bytesDigest: BYTES,
    until: UNTIL, expected: active.expected, profile, claimReceipt: claims.claimReceipt, profileReused: true, queueDeliveryPaused: true,
    scansPaused: false, workerHardOff: false, completedAt: NOW + 60 };
  let reads = 0;
  const operator = { query: async (sql, params = []) => { reads++; return plain(db.sqlite.prepare(sql).all(...params)); } };
  const source = await resolveFixtureRelease({ operator, release: prepared.request.release, bytesDigest: BYTES }); reads = 0;
  const repository = { db: db.asD1() }, env = { SCANS_ENABLED: 'true', JOBS: { async sendBatch() {} } };
  if (recovered) await execute(db, expiredClaimRecoveryStatements(NOW + 900));
  if (published) await dispatchPending(repository, env, NOW + 900);
  return { db, prepared, claims, activation, source, operator, repository, env, reads: () => reads,
    inspect: (now = NOW + 901) => inspectRepairReady({ operator, prepared, claims, activation, source, now }) };
}

test('one read proves real 25-claim repair and publication with stable proof, preserving state', async t => {
  const f = await setup(t), before = f.db.sqlite.prepare('SELECT * FROM jobs ORDER BY id').all();
  const result = await f.inspect(); assert.equal(f.reads(), 1);
  assert.equal(result.proof.recoveredClaims, 25); assert.equal(result.proof.publishedRecoveredClaims, 25);
  assert.equal(result.proof.publishedJobs, 25); assert.equal(result.proof.publicationCount, 25); assert.equal(result.proof.jobs, 100);
  assert.equal(result.proof.queueContents, 'unknown'); assert.equal(result.cpuSnapshot, null);
  assert.deepEqual((await f.inspect(NOW + 902)).proof, result.proof);
  assert.deepEqual(f.db.sqlite.prepare('SELECT * FROM jobs ORDER BY id').all(), before);
  await execute(f.db, [result.guard, { sql: "INSERT INTO audit_events VALUES('resume-proof','staging_fixture_queue_resume_intent',?,?,'{}')", params: [f.prepared.approvalId, NOW + 901] }]);
  assert.deepEqual((await f.inspect()).proof, result.proof);
});
test('later legitimate cohort publications are allowed and original recovery proofs remain required', async t => {
  const f = await setup(t);
  assert.equal(await dispatchPending(f.repository, f.env, NOW + 1800), 25);
  const result = await f.inspect(NOW + 1801); assert.equal(result.proof.publishedJobs, 50); assert.equal(result.proof.publicationCount, 50);
});
test('passed same-artifact restoration retains exact original and selected source proof', async t => {
  const f = await setup(t, { restored: true }); assert.equal((await f.inspect()).proof.recoveredClaims, 25);
});
test('missing actual recovery or confirmed publication cannot be substituted by pending state', async t => {
  for (const options of [{ recovered: false }, { published: false }]) {
    const f = await setup(t, options); await assert.rejects(f.inspect());
  }
  const f = await setup(t, { recovered: false, published: false });
  f.db.sqlite.exec("UPDATE jobs SET state='pending',claim_token=NULL,lease_until=NULL");
  await dispatchPending(f.repository, f.env, NOW + 900);
  await assert.rejects(f.inspect(), { code: 'repair_recovery_evidence_missing' });
});
test('delivery, unresolved sends, wrong publication time and enqueue drift reject resume evidence', async t => {
  const mutations = [
    f => f.db.sqlite.prepare("INSERT INTO audit_events VALUES('delivery','queue_delivery',?,?,'{\"estimatedOps\":2}')").run(f.claims.claimReceipt.claims[0].jobId, NOW + 901),
    f => f.db.sqlite.exec("UPDATE audit_events SET details_json='{\"estimatedOps\":3,\"status\":\"intent\"}' WHERE event_type='queue_publication'"),
    f => f.db.sqlite.exec("UPDATE audit_events SET created_at=created_at-1 WHERE event_type='queue_publication'"),
    f => f.db.sqlite.exec('UPDATE jobs SET last_enqueued_at=last_enqueued_at+1 WHERE last_enqueued_at IS NOT NULL'),
    f => f.db.sqlite.exec("DELETE FROM audit_events WHERE id=(SELECT id FROM audit_events WHERE event_type='queue_publication' LIMIT 1)"),
    f => f.db.sqlite.exec("UPDATE audit_events SET details_json='{\"estimatedOps\":3,\"status\":\"published\",\"extra\":true}' WHERE event_type='queue_publication'"),
  ];
  for (const mutate of mutations) { const f = await setup(t); mutate(f); await assert.rejects(f.inspect()); }
});
test('only the original tokens with exact natural leases and closed actual-time audit data are accepted', async t => {
  const mutations = [
    details => { details.claimToken = null; }, details => { details.claimToken = 'different-token'; },
    details => { details.leaseUntil--; }, details => { details.recoveredAt--; },
    details => { details.extra = true; }, details => { details.schemaVersion = 2; },
  ];
  for (const mutate of mutations) {
    const f = await setup(t), row = f.db.sqlite.prepare("SELECT * FROM audit_events WHERE event_type='claim_recovered' LIMIT 1").get();
    const details = JSON.parse(row.details_json); mutate(details);
    f.db.sqlite.prepare('UPDATE audit_events SET details_json=? WHERE id=?').run(JSON.stringify(details), row.id);
    await assert.rejects(f.inspect(), { code: 'repair_recovery_evidence_mismatch' });
  }
  const f = await setup(t);
  f.db.sqlite.exec("UPDATE audit_events SET created_at=1800000059,details_json=json_set(details_json,'$.recoveredAt',1800000059) WHERE event_type='claim_recovered'");
  await assert.rejects(f.inspect(), { code: 'repair_audit_time_mismatch' });
});
test('partial, paid, claimed, cancelled or missing jobs and altered cohort metadata are rejected', async t => {
  for (const sql of [
    "UPDATE jobs SET state='claimed',claim_token='new-token',lease_until=1800001000 WHERE id=(SELECT id FROM jobs LIMIT 1)",
    "UPDATE jobs SET state='request_started',paid_attempts=1,started_at=1800000900 WHERE id=(SELECT id FROM jobs LIMIT 1)",
    "UPDATE jobs SET state='cancelled' WHERE id=(SELECT id FROM jobs LIMIT 1)",
    'DELETE FROM jobs WHERE id=(SELECT id FROM jobs LIMIT 1)',
    "UPDATE jobs SET error_code='unexpected' WHERE id=(SELECT id FROM jobs LIMIT 1)",
    "UPDATE scans SET state='running'", 'UPDATE businesses SET enabled=0',
    "DROP TRIGGER keyword_no_update; UPDATE keywords SET term='changed'",
  ]) { const f = await setup(t); f.db.sqlite.exec(sql); await assert.rejects(f.inspect()); }
});
test('current controls, actual tighter caps and cumulative recovery holds remain mandatory', async t => {
  for (const sql of [
    'UPDATE operational_control SET scans_paused=1', 'UPDATE recovery_control SET active=1',
    `UPDATE recovery_control SET blocked_before=${NOW}`, "UPDATE spending_phases SET enabled=0 WHERE id='development'",
    "UPDATE spending_phases SET enabled=1 WHERE id='production'", 'UPDATE monthly_budgets SET cap_microusd=249999',
    "UPDATE spending_phases SET cumulative_cap_microusd=249999 WHERE id='development'",
    `INSERT INTO recovery_reservations VALUES('incident','phase','development',750001,${NOW})`,
    "INSERT INTO businesses VALUES('unrelated','Other enabled business',1)",
  ]) { const f = await setup(t); f.db.sqlite.exec(sql); await assert.rejects(f.inspect()); }
  const f = await setup(t), insert = f.db.sqlite.prepare("INSERT INTO recovery_evidence(recovery_id,job_id,scan_id,prior_state,started_at) VALUES('incident',?,'lost','unknown',?)");
  for (let index = 0; index < 146; index++) insert.run(`lost-${index}`, NOW);
  await assert.rejects(f.inspect(), { code: 'repair_daily_cap' });
});
test('every observed control, budget, source, CPU and publication remains guarded in the journal transaction', async t => {
  const mutations = [
    f => f.db.sqlite.exec('UPDATE operational_control SET scans_paused=1'),
    f => f.db.sqlite.exec('UPDATE monthly_budgets SET cap_microusd=4000000'),
    f => f.db.sqlite.exec("UPDATE audit_events SET details_json=json_set(details_json,'$.state','failed') WHERE event_type='release_record'"),
    f => f.db.sqlite.prepare("INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',?,'{}')").run(NOW),
    f => f.db.sqlite.exec("UPDATE audit_events SET details_json='{\"estimatedOps\":3,\"status\":\"intent\"}' WHERE event_type='queue_publication'"),
    f => f.db.sqlite.exec("UPDATE audit_events SET details_json=' '||details_json WHERE event_type='staging_fixture_profile'"),
    f => f.db.sqlite.prepare("INSERT INTO recovery_reservations VALUES('incident','phase','development',1,?)").run(NOW),
  ];
  for (const mutate of mutations) {
    const f = await setup(t), { guard } = await f.inspect(); mutate(f);
    await assert.rejects(execute(f.db, [guard, { sql: "INSERT INTO audit_events VALUES('resume-attempt','staging_fixture_queue_resume_intent',?,?,'{}')",
      params: [f.prepared.approvalId, NOW + 901] }]), /malformed JSON/);
    assert.equal(f.db.sqlite.prepare("SELECT COUNT(*) n FROM audit_events WHERE id='resume-attempt'").get().n, 0);
  }
});
test('reviewed target-matched CPU evidence is retained byte-for-byte and invalid signals are rejected', async t => {
  const signal = { version: 1, ...TARGET, metric: { quality: 'measured', source: 'cloudflare_workers_logs', scope: 'worker', coverage: 'complete',
    value: 1, windowStart: Math.floor(NOW / 86400) * 86400, windowEnd: NOW + 899, observedAt: NOW + 899, reason: null },
    reviewedAt: NOW + 900, approvalId: 'reviewed-cpu' };
  for (const value of [signal, { ...signal, reviewedAt: null, approvalId: null }, { ...signal, databaseId: 'another-database' }, {}]) {
    const f = await setup(t), raw = ` ${JSON.stringify(value)} `;
    f.db.sqlite.prepare("INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',?,?)").run(NOW + 900, raw);
    if (value === signal) assert.equal((await f.inspect()).cpuSnapshot, raw); else await assert.rejects(f.inspect());
  }
});
