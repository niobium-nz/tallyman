#!/usr/bin/env node
// Staging fixture stop only. It never resets jobs, accounting or recovery barriers.
import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { RemoteOperations } from '../ops/control.mjs';
import { loadManifests } from '../release/artifact.mjs';
import { deploymentCredentials } from '../release/deploy.mjs';
import { inspectStopOwnership } from './stop-ownership.mjs';
import { gateError, privatePath, readPrivateJSON } from './private-files.mjs';
import { phaseJSONWriter } from './phase-evidence-writer.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const DISPATCH_CRON = '*/15 * * * *';
const check = (value, code) => { if (!value) gateError(code); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const integer = value => Number.isSafeInteger(value) && value > 0;

export function validateActivation(value, state, at) {
  check(value && typeof value === 'object' && !Array.isArray(value) && value.schemaVersion === 1 &&
    value.operation === 'activate_staging_fixtures' && ['intent', 'activated'].includes(value.state) &&
    integer(value.createdAt) && value.createdAt <= at && integer(value.until) && value.until > value.createdAt &&
    value.until <= value.createdAt + 26 * 3600 && value.quiescenceVerified === true && value.headroomReviewed === true &&
    value.headroom && typeof value.headroom === 'object' && !Array.isArray(value.headroom), 'invalid_fixture_activation');
  check(state.environment === 'staging' && value.target?.environment === 'staging' &&
    value.target.workerName === state.workerName && value.target.databaseId === state.database.id && value.target.queueId === state.queue.id,
  'fixture_stop_target_mismatch');
  check(typeof value.runId === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(value.runId) && ['pilot', 'oversized'].includes(value.stage) &&
    typeof value.sourceVersion === 'string' && /^[A-Za-z0-9-]{8,128}$/.test(value.sourceVersion) &&
    typeof value.artifactDigest === 'string' && /^[a-f0-9]{64}$/.test(value.artifactDigest) &&
    typeof value.bytesDigest === 'string' && /^[a-f0-9]{64}$/.test(value.bytesDigest), 'invalid_fixture_stop_identity');
  const variants = value.stage === 'pilot' ? ['p'] : ['g', 't'];
  const expected = { approvalId: `staging-fixture-${value.runId}-${value.stage}`,
    scanIds: variants.map(suffix => `sf-${value.runId}-${suffix}-scan`),
    configIds: variants.map(suffix => `sf-${value.runId}-${suffix}-config`),
    businessIds: variants.map(suffix => `sf-${Buffer.from(value.runId).toString('hex')}-${suffix}`) };
  check(value.preparedApprovalId === expected.approvalId && same(value.scanIds, expected.scanIds) &&
    same(value.businessIds, expected.businessIds), 'fixture_stop_cohort_mismatch');
  return expected;
}

export function argumentsFor(argv) {
  check(argv[0] === 'stop', 'invalid_fixture_stop_command');
  const options = {};
  for (let index = 1; index < argv.length; index++) {
    const key = argv[index];
    check(['--apply', '--environment', '--activation', '--output-dir', '--manifest-dir'].includes(key) && !Object.hasOwn(options, key), 'invalid_fixture_stop_arguments');
    options[key] = key === '--apply' ? true : argv[++index];
    check(options[key] === true || (typeof options[key] === 'string' && options[key].length > 0 && !options[key].startsWith('--')), 'invalid_fixture_stop_arguments');
  }
  check(options['--apply'] === true && options['--environment'] === 'staging' && options['--activation'] && options['--output-dir'], 'explicit_staging_stop_required');
  return options;
}

async function schedules(api, worker) {
  const response = await api.get(`${worker}/schedules`), values = response.schedules ?? response;
  check(Array.isArray(values), 'fixture_stop_cron_unknown');
  check(values.length === 0 || (values.length === 1 && values[0]?.cron === DISPATCH_CRON), 'fixture_stop_unrelated_cron');
  return values;
}

async function inspectSource(operator, activation, cohort) {
  const approvals = await operator.query("SELECT details_json FROM audit_events WHERE id=? AND subject_id=? AND event_type='staging_fixture_prepared'",
    [cohort.approvalId, cohort.approvalId]);
  check(approvals.length === 1, 'fixture_stop_preparation_missing');
  const prepared = JSON.parse(approvals[0].details_json);
  check(prepared.schemaVersion === 1 && prepared.runId === activation.runId && prepared.stage === activation.stage &&
    prepared.providerMode === 'fixture' && same(prepared.scanIds, cohort.scanIds) && same(prepared.configIds, cohort.configIds) &&
    same(prepared.businessIds, cohort.businessIds) && typeof prepared.sourceCommit === 'string' && /^[a-f0-9]{40}$/.test(prepared.sourceCommit),
  'fixture_stop_preparation_mismatch');
  const releases = await operator.query(`SELECT id,details_json FROM audit_events WHERE event_type='release_record' AND subject_id='release'
    AND json_extract(details_json,'$.environment')='staging' AND json_extract(details_json,'$.deployedVersion')=?
    AND json_extract(details_json,'$.artifactDigest')=? AND json_extract(details_json,'$.commit')=? LIMIT 2`,
  [activation.sourceVersion, activation.artifactDigest, prepared.sourceCommit]);
  check(releases.length === 1, 'fixture_stop_release_missing');
  const release = JSON.parse(releases[0].details_json);
  check(release.schemaVersion === 1 && release.state === 'passed' && release.scansPaused === true, 'fixture_stop_release_not_passed');
  const rows = await operator.query(`SELECT s.id,s.business_id,s.config_id,c.source_commit FROM scans s
    JOIN configs c ON c.id=s.config_id JOIN businesses b ON b.id=s.business_id
    WHERE s.id IN(SELECT value FROM json_each(?))`, [JSON.stringify(cohort.scanIds)]);
  check(rows.length === cohort.scanIds.length && rows.every(row => {
    const index = cohort.scanIds.indexOf(row.id);
    return row.business_id === cohort.businessIds[index] && row.config_id === cohort.configIds[index] && row.source_commit === prepared.sourceCommit;
  }), 'fixture_stop_cohort_missing');
  return { commit: prepared.sourceCommit, preparedRecord: approvals[0].details_json, releaseId: releases[0].id, releaseRecord: releases[0].details_json };
}

/** API injection is only for offline tests. The command installs the real adapter. */
export async function stopFixtureRun({ activationFile, outputDir, phaseEvidenceWriter, manifestDir = join(root, 'infra/environments'),
  env = process.env, api, now = () => Math.floor(Date.now() / 1000) }) {
  const at = now(); check(integer(at), 'fixture_stop_invalid_clock');
  const activation = (await readPrivateJSON(activationFile, 65536)).value;
  const { state, peer } = await loadManifests(manifestDir, 'staging');
  const cohort = validateActivation(activation, state, at), credentials = deploymentCredentials(env);
  const writeEvidence = phaseJSONWriter({writer:phaseEvidenceWriter,phase:activation.stage+'-stop',outputDir});
  api ??= new CloudflareAPI(credentials.token);
  const operator = new RemoteOperations({ api, accountId: credentials.accountId, manifest: state, now });
  const source = await inspectSource(operator, activation, cohort);
  const auditId = `${cohort.approvalId}-stopped`;
  check((await operator.query('SELECT id FROM audit_events WHERE id=?', [auditId])).length === 0, 'fixture_stop_already_recorded');
  const ownershipArgs = { api, operator, state, peer, activation, cohort, source, at };
  const ownership = await inspectStopOwnership(ownershipArgs);
  const output = resolve(outputDir);
  await privatePath(join(output, 'intent.json'), { createParent: true });
  const directory = await lstat(output);
  check(directory.isDirectory() && !directory.isSymbolicLink() && (directory.mode & 0o077) === 0, 'fixture_stop_private_directory_required');
  for (const name of ['intent.json', 'result.json']) {
    try { await lstat(join(output, name)); gateError('fixture_stop_output_exists'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const intent = { schemaVersion: 1, operation: 'stop_staging_fixtures', state: 'intent', createdAt: at,
    target: activation.target, runId: activation.runId, stage: activation.stage, preparedApprovalId: cohort.approvalId,
    sourceVersion: activation.sourceVersion, artifactDigest: activation.artifactDigest, bytesDigest: activation.bytesDigest,
    until: activation.until, scanIds: cohort.scanIds, businessIds: cohort.businessIds, activationState: activation.state,
    auditId, quiescenceVerified: false, ownerReviewRequired: true };
  await writeEvidence(join(output, 'intent.json'), intent);
  // Read-only identity checks are repeated immediately before the first mutation.
  check(same(source, await inspectSource(operator, activation, cohort)), 'fixture_stop_source_changed');
  check(same(ownership, await inspectStopOwnership({ ...ownershipArgs, at: now() })), 'fixture_stop_ownership_changed');
  // pause() attempts the D1 barrier even if the hard-off response is ambiguous; it never retries either mutation.
  await operator.pause('staging_fixture_stop');
  check(same(source, await inspectSource(operator, activation, cohort)), 'fixture_stop_source_changed');
  const paused = await inspectStopOwnership({ ...ownershipArgs, at: now(), baseline: ownership });
  if (paused.cron.length === 1) {
    await api.write('PUT', `${operator.worker}/schedules`, []);
  }
  check((await schedules(api, operator.worker)).length === 0, 'fixture_stop_cron_not_empty');
  check(await operator.recoveryLock() === 'clear', 'fixture_stop_recovery_active');
  const details = JSON.stringify({ ...intent, state: 'stopped', stoppedAt: now(), scansPaused: true, workerHardOff: true, schedules: 0 });
  const businessIds = JSON.stringify(cohort.businessIds), scanIds = JSON.stringify(cohort.scanIds);
  await operator.batch([
    { sql: `SELECT CASE WHEN
        (SELECT details_json FROM audit_events WHERE id=? AND event_type='staging_fixture_profile' AND subject_id=?) IS ?
        AND (SELECT details_json FROM audit_events WHERE id=? AND event_type='staging_fixture_activated' AND subject_id=?) IS ?
        AND (SELECT COUNT(*) FROM audit_events WHERE event_type='staging_fixture_profile' AND subject_id=?)=?
        AND (SELECT COUNT(*) FROM audit_events WHERE event_type='staging_fixture_activated' AND subject_id=?)=?
        AND NOT EXISTS(SELECT 1 FROM businesses WHERE enabled<>0 AND id NOT IN(SELECT value FROM json_each(?)))
        AND NOT EXISTS(SELECT 1 FROM jobs WHERE state IN('pending','claimed','request_started') AND scan_id NOT IN(SELECT value FROM json_each(?)))
        AND NOT EXISTS(SELECT 1 FROM scans WHERE state IN('planned','running') AND id NOT IN(SELECT value FROM json_each(?)))
        THEN 1 ELSE json_extract('fixture_stop_ownership_changed','$') END AS owned`,
      params: [ownership.profileId, cohort.approvalId, ownership.profileRaw, ownership.activationId, cohort.approvalId, ownership.activationRaw,
        cohort.approvalId, ownership.profileRaw === null ? 0 : 1, cohort.approvalId, ownership.activationRaw === null ? 0 : 1,
        businessIds, scanIds, scanIds] },
    { sql: `INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
      VALUES(?,'staging_fixture_stopped',?,?,CASE WHEN
        EXISTS(SELECT 1 FROM operational_control WHERE id=1 AND scans_paused=1)
        AND EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0)
        AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='staging_fixture_prepared' AND details_json=?)
        AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='release_record' AND details_json=?)
        AND (SELECT COUNT(*) FROM businesses WHERE id IN(SELECT value FROM json_each(?)))=?
        AND (SELECT COUNT(*) FROM scans WHERE id IN(SELECT value FROM json_each(?)) AND business_id IN(SELECT value FROM json_each(?)))=?
        THEN ? ELSE 'fixture_stop_guard_failed' END)`,
      params: [auditId, cohort.approvalId, at, cohort.approvalId, source.preparedRecord, source.releaseId, source.releaseRecord,
        businessIds, cohort.businessIds.length, scanIds, businessIds, cohort.scanIds.length, details] },
    { sql: 'UPDATE businesses SET enabled=0 WHERE id IN(SELECT value FROM json_each(?))', params: [businessIds] },
  ]);
  const rows = await operator.query(`SELECT o.scans_paused,r.active AS recovery_active,
    (SELECT COUNT(*) FROM businesses WHERE id IN(SELECT value FROM json_each(?)) AND enabled=0) AS disabled,
    (SELECT details_json FROM audit_events WHERE id=? AND event_type='staging_fixture_stopped') AS details
    FROM operational_control o JOIN recovery_control r ON r.id=o.id WHERE o.id=1`, [businessIds, auditId]);
  check(rows.length === 1 && rows[0].scans_paused === 1 && rows[0].recovery_active === 0 &&
    rows[0].disabled === cohort.businessIds.length && rows[0].details === details, 'fixture_stop_readback_failed');
  await inspectStopOwnership({ ...ownershipArgs, at: now(), baseline: ownership });
  check((await schedules(api, operator.worker)).length === 0, 'fixture_stop_cron_not_empty');
  await writeEvidence(join(output, 'result.json'), { ...JSON.parse(details), completedAt: now() });
  return { ok: true, operation: 'stop_staging_fixtures', businessesDisabled: cohort.businessIds.length,
    scansPaused: true, workerHardOff: true, quiescenceVerified: false, ownerReviewRequired: true };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = argumentsFor(argv);
  console.log(JSON.stringify(await stopFixtureRun({ activationFile: args['--activation'], outputDir: args['--output-dir'],
    manifestDir: args['--manifest-dir'], env })));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    console.error(JSON.stringify({ ok: false, operation: 'stop_staging_fixtures', code: 'fixture_stop_failed_review_private_intent_no_retry' }));
    process.exitCode = 1;
  });
}
