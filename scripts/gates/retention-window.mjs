// Bounded paused retention lifecycle. No resident process or collection activation.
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
import { resolveFixtureRelease } from './release-record.mjs';
import { inspectFixtureQueue } from './queue-control.mjs';
import { validateHeadroom } from './start.mjs';
import { validateRetentionPrepared, inspectRetentionJobs, retentionSourceCpuGuard } from './retention-state.mjs';
import { configureRetentionProfile } from './retention-profile.mjs';
import { gateError, privatePath, readPrivateJSON } from './private-files.mjs';
import { phaseJSONWriter } from './phase-evidence-writer.mjs';
const root = fileURLToPath(new URL('../..', import.meta.url));
const CRON = { maintenance: '*/15 * * * *', operations: '45 * * * *' }, HOUR = 3600;
const check = (value, code) => { if (!value) gateError(code); };
const integer = value => Number.isSafeInteger(value) && value > 0;
const proof = source => ({ recordId: source.recordId, recordRaw: source.recordRaw, originalId: source.originalId, originalRaw: source.originalRaw });
const bindingsEqual = (a, b) => same([...a].sort((x, y) => x.name.localeCompare(y.name)), [...b].sort((x, y) => x.name.localeCompare(y.name)));
const journalId = (prepared, phase, state) => `staging-retention-window-${prepared.request.runId}-${phase}-${state}`;
export function firstOperationsTick(after) {
  check(integer(after), 'retention_window_invalid_clock');
  const candidate = Math.floor(after / HOUR) * HOUR + 45 * 60;
  return candidate > after ? candidate : candidate + HOUR;
}
async function outputDirectory(path) {
  check(typeof path === 'string' && path.length > 0, 'retention_window_output_required');
  const output = resolve(path); await privatePath(join(output, 'intent.json'), { createParent: true });
  const info = await lstat(output);
  check(info.isDirectory() && !info.isSymbolicLink() && (info.mode & 0o077) === 0, 'retention_window_private_directory_required');
  for (const name of ['intent.json', 'result.json', 'profile-intent.json', 'profile-result.json']) {
    try { await lstat(join(output, name)); gateError('retention_window_output_exists'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return output;
}
async function context(options, prepared, { artifact = true } = {}) {
  const now = options.now ?? (() => Math.floor(Date.now() / 1000)), env = options.env ?? process.env;
  check(typeof now === 'function' && integer(now()), 'retention_window_invalid_clock');
  check(!Object.keys(env).some(key => key.toUpperCase().startsWith('DATAFORSEO') && env[key] !== undefined), 'retention_window_provider_credentials_forbidden');
  const batch = await validateRetentionPrepared(prepared, { now: now() });
  const { state, peer } = await loadManifests(options.manifestDir ?? join(root, 'infra/environments'), 'staging');
  check(same(prepared.target, { environment: 'staging', workerName: state.workerName, databaseId: state.database.id, queueId: state.queue.id }), 'retention_window_target_mismatch');
  if (artifact) {
    const release = await verifyArtifact({ artifactDir: options.artifactDir, lockfile: options.lockfile ?? join(root, 'package-lock.json'), context: prepared.request.release });
    check(release.artifactDigest === prepared.artifactDigest && release.bytesDigest === prepared.bytesDigest, 'retention_window_artifact_mismatch');
  }
  const { accountId, token, ownerEmail } = deploymentCredentials(env), clientId = env.ACCESS_SERVICE_TOKEN_ID?.trim();
  check(clientId, 'retention_window_access_identity_required');
  const api = options.api ?? new CloudflareAPI(token), operator = new RemoteOperations({ api, accountId, manifest: state, now });
  return { prepared, batch, state, peer, now, api, operator, accountId, ownerEmail, clientId };
}
async function ownCron(c, wanted) {
  const response = await c.api.get(`${c.operator.worker}/schedules`), schedules = response?.schedules ?? response;
  check(Array.isArray(schedules) && (wanted === null ? schedules.length === 0 : schedules.length === 1 && schedules[0]?.cron === wanted), 'retention_window_unexpected_cron');
}
async function cronCapacity(c) {
  const workers = await c.api.list(`/accounts/${c.accountId}/workers/scripts`);
  check(Array.isArray(workers) && workers.length <= 100 && workers.some(w => w.id === c.state.workerName) &&
    workers.every(w => typeof w.id === 'string' && /^[A-Za-z0-9_-]{1,63}$/.test(w.id)) && new Set(workers.map(w => w.id)).size === workers.length,
  'retention_window_worker_inventory_unknown');
  let count = 0;
  for (const worker of workers) {
    const value = await c.api.get(`/accounts/${c.accountId}/workers/scripts/${worker.id}/schedules`), schedules = value?.schedules ?? value;
    check(Array.isArray(schedules) && schedules.every(s => typeof s?.cron === 'string' && s.cron.length > 0), 'retention_window_cron_inventory_unknown');
    if (worker.id === c.state.workerName) check(schedules.length === 0, 'retention_window_unexpected_cron');
    count += schedules.length;
  }
  check(count + 1 <= 5, 'retention_window_cron_capacity');
}
function validateProfile(profile, prepared, until) {
  check(profile?.schemaVersion === 1 && profile.operation === 'configure_staging_retention_profile' && profile.state === 'configured' &&
    profile.environment === 'staging' && profile.runId === prepared.request.runId && profile.preparedApprovalId === prepared.approvalId &&
    profile.journalId === `staging-retention-profile-${prepared.request.runId}` && profile.beforeVersion === prepared.request.release.versionId &&
    profile.commit === prepared.request.release.commit && profile.releaseRunId === prepared.request.release.runId && profile.releaseRunAttempt === prepared.request.release.runAttempt &&
    profile.artifactDigest === prepared.artifactDigest && profile.bytesDigest === prepared.bytesDigest && profile.until === until &&
    same(profile.target, prepared.target) && same(profile.scanIds, prepared.scanIds) && profile.quiescenceVerified === true &&
    profile.scansPaused === true && profile.workerHardOff === true && integer(profile.createdAt) && integer(profile.completedAt) &&
    profile.createdAt >= prepared.completedAt && profile.completedAt >= profile.createdAt && profile.completedAt < until &&
    typeof profile.afterVersion === 'string' && /^[a-f0-9-]{36}$/i.test(profile.afterVersion) && Array.isArray(profile.bindingsAfter), 'retention_window_profile_invalid');
  return profile;
}
function profileGuard(profile, prepared) {
  const { bindingsAfter: _bindings, ...record } = profile;
  return { sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='staging_retention_profile'
    AND subject_id=? AND created_at=? AND details_json=?) THEN 1 ELSE json_extract('retention_profile_changed','$') END AS profileVerified`,
  params: [profile.journalId, prepared.approvalId, profile.completedAt, JSON.stringify(record)] };
}
async function inspect(c, profile, expectedCron, { expired = false, stopping = false, cleanup = false } = {}) {
  // An admission policy drift must not prevent exact owned containment.
  // Cleanup receipts remain not_evaluated and never establish a Free pass.
  const deployed = await inspectDeployment(c.api, c.accountId, c.state, c.peer, { requireNoExternalStagingLogSinks: cleanup !== true, after: false, clientId: c.clientId, ownerEmail: c.ownerEmail, nowMs: c.now() * 1000 });
  const { bindings } = await c.operator.bindings(), text = name => bindings.find(b => b.name === name && b.type === 'plain_text')?.text;
  check(deployed.hardOff && text('SCANS_ENABLED') === 'false' && text('PROVIDER_MODE') === 'fixture' && text('LOCAL_IDENTITY') === 'false' &&
    text('APPLICATION_VERSION') === c.prepared.request.release.commit && !bindings.some(b => b.name.toUpperCase().startsWith('DATAFORSEO')) &&
    !bindings.some(b => b.name === 'RECOVERY_LOCK' && (b.type !== 'plain_text' || !['', 'clear'].includes(b.text))), 'retention_window_worker_not_paused');
  const current = await verifyInheritanceSource(c.api, c.operator.worker, bindings);
  check(current.version === deployed.version && (stopping || current.version === (profile?.afterVersion ?? c.prepared.request.release.versionId)), 'retention_window_version_changed');
  if (profile) {
    validateProfile(profile, c.prepared, profile.until);
    check(stopping || (bindingsEqual(bindings, profile.bindingsAfter) && text('STAGING_BENCHMARK_UNTIL') === String(profile.until)), 'retention_window_binding_drift');
    check(expired || c.now() < profile.until, 'retention_window_expired');
    const guard = profileGuard(profile, c.prepared); await c.operator.query(guard.sql, guard.params);
  }
  await ownCron(c, expectedCron);
  const controls = await c.operator.query(`SELECT o.scans_paused,r.active,p.enabled AS production_enabled,d.enabled AS development_enabled,
    (SELECT COUNT(*) FROM schedules) AS schedules,(SELECT COUNT(*) FROM businesses WHERE enabled<>0) AS enabled_businesses
    FROM operational_control o JOIN recovery_control r ON r.id=o.id JOIN spending_phases p ON p.id='production'
    JOIN spending_phases d ON d.id='development' WHERE o.id=1`);
  check(controls.length === 1 && controls[0].scans_paused === 1 && controls[0].active === 0 && controls[0].production_enabled === 0 &&
    controls[0].development_enabled === 1 && controls[0].schedules === 0 && controls[0].enabled_businesses === 0, 'retention_window_database_not_paused');
  const queueSnapshot = await inspectFixtureQueue({ api: c.api, accountId: c.accountId, state: c.state, deliveryPaused: true });
  if (profile) check(same(queueSnapshot, profile.queueSnapshot), 'retention_window_queue_changed');
  const cpu = await c.operator.query('SELECT details_json FROM audit_events WHERE id=?', [CPU_RECORD_ID]);
  check(cpu.length <= 1, 'retention_window_cpu_inventory');
  const source = await resolveFixtureRelease({ operator: c.operator, release: c.prepared.request.release, bytesDigest: c.prepared.bytesDigest });
  return { version: current.version, bindings, queueSnapshot, cpuSnapshot: cpu[0]?.details_json ?? null, source };
}
async function headroom(options, c) {
  check(options.quiescenceVerified === true && options.headroomReviewed === true, 'retention_window_reviews_required');
  return validateHeadroom((await readPrivateJSON(options.headroomFile, 32768)).value, c.now() * 1000, 0);
}
function sameSnapshot(before, after) {
  check(before.version === after.version && bindingsEqual(before.bindings, after.bindings) && same(before.queueSnapshot, after.queueSnapshot) &&
    before.cpuSnapshot === after.cpuSnapshot && same(proof(before.source), proof(after.source)), 'retention_window_snapshot_changed');
}
function sourceGuard(c, snapshot, review) {
  if (review) return retentionSourceCpuGuard({ source: snapshot.source, cpuSnapshot: snapshot.cpuSnapshot, prepared: c.prepared, now: c.now() });
  return { sql: `SELECT CASE WHEN (SELECT details_json FROM audit_events WHERE id=?) IS ?
    AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='release_record' AND subject_id='release' AND details_json=?)
    AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='release_record' AND subject_id='release' AND details_json=?)
    THEN 1 ELSE json_extract('retention_window_source_changed','$') END AS sourceVerified`,
  params: [CPU_RECORD_ID, snapshot.cpuSnapshot, snapshot.source.recordId, snapshot.source.recordRaw, snapshot.source.originalId, snapshot.source.originalRaw] };
}
function preparedGuard(c) {
  return { sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='staging_retention_prepared'
    AND subject_id=? AND created_at=? AND details_json=?) THEN 1 ELSE json_extract('retention_preparation_changed','$') END AS preparedVerified`,
  params: [c.prepared.approvalId, c.prepared.approvalId, c.prepared.createdAt, JSON.stringify(c.batch.audit)] };
}
async function appendJournal(c, record, snapshot, { jobs, prior, review = true } = {}) {
  const guards = [sourceGuard(c, snapshot, review), preparedGuard(c)];
  guards.push({ sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM operational_control WHERE id=1 AND scans_paused=1)
    AND EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0)
    AND EXISTS(SELECT 1 FROM spending_phases WHERE id='development' AND enabled=1)
    AND EXISTS(SELECT 1 FROM spending_phases WHERE id='production' AND enabled=0)
    AND NOT EXISTS(SELECT 1 FROM schedules) AND NOT EXISTS(SELECT 1 FROM businesses WHERE enabled<>0)
    THEN 1 ELSE json_extract('retention_window_controls_changed','$') END AS controlsVerified`, params: [] });
  if (record.profile) guards.push(profileGuard(record.profile, c.prepared));
  if (jobs) guards.push(jobs.guard);
  if (prior) guards.push({ sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='staging_retention_window'
    AND subject_id=? AND details_json=?) THEN 1 ELSE json_extract('retention_window_prior_changed','$') END AS priorVerified`,
  params: [prior.journalId, c.prepared.approvalId, JSON.stringify(prior)] });
  guards.push({ sql: `INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json) VALUES(?,'staging_retention_window',?,?,?) RETURNING id`,
    params: [record.journalId, c.prepared.approvalId, record.completedAt ?? record.createdAt, JSON.stringify(record)] });
  const result = await c.operator.batch(guards);
  check(result.at(-1)?.results?.length === 1 && result.at(-1).results[0].id === record.journalId, 'retention_window_journal_unconfirmed');
}
async function requireRecord(c, record) {
  const rows = await c.operator.query("SELECT details_json FROM audit_events WHERE id=? AND event_type='staging_retention_window' AND subject_id=?",
    [record.journalId, c.prepared.approvalId]);
  check(rows.length === 1 && rows[0].details_json === JSON.stringify(record), 'retention_window_journal_changed');
}
async function requireUnused(c, phase, suffix) {
  const rows = await c.operator.query('SELECT id FROM audit_events WHERE id=?', [journalId(c.prepared, phase, suffix)]);
  check(rows.length === 0, 'retention_window_already_started');
}
function runRecord(c, phase, state, profile, snapshot, extra = {}) {
  return { schemaVersion: 1, operation: 'staging_retention_window', phase, state, createdAt: c.now(),
    prepared: c.prepared, profile, source: proof(snapshot.source), until: profile?.until ?? extra.until, cron: CRON[phase],
    journalId: journalId(c.prepared, phase, state), measurementGate: 'not_evaluated', ...extra };
}
async function readRun(path, now, states, phase) {
  const run = (await readPrivateJSON(path, 1024 * 1024)).value;
  check(run?.schemaVersion === 1 && run.operation === 'staging_retention_window' && Object.hasOwn(CRON, run.phase) &&
    (!phase || run.phase === phase) && states.includes(run.state) && integer(run.createdAt) && run.createdAt <= now &&
    integer(run.until) && run.until > run.prepared?.createdAt && run.cron === CRON[run.phase] &&
    run.journalId === journalId(run.prepared, run.phase, run.state), 'retention_window_invalid_receipt');
  if (run.profile) validateProfile(run.profile, run.prepared, run.until);
  return run;
}
async function removeOwnedCron(c, phase, allowRemoval) {
  const value = await c.api.get(`${c.operator.worker}/schedules`), schedules = value?.schedules ?? value;
  check(Array.isArray(schedules) && (schedules.length === 0 || (schedules.length === 1 && schedules[0]?.cron === CRON[phase])), 'retention_window_unexpected_cron');
  if (schedules.length) {
    check(allowRemoval, 'retention_window_cron_ownership_unconfirmed');
    await c.api.write('PUT', `${c.operator.worker}/schedules`, []);
  }
  await ownCron(c, null);
}
async function failPaused(c, error, phase, allowRemoval) {
  let incomplete = false;
  try { await c.operator.pause('staging_retention_window_failed'); } catch { incomplete = true; }
  try { await removeOwnedCron(c, phase, allowRemoval); } catch { incomplete = true; }
  if (incomplete) gateError('retention_window_failed_cleanup_incomplete_review_private_intent');
  throw error;
}
const publicReceipt = (phase, state) => ({ ok: true, operation: 'staging_retention_window', phase, state,
  scansPaused: true, workerHardOff: true, queuePaused: true, measurementGate: 'not_evaluated' });

