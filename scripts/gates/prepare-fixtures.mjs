#!/usr/bin/env node
// Preparation only: one guarded D1 transaction, with no activation or mutation retry.
import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { loadManifests, verifyArtifact } from '../release/artifact.mjs';
import { deploymentCredentials, inspectDeployment } from '../release/deploy.mjs';
import { RemoteOperations } from '../ops/control.mjs';
import { buildFixtureBatch } from './fixture.mjs';
import { gateError, privatePath, readPrivateJSON, writePrivateJSON } from './private-files.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const check = (condition, code) => { if (!condition) gateError(code); };
const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const nonnegative = value => Number.isSafeInteger(value) && value >= 0;

export function validateRequest(value) {
  check(exact(value, ['schemaVersion', 'environment', 'runId', 'stage', 'scheduledAt', 'release']), 'invalid_fixture_request');
  check(value.schemaVersion === 1 && value.environment === 'staging' && typeof value.runId === 'string' &&
    /^[a-z0-9][a-z0-9-]{0,31}$/.test(value.runId) && ['pilot', 'oversized'].includes(value.stage) &&
    Number.isSafeInteger(value.scheduledAt) && value.scheduledAt > 0, 'invalid_fixture_request');
  const release = value.release;
  check(exact(release, ['commit', 'runId', 'runAttempt', 'artifactDigest', 'versionId']) &&
    typeof release.commit === 'string' && /^[a-f0-9]{40}$/.test(release.commit) &&
    typeof release.runId === 'string' && /^\d{1,30}$/.test(release.runId) &&
    typeof release.runAttempt === 'string' && /^\d{1,10}$/.test(release.runAttempt) &&
    typeof release.artifactDigest === 'string' && /^[a-f0-9]{64}$/.test(release.artifactDigest) &&
    typeof release.versionId === 'string' && /^[a-zA-Z0-9-]{8,128}$/.test(release.versionId), 'invalid_fixture_release');
  return value;
}

export function argumentsFor(argv) {
  check(argv[0] === 'prepare', 'invalid_fixture_command');
  const options = {};
  for (let i = 1; i < argv.length; i++) {
    const key = argv[i];
    check(['--apply', '--environment', '--request', '--artifact-dir', '--output-dir', '--manifest-dir'].includes(key) && !Object.hasOwn(options, key), 'invalid_fixture_arguments');
    options[key] = key === '--apply' ? true : argv[++i];
    check(options[key] === true || (typeof options[key] === 'string' && options[key].length > 0 && !options[key].startsWith('--')), 'invalid_fixture_arguments');
  }
  check(options['--apply'] === true && options['--environment'] === 'staging' &&
    ['--request', '--artifact-dir', '--output-dir'].every(key => options[key]), 'explicit_staging_apply_required');
  return options;
}

