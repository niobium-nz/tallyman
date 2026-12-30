import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { configureFixtureProfile } from '../../scripts/gates/profile.mjs';
import { buildFixtureBatch } from '../../scripts/gates/fixture.mjs';
import { applyMigrations, manifest } from '../release/helpers.mjs';

async function setup(t, stage = 'pilot') {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('PRAGMA foreign_keys=ON'); await applyMigrations(db, 'migrations');
  const state = manifest('staging'), peer = manifest('production'), now = 1_800_000_000;
  const request = { schemaVersion: 1, environment: 'staging', runId: 'profile-synthetic', stage, scheduledAt: now + 1800,
    release: { commit: 'a'.repeat(40), runId: '12345', runAttempt: '1', artifactDigest: 'b'.repeat(64), versionId: '00000000-0000-4000-8000-000000000001' } };
  const batch = await buildFixtureBatch({ runId: request.runId, stage, scheduledAt: request.scheduledAt, sourceCommit: request.release.commit, now });
  db.exec('BEGIN IMMEDIATE');
  for (const statement of batch.statements) db.prepare(statement.sql).run(...statement.params);
  db.exec('COMMIT');
  const release = { schemaVersion: 1, environment: 'staging', state: 'passed', scansPaused: true, ...request.release, deployedVersion: '00000000-0000-4000-8000-000000000001' };
  const saveRelease = () => db.prepare("INSERT INTO audit_events VALUES('release-12345-1-staging','release_record','release',?,?) ON CONFLICT(id) DO UPDATE SET details_json=excluded.details_json")
    .run(now, JSON.stringify(release)); saveRelease();
  const prepared = { schemaVersion: 1, operation: 'prepare_staging_fixtures', state: 'prepared', createdAt: now, completedAt: now,
    request, target: { environment: 'staging', workerName: state.workerName, databaseId: state.database.id, queueId: state.queue.id },
    artifactDigest: request.release.artifactDigest, bytesDigest: 'c'.repeat(64), expected: batch.expected,
    scanIds: batch.scanIds, configIds: batch.configIds, businessIds: batch.businessIds, approvalId: batch.approvalId,
    scansPaused: true, workerHardOff: true };
  const remote = { version: '00000000-0000-4000-8000-000000000001', settings: { bindings: [
    { name: 'DB', type: 'd1', id: state.database.id }, { name: 'JOBS', type: 'queue', queue_name: state.queue.name },
    { name: 'ASSETS', type: 'assets' },
    ...Object.entries({ SCANS_ENABLED: 'false', LOCAL_IDENTITY: 'false', ENVIRONMENT: 'staging', PROVIDER_MODE: 'fixture',
      APPLICATION_VERSION: request.release.commit, ACCESS_ISSUER: state.access.issuer, ACCESS_AUDIENCE: state.access.audience })
      .map(([name, text]) => ({ name, type: 'plain_text', text })),
  ] }, cron: [], patches: 0, journals: 0, events: [], intent: null, result: null, mode: 'success' };
  const api = {
    async get(path) {
      if (path.endsWith('/subscriptions')) return [{ state: 'Provisioned', price: 0, rate_plan: { id: 'teams_free' } }];
      if (path.endsWith('/settings')) return structuredClone(remote.settings);
      if (path.endsWith('/versions?per_page=1')) return { items: [{ id: remote.latestVersion ?? remote.version }] };
      if (path.includes('/versions/')) return { id: remote.version, resources: { bindings: structuredClone(remote.versionBindings ?? remote.settings.bindings) } };
      if (path.endsWith('/subdomain')) return { enabled: false, previews_enabled: false };
      if (path.endsWith('/schedules')) return { schedules: remote.cron };
      if (path.endsWith('/deployments') || path.endsWith('/deployments?per_page=1')) return { deployments: [{ created_on: '2027-01-01', versions: [{ version_id: remote.version, percentage: 100 }] }] };
      if (path.includes('/access/apps/')) return { domain: state.hostname, type: 'self_hosted', aud: state.access.audience };
      assert.fail('Unexpected API read');
    },
    async list(path) {
      if (path.endsWith('/workers/domains')) return [{ id: state.domain.id, hostname: state.hostname, service: state.workerName }];
      if (path.endsWith('/service_tokens')) return [{ id: 'synthetic-service', client_id: 'synthetic-client', enabled: true, duration: 'forever' }];
      if (path.endsWith('/policies')) return [
        { id: state.access.policyId, decision: 'allow', precedence: 1, include: [{ email: { email: 'synthetic@example.com' } }] },
        { id: state.access.servicePolicyId, name: `${state.workerName}-machine`, decision: 'non_identity', precedence: 2,
          include: [{ service_token: { token_id: 'synthetic-service' } }] },
      ];
      assert.fail('Unexpected API list');
    },
    async write(method, path, body) {
      if (method === 'PATCH') {
        assert.ok(path.endsWith(`/${state.workerName}/settings`)); remote.patches++; remote.events.push('patch');
        assert.ok(remote.intent); assert.equal(remote.result, null);
        const patch = JSON.parse(await body.get('settings').text());
        assert.deepEqual(Object.keys(patch), ['bindings']); remote.patch = patch;
        remote.settings.bindings = patch.bindings.map(binding => binding.type === 'inherit'
          ? structuredClone(remote.settings.bindings.find(item => item.name === binding.name)) : binding);
        remote.version = '00000000-0000-4000-8000-000000000002'; remote.afterPatch?.();
        if (remote.mode === 'ambiguous') throw new Error('PRIVATE ambiguous response');
        return {};
      }
      assert.equal(method, 'POST'); assert.ok(path.endsWith(`/${state.database.id}/query`));
      if (body.sql.startsWith('INSERT')) {
        assert.match(body.sql, /staging_fixture_profile/); remote.journals++; remote.events.push('journal'); remote.beforeJournal?.();
      } else assert.match(body.sql, /^SELECT /);
      const results = db.prepare(body.sql).all(...(body.params ?? []));
      return [{ success: true, results }];
    },
  };
  return { db, state, peer, prepared, batch, remote, release, saveRelease,
    options: { api, accountId: '0'.repeat(32), state, peer, prepared, ownerEmail: 'synthetic@example.com', clientId: 'synthetic-client',
      until: now + 25 * 3600, quiescenceVerified: true, now: () => now,
      recordIntent: async value => { remote.events.push('intent'); remote.intent = structuredClone(value); },
      recordResult: async value => { remote.events.push('result'); remote.result = structuredClone(value); } } };
}

