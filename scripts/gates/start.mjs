// Staging benchmark activation only; no production or provider-credential path.
import { join, resolve } from 'node:path';
import { lstat } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { RemoteOperations } from '../ops/control.mjs';
import { loadManifests, verifyArtifact } from '../release/artifact.mjs';
import { deploymentCredentials, inspectDeployment } from '../release/deploy.mjs';
import { CPU_RECORD_ID } from '../../src/worker/usage.ts';
import { QUOTAS } from './contract.mjs';
import { validateRiskManagedCapacity } from './risk-managed-capacity.mjs';
import { buildFixtureActivation } from './activation.mjs';
import { configureFixtureProfile } from './profile.mjs';
import { inspectFixtureQueue } from './queue-control.mjs';
import { validateClaimPreparation, verifyClaimProfile } from './claimed-profile.mjs';
import { gateError, privatePath, readPrivateJSON } from './private-files.mjs';
import { phaseJSONWriter } from './phase-evidence-writer.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const DISPATCH_CRON = '*/15 * * * *';
const check = (value, code) => { if (!value) gateError(code); };
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const integer = value => Number.isSafeInteger(value) && value >= 0;

/** Trusted manual Cloudflare captures/forecasts, not an automatic measurement proof. Times are milliseconds. */
export function validateHeadroom(value, now, jobs) {
  if (value?.schemaVersion === 2) return validateRiskManagedCapacity(value, { now, jobs }).review;
  // Preserve strict v1 historical/legacy semantics; no implicit migration.
  check(exact(value, ['schemaVersion', 'environment', 'capturedAt', 'quotas']) && value.schemaVersion === 1 &&
    value.environment === 'staging' && integer(value.capturedAt) && value.capturedAt <= now &&
    value.capturedAt >= now - 3600000 && Array.isArray(value.quotas) && value.quotas.length === Object.keys(QUOTAS).length,
  'invalid_activation_headroom');
  const seen = new Set(), midnight = Math.floor(now / 86400000) * 86400000;
  for (const quota of value.quotas) {
    check(exact(quota, ['id', 'scope', 'source', 'observedAt', 'windowStart', 'windowEnd', 'used', 'plannedAdditional']) &&
      Object.hasOwn(QUOTAS, quota.id) && !seen.has(quota.id), 'invalid_activation_quota');
    seen.add(quota.id);
    const policy = QUOTAS[quota.id];
    check(quota.scope === policy.scope && quota.source === 'cloudflare' &&
      ['observedAt', 'windowStart', 'windowEnd', 'used', 'plannedAdditional'].every(key => integer(quota[key])) &&
      quota.observedAt <= value.capturedAt && quota.observedAt >= now - 3600000 &&
      quota.windowEnd <= quota.observedAt && quota.windowEnd >= now - 3600000 && quota.windowStart <= quota.windowEnd &&
      (!policy.daily || quota.windowStart === midnight) &&
      Number.isSafeInteger(quota.used + quota.plannedAdditional) && quota.used + quota.plannedAdditional < policy.limit,
    'activation_headroom_unavailable');
    if (quota.id.endsWith('queue_operations')) check(quota.plannedAdditional >= jobs * 3 * 10, 'activation_queue_margin_missing');
    if (/requests|rows_read|rows_written|log_bytes/.test(quota.id)) check(quota.plannedAdditional > 0, 'activation_forecast_missing');
  }
  return value;
}

function bindingInventory(bindings, omit = []) {
  return JSON.stringify(bindings.filter(binding => !omit.includes(binding.name)).sort((a, b) => a.name.localeCompare(b.name)));
}
async function cronInventory(api, accountId, state, installed = false) {
  const workers = await api.list(`/accounts/${accountId}/workers/scripts`);
  check(Array.isArray(workers) && workers.length <= 100 && workers.some(worker => worker.id === state.workerName) &&
    workers.every(worker => typeof worker.id === 'string' && /^[A-Za-z0-9_-]{1,63}$/.test(worker.id)) &&
    new Set(workers.map(worker => worker.id)).size === workers.length, 'activation_worker_inventory_unknown');
  let total = 0;
  for (const worker of workers) {
    const response = await api.get(`/accounts/${accountId}/workers/scripts/${worker.id}/schedules`);
    const schedules = response.schedules ?? response;
    check(Array.isArray(schedules) && schedules.every(item => typeof item?.cron === 'string' && item.cron.length > 0), 'activation_cron_inventory_unknown');
    if (worker.id === state.workerName) check(installed
      ? schedules.length === 1 && schedules[0].cron === DISPATCH_CRON : schedules.length === 0, 'activation_existing_cron');
    total += schedules.length;
  }
  check(total + (installed ? 0 : 1) <= 5, 'activation_cron_capacity');
  return total;
}

