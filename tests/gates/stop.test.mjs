import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { stopFixtureRun, argumentsFor } from '../../scripts/gates/stop.mjs';
import { buildFixtureBatch } from '../../scripts/gates/fixture.mjs';
import { buildFixtureActivation } from '../../scripts/gates/activation.mjs';
import { startFixtures } from '../../scripts/gates/start.mjs';
import { setupFixtureStart } from './fixture-helpers.mjs';
import { applyMigrations, manifest } from '../release/helpers.mjs';

async function setup(t, { stage = 'pilot', failedStart = false } = {}) {
  const privateDir = await mkdtemp(join(tmpdir(), 'tallyman-stop-test-'));
  t.after(() => rm(privateDir, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('PRAGMA foreign_keys=ON'); await applyMigrations(db, 'migrations');
  const state = manifest('staging'), peer = manifest('production'), at = 1_800_000_000;
  const batch = await buildFixtureBatch({ runId: 'stop-synthetic', stage, scheduledAt: at, sourceCommit: 'a'.repeat(40), now: at });
  db.exec('BEGIN IMMEDIATE');
  for (const statement of batch.statements) db.prepare(statement.sql).run(...statement.params);
  db.exec('COMMIT');
  const activation = { schemaVersion: 1, operation: 'activate_staging_fixtures', state: failedStart ? 'intent' : 'activated', createdAt: at,
    target: { environment: 'staging', workerName: state.workerName, databaseId: state.database.id, queueId: state.queue.id },
    runId: 'stop-synthetic', stage, preparedApprovalId: batch.approvalId, sourceVersion: '00000000-0000-4000-8000-000000000001',
    artifactDigest: 'b'.repeat(64), bytesDigest: 'c'.repeat(64), until: at + 25 * 3600,
    scanIds: batch.scanIds, businessIds: batch.businessIds, headroom: { schemaVersion: 1, environment: 'staging', quotas: [] },
    quiescenceVerified: true, headroomReviewed: true };
  const release = { schemaVersion: 1, environment: 'staging', state: 'passed', scansPaused: true,
    commit: 'a'.repeat(40), runId: '12345', runAttempt: '1', artifactDigest: activation.artifactDigest, deployedVersion: activation.sourceVersion };
  const saveRelease = () => db.prepare("INSERT INTO audit_events VALUES('release-12345-1-staging','release_record','release',?,?) ON CONFLICT(id) DO UPDATE SET details_json=excluded.details_json")
    .run(at, JSON.stringify(release)); saveRelease();
  const prepared = { schemaVersion: 1, operation: 'prepare_staging_fixtures', state: 'prepared', createdAt: at, completedAt: at,
    request: { schemaVersion: 1, environment: 'staging', runId: activation.runId, stage, scheduledAt: at,
      release: { commit: release.commit, runId: release.runId, runAttempt: release.runAttempt, artifactDigest: activation.artifactDigest, versionId: activation.sourceVersion } },
    target: activation.target, artifactDigest: activation.artifactDigest, bytesDigest: activation.bytesDigest, expected: batch.expected,
    scanIds: batch.scanIds, configIds: batch.configIds, businessIds: batch.businessIds, approvalId: batch.approvalId, scansPaused: true, workerHardOff: true };
  const profileBindings = [{ name: 'DB', type: 'd1', id: state.database.id },
    { name: 'JOBS', type: 'queue', queue_name: state.queue.name },
    ...Object.entries({ SCANS_ENABLED: 'false', ENVIRONMENT: 'staging', APPLICATION_VERSION: release.commit, PROVIDER_MODE: 'fixture',
      LOCAL_IDENTITY: 'false', FIXTURE_SCENARIO: stage === 'pilot' ? 'near_limit' : 'oversized', STAGING_BENCHMARK_UNTIL: String(activation.until) })
      .map(([name, text]) => ({ name, type: 'plain_text', text }))];
  const profile = { schemaVersion: 1, operation: 'configure_staging_fixture_profile', state: 'configured', createdAt: at,
    environment: 'staging', runId: activation.runId, stage, until: activation.until, fixtureScenario: stage === 'pilot' ? 'near_limit' : 'oversized',
    artifactDigest: activation.artifactDigest, bytesDigest: activation.bytesDigest, commit: release.commit, releaseRunId: release.runId,
    releaseRunAttempt: release.runAttempt, beforeVersion: activation.sourceVersion, journalId: `staging-fixture-profile-${activation.runId}-${stage}`,
    target: activation.target, scanIds: batch.scanIds, approvalId: batch.approvalId, quiescenceVerified: true, completedAt: at + 1,
    afterVersion: '00000000-0000-4000-8000-000000000002', bindingsAfter: profileBindings, scansPaused: true, workerHardOff: true };
  const { bindingsAfter: _bindings, ...profileRecord } = profile;
  db.prepare("INSERT INTO audit_events VALUES(?,'staging_fixture_profile',?,?,?)").run(profile.journalId, batch.approvalId, at + 1, JSON.stringify(profileRecord));
  const active = await buildFixtureActivation({ prepared, now: at + 2, until: activation.until, cpuSnapshot: null });
  activation.request = prepared.request; activation.approvalId = active.approvalId; activation.expected = active.expected;
  if (!failedStart) {
    db.exec('BEGIN'); for (const statement of active.statements) db.prepare(statement.sql).all(...statement.params); db.exec('COMMIT');
    Object.assign(activation, { profile, completedAt: at + 3, activatedVersion: '00000000-0000-4000-8000-000000000003', scansPaused: false, workerHardOff: false });
  }
  const activeBindings = profileBindings.map(binding => binding.name === 'SCANS_ENABLED' ? { ...binding, text: 'true' } : binding);
  const remote = { version: `00000000-0000-4000-8000-00000000000${failedStart ? '4' : '3'}`,
    profileVersion: profile.afterVersion, profileBindings, settings: { bindings: structuredClone(failedStart ? profileBindings : activeBindings) },
    cron: [{ cron: '*/15 * * * *', created_on: 'synthetic' }], patches: 0, cronWrites: 0, batches: 0, events: [], mode: 'success' };
  const outputDir = join(privateDir, 'output');
  const api = {
    async get(path) {
      remote.onRead?.(path);
      if (path.endsWith('/settings')) return structuredClone(remote.settings);
      if (path.endsWith('/versions?per_page=1')) return { items: [{ id: remote.latestVersion ?? remote.version }] };
      if (path.includes('/versions/')) {
        const id = path.split('/').at(-1);
        return { id, resources: { bindings: structuredClone(id === remote.profileVersion ? remote.profileBindings : remote.versionBindings ?? remote.settings.bindings) } };
      }
      if (path.endsWith('/deployments?per_page=1')) return { deployments: [{ versions: [{ version_id: remote.version, percentage: 100 }] }] };
      if (path.endsWith('/schedules')) { remote.events.push('cron-read'); return { schedules: structuredClone(remote.cron) }; }
      assert.fail('Unexpected API read');
    },
    async write(method, path, body) {
      if (method === 'PATCH' || method === 'PUT' || body.batch || body.sql?.startsWith('UPDATE')) {
        assert.equal(JSON.parse(await readFile(join(outputDir, 'intent.json'), 'utf8')).state, 'intent');
      }
      if (method === 'PATCH') {
        assert.ok(path.endsWith(`/${state.workerName}/settings`)); remote.patches++; remote.events.push('hard-off');
        const patch = JSON.parse(await body.get('settings').text());
        remote.settings.bindings = patch.bindings.map(binding => binding.type === 'inherit'
          ? structuredClone(remote.settings.bindings.find(item => item.name === binding.name)) : binding);
        remote.version = '00000000-0000-4000-8000-000000000004';
        remote.afterPatch?.();
        if (remote.mode === 'ambiguous-pause') throw new Error('PRIVATE ambiguous hard-off');
        return {};
      }
      if (method === 'PUT') {
        assert.ok(path.endsWith(`/${state.workerName}/schedules`)); assert.deepEqual(body, []);
        remote.cronWrites++; remote.events.push('cron-remove'); remote.cron = [];
        if (remote.mode === 'ambiguous-cron') throw new Error('PRIVATE ambiguous Cron removal');
        return [];
      }
      assert.equal(method, 'POST'); assert.ok(path.endsWith(`/${state.database.id}/query`));
      if (body.batch) {
        remote.batches++; remote.events.push('disable'); remote.beforeBatch?.(); db.exec('BEGIN IMMEDIATE');
        let results;
        try { results = body.batch.map(statement => ({ success: true, results: db.prepare(statement.sql).all(...statement.params) })); db.exec('COMMIT'); }
        catch (error) { db.exec('ROLLBACK'); throw error; }
        if (remote.mode === 'ambiguous-batch') throw new Error('PRIVATE ambiguous cohort disable');
        return results;
      }
      if (body.sql.startsWith('UPDATE')) { assert.match(body.sql, /UPDATE operational_control SET scans_paused=1/); remote.events.push('d1-pause'); }
      else assert.match(body.sql, /^SELECT /);
      return [{ success: true, results: db.prepare(body.sql).all(...(body.params ?? [])) }];
    },
  };
  const manifestDir = join(privateDir, 'manifests'), activationFile = join(privateDir, 'activation.json');
  await mkdir(manifestDir);
  for (const value of [state, peer]) await writeFile(join(manifestDir, `${value.environment}.json`), JSON.stringify(value));
  const saveActivation = () => writeFile(activationFile, JSON.stringify(activation), { mode: 0o600 }); await saveActivation();
  return { db, state, peer, batch, prepared, profile, activation, release, remote, saveActivation, saveRelease, privateDir,
    options: { activationFile, outputDir, manifestDir, api, now: () => at + 3600,
      env: { CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32), CLOUDFLARE_API_TOKEN: 'synthetic-token', TALLYMAN_ACCESS_EMAILS: 'synthetic@example.com' } } };
}

function immutableData(db) {
  return JSON.stringify(Object.fromEntries(['jobs', 'scans', 'configs', 'grid_points', 'keywords', 'monthly_budgets', 'spending_phases', 'recovery_control']
    .map(table => [table, db.prepare(`SELECT * FROM ${table}`).all()])));
}
function assertPaused(s) {
  assert.equal(s.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  assert.equal(s.remote.settings.bindings.find(binding => binding.name === 'SCANS_ENABLED').text, 'false');
}

for (const stage of ['pilot', 'oversized']) test(`${stage} stop pauses before Cron removal and disables only the cohort`, async t => {
  const s = await setup(t, { stage });
  s.db.prepare("INSERT INTO businesses VALUES('unrelated-business','Unrelated',0)").run();
  const before = immutableData(s.db), result = await stopFixtureRun(s.options);
  assert.deepEqual(result, { ok: true, operation: 'stop_staging_fixtures', businessesDisabled: s.batch.businessIds.length,
    scansPaused: true, workerHardOff: true, quiescenceVerified: false, ownerReviewRequired: true });
  assertPaused(s); assert.equal(s.remote.cron.length, 0); assert.equal(s.remote.cronWrites, 1); assert.equal(s.remote.batches, 1);
  assert.ok(s.remote.events.indexOf('d1-pause') < s.remote.events.indexOf('cron-remove'));
  assert.ok(s.remote.events.indexOf('cron-remove') < s.remote.events.indexOf('disable'));
  assert.equal(s.db.prepare("SELECT enabled FROM businesses WHERE id='unrelated-business'").get().enabled, 0);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM businesses WHERE enabled=0').get().n, s.batch.businessIds.length + 1);
  assert.equal(immutableData(s.db), before);
  const receipt = JSON.parse(await readFile(join(s.options.outputDir, 'result.json'), 'utf8'));
  assert.equal(receipt.quiescenceVerified, false); assert.equal(receipt.ownerReviewRequired, true); assert.equal(receipt.state, 'stopped');
  assert.equal((await stat(join(s.options.outputDir, 'intent.json'))).mode & 0o777, 0o600);
});

test('failed start intent is enough to stop a remaining Cron without an activation result', async t => {
  const s = await setup(t, { failedStart: true }), before = immutableData(s.db);
  await stopFixtureRun(s.options); assertPaused(s); assert.equal(s.remote.cron.length, 0);
  assert.equal(immutableData(s.db), before);
  const receipt = JSON.parse(await readFile(join(s.options.outputDir, 'result.json'), 'utf8'));
  assert.equal(receipt.activationState, 'intent'); assert.equal(receipt.quiescenceVerified, false);
});

test('expired benchmark can still be stopped and an empty Cron is not rewritten', async t => {
  const s = await setup(t); s.remote.cron = []; s.options.now = () => s.activation.until + 86400;
  await stopFixtureRun(s.options); assertPaused(s); assert.equal(s.remote.cronWrites, 0);
});

for (const cron of [[{ cron: '0 * * * *' }], [{ cron: '*/15 * * * *' }, { cron: '0 * * * *' }]]) {
  test('unrelated Cron is preserved before any control or cohort mutation', async t => {
    const s = await setup(t); s.remote.cron = cron;
    await assert.rejects(stopFixtureRun(s.options), { code: 'fixture_stop_unrelated_cron' });
    assert.equal(s.remote.patches, 0); assert.equal(s.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 0);
    assert.deepEqual(s.remote.cron, cron); assert.equal(s.remote.cronWrites, 0); assert.equal(s.remote.batches, 0);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM businesses WHERE enabled=1').get().n, 1);
  });
}

for (const mode of ['ambiguous-pause', 'ambiguous-cron', 'ambiguous-batch']) {
  test(`${mode} never retries or writes a successful private result`, async t => {
    const s = await setup(t); s.remote.mode = mode;
    await assert.rejects(stopFixtureRun(s.options)); assertPaused(s);
    assert.equal(s.remote.patches, 1); assert.equal(s.remote.cronWrites, mode === 'ambiguous-pause' ? 0 : 1);
    assert.equal(s.remote.batches, mode === 'ambiguous-batch' ? 1 : 0);
    await assert.rejects(stat(join(s.options.outputDir, 'result.json')), { code: 'ENOENT' });
  });
}

const refused = [
  ['production input', s => { s.activation.target.environment = 'production'; }],
  ['peer database target', s => { s.activation.target.databaseId = s.peer.database.id; }],
  ['unexpected operation', s => { s.activation.operation = 'resume'; }],
  ['unexpected stage', s => { s.activation.stage = 'production'; }],
  ['nondeterministic cohort', s => { s.activation.businessIds = ['unrelated-business']; }],
  ['unbounded deadline', s => { s.activation.until = s.activation.createdAt + 27 * 3600; }],
  ['unmatched source version', s => { s.activation.sourceVersion = 'unrelated-version'; }],
  ['changed source artifact', s => { s.activation.artifactDigest = 'd'.repeat(64); }],
  ['refused source release', s => { s.release.state = 'failed'; s.saveRelease(); }],
  ['wrong Worker environment', s => { s.remote.settings.bindings.find(binding => binding.name === 'ENVIRONMENT').text = 'production'; }],
  ['wrong Worker queue', s => { s.remote.settings.bindings.find(binding => binding.name === 'JOBS').queue_name = s.peer.queue.name; }],
];
for (const [name, mutate] of refused) test(`${name} causes no mutation`, async t => {
  const s = await setup(t); mutate(s); await s.saveActivation();
  await assert.rejects(stopFixtureRun(s.options));
  assert.equal(s.remote.patches, 0); assert.equal(s.remote.cronWrites, 0); assert.equal(s.remote.batches, 0);
  assert.equal(s.remote.events.includes('d1-pause'), false);
});

test('exclusive private intent failure prevents every cloud mutation', async t => {
  const s = await setup(t); await mkdir(s.options.outputDir, { mode: 0o700 }); await mkdir(join(s.options.outputDir, 'intent.json'));
  await assert.rejects(stopFixtureRun(s.options), { code: 'fixture_stop_output_exists' });
  assert.equal(s.remote.events.includes('d1-pause'), false); assert.equal(s.remote.patches, 0);
});

test('recovery starting immediately before the batch rolls back cohort disable and audit', async t => {
  const s = await setup(t); s.remote.beforeBatch = () => s.db.exec('UPDATE recovery_control SET active=1');
  await assert.rejects(stopFixtureRun(s.options)); assertPaused(s); assert.equal(s.remote.batches, 1);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM businesses WHERE enabled=1').get().n, 1);
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='staging_fixture_stopped'").get().n, 0);
});

test('stopped journal makes a later command fail before any new mutation', async t => {
  const s = await setup(t); await stopFixtureRun(s.options);
  const previous = [...s.remote.events];
  await assert.rejects(stopFixtureRun(s.options), { code: 'fixture_stop_already_recorded' });
  assert.deepEqual(s.remote.events, previous);
});

test('a stale failed intent cannot pause a newer same-commit cohort, even with identical profile bindings', async t => {
  const s = await setup(t, { stage: 'oversized', failedStart: true });
  const later = s.prepared.request.scheduledAt + 24 * 3600 + 900;
  // Ordinary deadline progression for the abandoned, never-activated cohort; no reservations or identity rows are removed.
  s.db.prepare("UPDATE jobs SET state='cancelled',finished_at=?,error_code='scan_deadline'").run(later - 900);
  s.db.prepare("UPDATE scans SET state='cancelled',finished_at=?").run(later - 900);
  const batch = await buildFixtureBatch({ runId: 'newer-run', stage: 'oversized', scheduledAt: later, sourceCommit: s.release.commit, now: later });
  s.db.exec('BEGIN'); for (const statement of batch.statements) s.db.prepare(statement.sql).all(...statement.params); s.db.exec('COMMIT');
  const prepared = { ...s.prepared, createdAt: later, completedAt: later, request: { ...s.prepared.request, runId: 'newer-run', scheduledAt: later },
    expected: batch.expected, scanIds: batch.scanIds, configIds: batch.configIds, businessIds: batch.businessIds, approvalId: batch.approvalId };
  const active = await buildFixtureActivation({ prepared, now: later, until: s.activation.until, cpuSnapshot: null });
  s.db.exec('BEGIN'); for (const statement of active.statements) s.db.prepare(statement.sql).all(...statement.params); s.db.exec('COMMIT');
  s.remote.version = '00000000-0000-4000-8000-000000000009';
  s.remote.settings.bindings.find(binding => binding.name === 'SCANS_ENABLED').text = 'true';
  s.options.now = () => later + 1;
  const before = immutableData(s.db), switches = s.db.prepare('SELECT * FROM operational_control').all();
  await assert.rejects(stopFixtureRun(s.options), { code: 'fixture_stop_cohort_not_exclusive' });
  assert.equal(s.remote.patches, 0); assert.equal(s.remote.cronWrites, 0); assert.equal(s.remote.batches, 0);
  assert.equal(s.remote.settings.bindings.find(binding => binding.name === 'SCANS_ENABLED').text, 'true');
  assert.deepEqual(s.db.prepare('SELECT * FROM operational_control').all(), switches); assert.equal(immutableData(s.db), before);
});
test('successful receipt refuses a later active version even when its bindings and commit are unchanged', async t => {
  const s = await setup(t); s.remote.version = '00000000-0000-4000-8000-000000000009';
  await assert.rejects(stopFixtureRun(s.options), { code: 'fixture_stop_active_version_changed' });
  assert.equal(s.remote.patches, 0); assert.equal(s.remote.batches, 0); assert.equal(s.remote.cronWrites, 0);
  assert.equal(s.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 0);
});
test('changed deadline, scenario, arbitrary binding, or profile journal rejects a failed intent before mutation', async t => {
  for (const mutate of [
    s => { s.remote.settings.bindings.find(binding => binding.name === 'STAGING_BENCHMARK_UNTIL').text += '0'; },
    s => { s.remote.settings.bindings.find(binding => binding.name === 'FIXTURE_SCENARIO').text = 'oversized'; },
    s => { s.remote.settings.bindings.push({ name: 'UNRELATED', type: 'plain_text', text: 'changed' }); },
    s => { s.db.prepare("UPDATE audit_events SET details_json=json_set(details_json,'$.until',0) WHERE id=?").run(s.profile.journalId); },
  ]) {
    const s = await setup(t, { failedStart: true }); mutate(s);
    await assert.rejects(stopFixtureRun(s.options)); assert.equal(s.remote.patches, 0); assert.equal(s.remote.batches, 0); assert.equal(s.remote.cronWrites, 0);
  }
});
test('unknown failed-start profile permits only an already-paused Cron-empty cleanup', async t => {
  const s = await setup(t, { failedStart: true }); s.db.prepare('DELETE FROM audit_events WHERE id=?').run(s.profile.journalId); s.remote.cron = [];
  await stopFixtureRun(s.options); assertPaused(s); assert.equal(s.remote.patches, 0); assert.equal(s.remote.cronWrites, 0);
  for (const change of ['cron', 'worker', 'database']) {
    const other = await setup(t, { failedStart: true }); other.db.prepare('DELETE FROM audit_events WHERE id=?').run(other.profile.journalId);
    if (change !== 'cron') other.remote.cron = [];
    if (change === 'worker') other.remote.settings.bindings.find(binding => binding.name === 'SCANS_ENABLED').text = 'true';
    if (change === 'database') other.db.exec('UPDATE operational_control SET scans_paused=0');
    await assert.rejects(stopFixtureRun(other.options), { code: 'fixture_stop_profile_ownership_unknown' });
    assert.equal(other.remote.patches, 0); assert.equal(other.remote.cronWrites, 0); assert.equal(other.remote.batches, 0);
  }
});
test('ownership drift immediately before pause prevents both global switch mutations', async t => {
  const s = await setup(t); let reads = 0;
  s.remote.onRead = path => { if (path.endsWith('/schedules') && ++reads === 2) {
    s.db.exec("INSERT INTO businesses VALUES('newer-business','Newer cohort',1)");
  } };
  await assert.rejects(stopFixtureRun(s.options), { code: 'fixture_stop_cohort_not_exclusive' });
  assert.equal(s.remote.patches, 0); assert.equal(s.remote.cronWrites, 0); assert.equal(s.remote.batches, 0);
  assert.equal(s.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 0);
});
test('ownership drift after the authorized pause prevents Cron removal', async t => {
  const s = await setup(t); s.remote.afterPatch = () => s.db.exec("INSERT INTO businesses VALUES('newer-business','Newer cohort',1)");
  await assert.rejects(stopFixtureRun(s.options), { code: 'fixture_stop_cohort_not_exclusive' });
  assertPaused(s); assert.equal(s.remote.patches, 1); assert.equal(s.remote.cronWrites, 0); assert.equal(s.remote.batches, 0);
  assert.equal(s.remote.cron.length, 1);
});
test('profile or exclusivity drift during the final SQL batch cannot write a stop marker or disable the cohort', async t => {
  for (const change of ['profile', 'cohort']) {
    const s = await setup(t);
    s.remote.beforeBatch = () => change === 'profile'
      ? s.db.prepare("UPDATE audit_events SET details_json=' '||details_json WHERE id=?").run(s.profile.journalId)
      : s.db.exec("INSERT INTO businesses VALUES('newer-business','Newer cohort',1)");
    await assert.rejects(stopFixtureRun(s.options)); assertPaused(s);
    assert.equal(s.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE event_type='staging_fixture_stopped'").get().n, 0);
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM businesses WHERE id IN(SELECT value FROM json_each(?)) AND enabled=1')
      .get(JSON.stringify(s.batch.businessIds)).n, s.batch.businessIds.length);
  }
});
for (const operation of ['profile', 'cron', 'enable', 'activate']) test(`the real start's ambiguous ${operation} intent remains safely stoppable`, async t => {
  const f = await setupFixtureStart(t); f.remote.ambiguous = operation;
  await assert.rejects(startFixtures(f.options)); f.remote.ambiguous = undefined; f.remote.stopping = true;
  let profile;
  try { profile = await f.privateJSON('profile-result.json'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const original = f.options.api;
  const api = { ...original, async get(path) {
    if (profile && path.endsWith(`/versions/${profile.afterVersion}`)) {
      return { id: profile.afterVersion, resources: { bindings: structuredClone(profile.bindingsAfter) } };
    }
    return original.get(path);
  }, async write(method, path, body) {
    // The shared start mock assumes a completed profile for every batch; this interrupted profile legitimately has none.
    if (!profile && body?.batch?.some(statement => statement.sql.includes("'staging_fixture_stopped'"))) {
      assert.equal(method, 'POST'); assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
      f.db.exec('BEGIN IMMEDIATE');
      try {
        const result = body.batch.map(statement => ({ success: true, results: f.db.prepare(statement.sql).all(...statement.params) }));
        f.db.exec('COMMIT'); return result;
      } catch (error) { f.db.exec('ROLLBACK'); throw error; }
    }
    return original.write(method, path, body);
  } };
  await stopFixtureRun({ ...f.options, api, activationFile: join(f.options.outputDir, 'intent.json'), outputDir: join(f.privateDir, 'stop-failed') });
  assert.equal(f.remote.settings.bindings.find(binding => binding.name === 'SCANS_ENABLED').text, 'false');
  assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  assert.equal(f.db.prepare('SELECT SUM(enabled) n FROM businesses').get().n, 0);
  assert.deepEqual(f.remote.cron, []);
  assert.equal(f.db.prepare('SELECT SUM(reserved_microusd) n FROM scans').get().n, 612500);
});

test('CLI requires an explicit staging apply and does not accept activation', () => {
  const command = ['stop', '--apply', '--environment', 'staging', '--activation', '/private/activation.json', '--output-dir', '/private/stop'];
  assert.equal(argumentsFor(command)['--apply'], true);
  for (const argv of [command.filter(value => value !== '--apply'), command.map(value => value === 'staging' ? 'production' : value), [...command, '--activate']])
    assert.throws(() => argumentsFor(argv));
});