async function inspectTarget({ api, accountId, state, peer, operator, request, ownerEmail, clientId, now }, expectedPending = 0) {
  const snapshot = await inspectDeployment(api, accountId, state, peer,
    { after: true, commit: request.release.commit, ownerEmail, clientId, nowMs: now() * 1000 });
  check(snapshot.hardOff && snapshot.version === request.release.versionId, 'fixture_version_mismatch');
  const settings = await operator.bindings();
  check(!settings.bindings.some(binding => binding.name.toUpperCase().startsWith('DATAFORSEO')), 'fixture_provider_binding_forbidden');
  const text = name => settings.bindings.find(binding => binding.name === name && binding.type === 'plain_text')?.text;
  check(text('SCANS_ENABLED') === 'false' && text('PROVIDER_MODE') === 'fixture' && text('LOCAL_IDENTITY') === 'false' &&
    text('APPLICATION_VERSION') === request.release.commit && ['clear', '', undefined].includes(text('RECOVERY_LOCK')) &&
    !settings.bindings.some(binding => binding.name === 'RECOVERY_LOCK' && binding.type !== 'plain_text'), 'fixture_worker_not_paused');
  const controls = await operator.query(`SELECT o.scans_paused,r.active AS recovery_active,p.enabled AS production_enabled,
    d.enabled AS development_enabled,d.cumulative_cap_microusd AS development_cap,
    (SELECT COUNT(*) FROM schedules) AS schedules,
    (SELECT COUNT(*) FROM jobs WHERE state IN ('pending','claimed','request_started')) AS unfinished
    FROM operational_control o JOIN recovery_control r ON r.id=o.id
    JOIN spending_phases p ON p.id='production' JOIN spending_phases d ON d.id='development' WHERE o.id=1`);
  check(controls.length === 1 && controls[0].scans_paused === 1 && controls[0].recovery_active === 0 &&
    controls[0].production_enabled === 0 && controls[0].development_enabled === 1 &&
    nonnegative(controls[0].development_cap) && controls[0].development_cap <= 1_000_000 &&
    controls[0].schedules === 0 && controls[0].unfinished === expectedPending, 'fixture_database_not_idle');
  const releaseId = `release-${request.release.runId}-${request.release.runAttempt}-staging`;
  const records = await operator.query("SELECT details_json FROM audit_events WHERE id=? AND event_type='release_record' AND subject_id='release'", [releaseId]);
  check(records.length === 1, 'fixture_release_record_missing');
  const record = JSON.parse(records[0].details_json);
  check(record.schemaVersion === 1 && record.environment === 'staging' && record.state === 'passed' && record.scansPaused === true &&
    record.commit === request.release.commit && record.runId === request.release.runId && record.runAttempt === request.release.runAttempt &&
    record.artifactDigest === request.release.artifactDigest && record.deployedVersion === snapshot.version, 'fixture_release_not_passed');
  return { version: snapshot.version, bindings: settings.bindings, releaseRecord: records[0].details_json };
}

async function verifyPrepared(operator, batch, request) {
  const { expected } = batch;
  const scans = await operator.query(`SELECT s.*,b.enabled AS business_enabled,c.revision,c.source_commit,c.config_json,
    (SELECT COUNT(*) FROM grid_points p WHERE p.config_id=s.config_id) AS points,
    (SELECT COUNT(*) FROM keywords k WHERE k.config_id=s.config_id) AS keywords,
    (SELECT COUNT(*) FROM jobs j WHERE j.scan_id=s.id) AS jobs,
    (SELECT COUNT(*) FROM jobs j WHERE j.scan_id=s.id AND
      (j.state<>'pending' OR j.paid_attempts<>0 OR j.claim_token IS NOT NULL OR j.lease_until IS NOT NULL OR
       j.last_enqueued_at IS NOT NULL OR j.started_at IS NOT NULL OR j.finished_at IS NOT NULL OR
       j.provider_task_id IS NOT NULL OR j.provider_cost_microusd IS NOT NULL OR j.error_code IS NOT NULL)) AS touched_jobs
    FROM scans s JOIN businesses b ON b.id=s.business_id JOIN configs c ON c.id=s.config_id
    WHERE s.id IN (SELECT value FROM json_each(?))`, [JSON.stringify(batch.scanIds)]);
  check(scans.length === expected.scanCount, 'fixture_scan_count_mismatch');
  for (const wanted of expected.scans) {
    const scan = scans.find(row => row.id === wanted.scanId);
    check(scan && scan.config_id === wanted.configId && scan.business_id === wanted.businessId &&
      scan.state === 'planned' && scan.spend_phase === 'development' && scan.budget_month === expected.budgetMonth &&
      scan.expected_jobs === wanted.jobs && scan.jobs === wanted.jobs && scan.reserved_microusd === wanted.reservedMicrousd &&
      scan.unit_reservation_microusd === 2500 && scan.scheduled_at === wanted.scheduledAt && scan.deadline_at === wanted.deadlineAt &&
      scan.points === wanted.points && scan.keywords === wanted.keywords && scan.touched_jobs === 0 &&
      scan.business_enabled === 0 && scan.revision === 1 && scan.source_commit === request.release.commit &&
      JSON.parse(scan.config_json).enabled === false, 'fixture_prepared_state_mismatch');
  }
  const audit = await operator.query("SELECT details_json FROM audit_events WHERE id=? AND subject_id=? AND event_type='staging_fixture_prepared'", [batch.approvalId, batch.approvalId]);
  check(audit.length === 1, 'fixture_audit_missing');
  const details = JSON.parse(audit[0].details_json);
  check(details.runId === request.runId && details.stage === request.stage && details.sourceCommit === request.release.commit &&
    details.scheduledAt === request.scheduledAt && same(details.scanIds, batch.scanIds) && same(details.configIds, batch.configIds) &&
    same(details.businessIds, batch.businessIds) && details.jobs === expected.jobs &&
    details.reservedMicrousd === expected.reservedMicrousd && details.providerMode === 'fixture', 'fixture_audit_mismatch');
}

