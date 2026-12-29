import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { stopFixtureRun, argumentsFor } from '../../scripts/gates/stop.mjs';
import { buildFixtureBatch } from '../../scripts/gates/fixture.mjs';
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
  if (!failedStart) db.exec('UPDATE businesses SET enabled=1; UPDATE operational_control SET scans_paused=0');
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
  const remote = { version: '00000000-0000-4000-8000-000000000001', settings: { bindings: [{ name: 'DB', type: 'd1', id: state.database.id },
    { name: 'JOBS', type: 'queue', queue_name: state.queue.name },
    ...Object.entries({ SCANS_ENABLED: 'true', ENVIRONMENT: 'staging', APPLICATION_VERSION: release.commit, PROVIDER_MODE: 'fixture' })
      .map(([name, text]) => ({ name, type: 'plain_text', text }))] },
    cron: [{ cron: '*/15 * * * *', created_on: 'synthetic' }], patches: 0, cronWrites: 0, batches: 0, events: [], mode: 'success' };
  const outputDir = join(privateDir, 'output');
  const api = {
    async get(path) {
      if (path.endsWith('/settings')) return structuredClone(remote.settings);
      if (path.endsWith('/versions?per_page=1')) return { items: [{ id: remote.latestVersion ?? remote.version }] };
      if (path.includes('/versions/')) return { id: remote.version, resources: { bindings: structuredClone(remote.versionBindings ?? remote.settings.bindings) } };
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
  return { db, state, peer, batch, activation, release, remote, saveActivation, saveRelease, privateDir,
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
  s.db.prepare("INSERT INTO businesses VALUES('unrelated-business','Unrelated',1)").run();
  const before = immutableData(s.db), result = await stopFixtureRun(s.options);
  assert.deepEqual(result, { ok: true, operation: 'stop_staging_fixtures', businessesDisabled: s.batch.businessIds.length,
    scansPaused: true, workerHardOff: true, quiescenceVerified: false, ownerReviewRequired: true });
  assertPaused(s); assert.equal(s.remote.cron.length, 0); assert.equal(s.remote.cronWrites, 1); assert.equal(s.remote.batches, 1);
  assert.ok(s.remote.events.indexOf('d1-pause') < s.remote.events.indexOf('cron-read'));
  assert.ok(s.remote.events.indexOf('cron-remove') < s.remote.events.indexOf('disable'));
  assert.equal(s.db.prepare("SELECT enabled FROM businesses WHERE id='unrelated-business'").get().enabled, 1);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM businesses WHERE enabled=0').get().n, s.batch.businessIds.length);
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
  test('unrelated Cron is preserved after both pauses and before cohort mutation', async t => {
    const s = await setup(t); s.remote.cron = cron;
    await assert.rejects(stopFixtureRun(s.options), { code: 'fixture_stop_unrelated_cron' });
    assertPaused(s); assert.deepEqual(s.remote.cron, cron); assert.equal(s.remote.cronWrites, 0); assert.equal(s.remote.batches, 0);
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

test('CLI requires an explicit staging apply and does not accept activation', () => {
  const command = ['stop', '--apply', '--environment', 'staging', '--activation', '/private/activation.json', '--output-dir', '/private/stop'];
  assert.equal(argumentsFor(command)['--apply'], true);
  for (const argv of [command.filter(value => value !== '--apply'), command.map(value => value === 'staging' ? 'production' : value), [...command, '--activate']])
    assert.throws(() => argumentsFor(argv));
});