async function queueInventory(api, accountId, state, deliveryPaused = false) {
  return JSON.stringify(await inspectFixtureQueue({ api, accountId, state, deliveryPaused }));
}

async function requirePaused(operator) {
  const rows = await operator.query('SELECT o.scans_paused,r.active FROM operational_control o JOIN recovery_control r ON r.id=o.id WHERE o.id=1');
  check(rows.length === 1 && rows[0].scans_paused === 1 && rows[0].active === 0, 'activation_database_not_paused');
}
function requireBindings(bindings, prepared, until, enabled) {
  const text = name => bindings.find(binding => binding.name === name && binding.type === 'plain_text')?.text;
  check(!bindings.some(binding => binding.name.toUpperCase().startsWith('DATAFORSEO')) &&
    text('ENVIRONMENT') === 'staging' && text('PROVIDER_MODE') === 'fixture' && text('LOCAL_IDENTITY') === 'false' &&
    text('SCANS_ENABLED') === String(enabled) && text('APPLICATION_VERSION') === prepared.request.release.commit &&
    text('FIXTURE_SCENARIO') === prepared.expected.fixtureScenario && text('STAGING_BENCHMARK_UNTIL') === String(until) &&
    !bindings.some(binding => binding.name === 'RECOVERY_LOCK' && (binding.type !== 'plain_text' || !['', 'clear'].includes(binding.text))),
  'activation_worker_binding_mismatch');
}
async function privateOutput(outputDir) {
  const output = resolve(outputDir);
  await privatePath(join(output, 'intent.json'), { createParent: true });
  const directory = await lstat(output);
  check(directory.isDirectory() && !directory.isSymbolicLink() && (directory.mode & 0o077) === 0, 'private_output_directory_required');
  for (const name of ['intent.json', 'result.json', 'profile-intent.json', 'profile-result.json']) {
    try { await lstat(join(output, name)); gateError('activation_output_exists'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return output;
}

/** Trusted operator command. Injection points are for offline SQLite/API tests only. */
export async function startFixtures({ preparedFile, claimsFile, artifactDir, headroomFile, until, outputDir, quiescenceVerified,
  headroomReviewed, phaseEvidenceWriter, manifestDir = join(root, 'infra/environments'), lockfile = join(root, 'package-lock.json'),
  env = process.env, api, now = () => Math.floor(Date.now() / 1000) }) {
  check(quiescenceVerified === true && headroomReviewed === true, 'activation_owner_review_required');
  check(typeof now === 'function' && !Object.keys(env).some(key => key.toUpperCase().startsWith('DATAFORSEO') && env[key] !== undefined),
    'activation_provider_credentials_forbidden');
  const prepared = (await readPrivateJSON(preparedFile, 65536)).value;
  const writeEvidence = phaseJSONWriter({writer:phaseEvidenceWriter,phase:prepared?.request?.stage+'-start',outputDir});
  const claims = claimsFile === undefined ? null : validateClaimPreparation(
    (await readPrivateJSON(claimsFile, 262144)).value, prepared, until, now());
  const claimReceipt = claims?.claimReceipt;
  const initial = await buildFixtureActivation({ prepared, claimReceipt, now: now(), until, cpuSnapshot: null });
  const headroom = validateHeadroom((await readPrivateJSON(headroomFile, 32768)).value, now() * 1000, initial.expected.jobs);
  const release = await verifyArtifact({ artifactDir, context: prepared.request.release, lockfile });
  check(release.artifactDigest === prepared.artifactDigest && release.bytesDigest === prepared.bytesDigest, 'activation_artifact_mismatch');
  const { state, peer } = await loadManifests(manifestDir, 'staging');
  check(prepared.target.environment === 'staging' && prepared.target.workerName === state.workerName &&
    prepared.target.databaseId === state.database.id && prepared.target.queueId === state.queue.id, 'activation_target_mismatch');
  const { accountId, token, ownerEmail } = deploymentCredentials(env), clientId = env.ACCESS_SERVICE_TOKEN_ID?.trim();
  check(clientId, 'activation_access_identity_missing');
  api ??= new CloudflareAPI(token);
  const operator = new RemoteOperations({ api, accountId, manifest: state, now });
  const inspection = { requireNoExternalStagingLogSinks: true, after: true, commit: prepared.request.release.commit, ownerEmail, clientId, nowMs: now() * 1000 };
  const before = await inspectDeployment(api, accountId, state, peer, inspection);
  check(before.hardOff && before.version === (claims?.profile.afterVersion ?? prepared.request.release.versionId), 'activation_source_version_mismatch');
  await requirePaused(operator);
  if (claims) {
    await verifyClaimProfile({ api, operator, prepared, claims });
    requireBindings(claims.profile.bindingsAfter, prepared, until, false);
  }
  const cpuRows = await operator.query('SELECT details_json FROM audit_events WHERE id=?', [CPU_RECORD_ID]);
  check(cpuRows.length <= 1, 'activation_cpu_inventory');
  const cpuSnapshot = cpuRows[0]?.details_json ?? null;
  await buildFixtureActivation({ prepared, claimReceipt, now: now(), until, cpuSnapshot });
  const queueBefore = await queueInventory(api, accountId, state, !!claims);
  if (claims) check(isDeepStrictEqual(JSON.parse(queueBefore), claims.queueSnapshot), 'activation_claim_queue_drift');
  await cronInventory(api, accountId, state);
  const output = await privateOutput(outputDir);
  const intent = { schemaVersion: 1, operation: 'activate_staging_fixtures', state: 'intent', createdAt: now(),
    runId: prepared.request.runId, stage: prepared.request.stage, sourceVersion: prepared.request.release.versionId,
    scanIds: prepared.scanIds, businessIds: prepared.businessIds,
    request: prepared.request, target: prepared.target, preparedApprovalId: prepared.approvalId, approvalId: initial.approvalId,
    artifactDigest: release.artifactDigest, bytesDigest: release.bytesDigest, until,
    quiescenceVerified: true, headroomReviewed: true, headroom, expected: initial.expected, measurementGate: 'not_evaluated',
    ...(claims ? { claimReceipt, profileReused: true, queueDeliveryPaused: true } : {}) };
  await writeEvidence(join(output, 'intent.json'), intent);
  try {
    const reused = claims ? await verifyClaimProfile({ api, operator, prepared, claims }) : null;
    const profile = reused ? reused.profile : await configureFixtureProfile({ api, accountId, state, peer, prepared, ownerEmail, clientId, until,
      quiescenceVerified, now,
      recordIntent: value => writeEvidence(join(output, 'profile-intent.json'), value),
      recordResult: value => writeEvidence(join(output, 'profile-result.json'), value) });
    if (claims) await writeEvidence(join(output, 'profile-result.json'), profile);
    await buildFixtureActivation({ prepared, claimReceipt, now: now(), until, cpuSnapshot });
    validateHeadroom(headroom, now() * 1000, initial.expected.jobs);
    await requirePaused(operator);
    const profiled = await operator.bindings(); requireBindings(profiled.bindings, prepared, until, false);
    check(bindingInventory(profiled.bindings) === bindingInventory(profile.bindingsAfter), 'activation_profile_binding_drift');
    check(await queueInventory(api, accountId, state, !!claims) === queueBefore, 'activation_queue_drift');
    await cronInventory(api, accountId, state);
    // No automatic retry. This is the only Cron mutation and never installs the operations or weekly schedule.
    if (!claims) {
      await api.write('PUT', `${operator.worker}/schedules`, [{ cron: DISPATCH_CRON }]);
      await cronInventory(api, accountId, state, true);
    }
    await requirePaused(operator);
    await operator.hardSwitch(true);
    const enabled = await operator.bindings(); requireBindings(enabled.bindings, prepared, until, true);
    check(bindingInventory(enabled.bindings, ['SCANS_ENABLED']) === bindingInventory(profile.bindingsAfter, ['SCANS_ENABLED']), 'activation_binding_drift');
    const deployed = await inspectDeployment(api, accountId, state, peer,
      { requireNoExternalStagingLogSinks: true, after: false, ownerEmail, clientId, nowMs: now() * 1000 });
    check(!deployed.hardOff, 'activation_hard_switch_not_enabled');
    await requirePaused(operator);
    await cronInventory(api, accountId, state, !claims);
    check(await queueInventory(api, accountId, state, !!claims) === queueBefore, 'activation_queue_drift');
    validateHeadroom(headroom, now() * 1000, initial.expected.jobs);
    const latestCpu = await operator.query('SELECT details_json FROM audit_events WHERE id=?', [CPU_RECORD_ID]);
    check(latestCpu.length <= 1 && (latestCpu[0]?.details_json ?? null) === cpuSnapshot, 'activation_cpu_changed');
    const activation = await buildFixtureActivation({ prepared, claimReceipt, now: now(), until, cpuSnapshot });
    // One atomic call only. A lost/malformed response is an incident, never permission to replay it.
    const results = await operator.batch([...(reused ? [reused.guard] : []), ...activation.statements]);
    check(results.at(-1)?.results?.length === 1 && results.at(-1).results[0].scans_paused === 0, 'activation_pause_clear_unconfirmed');
    const marker = await operator.query("SELECT details_json FROM audit_events WHERE id=? AND event_type='staging_fixture_activated' AND subject_id=?",
      [activation.approvalId, prepared.approvalId]);
    check(marker.length === 1 && marker[0].details_json === activation.statements[0].params.at(-1), 'activation_audit_unconfirmed');
    if (claims) {
      // Maintenance repairs expired claims even while scans are paused. Install Cron only after activation.
      await cronInventory(api, accountId, state);
      await api.write('PUT', `${operator.worker}/schedules`, [{ cron: DISPATCH_CRON }]);
      await cronInventory(api, accountId, state, true);
      check(await queueInventory(api, accountId, state, true) === queueBefore, 'activation_queue_drift');
    }
    const finalBindings = await operator.bindings(); requireBindings(finalBindings.bindings, prepared, until, true);
    check(bindingInventory(finalBindings.bindings) === bindingInventory(enabled.bindings), 'activation_final_binding_drift');
    const final = await inspectDeployment(api, accountId, state, peer, { requireNoExternalStagingLogSinks: true, after: false, ownerEmail, clientId, nowMs: now() * 1000 });
    check(final.version === deployed.version && !final.hardOff, 'activation_version_drift');
    const completedAt = now();
    check(integer(completedAt) && completedAt >= activation.expected.activatedAt && completedAt < until, 'activation_deadline_elapsed');
    await writeEvidence(join(output, 'result.json'), { ...intent, state: 'activated', completedAt, expected: activation.expected,
      profile, activatedVersion: final.version, scansPaused: false, workerHardOff: false });
    return { ok: true, operation: 'start_staging_fixtures', scans: activation.expected.scanCount, jobs: activation.expected.jobs,
      scansPaused: false, workerHardOff: false, measurementGate: 'not_evaluated', ...(claims ? { queueDeliveryPaused: true } : {}) };
  } catch (error) {
    // Cron may remain installed. Independent hard-off plus D1 pause is the safe failure state.
    try { await operator.pause('staging_fixture_start_failed'); }
    catch { gateError('activation_failed_pause_incomplete_review_private_intent'); }
    throw error;
  }
}

export function argumentsFor(argv) {
  check(argv[0] === 'start', 'invalid_activation_command');
  const options = {}, flags = ['--apply', '--quiescence-verified', '--headroom-reviewed'];
  for (let index = 1; index < argv.length; index++) {
    const key = argv[index];
    check([...flags, '--environment', '--prepared', '--claims', '--artifact-dir', '--headroom', '--until', '--output-dir', '--manifest-dir'].includes(key) &&
      !Object.hasOwn(options, key), 'invalid_activation_arguments');
    options[key] = flags.includes(key) ? true : argv[++index];
    check(options[key] === true || (typeof options[key] === 'string' && options[key].length > 0 && !options[key].startsWith('--')), 'invalid_activation_arguments');
  }
  check(flags.every(key => options[key] === true) && options['--environment'] === 'staging' &&
    ['--prepared', '--artifact-dir', '--headroom', '--until', '--output-dir'].every(key => options[key]), 'explicit_staging_start_required');
  check(/^[1-9][0-9]{0,12}$/.test(options['--until']) && Number.isSafeInteger(Number(options['--until'])), 'invalid_activation_until');
  return options;
}
export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = argumentsFor(argv);
  console.log(JSON.stringify(await startFixtures({ preparedFile: args['--prepared'], claimsFile: args['--claims'], artifactDir: args['--artifact-dir'],
    headroomFile: args['--headroom'], until: Number(args['--until']), outputDir: args['--output-dir'],
    quiescenceVerified: true, headroomReviewed: true, manifestDir: args['--manifest-dir'], env })));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(JSON.stringify({ ok: false, operation: 'start_staging_fixtures', code:
    error.code === 'activation_failed_pause_incomplete_review_private_intent' ? error.code : 'activation_failed_review_private_intent_no_retry' })); process.exitCode = 1; });
}