function assertPaused(s) {
  assert.equal(s.db.prepare('SELECT scans_paused FROM operational_control WHERE id=1').get().scans_paused, 1);
  assert.equal(s.remote.settings.bindings.find(binding => binding.name === 'SCANS_ENABLED').text, 'false');
}

function restoreSource(s) {
  const originalId = 'release-12345-1-staging';
  const originalRaw = s.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(originalId).details_json;
  const restoredId = `${originalId}-restore-oversized`;
  s.prepared.request.release.versionId = s.remote.version = '00000000-0000-4000-8000-000000000005';
  const restored = { ...s.release, deployedVersion: s.remote.version, bytesDigest: s.prepared.bytesDigest,
    restoration: { id: 'oversized', originalReleaseId: originalId, originalReleaseRecord: originalRaw } };
  s.db.prepare("INSERT INTO audit_events VALUES(?,'release_record','release',?,?)")
    .run(restoredId, s.options.now(), JSON.stringify(restored));
  return { originalId, originalRaw, restoredId, restored };
}

test('restored source profile keeps the original release and records the actual restored source version', async t => {
  const s = await setup(t, 'oversized'), restored = restoreSource(s);
  const result = await configureFixtureProfile(s.options);
  assert.equal(result.beforeVersion, restored.restored.deployedVersion); assert.equal(result.fixtureScenario, 'oversized');
  assert.equal(s.db.prepare('SELECT details_json FROM audit_events WHERE id=?').get(restored.originalId).details_json, restored.originalRaw);
  assertPaused(s);
});

for (const changed of ['originalId', 'restoredId']) test(`profile journal rejects a concurrent ${changed} record change`, async t => {
  const s = await setup(t, 'oversized'), restored = restoreSource(s);
  s.remote.beforeJournal = () => s.db.prepare("UPDATE audit_events SET details_json=json_set(details_json,'$.state','failed') WHERE id=?")
    .run(restored[changed]);
  await assert.rejects(configureFixtureProfile(s.options));
  assert.equal(s.remote.patches, 1); assert.equal(s.remote.result, null);
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='staging_fixture_profile'").get().n, 0);
  assertPaused(s);
});

