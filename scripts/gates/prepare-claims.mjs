// Paused staging preparation only. No Cron, delivery switch, provider request or mutation retry.
import { join, resolve } from 'node:path';
import { lstat } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { loadManifests, verifyArtifact } from '../release/artifact.mjs';
import { deploymentCredentials, inspectDeployment } from '../release/deploy.mjs';
import { RemoteOperations } from '../ops/control.mjs';
import { verifyInheritanceSource } from '../ops/worker-version.mjs';
import { CPU_RECORD_ID } from '../../src/worker/usage.ts';
import { prepareFixtureControl, fixtureJobGuard } from './activation.mjs';
import { buildFixtureClaims } from './claims.mjs';
import { configureFixtureProfile } from './profile.mjs';
import { inspectFixtureQueue } from './queue-control.mjs';
import { resolveFixtureRelease } from './release-record.mjs';
import { validateHeadroom } from './start.mjs';
import { gateError, privatePath, readPrivateJSON } from './private-files.mjs';
import { phaseJSONWriter } from './phase-evidence-writer.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const check = (value, code) => { if (!value) gateError(code); };
const integer = value => Number.isSafeInteger(value) && value > 0;
const bindingsEqual = (a, b) => isDeepStrictEqual([...a].sort((x, y) => x.name.localeCompare(y.name)),
  [...b].sort((x, y) => x.name.localeCompare(y.name)));

