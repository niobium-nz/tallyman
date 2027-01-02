// One paused staging import. No Cron, provider request, profile change or retry.
import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { loadManifests, verifyArtifact } from '../release/artifact.mjs';
import { deploymentCredentials, inspectDeployment } from '../release/deploy.mjs';
import { RemoteOperations } from '../ops/control.mjs';
import { verifyInheritanceSource } from '../ops/worker-version.mjs';
import { CPU_RECORD_ID } from '../../src/worker/usage.ts';
import { buildRetentionFixture, retentionFixtureTiming } from './retention-fixture.mjs';
import { validateRetentionRequest, inspectRetentionJobs, retentionSourceCpuGuard } from './retention-state.mjs';
import { resolveFixtureRelease } from './release-record.mjs';
import { inspectFixtureQueue } from './queue-control.mjs';
import { validateHeadroom } from './start.mjs';
import { gateError, privatePath, readPrivateJSON } from './private-files.mjs';
import { phaseJSONWriter } from './phase-evidence-writer.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const check = (value, code) => { if (!value) gateError(code); };
const integer = value => Number.isSafeInteger(value) && value >= 0;
const budgetSQL = `WITH holds AS (
    SELECT 'month' AS kind,budget_month AS group_key,reserved_microusd AS amount FROM scans
    UNION ALL SELECT 'phase',spend_phase,reserved_microusd FROM scans
    UNION ALL SELECT kind,group_key,amount_microusd FROM recovery_reservations
  ), totals AS (SELECT kind,group_key,SUM(amount) AS amount FROM holds GROUP BY kind,group_key)
  SELECT json_object('month',?,'policy',json((SELECT json_object('cap',cap_microusd,'revision',policy_revision) FROM monthly_budgets WHERE month=?)),
    'monthHeld',COALESCE((SELECT amount FROM totals WHERE kind='month' AND group_key=?),0),
    'developmentCap',(SELECT cumulative_cap_microusd FROM spending_phases WHERE id='development'),
    'developmentHeld',COALESCE((SELECT amount FROM totals WHERE kind='phase' AND group_key='development'),0),
    'invalidMonths',(SELECT COUNT(*) FROM totals t LEFT JOIN monthly_budgets b ON b.month=t.group_key
      WHERE t.kind='month' AND (b.month IS NULL OR b.cap_microusd>5000000 OR t.amount>b.cap_microusd)),
    'invalidPhases',(SELECT COUNT(*) FROM totals t LEFT JOIN spending_phases p ON p.id=t.group_key
      WHERE t.kind='phase' AND (p.id IS NULL OR (p.cumulative_cap_microusd IS NOT NULL AND t.amount>p.cumulative_cap_microusd)))) AS snapshot`;

async function inspectBudget(operator, month, additional) {
  const params = [month, month, month], rows = await operator.query(budgetSQL, params);
  check(rows.length === 1 && typeof rows[0].snapshot === 'string', 'retention_budget_unknown');
  const value = JSON.parse(rows[0].snapshot), cap = value.policy?.cap ?? 5000000;
  check(value.month === month && integer(value.monthHeld) && integer(value.developmentHeld) &&
    integer(value.developmentCap) && value.developmentCap <= 1000000 && integer(cap) && cap <= 5000000 &&
    (value.policy !== null || value.monthHeld === 0) && value.invalidMonths === 0 && value.invalidPhases === 0 &&
    value.monthHeld + additional <= cap && value.developmentHeld + additional <= value.developmentCap,
  'retention_budget_unavailable');
  return { raw: rows[0].snapshot, value, guard: {
    sql: `SELECT CASE WHEN (SELECT snapshot FROM (${budgetSQL})) IS ? THEN 1 ELSE json_extract('retention_budget_changed','$') END AS budgetVerified`,
    params: [...params, rows[0].snapshot] } };
}

