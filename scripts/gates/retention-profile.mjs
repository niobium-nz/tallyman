// Deadline-only staging profile. The caller verifies sealed bytes and owns private receipt persistence.
import { isDeepStrictEqual as same } from 'node:util';
import { validateManifest } from '../infra/reconcile.mjs';
import { inspectDeployment } from '../release/deploy.mjs';
import { RemoteOperations } from '../ops/control.mjs';
import { verifyInheritanceSource } from '../ops/worker-version.mjs';
import { CPU_RECORD_ID } from '../../src/worker/usage.ts';
import { resolveFixtureRelease } from './release-record.mjs';
import { inspectFixtureQueue } from './queue-control.mjs';
import { validateRetentionPrepared, inspectRetentionJobs, retentionSourceCpuGuard } from './retention-state.mjs';
import { gateError } from './private-files.mjs';

const check = (value, code) => { if (!value) gateError(code); };
const integer = value => Number.isSafeInteger(value) && value > 0;
const WINDOW = 7 * 86400, DEADLINE = 'STAGING_BENCHMARK_UNTIL';
const inventory = bindings => bindings.filter(binding => binding.name !== DEADLINE).sort((a, b) => a.name.localeCompare(b.name));

function validateOwnership(state, peer, prepared) {
  validateManifest(state, 'staging', peer); validateManifest(peer, 'production', state);
  for (const target of [state, peer]) check(target.ownership.workerCreated && target.database.id && target.queue.id && target.domain.id &&
    target.access.applicationId && target.access.policyId && target.access.servicePolicyId && target.access.audience && target.access.issuer,
  'retention_profile_incomplete_ownership');
  check(prepared.target.environment === 'staging' && prepared.target.workerName === state.workerName &&
    prepared.target.databaseId === state.database.id && prepared.target.queueId === state.queue.id, 'retention_profile_target_mismatch');
}
function validTime(now, until, prepared) {
  check(integer(now) && integer(until) && now >= prepared.completedAt && until > now &&
    until <= now + WINDOW && until <= prepared.createdAt + WINDOW, 'retention_profile_invalid_deadline');
}

async function inspectWorker(context) {
  const { api, accountId, state, peer, prepared, ownerEmail, clientId, operator, now } = context;
  const at = now(); validTime(at, context.until, prepared);
  // after:true also reads the Worker's actual /schedules and requires zero Cron,
  // independently of the D1 schedule inventory checked by inspectRetentionJobs.
  const deployed = await inspectDeployment(api, accountId, state, peer,
    { requireNoExternalStagingLogSinks: true, after: true, commit: prepared.request.release.commit, ownerEmail, clientId, nowMs: at * 1000 });
  const { bindings } = await operator.bindings();
  const text = name => bindings.find(binding => binding.name === name && binding.type === 'plain_text')?.text;
  check(!bindings.some(binding => binding.name.toUpperCase().startsWith('DATAFORSEO')) &&
    text('ENVIRONMENT') === 'staging' && text('SCANS_ENABLED') === 'false' && text('PROVIDER_MODE') === 'fixture' &&
    text('LOCAL_IDENTITY') === 'false' && text('APPLICATION_VERSION') === prepared.request.release.commit &&
    !bindings.some(binding => binding.name === 'RECOVERY_LOCK' &&
      (binding.type !== 'plain_text' || !['', 'clear'].includes(binding.text))) &&
    !bindings.some(binding => binding.name === DEADLINE && (binding.type !== 'plain_text' || typeof binding.text !== 'string')),
  'retention_profile_worker_not_paused');
  const active = await verifyInheritanceSource(api, operator.worker, bindings);
  check(deployed.hardOff && active.version === deployed.version, 'retention_profile_version_mismatch');
  const queueSnapshot = await inspectFixtureQueue({ api, accountId, state, deliveryPaused: true });
  return { version: deployed.version, bindings, queueSnapshot };
}

async function inspectDatabase(context) {
  const { operator, prepared, batch, journalId, now } = context;
  const at = now(); validTime(at, context.until, prepared);
  const jobs = await inspectRetentionJobs({ operator, prepared, batch, phase: 'pending', now: at });
  const source = await resolveFixtureRelease({ operator, release: prepared.request.release, bytesDigest: prepared.bytesDigest });
  const cpu = await operator.query('SELECT details_json FROM audit_events WHERE id=?', [CPU_RECORD_ID]);
  check(cpu.length <= 1, 'retention_profile_cpu_inventory');
  const cpuSnapshot = cpu[0]?.details_json ?? null;
  const sourceGuard = await retentionSourceCpuGuard({ source, cpuSnapshot, prepared, now: at });
  const existing = await operator.query(`SELECT COUNT(*) AS count FROM audit_events
    WHERE id=? OR (event_type='staging_retention_profile' AND subject_id=?)`, [journalId, prepared.approvalId]);
  check(existing.length === 1 && existing[0].count === 0, 'retention_profile_journal_exists');
  return { jobs, source, cpuSnapshot, sourceGuard };
}
function databaseUnchanged(before, after) {
  check(same(before.jobs.snapshot, after.jobs.snapshot) && before.jobs.journalRaw === after.jobs.journalRaw &&
    same(before.source, after.source) && before.cpuSnapshot === after.cpuSnapshot, 'retention_profile_database_changed');
}

