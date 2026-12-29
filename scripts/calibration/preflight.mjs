// Read-only operator preflight. Returned contexts contain protected credentials; never persist them.
import { isDeepStrictEqual as same } from 'node:util';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { loadManifests, verifyArtifact } from '../release/artifact.mjs';
import { deploymentCredentials, inspectDeployment } from '../release/deploy.mjs';
import { RemoteOperations } from '../ops/control.mjs';
import { verifyInheritanceSource } from '../ops/worker-version.mjs';
import { verifyGateEvidence } from '../gates/cli.mjs';
import { QUOTAS } from '../gates/contract.mjs';
import { sha256 } from '../gates/evaluate.mjs';
import { gateError, readPrivateJSON } from '../gates/private-files.mjs';
import { validateConfig } from '../../src/db/config.ts';
const root = fileURLToPath(new URL('../..', import.meta.url));
const check = (value, code) => { if (!value) gateError(code); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const integer = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => integer(value) && value > 0;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const inventory = bindings => [...bindings].sort((a, b) => a.name.localeCompare(b.name));

/** Structural validation; the plan builder additionally fixes the approved pilot definition. */
export function validateCalibrationRequest(value) {
  check(exact(value, ['schemaVersion','environment','approvalId','pilotConfig','keyword','outerPointIndexes','release']) &&
    value.schemaVersion === 1 && value.environment === 'production' && typeof value.approvalId === 'string' &&
    /^[a-z0-9][a-z0-9-]{0,31}$/.test(value.approvalId), 'calibration_request_invalid');
  const config = validateConfig(value.pilotConfig);
  check(same(config, value.pilotConfig) && config.enabled === false && config.grid.size === 7 && config.grid.excludedPointIndexes.length === 0 &&
    config.keywords.length === 5 && config.keywords.includes(value.keyword) && Array.isArray(value.outerPointIndexes) &&
    value.outerPointIndexes.length === 2 && new Set(value.outerPointIndexes).size === 2 && value.outerPointIndexes.every(index =>
      integer(index) && index < 49 && (index < 7 || index >= 42 || index % 7 === 0 || index % 7 === 6)), 'calibration_selection_invalid');
  const release = value.release;
  check(exact(release, ['commit','runId','runAttempt','artifactDigest','versionId']) &&
    typeof release.commit === 'string' && /^[a-f0-9]{40}$/.test(release.commit) && typeof release.runId === 'string' && /^\d{1,30}$/.test(release.runId) &&
    typeof release.runAttempt === 'string' && /^\d{1,10}$/.test(release.runAttempt) && digest(release.artifactDigest) && uuid(release.versionId),
  'calibration_release_invalid');
  return value;
}
// Never read secret text, including unexpected API text. No undocumented masked placeholder is accepted.
function secretMetadata(bindings) {
  check(Array.isArray(bindings), 'calibration_binding_inventory_unknown');
  for (const binding of bindings) {
    check(object(binding) && typeof binding.name === 'string', 'calibration_binding_inventory_unknown');
    if (binding.type === 'secret_text' || binding.name.toUpperCase().startsWith('DATAFORSEO')) {
      check(!Object.hasOwn(binding, 'text') && exact(binding, ['name','type']) && binding.name === 'DATAFORSEO_APIKEY_BASE64' && binding.type === 'secret_text',
        'calibration_secret_metadata_unsafe');
    }
  }
}
function metadataAPI(api) {
  return { get: async path => {
    const value = await api.get(path);
    if (path.endsWith('/settings')) secretMetadata(value?.bindings);
    if (/\/versions\/[a-f0-9-]+$/i.test(path)) secretMetadata(value?.resources?.bindings);
    return value;
  }, list: path => api.list(path) };
}

/** Containment source loading has no fresh gate/headroom/provider-review requirement.
 * Current version is separately tied to the immutable calibration journal by callers. */
export async function loadCalibrationSource({ request, artifactDir, manifestDir = join(root, 'infra/environments'),
  lockfile = join(root, 'package-lock.json'), env = process.env, api, now = () => Math.floor(Date.now() / 1000) }) {
  validateCalibrationRequest(request);
  check(typeof now === 'function' && positive(now()), 'calibration_clock_invalid');
  const release = await verifyArtifact({ artifactDir, lockfile, context: request.release });
  check(release.artifactDigest === request.release.artifactDigest, 'calibration_artifact_mismatch');
  const { state, peer } = await loadManifests(manifestDir, 'production');
  const { accountId, token, ownerEmail } = deploymentCredentials(env), clientId = env.ACCESS_SERVICE_TOKEN_ID?.trim();
  check(clientId, 'calibration_access_identity_missing');
  api ??= new CloudflareAPI(token);
  const operator = new RemoteOperations({ api, accountId, manifest: state, now });
  const recordId = `release-${release.runId}-${release.runAttempt}-production`;
  const rows = await operator.query("SELECT id,event_type,subject_id,created_at,details_json FROM audit_events WHERE id=?", [recordId]);
  check(rows.length === 1 && exact(rows[0], ['id','event_type','subject_id','created_at','details_json']) &&
    rows[0].id === recordId && rows[0].event_type === 'release_record' && rows[0].subject_id === 'release' &&
    positive(rows[0].created_at) && rows[0].created_at <= now() && typeof rows[0].details_json === 'string' &&
    Buffer.byteLength(rows[0].details_json) <= 65536, 'calibration_release_record_missing');
  let record;
  try { record = JSON.parse(rows[0].details_json); } catch { gateError('calibration_release_record_invalid'); }
  check(object(record) && record.schemaVersion === 1 && record.environment === 'production' && record.state === 'passed' &&
    record.scansPaused === true && !Object.hasOwn(record, 'restoration') &&
    ['commit','runId','runAttempt','artifactDigest'].every(key => record[key] === release[key]) &&
    record.deployedVersion === request.release.versionId && (!Object.hasOwn(record, 'bytesDigest') || record.bytesDigest === release.bytesDigest),
  'calibration_release_not_passed');
  return { request, release, source: structuredClone(rows[0]), state, peer, accountId, api, operator, ownerEmail, clientId, now,
    artifactDir, lockfile, manifestDir };
}

/** Owner-supplied Cloudflare observations/forecasts; this is not an API collector. Times are milliseconds. */
export function validateCalibrationHeadroom(value, now) {
  check(exact(value, ['schemaVersion','environment','capturedAt','quotas']) && value.schemaVersion === 1 &&
    value.environment === 'production' && integer(value.capturedAt) && value.capturedAt <= now && value.capturedAt >= now - 3600000 &&
    Array.isArray(value.quotas) && value.quotas.length === Object.keys(QUOTAS).length, 'calibration_headroom_invalid');
  const seen = new Set(), midnight = Math.floor(now / 86400000) * 86400000;
  for (const quota of value.quotas) {
    check(exact(quota, ['id','scope','source','observedAt','windowStart','windowEnd','used','plannedAdditional']) &&
      Object.hasOwn(QUOTAS, quota.id) && !seen.has(quota.id), 'calibration_headroom_invalid');
    seen.add(quota.id); const policy = QUOTAS[quota.id];
    check(quota.scope === policy.scope && quota.source === 'cloudflare' &&
      ['observedAt','windowStart','windowEnd','used','plannedAdditional'].every(key => integer(quota[key])) &&
      quota.observedAt <= value.capturedAt && quota.observedAt >= now - 3600000 && quota.windowEnd <= quota.observedAt &&
      quota.windowEnd >= now - 3600000 && quota.windowStart <= quota.windowEnd && (!policy.daily || quota.windowStart === midnight) &&
      integer(quota.used + quota.plannedAdditional) && quota.used + quota.plannedAdditional < policy.limit,
    'calibration_headroom_unavailable');
    if (quota.id.endsWith('queue_operations')) check(quota.plannedAdditional >= 3 * 3 * 10, 'calibration_queue_margin_missing');
    if (/requests|rows_read|rows_written|log_bytes/.test(quota.id)) check(quota.plannedAdditional > 0, 'calibration_forecast_missing');
  }
  return value;
}

/* Trusted owner capture, not independently authenticated provider enforcement.
 * Seconds for observedAt/window times; money is integer micro-USD. Unknown reset,
 * scope, price or outstanding commitments cannot authorize these three tasks.
 * A resetting provider cap remains separate from the application's cumulative $1 guard.
 */
export function validateCalibrationProvider({ review, proof, proofSha256, approvalId, now }) {
  check(exact(review, ['schemaVersion','environment','approvalId','observedAt','proofSha256','limitResetReviewed',
    'limitScopeReviewed','concurrentSpendReviewed','priceReviewed','autoTopUpReviewed']) && review.schemaVersion === 1 &&
    review.environment === 'production' && review.approvalId === approvalId && digest(proofSha256) && review.proofSha256 === proofSha256 &&
    positive(review.observedAt) && review.observedAt <= now && review.observedAt >= now - 3600 &&
    ['limitResetReviewed','limitScopeReviewed','concurrentSpendReviewed','priceReviewed','autoTopUpReviewed'].every(key => review[key] === true),
  'calibration_provider_review_invalid');
  check(exact(proof, ['schemaVersion','source','observedAt','currency','limit','pricing','autoTopUpEnabled','outstandingCommitmentsMicrousd']) &&
    proof.schemaVersion === 1 && proof.source === 'dataforseo_owner_capture' && proof.currency === 'USD' &&
    positive(proof.observedAt) && proof.observedAt <= review.observedAt && proof.observedAt >= now - 3600 &&
    proof.autoTopUpEnabled === false && integer(proof.outstandingCommitmentsMicrousd), 'calibration_provider_proof_invalid');
  const limit = proof.limit, pricing = proof.pricing;
  check(exact(limit, ['capMicrousd','usedMicrousd','remainingMicrousd','scope','period','windowStart','windowEnd']) &&
    positive(limit.capMicrousd) && limit.capMicrousd <= 1000000 && integer(limit.usedMicrousd) && integer(limit.remainingMicrousd) &&
    limit.remainingMicrousd === limit.capMicrousd - limit.usedMicrousd &&
    limit.remainingMicrousd - proof.outstandingCommitmentsMicrousd >= 7500 && ['account','credential'].includes(limit.scope) &&
    ['calendar_day','calendar_month','fixed_window','non_resetting'].includes(limit.period) && positive(limit.windowStart) &&
    limit.windowStart <= proof.observedAt && (limit.period === 'non_resetting' ? limit.windowEnd === null :
      positive(limit.windowEnd) && limit.windowEnd > now && limit.windowEnd > limit.windowStart), 'calibration_provider_allowance_unavailable');
  check(exact(pricing, ['endpoint','depth','tasks','maximumTaskMicrousd','maximumTotalMicrousd']) &&
    pricing.endpoint === '/v3/serp/google/maps/live/advanced' && pricing.depth === 100 && pricing.tasks === 3 &&
    positive(pricing.maximumTaskMicrousd) && positive(pricing.maximumTotalMicrousd) &&
    pricing.maximumTotalMicrousd === 3 * pricing.maximumTaskMicrousd && pricing.maximumTotalMicrousd <= 7500,
  'calibration_provider_price_unavailable');
  return { review, proof };
}

/** Fresh authorization preflight, without Cloudflare/provider mutations or secret-value access. */
export async function loadCalibrationContext(options) {
  const request = validateCalibrationRequest((await readPrivateJSON(options.requestFile, 131072)).value);
  // Code-only dependency seam for offline lifecycle tests. The CLI never accepts an override.
  const verifyGate = options.verifyGateEvidence ?? verifyGateEvidence;
  check(typeof verifyGate === 'function', 'calibration_gate_verifier_invalid');
  const gate = await verifyGate({ evidenceFile: options.evidenceFile, artifactDir: options.artifactDir,
    lockfile: options.lockfile ?? join(root, 'package-lock.json'), commit: request.release.commit });
  check(gate.report.public.status === 'passed', 'calibration_free_gate_not_passed');
  const context = await loadCalibrationSource({ ...options, request });
  check(same(gate.release, context.release) && ['commit','runId','runAttempt','artifactDigest'].every(key =>
    gate.release[key] === request.release[key]), 'calibration_gate_artifact_mismatch');
  const headroomFile = await readPrivateJSON(options.headroomFile, 32768), providerReview = await readPrivateJSON(options.providerReviewFile, 32768),
    providerProof = await readPrivateJSON(options.providerProofFile, 32768);
  const observedAt = context.now();
  const headroom = validateCalibrationHeadroom(headroomFile.value, observedAt * 1000), providerProofSha256 = sha256(providerProof.bytes);
  validateCalibrationProvider({ review: providerReview.value, proof: providerProof.value, proofSha256: providerProofSha256,
    approvalId: request.approvalId, now: observedAt });
  return { ...context, evidenceSha256: gate.evidenceSha256, headroom, providerReview: providerReview.value,
    providerReviewSha256: sha256(providerReview.bytes), providerProofSha256 };
}

const QUEUE_SETTINGS = Object.freeze({ batch_size: 1, max_concurrency: 2, max_retries: 3, max_wait_time_ms: 1000, retry_delay: 60 });
const stripTimes = value => Object.fromEntries(Object.entries(value).filter(([key]) => !['created_on','modified_on'].includes(key)));
async function queueInventory(c) {
  const path = `/accounts/${c.accountId}/queues/${c.state.queue.id}`, queue = await c.api.get(path), consumers = await c.api.list(`${path}/consumers`);
  check(object(queue) && queue.queue_id === c.state.queue.id && queue.queue_name === c.state.queue.name &&
    object(queue.settings) && queue.settings.delivery_paused === false && queue.settings.delivery_delay === 0 &&
    queue.settings.message_retention_period === 86400 && Array.isArray(queue.producers) && queue.producers.length === 1 &&
    queue.producers[0].type === 'worker' && queue.producers[0].script === c.state.workerName &&
    (queue.producers_total_count === undefined || queue.producers_total_count === 1) &&
    (queue.consumers_total_count === undefined || queue.consumers_total_count === 1) &&
    Array.isArray(consumers) && consumers.length === 1, 'calibration_queue_ownership_mismatch');
  const consumer = consumers[0];
  check(object(consumer) && consumer.type === 'worker' && consumer.script_name === c.state.workerName &&
    typeof consumer.consumer_id === 'string' && /^[A-Za-z0-9-]{8,128}$/.test(consumer.consumer_id) &&
    (consumer.queue_name === undefined || consumer.queue_name === c.state.queue.name) &&
    (consumer.dead_letter_queue === undefined || consumer.dead_letter_queue === '') && object(consumer.settings) &&
    Object.entries(QUEUE_SETTINGS).every(([key, value]) => consumer.settings[key] === value), 'calibration_queue_consumer_mismatch');
  if (queue.consumers !== undefined) check(Array.isArray(queue.consumers) && queue.consumers.length === 1 &&
    same(stripTimes(queue.consumers[0]), stripTimes(consumer)), 'calibration_queue_consumer_mismatch');
  return { schemaVersion: 1, target: { environment: 'production', workerName: c.state.workerName, queueId: c.state.queue.id },
    queue: { ...stripTimes(queue), ...(queue.consumers === undefined ? {} : { consumers: queue.consumers.map(stripTimes) }) },
    consumers: consumers.map(stripTimes) };
}

/** Exact active/latest identity and binding inspection only. No inherited PATCH or secret writes. */
export async function inspectCalibrationTarget(c, { expectedVersion, expectedBindings, enabled = false, crons = [] } = {}) {
  check(c.state?.environment === 'production' && c.request?.environment === 'production' && (expectedVersion === undefined ? Array.isArray(expectedBindings) : uuid(expectedVersion)) &&
    typeof enabled === 'boolean' && Array.isArray(crons) && (crons.length === 0 || same(crons, ['*/15 * * * *'])),
  'calibration_target_expectation_invalid');
  const api = metadataAPI(c.api);
  const deployed = await inspectDeployment(api, c.accountId, c.state, c.peer, { after: false, ownerEmail: c.ownerEmail,
    clientId: c.clientId, nowMs: c.now() * 1000 });
  const settings = await api.get(`${c.operator.worker}/settings`), bindings = settings.bindings;
  const text = name => bindings.find(binding => binding.name === name && binding.type === 'plain_text')?.text;
  check(text('ENVIRONMENT') === 'production' && text('PROVIDER_MODE') === 'live' && text('LOCAL_IDENTITY') === 'false' &&
    text('SCANS_ENABLED') === String(enabled) && text('APPLICATION_VERSION') === c.request.release.commit &&
    text('ACCESS_ISSUER') === c.state.access.issuer && text('ACCESS_AUDIENCE') === c.state.access.audience &&
    !bindings.some(binding => binding.name.startsWith('FIXTURE_') || binding.name.startsWith('STAGING_BENCHMARK')) &&
    (!enabled || bindings.some(binding => binding.name === 'DATAFORSEO_APIKEY_BASE64' && binding.type === 'secret_text')),
  'calibration_worker_bindings_invalid');
  const active = await verifyInheritanceSource(api, c.operator.worker, bindings);
  check((expectedVersion === undefined || active.version === expectedVersion) && deployed.version === active.version && deployed.hardOff === !enabled,
    'calibration_worker_version_mismatch');
  if (expectedBindings !== undefined) {
    secretMetadata(expectedBindings);
    check(same(inventory(active.bindings), inventory(expectedBindings)), 'calibration_worker_binding_drift');
  }
  const result = await api.get(`${c.operator.worker}/schedules`), schedules = result?.schedules ?? result;
  check(Array.isArray(schedules) && schedules.length === crons.length && schedules.every(item => object(item) && typeof item.cron === 'string') &&
    same(schedules.map(item => item.cron).sort(), [...crons].sort()), 'calibration_cron_mismatch');
  const queueSnapshot = await queueInventory(c);
  return { version: active.version, bindings: active.bindings, queueSnapshot };
}
