#!/usr/bin/env node
// Re-deploy the same sealed staging bytes between cohorts; never rebuild or restore D1.
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { RemoteOperations } from '../ops/control.mjs';
import { verifyInheritanceSource } from '../ops/worker-version.mjs';
import { CF_VERSION, loadManifests, verifyArtifact } from '../release/artifact.mjs';
import { deployRelease, deploymentCredentials, inspectDeployment, inspectUploadOrigin, requireStagingReleaseHold, verifyStagingReleaseEpoch } from '../release/deploy.mjs';
import { runCf } from '../release/cli.mjs';
import { validateRequest } from './prepare-fixtures.mjs';
import { resolveFixtureRelease } from './release-record.mjs';
import { validateActivation } from './stop.mjs';
import { validateHeadroom } from './start.mjs';
import { gateError, privatePath, readPrivateJSON } from './private-files.mjs';
import { phaseJSONWriter } from './phase-evidence-writer.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const check = (value, code) => { if (!value) gateError(code); };
const integer = value => Number.isSafeInteger(value) && value > 0;
import { expectedSchema, schemaSQL } from './schema-readonly.mjs';
export { expectedSchema } from './schema-readonly.mjs';
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => [key, canonical(item)]));
  return value;
}
const encoded = value => JSON.stringify(canonical(value));
const same = (a, b) => encoded(a) === encoded(b);
const digest = value => createHash('sha256').update(encoded(value)).digest('hex');

/** Verify schema and retain a bounded digest of all durable app data except the expected pause/journal writes. */
export async function databaseSnapshot(operator, schema, release, restorationRecordId) {
  const actual = await operator.query(schemaSQL);
  check(same(actual, schema), 'restoration_schema_mismatch');
  const migrations = await operator.query('SELECT name FROM d1_migrations ORDER BY name');
  check(same(migrations.map(row => row.name), release.migrations.map(row => row.path).sort()), 'restoration_migration_inventory_mismatch');
  const controls = await operator.query(`SELECT o.scans_paused,r.active,p.enabled AS production_enabled,d.enabled AS development_enabled,
    d.cumulative_cap_microusd AS development_cap,
    (SELECT COUNT(*) FROM businesses WHERE enabled<>0) AS enabled_businesses,
    (SELECT COUNT(*) FROM schedules) AS schedules,
    (SELECT COUNT(*) FROM jobs WHERE state IN ('pending','claimed','request_started')) AS unfinished,
    (SELECT COUNT(*) FROM scans WHERE state IN ('planned','running')) AS unfinished_scans
    FROM operational_control o JOIN recovery_control r ON r.id=o.id
    JOIN spending_phases p ON p.id='production' JOIN spending_phases d ON d.id='development' WHERE o.id=1`);
  const control = controls[0];
  check(controls.length === 1 && control.scans_paused === 1 && control.active === 0 && control.production_enabled === 0 &&
    control.development_enabled === 1 && Number.isSafeInteger(control.development_cap) && control.development_cap >= 0 &&
    control.development_cap <= 1000000 && control.enabled_businesses === 0 && control.schedules === 0 &&
    control.unfinished === 0 && control.unfinished_scans === 0, 'restoration_database_not_quiescent');
  const tables = schema.filter(row => row.type === 'table').map(row => row.name);
  const records = {};
  for (const table of tables) {
    check(/^[a-z_]+$/.test(table), 'restoration_unexpected_table');
    if (table === 'operational_control') continue;
    const rows = await operator.query(`SELECT * FROM "${table}"${table === 'audit_events' ? ' WHERE id<>?' : ''} LIMIT 10001`,
      table === 'audit_events' ? [restorationRecordId] : []);
    check(rows.length <= 10000, 'restoration_snapshot_too_large');
    const ordered = rows.map(encoded).sort();
    check(Buffer.byteLength(JSON.stringify(ordered)) <= 8 * 1024 ** 2, 'restoration_snapshot_too_large');
    records[table] = { rows: rows.length, digest: digest(ordered) };
  }
  return { schemaDigest: digest(actual), records };
}

