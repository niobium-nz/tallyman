import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fixture, applyMigrations } from '../release/helpers.mjs';
import { buildFixtureBatch } from '../../scripts/gates/fixture.mjs';
import { QUOTAS } from '../../scripts/gates/contract.mjs';

export const NOW = 1_800_000_000, CRON = '*/15 * * * *';
export async function setupFixtureStart(t, stage = 'pilot', { canonicalResources = false } = {}) {
  const f = await fixture(t, { realMigrations: true, canonicalResources });
  const privateDir = await mkdtemp(join(tmpdir(), 'tallyman-start-test-')); t.after(() => rm(privateDir, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); db.exec('PRAGMA foreign_keys=ON'); await applyMigrations(db, f.migrationsDir);
  const request = { schemaVersion: 1, environment: 'staging', runId: 'start-synthetic', stage, scheduledAt: NOW,
    release: { ...f.context, artifactDigest: f.release.artifactDigest, versionId: '00000000-0000-4000-8000-000000000001' } };
  const batch = await buildFixtureBatch({ runId: request.runId, stage, scheduledAt: NOW, sourceCommit: request.release.commit, now: NOW - 10 });
  db.exec('BEGIN'); for (const statement of batch.statements) db.prepare(statement.sql).run(...statement.params); db.exec('COMMIT');
  const prepared = { schemaVersion: 1, operation: 'prepare_staging_fixtures', state: 'prepared', createdAt: NOW - 10, completedAt: NOW - 1,
    request, target: { environment: 'staging', workerName: f.state.workerName, databaseId: f.state.database.id, queueId: f.state.queue.id },
    artifactDigest: f.release.artifactDigest, bytesDigest: f.release.bytesDigest, expected: batch.expected, scanIds: batch.scanIds,
    configIds: batch.configIds, businessIds: batch.businessIds, approvalId: batch.approvalId, scansPaused: true, workerHardOff: true };
  const releaseRecord = { schemaVersion: 1, environment: 'staging', ...f.context, artifactDigest: f.release.artifactDigest,
    state: 'passed', scansPaused: true, deployedVersion: request.release.versionId };
  db.prepare("INSERT INTO audit_events VALUES(?,'release_record','release',?,?)").run(`release-${f.context.runId}-${f.context.runAttempt}-staging`, NOW - 10, JSON.stringify(releaseRecord));
  const remote = { now: NOW, version: '00000000-0000-4000-8000-000000000001', cron: [], otherCron: [], events: [], patches: 0, batches: 0, cronWrites: 0,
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
      if (path.endsWith('/subscriptions')) return [{ state: 'Provisioned', price: 0, rate_plan: { id: 'teams_free' } }];
      if (path.endsWith(`/workers/services/${f.state.workerName}`)) return { id: f.state.workerName,
        default_environment: { script: { id: f.state.workerName, tag: 'synthetic-tag', tags: [f.state.ownership.marker], last_deployed_from: remote.uploadOrigin ?? 'wrangler' } } };
      if (path.endsWith('/settings')) return structuredClone(remote.settings);
      if (path.endsWith('/versions?per_page=1')) return { items: [{ id: remote.latestVersion ?? remote.version }] };
      if (path.includes('/versions/')) return { id: remote.version, resources: { bindings: structuredClone(remote.versionBindings ?? remote.settings.bindings) } };
      if (path.endsWith('/subdomain')) return { enabled: false, previews_enabled: false };
      if (path.endsWith('/schedules')) return { schedules: structuredClone(path.includes(`/${f.state.workerName}/`) ? remote.cron : remote.otherCron) };
      if (path.endsWith('/deployments') || path.endsWith('/deployments?per_page=1')) return { deployments: [{ created_on: '2027-01-01', versions: [{ version_id: remote.version, percentage: 100 }] }] };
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
        remote.version = { profile: '00000000-0000-4000-8000-000000000002', enable: '00000000-0000-4000-8000-000000000003', stop: '00000000-0000-4000-8000-000000000004' }[operation]; await remote.afterPatch?.(operation);
        if (remote.ambiguous === operation) throw new Error('PRIVATE ambiguous PATCH');
        return {};
      }
      if (method === 'PUT') {
        assert.ok(path.endsWith(`/${f.state.workerName}/schedules`));
        assert.deepEqual(body, remote.stopping ? [] : [{ cron: CRON }]);
        assert.equal((await privateJSON('profile-result.json')).state, 'configured');
        assert.equal(db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, remote.repair && !remote.stopping ? 0 : 1);
        assert.equal(remote.settings.bindings.find(binding => binding.name === 'SCANS_ENABLED').text, remote.repair && !remote.stopping ? 'true' : 'false');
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
