import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { buildFixtureBatch } from '../../scripts/gates/fixture.mjs';
import { buildFixtureClaims } from '../../scripts/gates/claims.mjs';
import { buildFixtureActivation } from '../../scripts/gates/activation.mjs';
import { validateClaimPreparation, verifyClaimProfile } from '../../scripts/gates/claimed-profile.mjs';

const NOW = 1_800_000_000, UNTIL = NOW + 25 * 3600, SOURCE = '00000000-0000-4000-8000-000000000001';
const PROFILE = '00000000-0000-4000-8000-000000000002', RESTORED = '00000000-0000-4000-8000-000000000005';
const COMMIT = 'a'.repeat(40), ARTIFACT = 'b'.repeat(64), BYTES = 'c'.repeat(64);
function execute(db, statements) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = statements.map(s => db.prepare(s.sql).all(...s.params)); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
function snapshot(db) {
  return JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map(row => [row.name, db.prepare(`SELECT * FROM ${row.name}`).all().map(item => JSON.stringify(item)).sort()]));
}
async function setup(t, { restored = false } = {}) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); db.exec('PRAGMA foreign_keys=ON');
  for (const file of readdirSync('migrations').filter(file => file.endsWith('.sql')).sort()) db.exec(readFileSync(`migrations/${file}`, 'utf8'));
  const batch = await buildFixtureBatch({ runId: 'claimed-profile', stage: 'oversized', scheduledAt: NOW, sourceCommit: COMMIT, now: NOW - 10 });
  execute(db, batch.statements);
  const prepared = { schemaVersion: 1, operation: 'prepare_staging_fixtures', state: 'prepared', createdAt: NOW - 10, completedAt: NOW - 1,
    request: { schemaVersion: 1, environment: 'staging', runId: 'claimed-profile', stage: 'oversized', scheduledAt: NOW,
      release: { commit: COMMIT, runId: '123', runAttempt: '1', artifactDigest: ARTIFACT, versionId: restored ? RESTORED : SOURCE } },
    target: { environment: 'staging', workerName: 'tallyman-staging', databaseId: 'staging-database', queueId: 'staging-queue' },
    artifactDigest: ARTIFACT, bytesDigest: BYTES, expected: batch.expected, scanIds: batch.scanIds, configIds: batch.configIds,
    businessIds: batch.businessIds, approvalId: batch.approvalId, scansPaused: true, workerHardOff: true };
  const originalId = 'release-123-1-staging', restoredId = `${originalId}-restore-oversized`;
  const original = { schemaVersion: 1, environment: 'staging', commit: COMMIT, runId: '123', runAttempt: '1',
    artifactDigest: ARTIFACT, state: 'passed', scansPaused: true, deployedVersion: SOURCE };
  const originalRaw = JSON.stringify(original);
  const insertAudit = (id, event, subject, at, details) => db.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)').run(id, event, subject, at, details);
  insertAudit(originalId, 'release_record', 'release', NOW - 100, originalRaw);
  if (restored) insertAudit(restoredId, 'release_record', 'release', NOW - 50, JSON.stringify({ ...original,
    deployedVersion: RESTORED, bytesDigest: BYTES,
    restoration: { id: 'oversized', originalReleaseId: originalId, originalReleaseRecord: originalRaw } }));
  const bindings = [{ name: 'DB', type: 'd1', id: prepared.target.databaseId },
    { name: 'JOBS', type: 'queue', queue_name: 'tallyman-staging-jobs' },
    ...Object.entries({ SCANS_ENABLED: 'false', ENVIRONMENT: 'staging', LOCAL_IDENTITY: 'false', PROVIDER_MODE: 'fixture',
      APPLICATION_VERSION: COMMIT, FIXTURE_SCENARIO: 'oversized', STAGING_BENCHMARK_UNTIL: String(UNTIL) })
      .map(([name, text]) => ({ name, type: 'plain_text', text }))];
  const profile = { schemaVersion: 1, operation: 'configure_staging_fixture_profile', state: 'configured', createdAt: NOW,
    environment: 'staging', runId: prepared.request.runId, stage: 'oversized', until: UNTIL, fixtureScenario: 'oversized',
    artifactDigest: ARTIFACT, bytesDigest: BYTES, commit: COMMIT, releaseRunId: '123', releaseRunAttempt: '1',
    beforeVersion: prepared.request.release.versionId, journalId: 'staging-fixture-profile-claimed-profile-oversized',
    target: prepared.target, scanIds: prepared.scanIds, approvalId: prepared.approvalId, quiescenceVerified: true,
    completedAt: NOW + 1, afterVersion: PROFILE, bindingsAfter: bindings, scansPaused: true, workerHardOff: true };
  const { bindingsAfter: _bindings, ...profileRecord } = profile;
  insertAudit(profile.journalId, 'staging_fixture_profile', prepared.approvalId, profile.completedAt, JSON.stringify(profileRecord));
  const claimBatch = await buildFixtureClaims({ prepared, now: NOW + 2, until: UNTIL, cpuSnapshot: null });
  execute(db, claimBatch.statements);
  const claims = { schemaVersion: 1, operation: 'prepare_staging_claims', state: 'claims_prepared', createdAt: NOW, completedAt: NOW + 3,
    prepared, profile, claimReceipt: claimBatch.claimReceipt, queueSnapshot: { stableConfig: { synthetic: true }, currentPaused: true },
    artifactDigest: ARTIFACT, bytesDigest: BYTES, scansPaused: true, workerHardOff: true };
  const remote = { bindings: structuredClone(bindings), version: PROFILE, latestVersion: PROFILE, reads: [] };
  const operator = { worker: `/accounts/${'0'.repeat(32)}/workers/scripts/tallyman-staging`,
    async query(sql, params) { assert.match(sql, /^SELECT /); return db.prepare(sql).all(...params); },
    async bindings() { return { bindings: structuredClone(remote.bindings) }; } };
  const api = { async get(path) {
    remote.reads.push(path);
    if (path.endsWith('/versions?per_page=1')) return { items: [{ id: remote.latestVersion }] };
    if (path.endsWith('/deployments?per_page=1')) return { deployments: [{ versions: [{ version_id: remote.version, percentage: 100 }] }] };
    if (path.includes('/versions/')) return { id: remote.version, resources: { bindings: structuredClone(remote.versionBindings ?? remote.bindings) } };
    assert.fail('Unexpected read-only API request');
  }, async write() { assert.fail('Profile reuse cannot mutate Cloudflare'); } };
  return { db, prepared, claims, remote, originalId, restoredId, options: { api, operator, prepared, claims } };
}