async function inspectTarget(context) {
  const { api, accountId, state, peer, operator, request, ownerEmail, clientId, now, bytesDigest, batch } = context;
  const deployed = await inspectDeployment(api, accountId, state, peer,
    { requireNoExternalStagingLogSinks: true, after: true, commit: request.release.commit, ownerEmail, clientId, nowMs: now() * 1000 });
  check(deployed.hardOff && deployed.version === request.release.versionId, 'retention_source_version_mismatch');
  const { bindings } = await operator.bindings(), text = name => bindings.find(b => b.name === name && b.type === 'plain_text')?.text;
  check(!bindings.some(b => b.name.toUpperCase().startsWith('DATAFORSEO')) && text('SCANS_ENABLED') === 'false' &&
    text('ENVIRONMENT') === 'staging' && text('PROVIDER_MODE') === 'fixture' && text('LOCAL_IDENTITY') === 'false' &&
    text('APPLICATION_VERSION') === request.release.commit &&
    !bindings.some(b => b.name === 'RECOVERY_LOCK' && (b.type !== 'plain_text' || !['', 'clear'].includes(b.text))),
  'retention_worker_not_paused');
  const inherited = await verifyInheritanceSource(api, operator.worker, bindings);
  check(inherited.version === deployed.version, 'retention_source_version_mismatch');
  const response = await api.get(`${operator.worker}/schedules`), schedules = response?.schedules ?? response;
  check(Array.isArray(schedules) && schedules.length === 0, 'retention_existing_cron');
  const queue = await inspectFixtureQueue({ api, accountId, state, deliveryPaused: true });
  const controls = await operator.query(`SELECT o.scans_paused,r.active,r.blocked_before,d.enabled AS development_enabled,
    p.enabled AS production_enabled,(SELECT COUNT(*) FROM schedules) AS schedules,
    (SELECT COUNT(*) FROM businesses WHERE enabled<>0) AS enabled_businesses
    FROM operational_control o JOIN recovery_control r ON r.id=o.id
    JOIN spending_phases d ON d.id='development' JOIN spending_phases p ON p.id='production' WHERE o.id=1`);
  check(controls.length === 1 && controls[0].scans_paused === 1 && controls[0].active === 0 &&
    controls[0].development_enabled === 1 && controls[0].production_enabled === 0 && controls[0].schedules === 0 &&
    controls[0].enabled_businesses === 0 && controls[0].blocked_before < batch.expected.syntheticScheduledAt,
  'retention_database_not_paused');
  const cpu = await operator.query('SELECT details_json FROM audit_events WHERE id=?', [CPU_RECORD_ID]);
  check(cpu.length <= 1, 'retention_cpu_unknown');
  const source = await resolveFixtureRelease({ operator, release: request.release, bytesDigest });
  return { version: inherited.version, bindings, queue, controls, cpuSnapshot: cpu[0]?.details_json ?? null, source };
}

