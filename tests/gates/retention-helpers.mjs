import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fixture, applyMigrations } from '../release/helpers.mjs';
import { QUOTAS } from '../../scripts/gates/contract.mjs';
import { retentionFixtureTiming } from '../../scripts/gates/retention-fixture.mjs';
import { prepareRetention } from '../../scripts/gates/prepare-retention.mjs';

export const NOW = 1_800_000_000;
/** Real SQLite, sealed test artifact, and synthetic APIs only. No live credentials. */
export async function setupRetention(t) {
  const f = await fixture(t, { realMigrations: true });
  const privateDir = await mkdtemp(join(tmpdir(), 'tallyman-retention-test-'));
  t.after(() => rm(privateDir, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('PRAGMA foreign_keys=ON'); await applyMigrations(db, f.migrationsDir);
  const request = { schemaVersion: 1, environment: 'staging', runId: 'retention-synthetic',
    release: { ...f.context, artifactDigest: f.release.artifactDigest, versionId: '00000000-0000-4000-8000-000000000001' } };
  const source = { schemaVersion: 1, environment: 'staging', ...f.context, artifactDigest: f.release.artifactDigest,
    state: 'passed', scansPaused: true, deployedVersion: request.release.versionId };
  db.prepare("INSERT INTO audit_events VALUES(?,'release_record','release',?,?)")
    .run(`release-${f.context.runId}-${f.context.runAttempt}-staging`, NOW - 10, JSON.stringify(source));
  const remote = { now: NOW, version: request.release.versionId, versionCounter: 1, cron: [], otherCron: [], events: [],
    patches: 0, batches: 0, cronWrites: 0, queueWrites: 0,
    settings: { bindings: [{ name: 'DB', type: 'd1', id: f.state.database.id },
      { name: 'JOBS', type: 'queue', queue_name: f.state.queue.name },
      ...Object.entries({ SCANS_ENABLED: 'false', ENVIRONMENT: 'staging', LOCAL_IDENTITY: 'false', PROVIDER_MODE: 'fixture',
        APPLICATION_VERSION: f.context.commit, ACCESS_ISSUER: f.state.access.issuer, ACCESS_AUDIENCE: f.state.access.audience })
        .map(([name, text]) => ({ name, type: 'plain_text', text }))] },
    queue: { queue_id: f.state.queue.id, queue_name: f.state.queue.name,
      settings: { delivery_paused: true, delivery_delay: 0, message_retention_period: 86400 },
      producers: [{ type: 'worker', script: f.state.workerName }], producers_total_count: 1, consumers_total_count: 1 },
    consumers: [{ consumer_id: 'owned-consumer', type: 'worker', script_name: f.state.workerName,
      settings: { batch_size: 1, max_concurrency: 2, max_retries: 3, max_wait_time_ms: 1000, retry_delay: 60 } }],
  };
  const headroom = { schemaVersion: 1, environment: 'staging', capturedAt: NOW * 1000,
    quotas: Object.entries(QUOTAS).map(([id, policy]) => ({ id, scope: policy.scope, source: 'cloudflare', observedAt: NOW * 1000,
      windowStart: policy.daily ? Math.floor(NOW / 86400) * 86400000 : NOW * 1000, windowEnd: NOW * 1000,
      used: 0, plannedAdditional: /requests|rows_read|rows_written|log_bytes/.test(id) ? 1000 : 0 })) };
  const requestFile = join(privateDir, 'request.json'), headroomFile = join(privateDir, 'headroom.json');
  const save = async () => {
    await writeFile(requestFile, JSON.stringify(request), { mode: 0o600 });
    await writeFile(headroomFile, JSON.stringify(headroom), { mode: 0o600 });
  };
  await save();
  const refreshHeadroom = async () => {
    headroom.capturedAt = remote.now * 1000;
    for (const q of headroom.quotas) {
      q.observedAt = q.windowEnd = remote.now * 1000;
      q.windowStart = QUOTAS[q.id].daily ? Math.floor(remote.now / 86400) * 86400000 : remote.now * 1000;
    }
    await save();
  };
  const manifestDir = join(f.root, 'manifests'); await mkdir(manifestDir);
  for (const manifest of [f.state, f.peer]) await writeFile(join(manifestDir, `${manifest.environment}.json`), JSON.stringify(manifest));
  const env = { CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32), CLOUDFLARE_API_TOKEN: 'synthetic-token',
    TALLYMAN_ACCESS_EMAILS: 'synthetic@example.com', ACCESS_SERVICE_TOKEN_ID: 'synthetic-client' };
  const api = {
    async get(path) {
      await remote.onRead?.(path);
      if (path.endsWith('/subscriptions')) return [{ state: 'Provisioned', price: 0, rate_plan: { id: 'teams_free' } }];
      if (path.endsWith('/settings')) return structuredClone(remote.settings);
      if (path.endsWith('/versions?per_page=1')) return { items: [{ id: remote.latestVersion ?? remote.version }] };
      if (path.includes('/versions/')) return { id: remote.version, resources: { bindings: structuredClone(remote.versionBindings ?? remote.settings.bindings) } };
      if (path.endsWith('/subdomain')) return { enabled: false, previews_enabled: false };
      if (path.endsWith('/schedules')) return { schedules: structuredClone(path.includes(`/${f.state.workerName}/`) ? remote.cron : remote.otherCron) };
      if (path.endsWith('/deployments') || path.endsWith('/deployments?per_page=1')) return { deployments: [{ created_on: '2027-01-01', versions: [{ version_id: remote.version, percentage: 100 }] }] };
      if (path.endsWith(`/queues/${f.state.queue.id}`)) return structuredClone(remote.queue);
      if (path.includes('/access/apps/')) return { domain: f.state.hostname, type: 'self_hosted', aud: f.state.access.audience };
      assert.fail(`Unexpected synthetic read ${path}`);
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
      assert.fail(`Unexpected synthetic list ${path}`);
    },
    async write(method, path, body) {
      if (method === 'PATCH') {
        assert.ok(path.endsWith(`/${f.state.workerName}/settings`));
        const settings = JSON.parse(await body.get('settings').text());
        const operation = settings.bindings.some(b => b.name === 'STAGING_BENCHMARK_UNTIL' && b.type === 'plain_text') ? 'profile' : 'pause';
        remote.events.push(operation); remote.patches++; await remote.beforePatch?.(operation, settings);
        remote.settings.bindings = settings.bindings.map(b => b.type === 'inherit'
          ? structuredClone(remote.settings.bindings.find(existing => existing.name === b.name)) : b);
        remote.version = `00000000-0000-4000-8000-${String(++remote.versionCounter).padStart(12, '0')}`;
        await remote.afterPatch?.(operation);
        if (remote.ambiguous === operation) throw new Error('synthetic ambiguous PATCH');
        return {};
      }
      if (method === 'PUT') {
        assert.ok(path.endsWith(`/${f.state.workerName}/schedules`));
        remote.cronWrites++; remote.events.push('cron'); await remote.beforeCron?.(body);
        remote.cron = structuredClone(body); await remote.afterCron?.(body);
        if (remote.ambiguous === 'cron') throw new Error('synthetic ambiguous Cron');
        return {};
      }
      assert.equal(method, 'POST'); assert.ok(path.endsWith(`/${f.state.database.id}/query`));
      if (!body.batch) {
        await remote.onQuery?.(body);
        if (!/^\s*(SELECT|WITH)\b/i.test(body.sql)) remote.events.push('query');
        const results = db.prepare(body.sql).all(...(body.params ?? []));
        return [{ success: true, results }];
      }
      remote.batches++; remote.events.push('batch'); await remote.beforeBatch?.(body.batch);
      db.exec('BEGIN IMMEDIATE'); let results;
      try { results = body.batch.map(s => ({ success: true, results: db.prepare(s.sql).all(...s.params) })); db.exec('COMMIT'); }
      catch (error) { db.exec('ROLLBACK'); throw error; }
      await remote.afterBatch?.(body.batch);
      if (remote.ambiguous === 'batch') throw new Error('synthetic ambiguous batch');
      if (remote.badBatch === 'empty') return [];
      if (remote.badBatch === 'short') return results.slice(0, -1);
      return results;
    },
  };
  const options = { requestFile, artifactDir: f.artifactDir, headroomFile, budgetMonth: retentionFixtureTiming(NOW).budgetMonth,
    outputDir: join(privateDir, 'import'), quiescenceVerified: true, headroomReviewed: true,
    manifestDir, lockfile: f.lockfile, env, api, now: () => remote.now };
  return { ...f, db, request, source, privateDir, remote, headroom, save, refreshHeadroom, api, options,
    privateJSON: (name, output = options.outputDir) => readFile(join(output, name), 'utf8').then(JSON.parse) };
}

export async function setupPreparedRetention(t) {
  const f = await setupRetention(t), prepared = await prepareRetention(f.options);
  return { ...f, prepared, preparedFile: join(f.options.outputDir, 'result.json') };
}
