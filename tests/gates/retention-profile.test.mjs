import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { manifest, applyMigrations } from '../release/helpers.mjs';
import { buildRetentionFixture } from '../../scripts/gates/retention-fixture.mjs';
import { configureRetentionProfile } from '../../scripts/gates/retention-profile.mjs';

const NOW = 1_800_000_000, ACCOUNT = '0'.repeat(32), SOURCE = '00000000-0000-4000-8000-000000000001';
async function setup(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); db.exec('PRAGMA foreign_keys=ON'); await applyMigrations(db, 'migrations');
  const state = manifest('staging'), peer = manifest('production');
  const request = { schemaVersion: 1, environment: 'staging', runId: 'retention-profile-test', release: {
    commit: 'a'.repeat(40), runId: '12345', runAttempt: '1', artifactDigest: 'b'.repeat(64), versionId: SOURCE } };
  const batch = await buildRetentionFixture({ runId: request.runId, sourceCommit: request.release.commit, now: NOW });
  db.exec('BEGIN'); for (const s of batch.statements) db.prepare(s.sql).run(...s.params); db.exec('COMMIT');
  const prepared = { schemaVersion: 1, operation: 'prepare_staging_retention', state: 'prepared', createdAt: NOW, completedAt: NOW,
    request, target: { environment: 'staging', workerName: state.workerName, databaseId: state.database.id, queueId: state.queue.id },
    artifactDigest: request.release.artifactDigest, bytesDigest: 'c'.repeat(64), expected: batch.expected,
    scanIds: batch.scanIds, configIds: batch.configIds, businessIds: batch.businessIds, approvalId: batch.approvalId,
    scansPaused: true, workerHardOff: true };
  const release = { schemaVersion: 1, environment: 'staging', state: 'passed', scansPaused: true, ...request.release, deployedVersion: SOURCE };
  db.prepare("INSERT INTO audit_events VALUES('release-12345-1-staging','release_record','release',?,?)").run(NOW, JSON.stringify(release));
  const remote = { now: NOW, version: SOURCE, patches: 0, batches: 0, intent: null, result: null, cron: [], subscriptions: [{ state: 'Provisioned', price: 0, rate_plan: { id: 'teams_free' } }],
    bindings: [{ name: 'DB', type: 'd1', id: state.database.id }, { name: 'JOBS', type: 'queue', queue_name: state.queue.name },
      { name: 'ASSETS', type: 'assets' }, ...Object.entries({ ENVIRONMENT: 'staging', PROVIDER_MODE: 'fixture', LOCAL_IDENTITY: 'false',
        SCANS_ENABLED: 'false', APPLICATION_VERSION: request.release.commit, ACCESS_ISSUER: state.access.issuer,
        ACCESS_AUDIENCE: state.access.audience, FIXTURE_SCENARIO: 'near_limit', RECOVERY_LOCK: 'clear' })
        .map(([name, text]) => ({ name, type: 'plain_text', text }))],
    queue: { queue_id: state.queue.id, queue_name: state.queue.name, settings: { delivery_paused: true, delivery_delay: 0, message_retention_period: 86400 },
      producers: [{ type: 'worker', script: state.workerName }], producers_total_count: 1, consumers_total_count: 1 },
    consumers: [{ consumer_id: 'synthetic-consumer', type: 'worker', script_name: state.workerName,
      settings: { batch_size: 1, max_concurrency: 2, max_retries: 3, max_wait_time_ms: 1000, retry_delay: 60 } }] };
  const api = syntheticAPI({ db, state, remote });
  return { db, state, peer, prepared, batch, remote, api, options: { api, accountId: ACCOUNT, state, peer, prepared,
    ownerEmail: 'synthetic@example.com', clientId: 'synthetic-client', until: NOW + 6 * 86400, quiescenceVerified: true,
    now: () => remote.now, recordIntent: async value => { remote.intent = value; await remote.afterIntent?.(); },
    recordResult: async value => { remote.result = value; } } };
}
function durable(db) {
  return JSON.stringify(['jobs', 'scans', 'businesses', 'monthly_budgets', 'spending_phases', 'operational_control', 'recovery_control']
    .map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()]));
}
function syntheticAPI({ db, state, remote }) {
  return {
    async get(path) {
      if (path.endsWith('/subscriptions')) return structuredClone(remote.subscriptions);
      if (path.endsWith('/settings')) return { bindings: structuredClone(remote.bindings) };
      if (path.endsWith('/versions?per_page=1')) return { items: [{ id: remote.latestVersion ?? remote.version }] };
      if (path.includes('/versions/')) return { id: remote.version, resources: { bindings: structuredClone(remote.versionBindings ?? remote.bindings) } };
      if (path.endsWith('/deployments') || path.endsWith('/deployments?per_page=1')) return { deployments: [{ versions: [{ version_id: remote.version, percentage: 100 }] }] };
      if (path.endsWith('/subdomain')) return { enabled: false, previews_enabled: false };
      if (path.endsWith('/schedules')) return { schedules: structuredClone(remote.cron) };
      if (path.endsWith(`/queues/${state.queue.id}`)) return structuredClone(remote.queue);
      if (path.includes('/access/apps/')) return { domain: state.hostname, type: 'self_hosted', aud: state.access.audience };
      assert.fail('Unexpected synthetic GET');
    },
    async list(path) {
      if (path.endsWith('/workers/domains')) return [{ id: state.domain.id, hostname: state.hostname, service: state.workerName }];
      if (path.endsWith('/consumers')) return structuredClone(remote.consumers);
      if (path.endsWith('/service_tokens')) return [{ id: 'synthetic-service', client_id: 'synthetic-client', enabled: true, duration: 'forever' }];
      if (path.endsWith('/policies')) return [
        { id: state.access.policyId, decision: 'allow', precedence: 1, include: [{ email: { email: 'synthetic@example.com' } }] },
        { id: state.access.servicePolicyId, name: `${state.workerName}-machine`, decision: 'non_identity', precedence: 2,
          include: [{ service_token: { token_id: 'synthetic-service' } }] },
      ];
      assert.fail('Unexpected synthetic list');
    },
    async write(method, path, body) {
      if (method === 'PATCH') {
        assert.ok(path.endsWith(`/${state.workerName}/settings`)); assert.equal(remote.intent.state, 'intent');
        const patch = JSON.parse(await body.get('settings').text());
        assert.deepEqual(patch.bindings.filter(b => b.type !== 'inherit').map(b => b.name), ['STAGING_BENCHMARK_UNTIL']);
        remote.patches++;
        remote.bindings = patch.bindings.map(b => b.type === 'inherit' ? structuredClone(remote.bindings.find(value => value.name === b.name)) : b);
        remote.version = '00000000-0000-4000-8000-000000000002'; await remote.afterPatch?.();
        if (remote.ambiguous === 'patch') throw new Error('synthetic PATCH response lost'); return {};
      }
      assert.equal(method, 'POST'); assert.ok(path.endsWith(`/${state.database.id}/query`));
      if (!body.batch) {
        assert.ok(/^SELECT|^WITH/.test(body.sql), 'No standalone database mutation is allowed');
        if (remote.badReadback && body.sql.includes("event_type='staging_retention_profile'") && !body.sql.includes('COUNT')) return [{ success: true, results: [] }];
        return [{ success: true, results: db.prepare(body.sql).all(...(body.params ?? [])) }];
      }
      remote.batches++; assert.equal(body.batch.filter(s => s.sql.startsWith('INSERT')).length, 1);
      assert.ok(body.batch.every(s => /^SELECT|^INSERT INTO audit_events/.test(s.sql)));
      await remote.beforeBatch?.(); db.exec('BEGIN IMMEDIATE'); let result;
      try { result = body.batch.map(s => ({ success: true, results: db.prepare(s.sql).all(...s.params) })); db.exec('COMMIT'); }
      catch (error) { db.exec('ROLLBACK'); throw error; }
      if (remote.ambiguous === 'journal') throw new Error('synthetic journal response lost'); return result;
    },
  };
}