test('an undeployed newer version refuses inherited bindings before PATCH', async t => {
  const s = await setup(t); s.remote.latestVersion = '00000000-0000-4000-8000-000000000009';
  await assert.rejects(configureFixtureProfile(s.options));
  assert.equal(s.remote.patches, 0); assert.equal(s.remote.journals, 0); assertPaused(s);
});

test('version resources must match full live bindings before PATCH', async t => {
  const s = await setup(t); s.remote.versionBindings = structuredClone(s.remote.settings.bindings);
  s.remote.versionBindings.find(binding => binding.name === 'SCANS_ENABLED').text = 'true';
  await assert.rejects(configureFixtureProfile(s.options));
  assert.equal(s.remote.patches, 0); assert.equal(s.remote.journals, 0); assertPaused(s);
});

test('a newly uploaded undeployed version after PATCH prevents a configured journal', async t => {
  const s = await setup(t); s.remote.afterPatch = () => { s.remote.latestVersion = '00000000-0000-4000-8000-000000000009'; };
  await assert.rejects(configureFixtureProfile(s.options));
  assert.equal(s.remote.patches, 1); assert.equal(s.remote.journals, 0); assert.equal(s.remote.result, null); assertPaused(s);
});

for (const [stage, scenario] of [['pilot', 'near_limit'], ['oversized', 'oversized']]) {
  test(`${stage} changes only two bindings and journals the actual version while paused`, async t => {
    const s = await setup(t, stage), original = structuredClone(s.remote.settings.bindings);
    const result = await configureFixtureProfile(s.options);
    assert.equal(s.remote.patches, 1); assert.equal(s.remote.journals, 1);
    assert.deepEqual(s.remote.events, ['intent', 'patch', 'journal', 'result']);
    assert.equal(result.beforeVersion, '00000000-0000-4000-8000-000000000001'); assert.equal(result.afterVersion, '00000000-0000-4000-8000-000000000002');
    assert.equal(result.artifactDigest, s.prepared.artifactDigest); assert.equal(result.bytesDigest, s.prepared.bytesDigest);
    assert.equal(result.fixtureScenario, scenario); assert.equal(result.until, s.options.until);
    assert.deepEqual(result.bindingsAfter, s.remote.settings.bindings);
    assert.deepEqual(s.remote.patch.bindings.filter(binding => binding.type === 'inherit'), original.map(binding => ({ name: binding.name, type: 'inherit' })));
    assert.deepEqual(s.remote.settings.bindings.filter(binding => !['FIXTURE_SCENARIO', 'STAGING_BENCHMARK_UNTIL'].includes(binding.name)), original);
    assert.equal(s.remote.settings.bindings.find(binding => binding.name === 'FIXTURE_SCENARIO').text, scenario);
    assert.equal(s.remote.settings.bindings.find(binding => binding.name === 'STAGING_BENCHMARK_UNTIL').text, String(s.options.until));
    const journal = JSON.parse(s.db.prepare("SELECT details_json FROM audit_events WHERE event_type='staging_fixture_profile'").get().details_json);
    assert.equal(journal.beforeVersion, result.beforeVersion); assert.equal(journal.afterVersion, result.afterVersion);
    assert.equal(journal.bindingsAfter, undefined); assert.equal(journal.state, 'configured');
    assertPaused(s); assert.equal(s.remote.cron.length, 0);
    assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state='pending' AND paid_attempts=0").get().n, s.batch.expected.jobs);
  });
}

