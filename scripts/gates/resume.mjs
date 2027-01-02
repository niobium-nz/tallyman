// One owned staging Queue resume. Ambiguous results require reviewed containment, never replay.
import { join, resolve } from 'node:path';
import { lstat } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { loadManifests, verifyArtifact } from '../release/artifact.mjs';
import { deploymentCredentials, inspectDeployment } from '../release/deploy.mjs';
import { RemoteOperations } from '../ops/control.mjs';
import { verifyInheritanceSource } from '../ops/worker-version.mjs';
import { CPU_RECORD_ID } from '../../src/worker/usage.ts';
import { buildFixtureActivation, prepareFixtureControl } from './activation.mjs';
import { validateClaimPreparation } from './claimed-profile.mjs';
import { inspectFixtureQueue, setFixtureQueueDelivery } from './queue-control.mjs';
import { inspectRepairReady } from './repair-state.mjs';
import { resolveFixtureRelease } from './release-record.mjs';
import { validateHeadroom } from './start.mjs';
import { gateError, privatePath, readPrivateJSON } from './private-files.mjs';
import { phaseJSONWriter } from './phase-evidence-writer.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const CRON = '*/15 * * * *';
// Covers three remaining 15-minute publication ticks, 100 * 20s / concurrency2,
// batch waits, retry delays and scheduling margin. This is a reserve, not a latency guarantee.
export const MIN_REPAIR_RESUME_SECONDS = 7200;
const check = (value, code) => { if (!value) gateError(code); };
const integer = value => Number.isSafeInteger(value) && value > 0;
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const inventory = bindings => [...bindings].sort((a, b) => a.name.localeCompare(b.name));

export async function validateRepairInputs(activation, claimsValue, now) {
  check(exact(activation, ['schemaVersion', 'operation', 'state', 'createdAt', 'runId', 'stage', 'sourceVersion',
    'scanIds', 'businessIds', 'request', 'target', 'preparedApprovalId', 'approvalId', 'artifactDigest', 'bytesDigest',
    'until', 'quiescenceVerified', 'headroomReviewed', 'headroom', 'expected', 'measurementGate', 'claimReceipt',
    'profileReused', 'queueDeliveryPaused', 'completedAt', 'profile', 'activatedVersion', 'scansPaused', 'workerHardOff']) &&
    activation.schemaVersion === 1 && activation.operation === 'activate_staging_fixtures' && activation.state === 'activated' &&
    activation.stage === 'oversized' && activation.quiescenceVerified === true && activation.headroomReviewed === true &&
    activation.profileReused === true && activation.queueDeliveryPaused === true && activation.scansPaused === false &&
    activation.workerHardOff === false && activation.measurementGate === 'not_evaluated', 'resume_activation_invalid');
  const prepared = claimsValue?.prepared, until = activation.until;
  const claims = validateClaimPreparation(claimsValue, prepared, until, now);
  const canonical = await buildFixtureActivation({ prepared, claimReceipt: claims.claimReceipt,
    now: activation.expected?.activatedAt, until, cpuSnapshot: null });
  await prepareFixtureControl({ prepared, now, until, cpuSnapshot: null });
  check(activation.runId === prepared.request.runId && activation.sourceVersion === prepared.request.release.versionId &&
    activation.preparedApprovalId === prepared.approvalId && activation.approvalId === canonical.approvalId &&
    same(activation.request, prepared.request) && same(activation.target, prepared.target) &&
    same(activation.scanIds, prepared.scanIds) && same(activation.businessIds, prepared.businessIds) &&
    same(activation.profile, claims.profile) && same(activation.claimReceipt, claims.claimReceipt) &&
    same(activation.expected, canonical.expected) && activation.artifactDigest === prepared.artifactDigest &&
    activation.bytesDigest === prepared.bytesDigest && canonical.expected.jobs === 100 &&
    integer(activation.createdAt) && integer(activation.completedAt) && activation.createdAt >= claims.completedAt &&
    activation.expected.activatedAt >= activation.createdAt && activation.completedAt >= activation.expected.activatedAt &&
    activation.completedAt <= now && typeof activation.activatedVersion === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(activation.activatedVersion),
  'resume_activation_linkage_invalid');
  validateHeadroom(activation.headroom, activation.createdAt * 1000, 100);
  return { activation, claims, prepared, until };
}