export async function startRetentionMaintenance(options) {
  const writeEvidence = phaseJSONWriter({writer:options.phaseEvidenceWriter,phase:'retention-maintenance-start',outputDir:options.outputDir});
  const prepared = (await readPrivateJSON(options.preparedFile, 65536)).value, c = await context(options, prepared);
  const usage = await headroom(options, c);
  check(integer(options.until) && options.until > c.now() && options.until <= c.now() + 7 * 86400, 'retention_window_invalid_deadline');
  const firstMaintenanceTick = (Math.floor(c.now() / 900) + 1) * 900;
  check(options.until >= firstOperationsTick(firstMaintenanceTick + 5 * 900) + 100 * HOUR, 'retention_window_insufficient_capture_time');
  const before = await inspect(c, null, null), output = await outputDirectory(options.outputDir);
  const pending = await inspectRetentionJobs({ operator: c.operator, prepared, batch: c.batch, phase: 'pending', now: c.now() });
  sourceGuard(c, before, true); await cronCapacity(c); await requireUnused(c, 'maintenance', 'intent');
  const intent = runRecord(c, 'maintenance', 'intent', null, before, { until: options.until, headroom: usage, quiescenceVerified: true, headroomReviewed: true });
  await writeEvidence(join(output, 'intent.json'), intent);
  let cronAttempted = false;
  try {
    const profile = await configureRetentionProfile({ api: c.api, accountId: c.accountId, state: c.state, peer: c.peer, prepared,
      ownerEmail: c.ownerEmail, clientId: c.clientId, until: options.until, quiescenceVerified: true, now: c.now,
      recordIntent: value => writeEvidence(join(output, 'profile-intent.json'), value),
      recordResult: value => writeEvidence(join(output, 'profile-result.json'), value) });
    const ready = await inspect(c, profile, null);
    check(same(proof(before.source), proof(ready.source)) && before.cpuSnapshot === ready.cpuSnapshot && same(before.queueSnapshot, ready.queueSnapshot), 'retention_window_snapshot_changed');
    validateHeadroom(usage, c.now() * 1000, 0); await cronCapacity(c);
    const durableIntent = { ...intent, profile };
    await appendJournal(c, durableIntent, ready, { jobs: pending });
    sameSnapshot(ready, await inspect(c, profile, null));
    cronAttempted = true;
    await c.api.write('PUT', `${c.operator.worker}/schedules`, [{ cron: CRON.maintenance }]);
    const started = await inspect(c, profile, CRON.maintenance); sameSnapshot(ready, started);
    const result = { ...durableIntent, state: 'started', journalId: journalId(prepared, 'maintenance', 'started'),
      completedAt: c.now(), executionVersion: started.version, scansPaused: true, workerHardOff: true, queuePaused: true };
    await appendJournal(c, result, started, { prior: durableIntent });
    await writeEvidence(join(output, 'result.json'), result);
    return publicReceipt('maintenance', 'started');
  } catch (error) { return failPaused(c, error, 'maintenance', cronAttempted); }
}