/** The API injection is for offline tests; the command always installs CloudflareAPI. */
export async function prepareFixtures({ requestFile, artifactDir, outputDir, manifestDir = join(root, 'infra/environments'),
  lockfile = join(root, 'package-lock.json'), env = process.env, api, now = () => Math.floor(Date.now() / 1000) }) {
  const request = validateRequest((await readPrivateJSON(requestFile, 8192)).value);
  const credentials = deploymentCredentials(env), clientId = env.ACCESS_SERVICE_TOKEN_ID?.trim();
  check(clientId, 'missing_fixture_access_identity');
  const release = await verifyArtifact({ artifactDir, lockfile, context: request.release });
  check(release.artifactDigest === request.release.artifactDigest, 'fixture_artifact_mismatch');
  const { state, peer } = await loadManifests(manifestDir, 'staging');
  const preparedAt = now();
  const batch = await buildFixtureBatch({ runId: request.runId, stage: request.stage, scheduledAt: request.scheduledAt,
    sourceCommit: request.release.commit, now: preparedAt });
  api ??= new CloudflareAPI(credentials.token);
  const operator = new RemoteOperations({ api, accountId: credentials.accountId, manifest: state, now });
  const target = { api, accountId: credentials.accountId, ownerEmail: credentials.ownerEmail, clientId, state, peer, operator, request, now };
  const before = await inspectTarget(target);
  const output = resolve(outputDir);
  await privatePath(join(output, 'intent.json'), { createParent: true });
  const directory = await lstat(output);
  check(directory.isDirectory() && !directory.isSymbolicLink() && (directory.mode & 0o077) === 0, 'private_output_directory_required');
  // Exclusive intent/result files make repeat and ambiguous commands fail closed.
  for (const name of ['intent.json', 'result.json']) {
    try { await lstat(join(output, name)); gateError('fixture_output_exists'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const intent = { schemaVersion: 1, operation: 'prepare_staging_fixtures', state: 'intent', createdAt: preparedAt, request,
    target: { environment: 'staging', workerName: state.workerName, databaseId: state.database.id, queueId: state.queue.id },
    artifactDigest: release.artifactDigest, bytesDigest: release.bytesDigest, expected: batch.expected,
    scanIds: batch.scanIds, configIds: batch.configIds, businessIds: batch.businessIds, approvalId: batch.approvalId };
  await writePrivateJSON(join(output, 'intent.json'), intent);
  check(same(before, await inspectTarget(target)), 'fixture_target_changed');
  // One call only. A timeout or ambiguous response must be reviewed using the retained intent; never replay.
  await operator.batch(batch.statements);
  await verifyPrepared(operator, batch, request);
  check(same(before, await inspectTarget(target, batch.expected.jobs)), 'fixture_target_changed');
  const result = { ...intent, state: 'prepared', completedAt: now(), scansPaused: true, workerHardOff: true };
  await writePrivateJSON(join(output, 'result.json'), result);
  return { ok: true, operation: 'prepare_staging_fixtures', scans: batch.expected.scanCount, jobs: batch.expected.jobs,
    scansPaused: true, workerHardOff: true };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = argumentsFor(argv);
  const result = await prepareFixtures({ requestFile: args['--request'], artifactDir: args['--artifact-dir'],
    outputDir: args['--output-dir'], manifestDir: args['--manifest-dir'], env });
  console.log(JSON.stringify(result));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    console.error(JSON.stringify({ ok: false, operation: 'prepare_staging_fixtures', code: 'preparation_failed_review_private_intent_no_retry' }));
    process.exitCode = 1;
  });
}