test('changes only the deadline, preserving scenario, Queue pause, all 50 pending jobs and accounting', async t => {
  const f = await setup(t), original = durable(f.db), before = structuredClone(f.remote.bindings);
  f.remote.afterPatch = () => { f.remote.now += 3; };
  const result = await configureRetentionProfile(f.options);
  assert.deepEqual(result, f.remote.result); assert.equal(result.operation, 'configure_staging_retention_profile');
  assert.equal(result.state, 'configured'); assert.equal(result.beforeVersion, SOURCE); assert.equal(result.afterVersion, f.remote.version);
  assert.equal(result.createdAt, NOW); assert.equal(result.completedAt, NOW + 3);
  assert.equal(result.preparedApprovalId, f.prepared.approvalId); assert.equal(result.queueSnapshot.currentPaused, true);
  assert.equal(f.remote.patches, 1); assert.equal(f.remote.batches, 1); assert.equal(durable(f.db), original);
  assert.deepEqual(f.remote.bindings.filter(b => b.name !== 'STAGING_BENCHMARK_UNTIL'), before);
  assert.equal(f.remote.bindings.find(b => b.name === 'STAGING_BENCHMARK_UNTIL').text, String(f.options.until));
  const { bindingsAfter, ...record } = result;
  const journal = f.db.prepare('SELECT * FROM audit_events WHERE id=?').get(result.journalId);
  assert.equal(journal.id, `staging-retention-profile-${f.prepared.request.runId}`);
  assert.equal(journal.event_type, 'staging_retention_profile'); assert.equal(journal.subject_id, f.prepared.approvalId);
  assert.equal(journal.created_at, result.completedAt); assert.equal(journal.details_json, JSON.stringify(record));
  assert.equal(f.remote.cron.length, 0); assert.equal(f.remote.queue.settings.delivery_paused, true);
});
test('absent scenario stays absent and an existing deadline is the only replacement', async t => {
  const f = await setup(t); f.remote.bindings = f.remote.bindings.filter(b => b.name !== 'FIXTURE_SCENARIO');
  f.remote.bindings.push({ name: 'STAGING_BENCHMARK_UNTIL', type: 'plain_text', text: 'old-deadline' });
  await configureRetentionProfile(f.options);
  assert.equal(f.remote.bindings.some(b => b.name === 'FIXTURE_SCENARIO'), false);
  assert.equal(f.remote.bindings.filter(b => b.name === 'STAGING_BENCHMARK_UNTIL').length, 1);
});
test('enforces the deadline against actual now and preparation age without timestamp rewriting', async t => {
  for (const offset of [0, -1, 7 * 86400 + 1, 0.5]) {
    const f = await setup(t); f.options.until = NOW + offset;
    await assert.rejects(configureRetentionProfile(f.options)); assert.equal(f.remote.patches, 0);
  }
  const f = await setup(t); f.remote.now += 86400; f.options.until = f.remote.now + 7 * 86400;
  await assert.rejects(configureRetentionProfile(f.options)); assert.equal(f.remote.patches, 0);
  f.options.until = NOW + 7 * 86400; await configureRetentionProfile(f.options); assert.equal(f.remote.patches, 1);
});