async function inspectPaused({ api, accountId, state, peer, ownerEmail, clientId, operator, commit, now }) {
  const deployed = await inspectDeployment(api, accountId, state, peer,
    { requireNoExternalStagingLogSinks: true, after: true, commit, ownerEmail, clientId, nowMs: now() * 1000 });
  const { bindings } = await operator.bindings();
  check(!bindings.some(binding => binding.name.toUpperCase().startsWith('DATAFORSEO')), 'restoration_provider_binding_forbidden');
  const source = await verifyInheritanceSource(api, operator.worker, bindings);
  check(source.version === deployed.version && deployed.hardOff, 'restoration_version_mismatch');
  return { version: source.version, bindings };
}

async function verifyStop(operator, stop, activation, cohort, at) {
  check(stop?.schemaVersion === 1 && stop.operation === 'stop_staging_fixtures' && stop.state === 'stopped' &&
    stop.activationState === 'activated' && stop.scansPaused === true && stop.workerHardOff === true && stop.schedules === 0 &&
    stop.quiescenceVerified === false && stop.ownerReviewRequired === true &&
    integer(stop.createdAt) && integer(stop.stoppedAt) && integer(stop.completedAt) &&
    stop.createdAt <= stop.stoppedAt && stop.stoppedAt <= stop.completedAt && stop.completedAt <= at &&
    same(stop.target, activation.target) && stop.runId === activation.runId && stop.stage === activation.stage &&
    stop.preparedApprovalId === cohort.approvalId && stop.auditId === `${cohort.approvalId}-stopped` &&
    same(stop.scanIds, cohort.scanIds) && same(stop.businessIds, cohort.businessIds) &&
    stop.sourceVersion === activation.sourceVersion && stop.artifactDigest === activation.artifactDigest &&
    stop.bytesDigest === activation.bytesDigest && stop.until === activation.until, 'restoration_stop_receipt_mismatch');
  const { completedAt: _completedAt, ...stored } = stop;
  const rows = await operator.query("SELECT details_json FROM audit_events WHERE id=? AND event_type='staging_fixture_stopped' AND subject_id=?",
    [stop.auditId, cohort.approvalId]);
  check(rows.length === 1 && same(JSON.parse(rows[0].details_json), stored), 'restoration_stop_journal_mismatch');
}