test('closed preparation accepts only the exact paused oversized profile association and chronological receipt', async t => {
  const s = await setup(t);
  assert.equal(validateClaimPreparation(s.claims, s.prepared, UNTIL, NOW + 62), s.claims);
  const mutations = [
    value => { value.extra = true; }, value => { delete value.queueSnapshot; }, value => { value.operation = 'prepare_staging_fixtures'; },
    value => { value.state = 'intent'; }, value => { value.scansPaused = false; }, value => { value.workerHardOff = false; },
    value => { value.prepared.bytesDigest = 'd'.repeat(64); }, value => { value.bytesDigest = 'd'.repeat(64); },
    value => { value.createdAt = NOW - 2; }, value => { value.completedAt = NOW + 63; }, value => { value.completedAt = NOW - 1; },
    value => { value.queueSnapshot.currentPaused = false; }, value => { value.queueSnapshot.extra = true; },
    value => { value.profile.extra = true; }, value => { value.profile.environment = 'production'; },
    value => { value.profile.operation = 'prepare_staging_claims'; }, value => { value.profile.stage = 'pilot'; },
    value => { value.profile.until--; }, value => { value.profile.fixtureScenario = 'near_limit'; },
    value => { value.profile.artifactDigest = 'd'.repeat(64); }, value => { value.profile.bytesDigest = 'd'.repeat(64); },
    value => { value.profile.commit = 'd'.repeat(40); }, value => { value.profile.releaseRunId = '999'; },
    value => { value.profile.releaseRunAttempt = '2'; }, value => { value.profile.beforeVersion = PROFILE; },
    value => { value.profile.journalId += '-other'; }, value => { value.profile.target.databaseId = 'another-database'; },
    value => { value.profile.scanIds.reverse(); }, value => { value.profile.approvalId += '-other'; },
    value => { value.profile.quiescenceVerified = false; }, value => { value.profile.createdAt--; },
    value => { value.profile.completedAt = NOW + 3; }, value => { value.profile.afterVersion = 'bad'; },
    value => { value.profile.bindingsAfter = null; }, value => { value.profile.scansPaused = false; },
    value => { value.profile.workerHardOff = false; }, value => { value.claimReceipt = null; },
  ];
  for (const mutate of mutations) {
    const changed = structuredClone(s.claims); mutate(changed);
    assert.throws(() => validateClaimPreparation(changed, s.prepared, UNTIL, NOW + 62));
  }
});