async function privateOutput(outputDir) {
  check(typeof outputDir === 'string' && outputDir.length > 0, 'retention_private_output_required');
  const output = resolve(outputDir);
  await privatePath(join(output, 'intent.json'), { createParent: true });
  const directory = await lstat(output);
  check(directory.isDirectory() && !directory.isSymbolicLink() && (directory.mode & 0o077) === 0, 'private_output_directory_required');
  for (const file of ['intent.json', 'result.json']) {
    try { await lstat(join(output, file)); gateError('retention_output_exists'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return output;
}

/** Returns a private receipt. API/clock injection is only for offline tests. */
export async function prepareRetention({ requestFile, artifactDir, headroomFile, budgetMonth, outputDir, phaseEvidenceWriter, quiescenceVerified,
  headroomReviewed, manifestDir = join(root, 'infra/environments'), lockfile = join(root, 'package-lock.json'),
  env = process.env, api, now = () => Math.floor(Date.now() / 1000) }) {
  check(quiescenceVerified === true && headroomReviewed === true, 'retention_owner_review_required');
  check(typeof now === 'function' && !Object.keys(env).some(key => key.toUpperCase().startsWith('DATAFORSEO') && env[key] !== undefined),
    'retention_provider_credentials_forbidden');
  const request = validateRetentionRequest((await readPrivateJSON(requestFile, 8192)).value), createdAt = now();
  const batch = await buildRetentionFixture({ runId: request.runId, sourceCommit: request.release.commit, now: createdAt });
  check(typeof budgetMonth === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(budgetMonth) && budgetMonth === batch.expected.budgetMonth,
    'retention_budget_month_changed');
  const headroom = validateHeadroom((await readPrivateJSON(headroomFile, 32768)).value, createdAt * 1000, 0);
  const artifact = await verifyArtifact({ artifactDir, context: request.release, lockfile });
  check(artifact.artifactDigest === request.release.artifactDigest, 'retention_artifact_mismatch');
  const { state, peer } = await loadManifests(manifestDir, 'staging');
  const { accountId, token, ownerEmail } = deploymentCredentials(env), clientId = env.ACCESS_SERVICE_TOKEN_ID?.trim();
  check(clientId, 'retention_access_identity_missing');
  api ??= new CloudflareAPI(token);
  const operator = new RemoteOperations({ api, accountId, manifest: state, now });
  const context = { api, accountId, state, peer, operator, request, ownerEmail, clientId, now, bytesDigest: artifact.bytesDigest, batch };
  const prepared = { schemaVersion: 1, operation: 'prepare_staging_retention', state: 'prepared', createdAt, completedAt: createdAt, request,
    target: { environment: 'staging', workerName: state.workerName, databaseId: state.database.id, queueId: state.queue.id },
    artifactDigest: artifact.artifactDigest, bytesDigest: artifact.bytesDigest, expected: batch.expected,
    scanIds: batch.scanIds, configIds: batch.configIds, businessIds: batch.businessIds, approvalId: batch.approvalId,
    scansPaused: true, workerHardOff: true };
  const before = await inspectTarget(context), budget = await inspectBudget(operator, budgetMonth, batch.expected.reservedMicrousd);
  retentionSourceCpuGuard({ source: before.source, cpuSnapshot: before.cpuSnapshot, prepared, now: now() });
  const output = await privateOutput(outputDir);
  const writeEvidence = phaseJSONWriter({writer:phaseEvidenceWriter,phase:'retention-prepare',outputDir});
  await writeEvidence(join(output, 'intent.json'), { ...prepared, state: 'intent', quiescenceVerified: true, headroomReviewed: true,
    headroom, budget: budget.value, queueSnapshot: before.queue });
  try {
    check(same(before, await inspectTarget(context)), 'retention_target_changed');
    const at = now();
    check(integer(at) && at >= createdAt && retentionFixtureTiming(at).budgetMonth === budgetMonth, 'retention_import_clock_changed');
    validateHeadroom(headroom, at * 1000, 0);
    const currentSourceGuard = await retentionSourceCpuGuard({ source: before.source, cpuSnapshot: before.cpuSnapshot, prepared, now: at });
    const results = await operator.batch([currentSourceGuard, budget.guard, ...batch.statements]);
    check(results.length === batch.statements.length + 2, 'retention_import_unconfirmed');
    await inspectRetentionJobs({ operator, prepared, batch, phase: 'pending', now: now() });
    check(same(before, await inspectTarget(context)), 'retention_target_changed');
    const completedAt = now();
    check(integer(completedAt) && completedAt >= createdAt && retentionFixtureTiming(completedAt).budgetMonth === budgetMonth,
      'retention_import_clock_changed');
    const result = { ...prepared, completedAt };
    await writeEvidence(join(output, 'result.json'), result);
    return result;
  } catch (error) {
    try { await operator.pause('staging_retention_preparation_failed'); }
    catch { gateError('retention_failed_pause_incomplete_review_private_intent'); }
    throw error;
  }
}

export function argumentsFor(argv) {
  check(argv[0] === 'prepare', 'invalid_retention_command');
  const options = {}, flags = ['--apply', '--quiescence-verified', '--headroom-reviewed'];
  for (let i = 1; i < argv.length; i++) {
    const key = argv[i];
    check([...flags, '--environment', '--request', '--artifact-dir', '--headroom', '--budget-month', '--output-dir', '--manifest-dir'].includes(key) &&
      !Object.hasOwn(options, key), 'invalid_retention_arguments');
    options[key] = flags.includes(key) ? true : argv[++i];
    check(options[key] === true || (typeof options[key] === 'string' && options[key].length > 0 && !options[key].startsWith('--')),
      'invalid_retention_arguments');
  }
  check(flags.every(key => options[key] === true) && options['--environment'] === 'staging' &&
    ['--request', '--artifact-dir', '--headroom', '--budget-month', '--output-dir'].every(key => options[key]), 'explicit_staging_retention_required');
  return options;
}
export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = argumentsFor(argv);
  const result = await prepareRetention({ requestFile: args['--request'], artifactDir: args['--artifact-dir'], headroomFile: args['--headroom'],
    budgetMonth: args['--budget-month'], outputDir: args['--output-dir'], manifestDir: args['--manifest-dir'],
    quiescenceVerified: true, headroomReviewed: true, env });
  console.log(JSON.stringify({ ok: true, operation: result.operation, scans: 5, jobs: 50, scansPaused: true, workerHardOff: true }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(JSON.stringify({ ok: false, operation: 'prepare_staging_retention',
    code: error.code === 'retention_failed_pause_incomplete_review_private_intent' ? error.code
      : 'retention_preparation_failed_review_private_intent_no_retry' })); process.exitCode = 1; });
}
