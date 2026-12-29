import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, rm, writeFile, stat, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fixture, applyMigrations } from '../release/helpers.mjs';
import { buildFixtureBatch } from '../../scripts/gates/fixture.mjs';
import { startFixtures, argumentsFor, validateHeadroom } from '../../scripts/gates/start.mjs';
import { stopFixtureRun } from '../../scripts/gates/stop.mjs';
import { QUOTAS } from '../../scripts/gates/contract.mjs';

const NOW = 1_800_000_000, CRON = '*/15 * * * *';
async function setup(t, stage = 'pilot') {
  const f = await fixture(t, { realMigrations: true });
  const privateDir = await mkdtemp(join(tmpdir(), 'tallyman-start-test-')); t.after(() => rm(privateDir, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); db.exec('PRAGMA foreign_keys=ON'); await applyMigrations(db, f.migrationsDir);
  const request = { schemaVersion: 1, environment: 'staging', runId: 'start-synthetic', stage, scheduledAt: NOW,
    release: { ...f.context, artifactDigest: f.release.artifactDigest, versionId: 'version-source' } };
  const batch = await buildFixtureBatch({ runId: request.runId, stage, scheduledAt: NOW, sourceCommit: request.release.commit, now: NOW - 10 });
  db.exec('BEGIN'); for (const statement of batch.statements) db.prepare(statement.sql).run(...statement.params); db.exec('COMMIT');
  const prepared = { schemaVersion: 1, operation: 'prepare_staging_fixtures', state: 'prepared', createdAt: NOW - 10, completedAt: NOW - 1,
    request, target: { environment: 'staging', workerName: f.state.workerName, databaseId: f.state.database.id, queueId: f.state.queue.id },
    artifactDigest: f.release.artifactDigest, bytesDigest: f.release.bytesDigest, expected: batch.expected, scanIds: batch.scanIds,
    configIds: batch.configIds, businessIds: batch.businessIds, approvalId: batch.approvalId, scansPaused: true, workerHardOff: true };
  const releaseRecord = { schemaVersion: 1, environment: 'staging', ...f.context, artifactDigest: f.release.artifactDigest,
    state: 'passed', scansPaused: true, deployedVersion: request.release.versionId };
  db.prepare("INSERT INTO audit_events VALUES(?,'release_record','release',?,?)").run(`release-${f.context.runId}-${f.context.runAttempt}-staging`, NOW - 10, JSON.stringify(releaseRecord));
  const remote = { now: NOW, version: 'version-source', cron: [], otherCron: [], events: [], patches: 0, batches: 0, cronWrites: 0,
    settings: { bindings: [{ name: 'DB', type: 'd1', id: f.state.database.id }, { name: 'JOBS', type: 'queue', queue_name: f.state.queue.name },
      ...Object.entries({ SCANS_ENABLED: 'false', ENVIRONMENT: 'staging', LOCAL_IDENTITY: 'false', PROVIDER_MODE: 'fixture',
        APPLICATION_VERSION: f.context.commit, ACCESS_ISSUER: f.state.access.issuer, ACCESS_AUDIENCE: f.state.access.audience })
        .map(([name, text]) => ({ name, type: 'plain_text', text }))] },
    queue: { queue_id: f.state.queue.id, queue_name: f.state.queue.name, settings: { delivery_paused: false, delivery_delay: 0, message_retention_period: 86400 },
      producers: [{ type: 'worker', script: f.state.workerName }], producers_total_count: 1, consumers_total_count: 1 },
    consumers: [{ consumer_id: 'owned-consumer', type: 'worker', script_name: f.state.workerName,
      settings: { batch_size: 1, max_concurrency: 2, max_retries: 3, max_wait_time_ms: 1000, retry_delay: 60 } }],
  };
  const headroom = { schemaVersion: 1, environment: 'staging', capturedAt: NOW * 1000,
    quotas: Object.entries(QUOTAS).map(([id, policy]) => ({ id, scope: policy.scope, source: 'cloudflare', observedAt: NOW * 1000,
      windowStart: policy.daily ? Math.floor(NOW / 86400) * 86400000 : NOW * 1000, windowEnd: NOW * 1000,
      used: 0, plannedAdditional: id.endsWith('queue_operations') ? batch.expected.jobs * 30 : /requests|rows_read|rows_written|log_bytes/.test(id) ? 100 : 0 })) };
  const preparedFile = join(privateDir, 'prepared.json'), headroomFile = join(privateDir, 'headroom.json'), outputDir = join(privateDir, 'start');
  const save = async () => { await writeFile(preparedFile, JSON.stringify(prepared), { mode: 0o600 }); await writeFile(headroomFile, JSON.stringify(headroom), { mode: 0o600 }); };
  await save();
  const manifestDir = join(f.root, 'manifests'); await mkdir(manifestDir);
  for (const value of [f.state, f.peer]) await writeFile(join(manifestDir, `${value.environment}.json`), JSON.stringify(value));
  const env = { CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32), CLOUDFLARE_API_TOKEN: 'synthetic-token',
    TALLYMAN_ACCESS_EMAILS: 'synthetic@example.com', ACCESS_SERVICE_TOKEN_ID: 'synthetic-client' };
  const privateJSON = name => readFile(join(outputDir, name), 'utf8').then(JSON.parse);
  const api = {
    async get(path) {
      remote.onRead?.(path);
      if (path.endsWith('/subscriptions')) return [];
      if (path.endsWith('/settings')) return structuredClone(remote.settings);
      if (path.endsWith('/subdomain')) return { enabled: false, previews_enabled: false };
      if (path.endsWith('/schedules')) return { schedules: structuredClone(path.includes(`/${f.state.workerName}/`) ? remote.cron : remote.otherCron) };
      if (path.endsWith('/deployments')) return { deployments: [{ created_on: '2027-01-01', versions: [{ version_id: remote.version, percentage: 100 }] }] };
      if (path.endsWith(`/queues/${f.state.queue.id}`)) return structuredClone(remote.queue);
      if (path.includes('/access/apps/')) return { domain: f.state.hostname, type: 'self_hosted', aud: f.state.access.audience };
      assert.fail(`Unexpected synthetic API read ${path}`);
    },
    async list(path) {
      if (path.endsWith('/workers/scripts')) return [{ id: f.state.workerName }, { id: f.peer.workerName }];
      if (path.endsWith('/workers/domains')) return [{ id: f.state.domain.id, hostname: f.state.hostname, service: f.state.workerName }];
      if (path.endsWith('/consumers')) return structuredClone(remote.consumers);
      if (path.endsWith('/service_tokens')) return [{ id: 'synthetic-service', client_id: 'synthetic-client', enabled: true, duration: 'forever' }];
      if (path.endsWith('/policies')) return [
        { id: f.state.access.policyId, decision: 'allow', precedence: 1, include: [{ email: { email: 'synthetic@example.com' } }] },
        { id: f.state.access.servicePolicyId, name: `${f.state.workerName}-machine`, decision: 'non_identity', precedence: 2,
          include: [{ service_token: { token_id: 'synthetic-service' } }] },
      ];
      assert.fail(`Unexpected synthetic API list ${path}`);
    },
    async write(method, path, body) {
      if (method === 'PATCH') {
        assert.ok(path.endsWith(`/${f.state.workerName}/settings`)); assert.equal((await privateJSON('intent.json')).state, 'intent');
        const patch = JSON.parse(await body.get('settings').text());
        const enabled = patch.bindings.find(binding => binding.name === 'SCANS_ENABLED' && binding.type === 'plain_text')?.text;
        const operation = enabled === 'true' ? 'enable' : enabled === 'false' ? 'stop' : 'profile';
        if (operation === 'profile') assert.equal((await privateJSON('profile-intent.json')).state, 'intent');
        if (operation !== 'stop') assert.equal(db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
        if (operation === 'stop' && remote.pauseFails) throw new Error('PRIVATE cleanup failed');
        remote.patches++; remote.events.push(operation);
        remote.settings.bindings = patch.bindings.map(binding => binding.type === 'inherit'
          ? structuredClone(remote.settings.bindings.find(item => item.name === binding.name)) : binding);
        remote.version = `version-${operation}`; await remote.afterPatch?.(operation);
        if (remote.ambiguous === operation) throw new Error('PRIVATE ambiguous PATCH');
        return {};
      }
      if (method === 'PUT') {
        assert.ok(path.endsWith(`/${f.state.workerName}/schedules`));
        assert.deepEqual(body, remote.stopping ? [] : [{ cron: CRON }]);
        assert.equal((await privateJSON('profile-result.json')).state, 'configured');
        assert.equal(db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
        assert.equal(remote.settings.bindings.find(binding => binding.name === 'SCANS_ENABLED').text, 'false');
        remote.cronWrites++; remote.events.push('cron'); remote.cron = structuredClone(body); await remote.afterCron?.();
        if (remote.ambiguous === 'cron') throw new Error('PRIVATE ambiguous Cron'); return {};
      }
      assert.equal(method, 'POST'); assert.ok(path.endsWith(`/${f.state.database.id}/query`));
      if (!body.batch) {
        if (!body.sql.startsWith('SELECT')) {
          assert.equal((await privateJSON('intent.json')).state, 'intent'); remote.events.push(body.sql.startsWith('INSERT') ? 'journal' : 'pause');
          if (body.sql.startsWith('UPDATE operational_control') && remote.pauseFails) throw new Error('PRIVATE D1 pause failed');
        }
        const results = db.prepare(body.sql).all(...(body.params ?? []));
        if (body.sql.includes("event_type='staging_fixture_activated'") && remote.badAudit) return [{ success: true, results: [{ details_json: '{}' }] }];
        return [{ success: true, results }];
      }
      remote.batches++; remote.events.push(remote.stopping ? 'stop-batch' : 'activate'); await remote.beforeBatch?.();
      assert.equal((await privateJSON('intent.json')).state, 'intent'); assert.equal((await privateJSON('profile-result.json')).state, 'configured');
      assert.equal(remote.settings.bindings.find(binding => binding.name === 'SCANS_ENABLED').text, remote.stopping ? 'false' : 'true');
      db.exec('BEGIN IMMEDIATE'); let results;
      try { results = body.batch.map(statement => ({ success: true, results: db.prepare(statement.sql).all(...statement.params) })); db.exec('COMMIT'); }
      catch (error) { db.exec('ROLLBACK'); throw error; }
      await remote.afterBatch?.();
      if (remote.ambiguous === 'activate') throw new Error('PRIVATE response lost after activation');
      if (remote.badBatch === 'empty') return [];
      if (remote.badBatch === 'returning') results.at(-1).results = [];
      return results;
    },
  };
  return { ...f, db, privateDir, prepared, headroom, remote, save, privateJSON,
    options: { preparedFile, artifactDir: f.artifactDir, headroomFile, until: NOW + 25 * 3600, outputDir,
      quiescenceVerified: true, headroomReviewed: true, manifestDir, lockfile: f.lockfile, env, api, now: () => remote.now } };
}
function stopped(s) {
  assert.equal(s.remote.settings.bindings.find(binding => binding.name === 'SCANS_ENABLED').text, 'false');
  assert.equal(s.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
}
async function noResult(s) { await assert.rejects(s.privateJSON('result.json'), { code: 'ENOENT' }); }

for (const [stage, scans, jobs] of [['pilot', 1, 245], ['oversized', 2, 100]]) test(`${stage} starts exactly one cohort with ordered private records and no provider transport`, async t => {
  const s = await setup(t, stage), result = await startFixtures(s.options);
  assert.deepEqual(result, { ok: true, operation: 'start_staging_fixtures', scans, jobs, scansPaused: false, workerHardOff: false, measurementGate: 'not_evaluated' });
  assert.deepEqual(s.remote.events, ['profile', 'journal', 'cron', 'enable', 'activate']);
  assert.equal(s.remote.batches, 1); assert.equal(s.remote.cronWrites, 1); assert.equal(s.remote.patches, 2);
  assert.equal(s.db.prepare('SELECT SUM(enabled) AS n FROM businesses').get().n, scans);
  assert.equal(s.db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 0);
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state='pending' AND paid_attempts=0").get().n, jobs);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM schedules').get().n, 0);
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type IN ('calibration_approved','release_approved')").get().n, 0);
  const receipt = await s.privateJSON('result.json');
  assert.equal(receipt.operation, 'activate_staging_fixtures'); assert.equal(receipt.state, 'activated'); assert.equal(receipt.activatedVersion, 'version-enable');
  assert.equal(receipt.sourceVersion, 'version-source'); assert.equal(receipt.runId, s.prepared.request.runId); assert.equal(receipt.stage, stage);
  assert.deepEqual(receipt.scanIds, s.prepared.scanIds); assert.deepEqual(receipt.businessIds, s.prepared.businessIds);
  assert.equal(receipt.profile.afterVersion, 'version-profile'); assert.equal(receipt.artifactDigest, s.release.artifactDigest);
  assert.equal(receipt.bytesDigest, s.release.bytesDigest); assert.equal(receipt.request.release.commit, s.context.commit);
  assert.equal(receipt.until, s.options.until); assert.equal(receipt.measurementGate, 'not_evaluated');
  for (const file of ['intent.json', 'result.json', 'profile-intent.json', 'profile-result.json']) assert.equal((await stat(join(s.options.outputDir, file))).mode & 0o077, 0);
});

test('missing owner reviews, forbidden credentials and malformed preparation fail before mutation', async t => {
  const s = await setup(t);
  for (const change of [{ quiescenceVerified: false }, { headroomReviewed: false }, { until: NOW },
    { env: { ...s.options.env, DATAFORSEO_APIKEY_BASE64: 'synthetic-credential' } }, { env: { ...s.options.env, dataforseo_login: '' } }]) await assert.rejects(startFixtures({ ...s.options, ...change }));
  s.prepared.target.environment = 'production'; await s.save(); await assert.rejects(startFixtures(s.options));
  assert.deepEqual(s.remote.events, []); assert.equal(s.remote.batches, 0); stopped(s);
});

const preflightFailures = [
  ['queue ownership', s => { s.remote.queue.queue_id = 'other-queue'; }],
  ['queue paused', s => { s.remote.queue.settings.delivery_paused = true; }],
  ['queue pause unknown', s => { delete s.remote.queue.settings.delivery_paused; }],
  ['queue retention', s => { s.remote.queue.settings.message_retention_period = 172800; }],
  ['foreign producer', s => { s.remote.queue.producers[0].script = 'unowned'; }],
  ['consumer count', s => { s.remote.consumers.push(structuredClone(s.remote.consumers[0])); }],
  ['consumer identity', s => { s.remote.consumers[0].script_name = 'unowned'; }],
  ['dead letter queue', s => { s.remote.consumers[0].dead_letter_queue = 'unexpected'; }],
  ...['batch_size', 'max_concurrency', 'max_retries', 'max_wait_time_ms', 'retry_delay'].map(key => [key, s => { s.remote.consumers[0].settings[key] = 999; }]),
  ['existing Cron', s => { s.remote.cron = [{ cron: CRON }]; }],
  ['account Cron capacity', s => { s.remote.otherCron = Array.from({ length: 5 }, () => ({ cron: '0 * * * *' })); }],
  ['source version', s => { s.remote.version = 'unrelated-version'; }],
  ['D1 pause', s => { s.db.exec('UPDATE operational_control SET scans_paused=0'); }],
  ['recovery active', s => { s.db.exec('UPDATE recovery_control SET active=1'); }],
];
for (const [name, change] of preflightFailures) test(`${name} fails before private intent or mutation`, async t => {
  const s = await setup(t); change(s); await assert.rejects(startFixtures(s.options));
  assert.deepEqual(s.remote.events, []); await assert.rejects(s.privateJSON('intent.json'), { code: 'ENOENT' });
});

test('headroom must be complete, current, below caps and include the queue repair margin', async t => {
  const s = await setup(t);
  const changes = [h => { h.quotas.pop(); }, h => { h.extra = 1; }, h => { h.environment = 'production'; },
    h => { h.capturedAt -= 3600001; }, h => { h.quotas[0].used = QUOTAS.account_requests.limit; },
    h => { h.quotas.find(q => q.id === 'account_queue_operations').plannedAdditional = 244 * 30; },
    h => { h.quotas[0].source = 'unavailable'; }, h => { h.quotas[0].windowStart -= 86400000; },
    h => { h.quotas[0].plannedAdditional = 0; }, h => { h.quotas[0].used = null; }];
  for (const change of changes) { const value = structuredClone(s.headroom); change(value); assert.throws(() => validateHeadroom(value, NOW * 1000, 245)); }
  s.headroom.quotas[0].used = QUOTAS.account_requests.limit; await s.save(); await assert.rejects(startFixtures(s.options)); assert.deepEqual(s.remote.events, []);
});

test('sealed artifact bytes and private destination permissions are enforced before mutation', async t => {
  const s = await setup(t); await writeFile(join(s.artifactDir, 'build/workers/default/bundle/index.js'), 'tampered');
  await assert.rejects(startFixtures(s.options)); assert.deepEqual(s.remote.events, []);
  const other = await setup(t); await mkdir(other.options.outputDir, { mode: 0o755 }); await chmod(other.options.outputDir, 0o755);
  await assert.rejects(startFixtures(other.options)); assert.deepEqual(other.remote.events, []);
});

for (const filename of ['intent.json', 'result.json', 'profile-intent.json', 'profile-result.json']) test(`existing ${filename} prevents mutation or replay`, async t => {
  const s = await setup(t); await mkdir(s.options.outputDir, { mode: 0o700 }); await writeFile(join(s.options.outputDir, filename), '{}', { mode: 0o600 });
  await assert.rejects(startFixtures(s.options)); assert.deepEqual(s.remote.events, []);
});

test('a provider binding found by profile inspection stops without activation', async t => {
  const s = await setup(t); s.remote.settings.bindings.push({ name: 'dataforseo_password', type: 'secret_text' });
  await assert.rejects(startFixtures(s.options)); stopped(s); await noResult(s); assert.equal(s.remote.patches, 0); assert.equal(s.remote.batches, 0);
});

for (const operation of ['profile', 'cron', 'enable', 'activate']) test(`ambiguous ${operation} is never replayed and attempts both pauses`, async t => {
  const s = await setup(t); s.remote.ambiguous = operation;
  await assert.rejects(startFixtures(s.options)); stopped(s); await noResult(s);
  assert.equal(s.remote.events.filter(event => event === operation).length, 1); assert.equal(s.remote.batches, operation === 'activate' ? 1 : 0);
  if (['cron', 'enable', 'activate'].includes(operation)) assert.deepEqual(s.remote.cron, [{ cron: CRON }]);
  const counts = [s.remote.patches, s.remote.batches, s.remote.cronWrites]; await assert.rejects(startFixtures(s.options));
  assert.deepEqual([s.remote.patches, s.remote.batches, s.remote.cronWrites], counts);
});

for (const badBatch of ['empty', 'returning']) test(`malformed ${badBatch} acknowledgement stops after one batch`, async t => {
  const s = await setup(t); s.remote.badBatch = badBatch;
  await assert.rejects(startFixtures(s.options)); assert.equal(s.remote.batches, 1); stopped(s); await noResult(s);
});

test('changed Worker bindings or queue settings after profile stop before activation', async t => {
  for (const kind of ['binding', 'queue']) {
    const s = await setup(t); s.remote.afterPatch = operation => { if (operation === 'enable') {
      if (kind === 'binding') s.remote.settings.bindings.push({ name: 'UNEXPECTED', type: 'plain_text', text: 'drift' });
      else s.remote.consumers[0].settings.max_concurrency = 3;
    } };
    await assert.rejects(startFixtures(s.options)); assert.equal(s.remote.batches, 0); stopped(s); await noResult(s);
  }
});

test('new CPU signal before activation and a CPU race in the batch both stop safely', async t => {
  for (const point of ['before', 'atomic']) {
    const s = await setup(t), add = () => s.db.prepare("INSERT INTO audit_events VALUES('cloudflare-usage-cpu-signal','usage_cpu_signal','usage',?,'{}')").run(NOW);
    if (point === 'before') s.remote.afterPatch = operation => { if (operation === 'enable') add(); }; else s.remote.beforeBatch = add;
    await assert.rejects(startFixtures(s.options)); assert.equal(s.remote.batches, point === 'before' ? 0 : 1); stopped(s); await noResult(s);
    assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='staging_fixture_activated'").get().n, 0);
    assert.equal(s.db.prepare('SELECT SUM(enabled) AS n FROM businesses').get().n, 0);
  }
});

test('elapsed activation window and stale headroom after profile prevent Cron installation', async t => {
  for (const after of [NOW + 86400, NOW + 3601]) {
    const s = await setup(t); s.remote.afterPatch = operation => { if (operation === 'profile') s.remote.now = after; };
    await assert.rejects(startFixtures(s.options)); assert.equal(s.remote.cronWrites, 0); assert.equal(s.remote.batches, 0); stopped(s); await noResult(s);
  }
});

test('audit or final version drift after activation triggers pause without a successful result', async t => {
  for (const kind of ['audit', 'version']) {
    const s = await setup(t); if (kind === 'audit') s.remote.badAudit = true; else s.remote.afterBatch = () => { s.remote.version = 'unrelated-version'; };
    await assert.rejects(startFixtures(s.options)); assert.equal(s.remote.batches, 1); stopped(s); await noResult(s);
  }
});

test('incomplete cleanup returns a distinct generic error rather than pretending paused', async t => {
  const s = await setup(t); s.remote.ambiguous = 'activate'; s.remote.pauseFails = true;
  await assert.rejects(startFixtures(s.options), { code: 'activation_failed_pause_incomplete_review_private_intent' });
  assert.equal(s.remote.batches, 1); await noResult(s);
});

test('strict CLI requires explicit staging arguments and rejects unknowns, duplicates and malformed seconds', () => {
  const args = ['start', '--apply', '--environment', 'staging', '--prepared', '/private/prepared.json', '--artifact-dir', '/private/artifact',
    '--headroom', '/private/headroom.json', '--until', String(NOW + 3600), '--output-dir', '/private/output', '--quiescence-verified', '--headroom-reviewed'];
  assert.equal(argumentsFor(args)['--until'], String(NOW + 3600));
  assert.equal(argumentsFor([...args, '--manifest-dir', '/private/manifests'])['--manifest-dir'], '/private/manifests');
  for (const values of [args.slice(1), [...args, '--unknown'], [...args, '--apply'], args.filter(value => value !== '--headroom-reviewed'),
    args.map(value => value === 'staging' ? 'production' : value), args.map(value => value === String(NOW + 3600) ? '1e9' : value)]) assert.throws(() => argumentsFor(values));
});

test('the actual start result can stop its cohort while preserving reservations and removing only dispatcher Cron', async t => {
  const s = await setup(t); await startFixtures(s.options); s.remote.stopping = true;
  const result = await stopFixtureRun({ activationFile: join(s.options.outputDir, 'result.json'), outputDir: join(s.privateDir, 'stop'),
    manifestDir: s.options.manifestDir, env: s.options.env, api: s.options.api, now: s.options.now });
  assert.equal(result.ok, true); stopped(s); assert.deepEqual(s.remote.cron, []);
  assert.equal(s.db.prepare('SELECT SUM(enabled) AS n FROM businesses').get().n, 0);
  assert.equal(s.db.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get().n, 612500);
});