test('profile verification and successful guard are read-only and tolerate binding inventory order', async t => {
  const s = await setup(t), before = snapshot(s.db);
  s.remote.bindings.reverse();
  const { profile, guard } = await verifyClaimProfile(s.options);
  assert.equal(profile, s.claims.profile); assert.match(guard.sql, /^SELECT /);
  assert.deepEqual(execute(s.db, [guard]).map(rows => rows.map(row => ({ ...row }))), [[{ profileVerified: 1 }]]);
  assert.equal(snapshot(s.db), before); assert.equal(s.remote.reads.length, 3);
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM jobs WHERE state='claimed' AND paid_attempts=0").get().n, 25);
});

for (const [name, mutate] of [
  ['profile journal deleted', s => s.db.prepare('DELETE FROM audit_events WHERE id=?').run(s.claims.profile.journalId)],
  ['profile journal bytes changed', s => s.db.prepare("UPDATE audit_events SET details_json=' '||details_json WHERE id=?").run(s.claims.profile.journalId)],
  ['profile journal subject changed', s => s.db.prepare("UPDATE audit_events SET subject_id='other' WHERE id=?").run(s.claims.profile.journalId)],
  ['claim marker deleted', s => s.db.prepare('DELETE FROM audit_events WHERE id=?').run(s.claims.claimReceipt.claimApprovalId)],
  ['claim marker changed', s => s.db.prepare("UPDATE audit_events SET details_json='{}' WHERE id=?").run(s.claims.claimReceipt.claimApprovalId)],
  ['original release failed', s => s.db.prepare("UPDATE audit_events SET details_json=json_set(details_json,'$.state','failed') WHERE id=?").run(s.originalId)],
  ['current bindings changed', s => { s.remote.bindings[0].id = 'another-database'; }],
  ['current active version changed', s => { s.remote.version = s.remote.latestVersion = RESTORED; }],
  ['new undeployed upload', s => { s.remote.latestVersion = RESTORED; }],
  ['version binding resource drift', s => { s.remote.versionBindings = []; }],
]) test(`profile reuse refuses ${name} without any mutation`, async t => {
  const s = await setup(t); mutate(s); const before = snapshot(s.db);
  await assert.rejects(verifyClaimProfile(s.options)); assert.equal(snapshot(s.db), before);
});

test('same-batch guard catches profile and both restoration source races before activation', async t => {
  for (const target of ['profile', 'original', 'restored']) {
    const s = await setup(t, { restored: true });
    const { guard } = await verifyClaimProfile(s.options);
    const activation = await buildFixtureActivation({ prepared: s.prepared, claimReceipt: s.claims.claimReceipt,
      now: NOW + 62, until: UNTIL, cpuSnapshot: null });
    const id = target === 'profile' ? s.claims.profile.journalId : target === 'original' ? s.originalId : s.restoredId;
    s.db.prepare("UPDATE audit_events SET details_json=json_set(details_json,'$.state','failed') WHERE id=?").run(id);
    const before = snapshot(s.db);
    assert.throws(() => execute(s.db, [guard, ...activation.statements]), /malformed JSON/);
    assert.equal(snapshot(s.db), before); assert.equal(s.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
    assert.equal(s.db.prepare('SELECT SUM(enabled) n FROM businesses').get().n, 0);
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM audit_events WHERE id=?').get(activation.approvalId).n, 0);
  }
});

test('profile guard permits exact restored source activation and retains all claim evidence', async t => {
  const s = await setup(t, { restored: true }), before = s.db.prepare('SELECT * FROM jobs ORDER BY id').all();
  const { guard } = await verifyClaimProfile(s.options);
  const activation = await buildFixtureActivation({ prepared: s.prepared, claimReceipt: s.claims.claimReceipt,
    now: NOW + 62, until: UNTIL, cpuSnapshot: null });
  execute(s.db, [guard, ...activation.statements]);
  assert.deepEqual(s.db.prepare('SELECT * FROM jobs ORDER BY id').all(), before);
  assert.equal(s.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 0);
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE event_type='release_record' AND json_extract(details_json,'$.state')='passed'").get().n, 2);
});