const refused = [
  ['missing quiescence attestation', s => { s.options.quiescenceVerified = false; }],
  ['production target', s => { s.state.environment = 'production'; }],
  ['unmatched preparation target', s => { s.prepared.target.databaseId = s.peer.database.id; }],
  ['changed preparation expected count', s => { s.prepared.expected.jobs--; }],
  ['live mode', s => { s.remote.settings.bindings.find(binding => binding.name === 'PROVIDER_MODE').text = 'live'; }],
  ['provider credential', s => { s.remote.settings.bindings.push({ name: 'DATAFORSEO_APIKEY_BASE64', type: 'secret_text' }); }],
  ['active Cron', s => { s.remote.cron.push({ cron: '*/15 * * * *' }); }],
  ['source version mismatch', s => { s.remote.version = '00000000-0000-4000-8000-000000000009'; }],
  ['refused release', s => { s.release.state = 'failed'; s.saveRelease(); }],
  ['changed source artifact', s => { s.release.artifactDigest = 'd'.repeat(64); s.saveRelease(); }],
  ['recovery active', s => { s.db.exec('UPDATE recovery_control SET active=1'); }],
  ['recovery binding active', s => { s.remote.settings.bindings.push({ name: 'RECOVERY_LOCK', type: 'plain_text', text: 'incident' }); }],
  ['production spending enabled', s => { s.db.exec("UPDATE spending_phases SET enabled=1 WHERE id='production'"); }],
  ['development disabled', s => { s.db.exec("UPDATE spending_phases SET enabled=0 WHERE id='development'"); }],
  ['business enabled', s => { s.db.exec('UPDATE businesses SET enabled=1'); }],
  ['untouched job requirement violated', s => { s.db.exec('UPDATE jobs SET last_enqueued_at=123 WHERE id=(SELECT id FROM jobs LIMIT 1)'); }],
  ['already configured journal', s => { s.db.prepare("INSERT INTO audit_events VALUES(?,'staging_fixture_profile',?,123,'{}')")
    .run(`staging-fixture-profile-${s.prepared.request.runId}-${s.prepared.request.stage}`, s.batch.approvalId); }],
  ['unreadable existing profile binding', s => { s.remote.settings.bindings.push({ name: 'FIXTURE_SCENARIO', type: 'secret_text' }); }],
];
for (const [name, mutate] of refused) test(`${name} refuses before any PATCH or journal`, async t => {
  const s = await setup(t); mutate(s);
  await assert.rejects(configureFixtureProfile(s.options));
  assert.equal(s.remote.patches, 0); assert.equal(s.remote.journals, 0); assert.equal(s.remote.result, null); assertPaused(s);
});

test('deadline must be integer seconds bounded by now and the scheduled window', async t => {
  const s = await setup(t);
  for (const until of [String(s.options.until), s.options.now(), s.options.now() + 26 * 3600 + 1, s.prepared.request.scheduledAt]) {
    await assert.rejects(configureFixtureProfile({ ...s.options, until }), { code: 'fixture_profile_invalid_deadline' });
  }
  assert.equal(s.remote.patches, 0); assertPaused(s);
});

test('private intent write failure precedes the only PATCH', async t => {
  const s = await setup(t); s.options.recordIntent = async () => { throw new Error('PRIVATE path failure'); };
  await assert.rejects(configureFixtureProfile(s.options));
  assert.equal(s.remote.patches, 0); assert.equal(s.remote.journals, 0); assertPaused(s);
});

test('ambiguous PATCH is never replayed or represented as configured', async t => {
  const s = await setup(t); s.remote.mode = 'ambiguous';
  await assert.rejects(configureFixtureProfile(s.options));
  assert.equal(s.remote.patches, 1); assert.equal(s.remote.journals, 0); assert.equal(s.remote.result, null);
  assert.equal(s.remote.intent.beforeVersion, '00000000-0000-4000-8000-000000000001'); assertPaused(s);
  await assert.rejects(configureFixtureProfile(s.options)); assert.equal(s.remote.patches, 1);
});

test('unrelated binding drift after PATCH fails without activation or result receipt', async t => {
  const s = await setup(t);
  s.remote.afterPatch = () => s.remote.settings.bindings.push({ name: 'UNEXPECTED_BINDING', type: 'plain_text', text: 'changed' });
  await assert.rejects(configureFixtureProfile(s.options), { code: 'fixture_profile_binding_drift' });
  assert.equal(s.remote.patches, 1); assert.equal(s.remote.journals, 0); assert.equal(s.remote.result, null); assertPaused(s);
});

test('paused recovery guard prevents journal insertion after concurrent recovery', async t => {
  const s = await setup(t); s.remote.beforeJournal = () => s.db.exec('UPDATE recovery_control SET active=1');
  await assert.rejects(configureFixtureProfile(s.options));
  assert.equal(s.remote.patches, 1); assert.equal(s.remote.journals, 1); assert.equal(s.remote.result, null); assertPaused(s);
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='staging_fixture_profile'").get().n, 0);
});

test('an unrelated unfinished fixture batch is not adopted', async t => {
  const s = await setup(t), other = await buildFixtureBatch({ runId: 'other', stage: 'oversized',
    scheduledAt: s.prepared.request.scheduledAt, sourceCommit: s.prepared.request.release.commit, now: s.options.now() });
  for (const statement of other.statements.slice(1)) s.db.prepare(statement.sql).run(...statement.params);
  await assert.rejects(configureFixtureProfile(s.options), { code: 'fixture_profile_database_not_quiescent' });
  assert.equal(s.remote.patches, 0); assertPaused(s);
});