/** One insert-only journal transaction; shared assertions anchor exact cohort, controls, accounting, CPU and release rows. */
export async function journalRetentionProfile({ operator, prepared, journalId, database, result }) {
  const { bindingsAfter: _bindings, ...record } = result;
  const details = JSON.stringify(record);
  const statements = [database.jobs.guard, database.sourceGuard,
    { sql: `INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
      VALUES(?,'staging_retention_profile',?,?,CASE WHEN NOT EXISTS(
        SELECT 1 FROM audit_events WHERE event_type='staging_retention_profile' AND subject_id=?)
        THEN ? ELSE json_extract('retention_profile_duplicate','$') END)`,
      params: [journalId, prepared.approvalId, result.completedAt, prepared.approvalId, details] }];
  await operator.batch(statements);
  const rows = await operator.query(`SELECT created_at,details_json FROM audit_events
    WHERE id=? AND event_type='staging_retention_profile' AND subject_id=?`, [journalId, prepared.approvalId]);
  check(rows.length === 1 && rows[0].created_at === result.completedAt && rows[0].details_json === details,
    'retention_profile_journal_unconfirmed');
  return { journalId, journalRaw: details };
}

/** No Cron or delivery mutations. A failed/ambiguous PATCH or journal is never replayed. */
export async function configureRetentionProfile({ api, accountId, state, peer, prepared, ownerEmail, clientId, until,
  quiescenceVerified, now = () => Math.floor(Date.now() / 1000), recordIntent, recordResult }) {
  check(quiescenceVerified === true, 'retention_profile_quiescence_required');
  check(typeof now === 'function' && typeof recordIntent === 'function' && typeof recordResult === 'function',
    'retention_profile_private_records_required');
  const at = now(), batch = await validateRetentionPrepared(prepared, { now: at });
  validateOwnership(state, peer, prepared); validTime(at, until, prepared);
  const operator = new RemoteOperations({ api, accountId, manifest: state, now });
  const journalId = `staging-retention-profile-${prepared.request.runId}`;
  const context = { api, accountId, state, peer, prepared, ownerEmail, clientId, until, now, operator, batch, journalId };
  const before = await inspectWorker(context), database = await inspectDatabase(context);
  check(before.version === prepared.request.release.versionId, 'retention_profile_source_version_mismatch');
  const intent = { schemaVersion: 1, operation: 'configure_staging_retention_profile', state: 'intent', createdAt: at,
    environment: 'staging', runId: prepared.request.runId, until, artifactDigest: prepared.artifactDigest, bytesDigest: prepared.bytesDigest,
    commit: prepared.request.release.commit, releaseRunId: prepared.request.release.runId,
    releaseRunAttempt: prepared.request.release.runAttempt, beforeVersion: before.version, journalId,
    target: prepared.target, scanIds: batch.scanIds, preparedApprovalId: batch.approvalId,
    quiescenceVerified: true, queueSnapshot: before.queueSnapshot };
  await recordIntent(structuredClone(intent));
  check(same(before, await inspectWorker(context)), 'retention_profile_worker_changed');
  databaseUnchanged(database, await inspectDatabase(context));
  const inherited = await verifyInheritanceSource(api, operator.worker, before.bindings);
  check(inherited.version === before.version, 'retention_profile_source_version_mismatch');
  const bindings = before.bindings.filter(binding => binding.name !== DEADLINE).map(binding => ({ name: binding.name, type: 'inherit' }));
  bindings.push({ name: DEADLINE, type: 'plain_text', text: String(until) });
  const form = new FormData(); form.set('settings', new Blob([JSON.stringify({ bindings })], { type: 'application/json' }));
  await api.write('PATCH', `${operator.worker}/settings`, form);
  const after = await inspectWorker(context);
  check(same(inventory(before.bindings), inventory(after.bindings)) && same(before.queueSnapshot, after.queueSnapshot),
    'retention_profile_binding_or_queue_changed');
  check(after.bindings.filter(binding => binding.name === DEADLINE && binding.type === 'plain_text' && binding.text === String(until)).length === 1,
    'retention_profile_deadline_unconfirmed');
  const finalDatabase = await inspectDatabase(context); databaseUnchanged(database, finalDatabase);
  const completedAt = now(); validTime(completedAt, until, prepared);
  check(completedAt >= at, 'retention_profile_clock_regressed');
  const result = { ...intent, state: 'configured', completedAt, afterVersion: after.version,
    bindingsAfter: after.bindings, scansPaused: true, workerHardOff: true };
  await journalRetentionProfile({ operator, prepared, journalId, database: finalDatabase, result });
  await recordResult(structuredClone(result));
  return result;
}