export async function finishRetentionMaintenance(options) {
  const writeEvidence = phaseJSONWriter({writer:options.phaseEvidenceWriter,phase:'retention-maintenance-finish',outputDir:options.outputDir});
  const clock = options.now ?? (() => Math.floor(Date.now() / 1000));
  const maintenance = await readRun(options.maintenanceFile, clock(), ['started'], 'maintenance');
  const c = await context(options, maintenance.prepared, { artifact: false }), output = await outputDirectory(options.outputDir);
  await requireRecord(c, maintenance); await requireUnused(c, 'maintenance', 'finish_intent');
  const before = await inspect(c, maintenance.profile, CRON.maintenance, { expired: true, cleanup: true });
  check(same(proof(before.source), maintenance.source), 'retention_window_source_changed');
  const terminal = await inspectRetentionJobs({ operator: c.operator, prepared: c.prepared, batch: c.batch, phase: 'terminal', now: c.now() });
  const intent = runRecord(c, 'maintenance', 'finish_intent', maintenance.profile, before, { parent: maintenance,
    terminalSnapshot: terminal.snapshot, quiescenceVerified: false, ownerReviewRequired: true });
  await writeEvidence(join(output, 'intent.json'), intent);
  let removalAttempted = false;
  try {
    await appendJournal(c, intent, before, { jobs: terminal, prior: maintenance, review: false });
    sameSnapshot(before, await inspect(c, maintenance.profile, CRON.maintenance, { expired: true, cleanup: true }));
    removalAttempted = true;
    await c.api.write('PUT', `${c.operator.worker}/schedules`, []);
    const after = await inspect(c, maintenance.profile, null, { expired: true, cleanup: true }); sameSnapshot(before, after);
    const result = { ...intent, state: 'finished', journalId: journalId(c.prepared, 'maintenance', 'finished'), completedAt: c.now(),
      executionVersion: after.version, scansPaused: true, workerHardOff: true, queuePaused: true };
    await appendJournal(c, result, after, { jobs: terminal, prior: intent, review: false });
    await writeEvidence(join(output, 'result.json'), result);
    return { ...publicReceipt('maintenance', 'finished'), quiescenceVerified: false, ownerReviewRequired: true };
  } catch (error) { return failPaused(c, error, 'maintenance', !removalAttempted); }
}
export async function startRetentionOperations(options) {
  const writeEvidence = phaseJSONWriter({writer:options.phaseEvidenceWriter,phase:'retention-operations-start',outputDir:options.outputDir});
  const clock = options.now ?? (() => Math.floor(Date.now() / 1000));
  const maintenance = await readRun(options.maintenanceFile, clock(), ['started'], 'maintenance');
  const finished = await readRun(options.finishedFile, clock(), ['finished'], 'maintenance');
  check(same(finished.parent, maintenance) && same(finished.prepared, maintenance.prepared) && same(finished.profile, maintenance.profile) &&
    finished.quiescenceVerified === false && finished.ownerReviewRequired === true && integer(finished.completedAt) && finished.completedAt <= clock(),
  'retention_window_finish_receipt_mismatch');
  const c = await context(options, maintenance.prepared), usage = await headroom(options, c);
  await requireRecord(c, maintenance); await requireRecord(c, finished); await requireUnused(c, 'operations', 'intent');
  const profile = maintenance.profile, before = await inspect(c, profile, null);
  check(same(proof(before.source), maintenance.source), 'retention_window_source_changed');
  const terminal = await inspectRetentionJobs({ operator: c.operator, prepared: c.prepared, batch: c.batch, phase: 'terminal', now: c.now() });
  const captureFrom = firstOperationsTick(c.now()), captureToExclusive = captureFrom + 100 * HOUR;
  check(captureToExclusive <= profile.until, 'retention_window_insufficient_capture_time');
  sourceGuard(c, before, true); await cronCapacity(c);
  const output = await outputDirectory(options.outputDir);
  const intent = runRecord(c, 'operations', 'intent', profile, before, { parent: finished, headroom: usage,
    quiescenceVerified: true, headroomReviewed: true, captureFrom, captureToExclusive, expectedInvocations: 100 });
  await writeEvidence(join(output, 'intent.json'), intent);
  let cronAttempted = false;
  try {
    validateHeadroom(usage, c.now() * 1000, 0); sameSnapshot(before, await inspect(c, profile, null)); await cronCapacity(c);
    await appendJournal(c, intent, before, { jobs: terminal, prior: finished });
    check(c.now() < captureFrom, 'retention_window_capture_boundary_elapsed');
    cronAttempted = true;
    await c.api.write('PUT', `${c.operator.worker}/schedules`, [{ cron: CRON.operations }]);
    const after = await inspect(c, profile, CRON.operations); sameSnapshot(before, after);
    check(c.now() < captureFrom, 'retention_window_capture_boundary_elapsed');
    const result = { ...intent, state: 'started', journalId: journalId(c.prepared, 'operations', 'started'), completedAt: c.now(),
      executionVersion: after.version,
      scansPaused: true, workerHardOff: true, queuePaused: true };
    await appendJournal(c, result, after, { prior: intent });
    check(c.now() < captureFrom, 'retention_window_capture_boundary_elapsed');
    await writeEvidence(join(output, 'result.json'), result);
    return publicReceipt('operations', 'started');
  } catch (error) { return failPaused(c, error, 'operations', cronAttempted); }
}
async function inspectStopOwnership(c, run) {
  let profile = run.profile, prior;
    const value = await c.api.get(`${c.operator.worker}/schedules`), schedules = value?.schedules ?? value;
    check(Array.isArray(schedules) && (schedules.length === 0 || (schedules.length === 1 && schedules[0]?.cron === CRON[run.phase])), 'retention_window_unexpected_cron');
    const rows = await c.operator.query("SELECT details_json FROM audit_events WHERE id=? AND event_type='staging_retention_window' AND subject_id=?",
      [run.journalId, c.prepared.approvalId]);
    check(rows.length <= 1, 'retention_window_journal_changed');
    if (rows.length) {
      prior = JSON.parse(rows[0].details_json);
      // The first private intent predates the profile PATCH; its durable copy includes the verified profile.
      check(same(prior, run) || (run.phase === 'maintenance' && run.state === 'intent' && run.profile === null &&
        same({ ...prior, profile: null }, run)), 'retention_window_journal_changed');
      profile = prior.profile;
    } else check(schedules.length === 0 && run.phase === 'maintenance' && run.state === 'intent' && run.profile === null,
      'retention_window_cron_ownership_unconfirmed');
    if (!profile) {
      const records = await c.operator.query("SELECT details_json FROM audit_events WHERE id=? AND event_type='staging_retention_profile' AND subject_id=?",
        [`staging-retention-profile-${c.prepared.request.runId}`, c.prepared.approvalId]);
      check(records.length <= 1, 'retention_window_profile_invalid');
      if (records.length) profile = { ...JSON.parse(records[0].details_json), bindingsAfter: (await c.operator.bindings()).bindings };
    }
    check(schedules.length === 0 || (profile && prior), 'retention_window_cron_ownership_unconfirmed');
    const before = await inspect(c, profile, schedules.length ? CRON[run.phase] : null, { expired: true, stopping: profile === null, cleanup: true });
    check(same(proof(before.source), run.source), 'retention_window_source_changed');
    const guard = preparedGuard(c); await c.operator.query(guard.sql, guard.params);
    if (prior) await requireRecord(c, prior);
    return { profile, prior, before, hasCron: schedules.length > 0 };
}
export async function stopRetentionWindow(options) {
  const writeEvidence = phaseJSONWriter({writer:options.phaseEvidenceWriter,phase:'retention-stop',outputDir:options.outputDir});
  const clock = options.now ?? (() => Math.floor(Date.now() / 1000));
  const run = await readRun(options.runFile, clock(), ['intent', 'started', 'finish_intent', 'finished']);
  const c = await context(options, run.prepared, { artifact: false }), output = await outputDirectory(options.outputDir);
  // A stale receipt must never pause another run. Generic panic pause is a separate operator command.
  const owned = await inspectStopOwnership(c, run);
  const intent = { ...run, state: 'stop_intent', createdAt: c.now(), journalId: journalId(c.prepared, run.phase, 'stop_intent'), parent: run };
  await writeEvidence(join(output, 'intent.json'), intent);
  let incomplete = false;
  try { await c.operator.pause('staging_retention_window_stop'); } catch { incomplete = true; }
  try {
    const current = await inspectStopOwnership(c, run);
    check(same(current.profile, owned.profile) && same(current.prior, owned.prior) &&
      same(proof(current.before.source), proof(owned.before.source)), 'retention_window_stop_ownership_changed');
    if (current.hasCron) await c.api.write('PUT', `${c.operator.worker}/schedules`, []);
    await ownCron(c, null);
  } catch { incomplete = true; }
  if (incomplete) gateError('retention_window_stop_incomplete_review_private_intent');
  const { profile, prior } = owned;
  const after = await inspect(c, profile, null, { expired: true, stopping: true, cleanup: true });
  check(same(proof(after.source), run.source), 'retention_window_source_changed');
  const result = { ...intent, profile, state: 'stopped', journalId: journalId(c.prepared, run.phase, 'stopped'), completedAt: c.now(),
    executionVersion: after.version, scansPaused: true, workerHardOff: true, queuePaused: true, quiescenceVerified: false, ownerReviewRequired: true };
  await appendJournal(c, result, after, { prior, review: false });
  await writeEvidence(join(output, 'result.json'), result);
  return { ...publicReceipt(run.phase, 'stopped'), quiescenceVerified: false, ownerReviewRequired: true };
}