/** All injected adapters are test-only; the CLI uses the protected account and pinned cf. */
export async function restoreArtifact({ activationFile, stopFile, artifactDir, headroomFile, restorationId, outputDir,
  quiescenceVerified, headroomReviewed, manifestDir = join(root, 'infra/environments'), lockfile = join(root, 'package-lock.json'),
  deploymentDir = join(root, '.cloudflare/output/v1'), env = process.env, api, cli, smoke, phaseEvidenceWriter,
  now = () => Math.floor(Date.now() / 1000) }) {
  requireStagingReleaseHold(env.TALLYMAN_STAGING_GATE_HOLD, { restoration: true });
  check(quiescenceVerified === true && headroomReviewed === true, 'restoration_reviews_required');
  check(typeof now === 'function' && integer(now()), 'restoration_invalid_clock');
  check(typeof restorationId === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(restorationId), 'invalid_restoration_id');
  check(!Object.keys(env).some(key => key.toUpperCase().startsWith('DATAFORSEO') && env[key] !== undefined), 'restoration_provider_credentials_forbidden');
  const activation = (await readPrivateJSON(activationFile, 131072)).value, stop = (await readPrivateJSON(stopFile, 65536)).value;
  const { state, peer } = await loadManifests(manifestDir, 'staging');
  const cohort = validateActivation(activation, state, now());
  check(activation.state === 'activated', 'restoration_successful_activation_required');
  const request = validateRequest(activation.request);
  const writeEvidence=phaseJSONWriter({writer:phaseEvidenceWriter,phase:request.stage+'-restore',outputDir});
  check(request.runId === activation.runId && request.stage === activation.stage &&
    request.release.versionId === activation.sourceVersion && request.release.artifactDigest === activation.artifactDigest,
  'restoration_activation_identity_mismatch');
  const release = await verifyArtifact({ artifactDir, context: request.release, lockfile });
  check(release.artifactDigest === activation.artifactDigest && release.bytesDigest === activation.bytesDigest, 'restoration_artifact_mismatch');
  const credentials = deploymentCredentials(env), clientId = env.ACCESS_SERVICE_TOKEN_ID?.trim(), clientSecret = env.ACCESS_SERVICE_TOKEN_SECRET?.trim();
  check(clientId && clientSecret, 'restoration_access_credentials_missing');
  const headroom = validateHeadroom((await readPrivateJSON(headroomFile, 32768)).value, now() * 1000, 0);
  api ??= new CloudflareAPI(credentials.token);
  const operator = new RemoteOperations({ api, accountId: credentials.accountId, manifest: state, now });
  const source = await resolveFixtureRelease({ operator, release: request.release, bytesDigest: release.bytesDigest });
  const recordId = `${source.originalId}-restore-${restorationId}`;
  check((await operator.query('SELECT id FROM audit_events WHERE id=?', [recordId])).length === 0, 'restoration_already_recorded');
  await verifyStop(operator, stop, activation, cohort, now());
  const target = { api, accountId: credentials.accountId, state, peer, ownerEmail: credentials.ownerEmail, clientId,
    operator, commit: release.commit, now };
  const before = await inspectPaused(target), schema = await expectedSchema(artifactDir, release);
  const origin = await inspectUploadOrigin(api, credentials.accountId, state, { requireOwnedMarker: true });
  const epochTables = await operator.query("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('operational_control','audit_events','jobs','recovery_control')");
  await verifyStagingReleaseEpoch({ hold: env.TALLYMAN_STAGING_GATE_HOLD, state, accountId: credentials.accountId,
    origin, tables: epochTables, snapshot: before, query: (sql, params) => operator.query(sql, params), restoration: true });
  const databaseBefore = await databaseSnapshot(operator, schema, release, recordId);
  const output = resolve(outputDir);
  await privatePath(join(output, 'intent.json'), { createParent: true });
  const directory = await lstat(output);
  check(directory.isDirectory() && !directory.isSymbolicLink() && (directory.mode & 0o077) === 0, 'restoration_private_directory_required');
  for (const path of [join(output, 'intent.json'), join(output, 'result.json'), join(output, 'deployment.json'), resolve(deploymentDir)]) {
    try { await lstat(path); gateError('restoration_output_exists'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const intent = { schemaVersion: 1, operation: 'restore_staging_artifact', state: 'intent', createdAt: now(),
    restorationId, recordId, target: activation.target, sourceReleaseId: source.originalId,
    artifactDigest: release.artifactDigest, bytesDigest: release.bytesDigest, release: request.release,
    stoppedCohort: cohort.approvalId, previousVersion: before.version, databaseBefore,
    headroom, quiescenceVerified: true, headroomReviewed: true };
  await writeEvidence(join(output, 'intent.json'), intent);
  try {
    check(same(before, await inspectPaused(target)) && same(databaseBefore, await databaseSnapshot(operator, schema, release, recordId)),
      'restoration_target_changed');
    check(same(source, await resolveFixtureRelease({ operator, release: request.release, bytesDigest: release.bytesDigest })), 'restoration_release_changed');
    await verifyStop(operator, stop, activation, cohort, now());
    validateHeadroom(headroom, now() * 1000, 0);
    // CLI runs from a fresh checkout whose default prebuilt output directory must be absent.
    await mkdir(dirname(resolve(deploymentDir)), { recursive: true, mode: 0o700 });
    let after;
    const receipt = await deployRelease({ state, peer, release, artifactDir, outputDir: deploymentDir,
      context: { commit: release.commit, runId: release.runId, runAttempt: release.runAttempt },
      lockfile, accountId: credentials.accountId, api, clientId, clientSecret, ownerEmail: credentials.ownerEmail, now,
      stagingGateHold: env.TALLYMAN_STAGING_GATE_HOLD,
      privateFile: join(output, 'deployment.json'),
      ...(phaseEvidenceWriter===undefined?{}:{durableRestorationRecord:record=>writeEvidence(join(output,'deployment-'+record.state+'.json'),record)}),
      restoration: { id: restorationId, originalReleaseId: source.originalId,
        originalReleaseRecord: source.originalRaw }, cli: cli ?? (args => runCf(args, { cwd: root, env })), ...(smoke ? { smoke } : {}),
      verifyRestoration: async ({ deployedVersion }) => {
        after = await inspectPaused(target);
        check(after.version === deployedVersion, 'restoration_deployed_version_changed');
        check(same(databaseBefore, await databaseSnapshot(operator, schema, release, recordId)), 'restoration_durable_data_changed');
      } });
    check(after, 'restoration_verification_missing');
    const restoredRelease = { ...request.release, versionId: after.version };
    const restored = await resolveFixtureRelease({ operator, release: restoredRelease, bytesDigest: release.bytesDigest });
    check(restored.recordId === recordId && receipt.result === 'passed', 'restoration_pass_not_confirmed');
    await writeEvidence(join(output, 'result.json'), { ...intent, state: 'restored', completedAt: now(),
      deployedVersion: after.version, release: restoredRelease, scansPaused: true, workerHardOff: true, measurementGate: 'not_evaluated' });
    return { ok: true, operation: 'restore_staging_artifact', scansPaused: true, workerHardOff: true, measurementGate: 'not_evaluated' };
  } catch (error) {
    try { await operator.pause('staging_artifact_restoration_failed'); }
    catch { gateError('restoration_failed_pause_incomplete_review_private_intent'); }
    throw error;
  }
}

export function argumentsFor(argv) {
  check(argv[0] === 'restore', 'invalid_restoration_command');
  const options = {}, flags = ['--apply', '--quiescence-verified', '--headroom-reviewed'];
  for (let index = 1; index < argv.length; index++) {
    const key = argv[index];
    check([...flags, '--environment', '--activation', '--stop', '--artifact-dir', '--headroom', '--restoration-id', '--output-dir', '--manifest-dir'].includes(key) &&
      !Object.hasOwn(options, key), 'invalid_restoration_arguments');
    options[key] = flags.includes(key) ? true : argv[++index];
    check(options[key] === true || (typeof options[key] === 'string' && options[key].length > 0 && !options[key].startsWith('--')), 'invalid_restoration_arguments');
  }
  check(flags.every(key => options[key] === true) && options['--environment'] === 'staging' &&
    ['--activation', '--stop', '--artifact-dir', '--headroom', '--restoration-id', '--output-dir'].every(key => options[key]), 'explicit_staging_restoration_required');
  return options;
}
export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = argumentsFor(argv);
  check(JSON.parse(await readFile(join(root, 'node_modules/cf/package.json'), 'utf8')).version === CF_VERSION, 'unexpected_cf_version');
  console.log(JSON.stringify(await restoreArtifact({ activationFile: args['--activation'], stopFile: args['--stop'],
    artifactDir: args['--artifact-dir'], headroomFile: args['--headroom'], restorationId: args['--restoration-id'],
    outputDir: args['--output-dir'], manifestDir: args['--manifest-dir'], quiescenceVerified: true, headroomReviewed: true, env })));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(JSON.stringify({ ok: false, operation: 'restore_staging_artifact', code:
    error.code === 'restoration_failed_pause_incomplete_review_private_intent' ? error.code : 'restoration_failed_review_private_intent_no_retry' })); process.exitCode = 1; });
}