async function privateOutput(outputDir) {
  check(typeof outputDir === 'string' && outputDir.length > 0, 'claims_private_output_required');
  const output = resolve(outputDir);
  await privatePath(join(output, 'intent.json'), { createParent: true });
  const directory = await lstat(output);
  check(directory.isDirectory() && !directory.isSymbolicLink() && (directory.mode & 0o077) === 0, 'private_output_directory_required');
  for (const name of ['intent.json', 'result.json', 'profile-intent.json', 'profile-result.json', 'claim-intent.json']) {
    try { await lstat(join(output, name)); gateError('claims_output_exists'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return output;
}

async function pausedSnapshot(context, wantedVersion, profile) {
  const { api, accountId, state, peer, prepared, ownerEmail, clientId, operator, now } = context;
  const deployed = await inspectDeployment(api, accountId, state, peer,
    { requireNoExternalStagingLogSinks: true, after: true, commit: prepared.request.release.commit, ownerEmail, clientId, nowMs: now() * 1000 });
  check(deployed.hardOff && deployed.version === wantedVersion, 'claims_worker_version_mismatch');
  const { bindings } = await operator.bindings(), text = name => bindings.find(binding => binding.name === name && binding.type === 'plain_text')?.text;
  check(!bindings.some(binding => binding.name.toUpperCase().startsWith('DATAFORSEO')) &&
    text('ENVIRONMENT') === 'staging' && text('PROVIDER_MODE') === 'fixture' && text('LOCAL_IDENTITY') === 'false' &&
    text('SCANS_ENABLED') === 'false' && text('APPLICATION_VERSION') === prepared.request.release.commit &&
    !bindings.some(binding => binding.name === 'RECOVERY_LOCK' &&
      (binding.type !== 'plain_text' || !['', 'clear'].includes(binding.text))), 'claims_worker_not_paused');
  const active = await verifyInheritanceSource(api, operator.worker, bindings);
  check(active.version === wantedVersion, 'claims_worker_version_mismatch');
  if (profile) check(bindingsEqual(bindings, profile.bindingsAfter) && text('FIXTURE_SCENARIO') === 'oversized' &&
    text('STAGING_BENCHMARK_UNTIL') === String(profile.until), 'claims_profile_changed');
  const controls = await operator.query(`SELECT o.scans_paused,r.active,p.enabled AS production_enabled,d.enabled AS development_enabled,
    (SELECT COUNT(*) FROM schedules) AS schedules,(SELECT COUNT(*) FROM businesses WHERE enabled<>0) AS enabled_businesses
    FROM operational_control o JOIN recovery_control r ON r.id=o.id
    JOIN spending_phases p ON p.id='production' JOIN spending_phases d ON d.id='development' WHERE o.id=1`);
  check(controls.length === 1 && controls[0].scans_paused === 1 && controls[0].active === 0 &&
    controls[0].production_enabled === 0 && controls[0].development_enabled === 1 &&
    controls[0].schedules === 0 && controls[0].enabled_businesses === 0, 'claims_database_not_paused');
  const response = await api.get(`${operator.worker}/schedules`), schedules = response?.schedules ?? response;
  check(Array.isArray(schedules) && schedules.length === 0, 'claims_cron_present');
  const queueSnapshot = await inspectFixtureQueue({ api, accountId, state, deliveryPaused: true });
  const cpu = await operator.query('SELECT details_json FROM audit_events WHERE id=?', [CPU_RECORD_ID]);
  check(cpu.length <= 1, 'claims_cpu_inventory');
  const releaseRecord = await resolveFixtureRelease({ operator, release: prepared.request.release, bytesDigest: prepared.bytesDigest });
  return { version: deployed.version, bindings, queueSnapshot, cpuSnapshot: cpu[0]?.details_json ?? null, releaseRecord };
}

function unchangedControls(before, after) {
  check(isDeepStrictEqual(before.queueSnapshot, after.queueSnapshot), 'claims_queue_changed');
  check(before.cpuSnapshot === after.cpuSnapshot, 'claims_cpu_changed');
  check(isDeepStrictEqual(before.releaseRecord, after.releaseRecord), 'claims_release_changed');
}

async function verifyClaims(operator, prepared, batch, claims) {
  const marker = await operator.query(`SELECT created_at,details_json FROM audit_events
    WHERE id=? AND event_type='staging_fixture_claims_prepared' AND subject_id=?`, [claims.approvalId, prepared.approvalId]);
  check(marker.length === 1 && marker[0].created_at === claims.claimReceipt.claimedAt &&
    marker[0].details_json === JSON.stringify(claims.claimReceipt), 'claims_audit_unconfirmed');
  const guard = fixtureJobGuard(batch, claims.claimReceipt), ids = JSON.stringify(batch.scanIds);
  const jobs = await operator.query(`SELECT COUNT(*) AS jobs,SUM(state='claimed') AS claimed_jobs,SUM(state='pending') AS pending_jobs,
    SUM(paid_attempts) AS paid_attempts,(${guard.sql}) AS exact_claims,
    (SELECT COUNT(*) FROM jobs WHERE state IN('pending','claimed','request_started') AND scan_id NOT IN(SELECT value FROM json_each(?))) AS other_unfinished,
    (SELECT COUNT(*) FROM audit_events WHERE event_type='staging_fixture_claims_prepared' AND subject_id=?) AS claim_markers
    FROM jobs WHERE scan_id IN(SELECT value FROM json_each(?))`, [...guard.params, ids, prepared.approvalId, ids]);
  check(jobs.length === 1 && jobs[0].jobs === 100 && jobs[0].claimed_jobs === 25 && jobs[0].pending_jobs === 75 &&
    jobs[0].paid_attempts === 0 && jobs[0].exact_claims === 1 && jobs[0].other_unfinished === 0 && jobs[0].claim_markers === 1,
  'claims_jobs_unconfirmed');
}

/** Injection points are for offline tests. The returned receipt and persisted result are private. */
export async function prepareClaims({ preparedFile, artifactDir, headroomFile, until, outputDir, quiescenceVerified, headroomReviewed, phaseEvidenceWriter,
  manifestDir = join(root, 'infra/environments'), lockfile = join(root, 'package-lock.json'), env = process.env, api,
  now = () => Math.floor(Date.now() / 1000) }) {
  check(quiescenceVerified === true && headroomReviewed === true, 'claims_owner_review_required');
  check(typeof now === 'function' && !Object.keys(env).some(key => key.toUpperCase().startsWith('DATAFORSEO') && env[key] !== undefined),
    'claims_provider_credentials_forbidden');
  const createdAt = now(), prepared = (await readPrivateJSON(preparedFile, 65536)).value;
  const canonical = await prepareFixtureControl({ prepared, now: createdAt, until, cpuSnapshot: null });
  check(canonical.request.stage === 'oversized' && canonical.batch.expected.jobs === 100, 'claims_require_oversized');
  const writeEvidence = phaseJSONWriter({writer:phaseEvidenceWriter,phase:'oversized-claims',outputDir});
  const headroom = validateHeadroom((await readPrivateJSON(headroomFile, 32768)).value, createdAt * 1000, 100);
  const artifact = await verifyArtifact({ artifactDir, context: prepared.request.release, lockfile });
  check(artifact.artifactDigest === prepared.artifactDigest && artifact.bytesDigest === prepared.bytesDigest, 'claims_artifact_mismatch');
  const { state, peer } = await loadManifests(manifestDir, 'staging');
  check(prepared.target.environment === 'staging' && prepared.target.workerName === state.workerName &&
    prepared.target.databaseId === state.database.id && prepared.target.queueId === state.queue.id, 'claims_target_mismatch');
  const { accountId, token, ownerEmail } = deploymentCredentials(env), clientId = env.ACCESS_SERVICE_TOKEN_ID?.trim();
  check(clientId, 'claims_access_identity_missing');
  const output = await privateOutput(outputDir);
  api ??= new CloudflareAPI(token);
  const operator = new RemoteOperations({ api, accountId, manifest: state, now });
  const context = { api, accountId, state, peer, prepared, ownerEmail, clientId, operator, now };
  const before = await pausedSnapshot(context, prepared.request.release.versionId);
  await prepareFixtureControl({ prepared, now: now(), until, cpuSnapshot: before.cpuSnapshot });
  const intent = { schemaVersion: 1, operation: 'prepare_staging_claims', state: 'intent', createdAt,
    prepared, artifactDigest: artifact.artifactDigest, bytesDigest: artifact.bytesDigest,
    queueSnapshot: before.queueSnapshot, until, quiescenceVerified: true, headroomReviewed: true, headroom };
  await writeEvidence(join(output, 'intent.json'), intent);
  try {
    const confirmed = await pausedSnapshot(context, prepared.request.release.versionId);
    unchangedControls(before, confirmed);
    validateHeadroom(headroom, now() * 1000, 100);
    const profile = await configureFixtureProfile({ api, accountId, state, peer, prepared, ownerEmail, clientId, until,
      quiescenceVerified: true, now,
      recordIntent: value => writeEvidence(join(output, 'profile-intent.json'), value),
      recordResult: value => writeEvidence(join(output, 'profile-result.json'), value) });
    unchangedControls(before, await pausedSnapshot(context, profile.afterVersion, profile));
    validateHeadroom(headroom, now() * 1000, 100);
    // Generate tokens and the real claim time exactly once, after the untouched-job profile guard.
    const claims = await buildFixtureClaims({ prepared, now: now(), until, cpuSnapshot: before.cpuSnapshot });
    await writeEvidence(join(output, 'claim-intent.json'), { schemaVersion: 1, operation: 'prepare_staging_claims', state: 'claim_intent',
      createdAt: claims.claimReceipt.claimedAt, target: prepared.target, artifactDigest: artifact.artifactDigest,
      bytesDigest: artifact.bytesDigest, profileVersion: profile.afterVersion, claimReceipt: claims.claimReceipt });
    const dispatchAt = now();
    check(integer(dispatchAt) && dispatchAt >= claims.claimReceipt.claimedAt && dispatchAt < claims.claimReceipt.leaseUntil,
      'claims_preparation_clock_or_lease_elapsed');
    const results = await operator.batch(claims.statements);
    const last = results.at(-1)?.results;
    check(last?.length === 1 && last[0].claimedJobs === 25 && last[0].pendingJobs === 75 && last[0].scansPaused === 1,
      'claims_batch_unconfirmed');
    await verifyClaims(operator, prepared, canonical.batch, claims);
    unchangedControls(before, await pausedSnapshot(context, profile.afterVersion, profile));
    const completedAt = now();
    check(integer(completedAt) && completedAt >= claims.claimReceipt.claimedAt && completedAt < until, 'claims_deadline_elapsed');
    const result = { schemaVersion: 1, operation: 'prepare_staging_claims', state: 'claims_prepared', createdAt, completedAt,
      prepared, profile, claimReceipt: claims.claimReceipt, queueSnapshot: before.queueSnapshot,
      artifactDigest: artifact.artifactDigest, bytesDigest: artifact.bytesDigest, scansPaused: true, workerHardOff: true };
    await writeEvidence(join(output, 'result.json'), result);
    return result;
  } catch (error) {
    try { await operator.pause('staging_fixture_claim_preparation_failed'); }
    catch { gateError('claims_failed_pause_incomplete_review_private_intent'); }
    throw error;
  }
}

export function argumentsFor(argv) {
  check(argv[0] === 'prepare', 'invalid_claims_command');
  const options = {}, flags = ['--apply', '--quiescence-verified', '--headroom-reviewed'];
  for (let index = 1; index < argv.length; index++) {
    const key = argv[index];
    check([...flags, '--environment', '--prepared', '--artifact-dir', '--headroom', '--until', '--output-dir', '--manifest-dir'].includes(key) &&
      !Object.hasOwn(options, key), 'invalid_claims_arguments');
    options[key] = flags.includes(key) ? true : argv[++index];
    check(options[key] === true || (typeof options[key] === 'string' && options[key].length > 0 && !options[key].startsWith('--')), 'invalid_claims_arguments');
  }
  check(flags.every(key => options[key] === true) && options['--environment'] === 'staging' &&
    ['--prepared', '--artifact-dir', '--headroom', '--until', '--output-dir'].every(key => options[key]), 'explicit_staging_claims_required');
  check(/^[1-9][0-9]{0,12}$/.test(options['--until']) && Number.isSafeInteger(Number(options['--until'])), 'invalid_claims_until');
  return options;
}
export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = argumentsFor(argv);
  await prepareClaims({ preparedFile: args['--prepared'], artifactDir: args['--artifact-dir'], headroomFile: args['--headroom'],
    until: Number(args['--until']), outputDir: args['--output-dir'], quiescenceVerified: true, headroomReviewed: true,
    manifestDir: args['--manifest-dir'], env });
  console.log(JSON.stringify({ ok: true, operation: 'prepare_staging_claims', claimedJobs: 25, pendingJobs: 75,
    scansPaused: true, workerHardOff: true, queuePaused: true }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(JSON.stringify({ ok: false, operation: 'prepare_staging_claims', code:
    error.code === 'claims_failed_pause_incomplete_review_private_intent' ? error.code : 'claims_failed_review_private_intent_no_retry' })); process.exitCode = 1; });
}
