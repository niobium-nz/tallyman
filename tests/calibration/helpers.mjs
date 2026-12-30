// Synthetic metadata only. Default API permits only the release-row SELECT.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture } from '../release/helpers.mjs';
import { QUOTAS } from '../../scripts/gates/contract.mjs';
import { sha256 } from '../../scripts/gates/evaluate.mjs';
import { loadCalibrationSource } from '../../scripts/calibration/preflight.mjs';
export const CALIBRATION_NOW = 1800000000, CALIBRATION_VERSION = '00000000-0000-4000-8000-000000000001';
const NOW = CALIBRATION_NOW, VERSION = CALIBRATION_VERSION;
export async function setupCalibrationPreflight(t, { realMigrations = false } = {}) {
  const f = await fixture(t, { realMigrations }), state = f.peer, peer = f.state;
  const dir = await mkdtemp(join(tmpdir(), 'tallyman-calibration-preflight-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const manifestDir = join(dir, 'manifests'); await mkdir(manifestDir);
  await writeFile(join(manifestDir, 'production.json'), JSON.stringify(state)); await writeFile(join(manifestDir, 'staging.json'), JSON.stringify(peer));
  const pilotConfig = JSON.parse(await readFile('docs/design/contracts/pilot.example.json'));
  const request = { schemaVersion: 1, environment: 'production', approvalId: 'private-calibration', pilotConfig,
    keyword: 'dumplings', outerPointIndexes: [0, 48], release: { ...f.context, artifactDigest: f.release.artifactDigest, versionId: VERSION } };
  const record = { schemaVersion: 1, environment: 'production', state: 'passed', scansPaused: true, ...f.context,
    artifactDigest: f.release.artifactDigest, deployedVersion: VERSION };
  const source = { id: `release-${f.context.runId}-${f.context.runAttempt}-production`, event_type: 'release_record', subject_id: 'release',
    created_at: NOW - 100, details_json: ` ${JSON.stringify(record)} ` };
  const bindings = [{ name: 'DB', type: 'd1', id: state.database.id }, { name: 'JOBS', type: 'queue', queue_name: state.queue.name },
    ...Object.entries({ ENVIRONMENT: 'production', PROVIDER_MODE: 'live', LOCAL_IDENTITY: 'false', SCANS_ENABLED: 'false',
      APPLICATION_VERSION: f.context.commit, ACCESS_ISSUER: state.access.issuer, ACCESS_AUDIENCE: state.access.audience })
      .map(([name, text]) => ({ name, type: 'plain_text', text }))];
  const remote = { now: NOW, source, version: VERSION, latest: VERSION, bindings, schedules: [], queries: 0, reads: 0, subscriptions: [{ state: 'Provisioned', price: 0, rate_plan: { id: 'teams_free' } }],
    queue: { queue_id: state.queue.id, queue_name: state.queue.name,
      settings: { delivery_paused: false, delivery_delay: 0, message_retention_period: 86400 },
      producers: [{ type: 'worker', script: state.workerName }], producers_total_count: 1, consumers_total_count: 1 },
    consumers: [{ type: 'worker', consumer_id: 'synthetic-consumer', script_name: state.workerName,
      settings: { batch_size: 1, max_concurrency: 2, max_retries: 3, max_wait_time_ms: 1000, retry_delay: 60 } }] };
  const env = { CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32), CLOUDFLARE_API_TOKEN: 'SYNTHETIC', TALLYMAN_ACCESS_EMAILS: 'synthetic@example.test',
    ACCESS_SERVICE_TOKEN_ID: 'synthetic-client' };
  Object.defineProperty(env, 'DATAFORSEO_APIKEY_BASE64', { enumerable: true, configurable: true, get() { assert.fail('provider secret value must not be read'); } });
  const api = {
    async get(path) {
      remote.reads++;
      if (path.endsWith('/subscriptions')) return remote.subscriptions;
      if (path.includes('/access/apps/')) return { domain: state.hostname, type: 'self_hosted', aud: state.access.audience };
      if (path.endsWith('/settings')) return { bindings: remote.bindings };
      if (path.endsWith('/subdomain')) return { enabled: false, previews_enabled: false };
      if (path.endsWith('/schedules')) return { schedules: remote.schedules };
      if (path.endsWith('/versions?per_page=1')) return { items: [{ id: remote.latest }] };
      if (path.includes('/versions/')) return { id: remote.version, resources: { bindings: remote.versionBindings ?? remote.bindings } };
      if (path.endsWith('/deployments') || path.endsWith('/deployments?per_page=1')) return { deployments: [{ created_on: '2027-01-01', versions: [{ version_id: remote.version, percentage: 100 }] }] };
      if (path.endsWith(`/queues/${state.queue.id}`)) return remote.queue;
      assert.fail(`Unexpected synthetic read ${path}`);
    },
    async list(path) {
      remote.reads++;
      if (path.endsWith('/workers/domains')) return [{ id: state.domain.id, hostname: state.hostname, service: state.workerName }];
      if (path.endsWith('/policies')) return [
        { id: state.access.policyId, decision: 'allow', precedence: 1, include: [{ email: { email: env.TALLYMAN_ACCESS_EMAILS } }] },
        { id: state.access.servicePolicyId, name: `${state.workerName}-machine`, decision: 'non_identity', precedence: 2, include: [{ service_token: { token_id: 'synthetic-token-id' } }] },
      ];
      if (path.endsWith('/access/service_tokens')) return [{ id: 'synthetic-token-id', client_id: env.ACCESS_SERVICE_TOKEN_ID, enabled: true, duration: 'forever' }];
      if (path.endsWith('/consumers')) return remote.consumers;
      assert.fail(`Unexpected synthetic list ${path}`);
    },
    async write(method, path, body) {
      assert.equal(method, 'POST'); assert.equal(path, `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/d1/database/${state.database.id}/query`);
      assert.match(body.sql, /^SELECT /); assert.equal(body.batch, undefined); assert.deepEqual(body.params, [source.id]);
      remote.queries++; return [{ success: true, results: remote.source ? [remote.source] : [] }];
    },
  };
  const options = { request, artifactDir: f.artifactDir, manifestDir, lockfile: f.lockfile, env, api, now: () => remote.now };
  const context = () => loadCalibrationSource(options);
  return { ...f, dir, state, peer, request, source, record, remote, env, api, options, context };
}
export function calibrationProvider({ now = CALIBRATION_NOW, approvalId = 'private-calibration' } = {}) {
  const proof = { schemaVersion: 1, source: 'dataforseo_owner_capture', observedAt: now - 10, currency: 'USD',
    limit: { capMicrousd: 1000000, usedMicrousd: 500000, remainingMicrousd: 500000, scope: 'credential', period: 'calendar_day',
      windowStart: now - 100, windowEnd: now + 1000 },
    pricing: { endpoint: '/v3/serp/google/maps/live/advanced', depth: 100, tasks: 3, maximumTaskMicrousd: 2000, maximumTotalMicrousd: 6000 },
    autoTopUpEnabled: false, outstandingCommitmentsMicrousd: 400000 };
  const proofSha256 = sha256(JSON.stringify(proof));
  const review = { schemaVersion: 1, environment: 'production', approvalId, observedAt: now,
    proofSha256, limitResetReviewed: true, limitScopeReviewed: true, concurrentSpendReviewed: true, priceReviewed: true, autoTopUpReviewed: true };
  return { proof, review, proofSha256, approvalId: review.approvalId, now: now };
}
export function calibrationHeadroom(now = CALIBRATION_NOW) {
  return { schemaVersion: 1, environment: 'production', capturedAt: now * 1000,
    quotas: Object.entries(QUOTAS).map(([id, value]) => ({ id, scope: value.scope, source: 'cloudflare', observedAt: now * 1000,
      windowStart: value.daily ? Math.floor(now / 86400) * 86400000 : now * 1000, windowEnd: now * 1000,
      used: 0, plannedAdditional: id.endsWith('queue_operations') ? 90 : /requests|rows_read|rows_written|log_bytes/.test(id) ? 1 : 0 })) };
}