export function argumentsFor(argv) {
  const commands = ['start-maintenance', 'finish-maintenance', 'start-operations', 'stop'];
  check(commands.includes(argv[0]), 'retention_window_invalid_command');
  const flags = ['--apply', '--quiescence-verified', '--headroom-reviewed'], options = {};
  const common = ['--environment', '--output-dir', '--manifest-dir'];
  const fields = { 'start-maintenance': ['--prepared', '--artifact-dir', '--headroom', '--until'],
    'finish-maintenance': ['--maintenance'], 'start-operations': ['--maintenance', '--finished', '--artifact-dir', '--headroom'], stop: ['--run'] };
  const starting = argv[0].startsWith('start-');
  for (let index = 1; index < argv.length; index++) {
    const key = argv[index];
    check([...common, ...fields[argv[0]], '--apply', ...(starting ? flags.slice(1) : [])].includes(key) && !Object.hasOwn(options, key), 'retention_window_invalid_arguments');
    options[key] = flags.includes(key) ? true : argv[++index];
    check(options[key] === true || (typeof options[key] === 'string' && options[key].length > 0 && !options[key].startsWith('--')), 'retention_window_invalid_arguments');
  }
  check(options['--apply'] === true && options['--environment'] === 'staging' && options['--output-dir'] &&
    fields[argv[0]].every(key => options[key]) && (!starting || flags.every(key => options[key] === true)), 'retention_window_explicit_staging_apply_required');
  if (options['--until']) check(/^[1-9][0-9]{0,12}$/.test(options['--until']) && integer(Number(options['--until'])), 'retention_window_invalid_deadline');
  return { command: argv[0], options };
}
export async function main(argv = process.argv.slice(2), env = process.env) {
  const { command, options: args } = argumentsFor(argv);
  const options = { preparedFile: args['--prepared'], maintenanceFile: args['--maintenance'], finishedFile: args['--finished'], runFile: args['--run'],
    artifactDir: args['--artifact-dir'], headroomFile: args['--headroom'], until: args['--until'] ? Number(args['--until']) : undefined,
    outputDir: args['--output-dir'], manifestDir: args['--manifest-dir'], quiescenceVerified: args['--quiescence-verified'] === true,
    headroomReviewed: args['--headroom-reviewed'] === true, env };
  const handler = { 'start-maintenance': startRetentionMaintenance, 'finish-maintenance': finishRetentionMaintenance,
    'start-operations': startRetentionOperations, stop: stopRetentionWindow }[command];
  console.log(JSON.stringify(await handler(options)));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    const code = ['retention_window_failed_cleanup_incomplete_review_private_intent', 'retention_window_stop_incomplete_review_private_intent'].includes(error?.code)
      ? error.code : 'retention_window_failed_review_private_intent_no_retry';
    console.error(JSON.stringify({ ok: false, code })); process.exitCode = 1;
  });
}