async function privateOutput(outputDir) {
  check(typeof outputDir === 'string' && outputDir.length > 0, 'resume_private_output_required');
  const output = resolve(outputDir);
  await privatePath(join(output, 'intent.json'), { createParent: true });
  const stat = await lstat(output);
  check(stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'private_output_directory_required');
  for (const name of ['intent.json', 'result.json', 'queue-intent.json', 'queue-result.json']) {
    try { await lstat(join(output, name)); gateError('resume_output_exists'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return output;
}

export function requireRepairTime(context, minimum = 0) {
  const current = context.now();
  const deadline = Math.min(context.activation.until, ...context.prepared.expected.scans.map(scan => scan.deadlineAt));
  check(integer(current) && current >= context.activation.completedAt && deadline - current > minimum,
    'resume_insufficient_remaining_time');
}

export async function inspectRepairWorker(context, { crons = [CRON], containmentOnly = false } = {}) {
  const { api, accountId, state, peer, operator, activation, prepared, ownerEmail, clientId, now } = context;
  const deployed = await inspectDeployment(api, accountId, state, peer, { requireNoExternalStagingLogSinks: containmentOnly !== true, after: false, ownerEmail, clientId, nowMs: now() * 1000 });
  check(!deployed.hardOff && deployed.version === activation.activatedVersion, 'resume_worker_version_changed');
  const { bindings } = await operator.bindings();
  const text = name => bindings.find(binding => binding.type === 'plain_text' && binding.name === name)?.text;
  check(!bindings.some(binding => binding.name.toUpperCase().startsWith('DATAFORSEO')) &&
    text('ENVIRONMENT') === 'staging' && text('LOCAL_IDENTITY') === 'false' && text('PROVIDER_MODE') === 'fixture' &&
    text('SCANS_ENABLED') === 'true' && text('APPLICATION_VERSION') === prepared.request.release.commit &&
    text('ACCESS_ISSUER') === state.access.issuer && text('ACCESS_AUDIENCE') === state.access.audience &&
    text('FIXTURE_SCENARIO') === 'oversized' && text('STAGING_BENCHMARK_UNTIL') === String(activation.until) &&
    !bindings.some(binding => binding.name === 'RECOVERY_LOCK' &&
      (binding.type !== 'plain_text' || !['', 'clear'].includes(binding.text))), 'resume_worker_bindings_invalid');
  const expected = activation.profile.bindingsAfter.map(binding => binding.name === 'SCANS_ENABLED'
    ? { ...binding, text: 'true' } : binding);
  check(same(inventory(bindings), inventory(expected)), 'resume_worker_binding_drift');
  const active = await verifyInheritanceSource(api, operator.worker, bindings);
  check(active.version === activation.activatedVersion, 'resume_worker_version_changed');
  const response = await api.get(`${operator.worker}/schedules`), schedules = response?.schedules ?? response;
  check(Array.isArray(schedules) && schedules.length === crons.length &&
    same(schedules.map(item => item?.cron).sort(), [...crons].sort()), 'resume_cron_mismatch');
  return { ...active, settingsBindings: structuredClone(bindings) };
}

export async function repairCpuSnapshot(operator) {
  const rows = await operator.query('SELECT details_json FROM audit_events WHERE id=?', [CPU_RECORD_ID]);
  check(rows.length <= 1, 'resume_cpu_inventory_invalid');
  return rows[0]?.details_json ?? null;
}
export async function inspectRepairControls(context, expectedCpu) {
  const { operator, prepared, activation, now } = context;
  const cpu = await repairCpuSnapshot(operator);
  check(cpu === expectedCpu, 'resume_cpu_changed');
  await prepareFixtureControl({ prepared, now: now(), until: activation.until, cpuSnapshot: cpu });
  const rows = await operator.query(`SELECT o.scans_paused,r.active,r.blocked_before,
    p.enabled AS production_enabled,d.enabled AS development_enabled,
    (SELECT COUNT(*) FROM schedules) AS schedules,
    (SELECT COUNT(*) FROM businesses WHERE enabled<>0 AND id NOT IN(SELECT value FROM json_each(?))) AS other_enabled
    FROM operational_control o JOIN recovery_control r ON r.id=o.id
    JOIN spending_phases p ON p.id='production' JOIN spending_phases d ON d.id='development' WHERE o.id=1`,
  [JSON.stringify(prepared.businessIds)]);
  check(rows.length === 1 && rows[0].scans_paused === 0 && rows[0].active === 0 &&
    rows[0].blocked_before < prepared.request.scheduledAt && rows[0].production_enabled === 0 &&
    rows[0].development_enabled === 1 && rows[0].schedules === 0 && rows[0].other_enabled === 0,
  'resume_controls_changed');
}

/** Shared read-only preflight; does not create a journal or change delivery. */
export async function loadRepairContext({ activationFile, claimsFile, artifactDir, headroomFile, headroomReviewed,
  manifestDir = join(root, 'infra/environments'), lockfile = join(root, 'package-lock.json'), env = process.env, api,
  now = () => Math.floor(Date.now() / 1000) }) {
  check(headroomReviewed === true && typeof now === 'function', 'resume_owner_review_required');
  check(!Object.keys(env).some(key => key.toUpperCase().startsWith('DATAFORSEO') && env[key] !== undefined),
    'resume_provider_credentials_forbidden');
  const createdAt = now();
  const input = await validateRepairInputs((await readPrivateJSON(activationFile, 262144)).value,
    (await readPrivateJSON(claimsFile, 262144)).value, createdAt);
  const { activation, claims, prepared } = input;
  const headroom = validateHeadroom((await readPrivateJSON(headroomFile, 32768)).value, createdAt * 1000, 100);
  const artifact = await verifyArtifact({ artifactDir, context: prepared.request.release, lockfile });
  check(artifact.artifactDigest === prepared.artifactDigest && artifact.bytesDigest === prepared.bytesDigest, 'resume_artifact_mismatch');
  const { state, peer } = await loadManifests(manifestDir, 'staging');
  check(same(prepared.target, { environment: 'staging', workerName: state.workerName,
    databaseId: state.database.id, queueId: state.queue.id }), 'resume_target_mismatch');
  const { accountId, token, ownerEmail } = deploymentCredentials(env), clientId = env.ACCESS_SERVICE_TOKEN_ID?.trim();
  check(clientId, 'resume_access_identity_missing');
  api ??= new CloudflareAPI(token);
  const operator = new RemoteOperations({ api, accountId, manifest: state, now });
  const source = await resolveFixtureRelease({ operator, release: prepared.request.release, bytesDigest: prepared.bytesDigest });
  return { ...input, api, accountId, state, peer, operator, ownerEmail, clientId, now, source, createdAt, headroom, artifact };
}

/** Offline injection points only. Public callers must not print the returned private receipt. */
export async function resumeFixtureDelivery(options) {
  const writeEvidence = phaseJSONWriter({writer:options.phaseEvidenceWriter,phase:'oversized-resume',outputDir:options.outputDir});
  const context = await loadRepairContext(options);
  const { activation, claims, prepared, api, accountId, state, operator, now, source, createdAt, headroom, artifact } = context;
  requireRepairTime(context, MIN_REPAIR_RESUME_SECONDS);
  const journalId = `${prepared.approvalId}-queue-resume`;
  check((await operator.query('SELECT id FROM audit_events WHERE id=?', [journalId])).length === 0, 'resume_already_attempted');
  await inspectRepairWorker(context);
  const queue = await inspectFixtureQueue({ api, accountId, state, deliveryPaused: true });
  check(same(queue, claims.queueSnapshot), 'resume_queue_changed');
  const cpu = await repairCpuSnapshot(operator);
  await inspectRepairControls(context, cpu);
  const before = await inspectRepairReady({ operator, prepared, claims, activation, source, now: now() });
  const output = await privateOutput(options.outputDir);
  const intent = { schemaVersion: 1, operation: 'resume_staging_fixture_delivery', state: 'intent', createdAt,
    target: prepared.target, runId: prepared.request.runId, stage: 'oversized', preparedApprovalId: prepared.approvalId,
    activationApprovalId: activation.approvalId, claimApprovalId: claims.claimReceipt.claimApprovalId,
    artifactDigest: artifact.artifactDigest, bytesDigest: artifact.bytesDigest, activatedVersion: activation.activatedVersion,
    until: activation.until, journalId, proof: before.proof, queueSnapshot: queue, headroomReviewed: true, headroom,
    measurementGate: 'not_evaluated', quiescenceVerified: false };
  await writeEvidence(join(output, 'intent.json'), intent);
  await inspectRepairWorker(context); await inspectRepairControls(context, cpu);
  validateHeadroom(headroom, now() * 1000, 100); requireRepairTime(context, MIN_REPAIR_RESUME_SECONDS);
  const ready = await inspectRepairReady({ operator, prepared, claims, activation, source, now: now() });
  check(same(ready.proof, before.proof), 'resume_evidence_changed');
  const details = JSON.stringify(intent);
  const result = await operator.batch([ready.guard, { sql: `INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
    VALUES(?,'staging_fixture_queue_resume_intent',?,?,?) RETURNING details_json`,
  params: [journalId, prepared.approvalId, createdAt, details] }]);
  check(result.at(-1)?.results?.length === 1 && result.at(-1).results[0].details_json === details, 'resume_journal_unconfirmed');
  const marker = await operator.query(`SELECT details_json FROM audit_events WHERE id=?
    AND event_type='staging_fixture_queue_resume_intent' AND subject_id=?`, [journalId, prepared.approvalId]);
  check(marker.length === 1 && marker[0].details_json === details, 'resume_journal_unconfirmed');
  await setFixtureQueueDelivery({ api, accountId, state, paused: false, expected: queue.stableConfig,
    recordIntent: async value => {
      check(value.beforePaused === true && value.changed === true, 'resume_queue_already_enabled');
      await writeEvidence(join(output, 'queue-intent.json'), value);
      await inspectRepairWorker(context); await inspectRepairControls(context, cpu);
      validateHeadroom(headroom, now() * 1000, 100); requireRepairTime(context, MIN_REPAIR_RESUME_SECONDS);
      const finalReady = await inspectRepairReady({ operator, prepared, claims, activation, source, now: now() });
      check(same(finalReady.proof, before.proof), 'resume_evidence_changed');
    },
    recordResult: async value => {
      // Consumers may advance immediately. Do not reassert pending job states after enabling delivery.
      await inspectRepairWorker(context); await inspectRepairControls(context, cpu);
      validateHeadroom(headroom, now() * 1000, 100); requireRepairTime(context);
      await writeEvidence(join(output, 'queue-result.json'), value);
    } });
  const completedAt = now();
  check(integer(completedAt) && completedAt >= createdAt, 'resume_clock_changed'); requireRepairTime(context);
  const receipt = { ...intent, state: 'resumed', completedAt, queuePaused: false,
    scansPaused: false, workerHardOff: false, recoveredJobs: 25 };
  await writeEvidence(join(output, 'result.json'), receipt);
  return receipt;
}

export function argumentsFor(argv) {
  check(argv[0] === 'resume', 'invalid_resume_command');
  const options = {}, flags = ['--apply', '--headroom-reviewed'];
  for (let index = 1; index < argv.length; index++) {
    const key = argv[index];
    check([...flags, '--environment', '--activation', '--claims', '--artifact-dir', '--headroom', '--output-dir', '--manifest-dir'].includes(key) &&
      !Object.hasOwn(options, key), 'invalid_resume_arguments');
    options[key] = flags.includes(key) ? true : argv[++index];
    check(options[key] === true || (typeof options[key] === 'string' && options[key].length > 0 && !options[key].startsWith('--')), 'invalid_resume_arguments');
  }
  check(flags.every(key => options[key] === true) && options['--environment'] === 'staging' &&
    ['--activation', '--claims', '--artifact-dir', '--headroom', '--output-dir'].every(key => options[key]), 'explicit_staging_resume_required');
  return options;
}
export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = argumentsFor(argv);
  await resumeFixtureDelivery({ activationFile: args['--activation'], claimsFile: args['--claims'], artifactDir: args['--artifact-dir'],
    headroomFile: args['--headroom'], headroomReviewed: true, outputDir: args['--output-dir'], manifestDir: args['--manifest-dir'], env });
  console.log(JSON.stringify({ ok: true, operation: 'resume_staging_fixture_delivery', queuePaused: false,
    recoveredJobs: 25, quiescenceVerified: false, measurementGate: 'not_evaluated' }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { console.error(JSON.stringify({ ok: false, operation: 'resume_staging_fixture_delivery',
    code: 'resume_failed_review_private_intent_no_retry', queueState: 'unconfirmed',
    containment: 'inspect_current_ownership_before_separate_stop_and_queue_pause' })); process.exitCode = 1; });
}