for (const [name, change] of [
  ['missing quiescence', f => { f.options.quiescenceVerified = false; }],
  ['production target', f => { f.options.state = f.peer; }],
  ['incomplete manifest', f => { f.state.domain.id = null; }],
  ['wrong source version', f => { f.remote.version = '00000000-0000-4000-8000-000000000009'; }],
  ['inactive latest upload', f => { f.remote.latestVersion = '00000000-0000-4000-8000-000000000009'; }],
  ['paid plan', f => { f.remote.subscriptions = [{ state: 'Paid', rate_plan: { id: 'workers_paid' }, price: 5 }]; }],
  ['Queue resumed', f => { f.remote.queue.settings.delivery_paused = false; }],
  ['Cron present', f => { f.remote.cron = [{ cron: '45 * * * *' }]; }],
  ['provider binding', f => { f.remote.bindings.push({ name: 'dataforseo_secret', type: 'secret_text' }); }],
  ['Worker enabled', f => { f.remote.bindings.find(b => b.name === 'SCANS_ENABLED').text = 'true'; }],
  ['non-text deadline', f => { f.remote.bindings.push({ name: 'STAGING_BENCHMARK_UNTIL', type: 'secret_text' }); }],
  ['D1 unpaused', f => { f.db.exec('UPDATE operational_control SET scans_paused=0'); }],
  ['recovery active', f => { f.db.exec('UPDATE recovery_control SET active=1'); }],
  ['production phase enabled', f => { f.db.exec("UPDATE spending_phases SET enabled=1 WHERE id='production'"); }],
  ['development phase disabled', f => { f.db.exec("UPDATE spending_phases SET enabled=0 WHERE id='development'"); }],
  ['touched job', f => { f.db.exec('UPDATE jobs SET last_enqueued_at=1 WHERE id=(SELECT id FROM jobs LIMIT 1)'); }],
  ['missing prepare marker', f => { f.db.prepare('DELETE FROM audit_events WHERE id=?').run(f.prepared.approvalId); }],
  ['unpassed release', f => { f.db.exec("UPDATE audit_events SET details_json=json_set(details_json,'$.state','failed') WHERE event_type='release_record'"); }],
  ['invalid CPU signal', f => { f.db.exec("INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',1,'{}')"); }],
  ['budget exceeded', f => { f.db.exec('UPDATE monthly_budgets SET cap_microusd=124999'); }],
]) test(`refuses ${name} before mutation`, async t => {
  const f = await setup(t); change(f); await assert.rejects(configureRetentionProfile(f.options));
  assert.equal(f.remote.patches, 0); assert.equal(f.remote.batches, 0); assert.equal(f.remote.result, null);
});
test('private intent failure or target drift during its write prevents PATCH', async t => {
  for (const mode of ['write', 'queue', 'budget']) {
    const f = await setup(t);
    f.remote.afterIntent = () => {
      if (mode === 'write') throw new Error('synthetic disk failure');
      if (mode === 'queue') f.remote.queue.jurisdiction = 'eu';
      if (mode === 'budget') f.db.exec('UPDATE monthly_budgets SET cap_microusd=4000000');
    };
    await assert.rejects(configureRetentionProfile(f.options)); assert.equal(f.remote.patches, 0); assert.equal(f.remote.result, null);
  }
});
test('existing profile marker refuses both same-ID and alternate-ID duplicates before PATCH', async t => {
  for (const id of ['staging-retention-profile-retention-profile-test', 'another-profile']) {
    const f = await setup(t);
    f.db.prepare("INSERT INTO audit_events VALUES(?,'staging_retention_profile',?,?,'{}')").run(id, f.prepared.approvalId, NOW);
    await assert.rejects(configureRetentionProfile(f.options), { code: 'retention_profile_journal_exists' }); assert.equal(f.remote.patches, 0);
  }
});
for (const when of ['intent', 'patch']) test(`actual Worker Cron appearing after ${when} blocks profile completion`, async t => {
  const f = await setup(t), before = durable(f.db);
  const addCron = () => { f.remote.cron = [{ cron: '*/15 * * * *' }]; };
  if (when === 'intent') f.remote.afterIntent = addCron; else f.remote.afterPatch = addCron;
  await assert.rejects(configureRetentionProfile(f.options), { code: 'unexpected_cron_activation' });
  assert.equal(f.remote.patches, when === 'intent' ? 0 : 1); assert.equal(f.remote.batches, 0);
  assert.equal(f.remote.result, null); assert.equal(durable(f.db), before);
});
test('a passed same-artifact restoration is a valid source without rewriting the original release', async t => {
  const f = await setup(t), original = f.db.prepare("SELECT details_json FROM audit_events WHERE id='release-12345-1-staging'").get().details_json;
  const version = '00000000-0000-4000-8000-000000000008';
  f.prepared.request.release.versionId = version; f.remote.version = version;
  const restored = { ...JSON.parse(original), deployedVersion: version, bytesDigest: f.prepared.bytesDigest,
    restoration: { id: 'retention', originalReleaseId: 'release-12345-1-staging', originalReleaseRecord: original } };
  f.db.prepare("INSERT INTO audit_events VALUES('release-12345-1-staging-restore-retention','release_record','release',?,?)")
    .run(NOW, JSON.stringify(restored));
  const result = await configureRetentionProfile(f.options); assert.equal(result.beforeVersion, version);
  assert.equal(f.db.prepare("SELECT details_json FROM audit_events WHERE id='release-12345-1-staging'").get().details_json, original);
});
for (const kind of ['scenario', 'queue', 'job', 'budget', 'latest']) test(`post-PATCH ${kind} drift never produces a journal or success receipt`, async t => {
  const f = await setup(t);
  f.remote.afterPatch = () => {
    if (kind === 'scenario') f.remote.bindings.find(b => b.name === 'FIXTURE_SCENARIO').text = 'malformed';
    if (kind === 'queue') f.remote.queue.jurisdiction = 'eu';
    if (kind === 'job') f.db.exec('UPDATE jobs SET last_enqueued_at=1 WHERE id=(SELECT id FROM jobs LIMIT 1)');
    if (kind === 'budget') f.db.exec('UPDATE monthly_budgets SET cap_microusd=4000000');
    if (kind === 'latest') f.remote.latestVersion = SOURCE;
  };
  await assert.rejects(configureRetentionProfile(f.options)); assert.equal(f.remote.patches, 1); assert.equal(f.remote.batches, 0);
  assert.equal(f.remote.result, null); assert.equal(f.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
});
for (const kind of ['budget', 'cpu', 'source', 'preparation']) test(`atomic journal guard rejects concurrent ${kind} change`, async t => {
  const f = await setup(t);
  f.remote.beforeBatch = () => {
    if (kind === 'budget') f.db.exec('UPDATE monthly_budgets SET cap_microusd=4000000');
    if (kind === 'cpu') f.db.exec("INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',1,'{}')");
    if (kind === 'source') f.db.exec("UPDATE audit_events SET details_json=json_set(details_json,'$.state','failed') WHERE event_type='release_record'");
    if (kind === 'preparation') f.db.prepare('DELETE FROM audit_events WHERE id=?').run(f.prepared.approvalId);
  };
  await assert.rejects(configureRetentionProfile(f.options)); assert.equal(f.remote.patches, 1); assert.equal(f.remote.batches, 1);
  assert.equal(f.remote.result, null);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE event_type='staging_retention_profile'").get().n, 0);
});
for (const mode of ['patch', 'journal', 'readback', 'private-result']) test(`${mode} failure is not retried and never returns success`, async t => {
  const f = await setup(t), before = durable(f.db);
  if (mode === 'patch' || mode === 'journal') f.remote.ambiguous = mode;
  if (mode === 'readback') f.remote.badReadback = true;
  if (mode === 'private-result') f.options.recordResult = async () => { throw new Error('synthetic disk failure'); };
  await assert.rejects(configureRetentionProfile(f.options)); assert.equal(f.remote.patches, 1);
  assert.equal(f.remote.batches, mode === 'patch' ? 0 : 1); assert.equal(f.remote.result, null); assert.equal(durable(f.db), before);
  assert.equal(f.remote.queue.settings.delivery_paused, true);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE event_type='staging_retention_profile'").get().n, mode === 'patch' ? 0 : 1);
});
