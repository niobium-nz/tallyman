// Bounded closure only. Quiescence is a separate owner observation after Queue pause.
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { lstat } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { loadManifests, verifyArtifact } from '../release/artifact.mjs';
import { deploymentCredentials } from '../release/deploy.mjs';
import { RemoteOperations } from '../ops/control.mjs';
import { validateRepairInputs, inspectRepairWorker } from './resume.mjs';
import { validateRepairBudgets } from './repair-state.mjs';
import { validateCompletedQueueCohort } from './queue-workload.mjs';
import { queueCaptureBaselineDigest } from './queue-capture-baseline.mjs';
import { resolveFixtureRelease } from './release-record.mjs';
import { inspectFixtureQueue, setFixtureQueueDelivery } from './queue-control.mjs';
import { parseLostHintArm, lostHintArmId, lostHintDropId, lostHintAckId } from '../../src/db/lost-hint.ts';
import { gateError, privatePath, readPrivateJSON } from './private-files.mjs';
import { phaseJSONWriter } from './phase-evidence-writer.mjs';
const root = fileURLToPath(new URL('../..', import.meta.url)), CRON = '*/15 * * * *';
const check = (value, code = 'queue_close_mismatch') => { if (!value) gateError(code); };
const integer = value => Number.isSafeInteger(value) && value > 0;
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const queueCloseIds = preparedApprovalId => ({ beginIntent: `${preparedApprovalId}-queue-close-intent`,
  paused: `${preparedApprovalId}-queue-close-paused`, closed: `${preparedApprovalId}-queue-capture-closed` });
const EVENTS = { beginIntent: 'staging_fixture_queue_close_intent', paused: 'staging_fixture_queue_close_paused', closed: 'staging_fixture_queue_capture_closed' };
const INTENT_KEYS = ['schemaVersion','operation','state','createdAt','target','runId','preparedApprovalId','resumeJournalId',
  'artifactDigest','bytesDigest','activatedVersion','until','from','context','baselineDigest','baselineDeliveries','queueBefore'];
const PAUSED_KEYS = [...INTENT_KEYS,'queuePausedAt','completedAt','queueSnapshot','quiescenceVerified'];
async function outputDirectory(path, names) {
  check(typeof path === 'string' && path.length > 0, 'queue_close_private_output_required');
  const output = resolve(path); await privatePath(join(output, 'intent.json'), { createParent: true });
  const stat = await lstat(output);
  check(stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'private_output_directory_required');
  for (const name of names) {
    try { await lstat(join(output, name)); gateError('queue_close_output_exists'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return output;
}
async function contextFrom(value, options) {
  check(exact(value, ['prepared','claims','activation','resume','source']), 'queue_close_context_invalid');
  const { prepared, claims, activation, resume } = value;
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  check(typeof now === 'function' && integer(now()) && integer(resume?.completedAt) && now() >= resume.completedAt,
    'queue_close_clock_invalid');
  await validateRepairInputs(activation, claims, resume.createdAt);
  check(same(prepared, claims.prepared), 'queue_close_context_invalid');
  const artifact = await verifyArtifact({ artifactDir: options.artifactDir, context: prepared.request.release,
    lockfile: options.lockfile ?? join(root, 'package-lock.json') });
  check(artifact.artifactDigest === prepared.artifactDigest && artifact.bytesDigest === prepared.bytesDigest, 'queue_close_artifact_mismatch');
  const { state, peer } = await loadManifests(options.manifestDir ?? join(root, 'infra/environments'), 'staging');
  check(same(prepared.target, { environment: 'staging', workerName: state.workerName, databaseId: state.database.id,
    queueId: state.queue.id }), 'queue_close_target_mismatch');
  const env = options.env ?? process.env;
  check(!Object.keys(env).some(key => key.toUpperCase().startsWith('DATAFORSEO') && env[key] !== undefined), 'queue_close_provider_credentials_forbidden');
  const { accountId, token, ownerEmail } = deploymentCredentials(env), clientId = env.ACCESS_SERVICE_TOKEN_ID?.trim();
  check(clientId, 'queue_close_access_identity_missing');
  const api = options.api ?? new CloudflareAPI(token), operator = new RemoteOperations({ api, accountId, manifest: state, now });
  const source = await resolveFixtureRelease({ operator, release: prepared.request.release, bytesDigest: prepared.bytesDigest });
  check(same(value.source.release, source), 'queue_close_source_changed');
  return { prepared, claims, activation, resume, source: value.source, api, accountId, state, peer, ownerEmail, clientId, operator, now };
}
async function workerReadback(c, crons) {
  // This is owned pause/closure, not new workload admission. Sink drift
  // cannot justify leaving the dispatcher or Queue running. Final evidence
  // capture uses the strict default inspection independently.
  const result = await inspectRepairWorker(c, { crons, containmentOnly: true });
  return { observedAt: c.now(), latestVersion: result.version,
    deployments: [{ version_id: result.version, percentage: 100 }], settingsBindings: result.settingsBindings, versionBindings: result.bindings };
}
function beginIntentFrom(run) {
  const { queuePausedAt: _paused, completedAt: _completed, queueSnapshot: _queue, quiescenceVerified: _quiescence, ...intent } = run;
  return { ...intent, state: 'intent' };
}
function validatePaused(run) {
  check(exact(run, PAUSED_KEYS) && run.schemaVersion === 1 && run.operation === 'begin_staging_queue_capture_close' &&
    run.state === 'paused' && integer(run.createdAt) && integer(run.queuePausedAt) && integer(run.completedAt) &&
    run.createdAt <= run.queuePausedAt && run.queuePausedAt <= run.completedAt && run.quiescenceVerified === false &&
    /^[a-f0-9]{64}$/.test(run.baselineDigest), 'queue_close_run_invalid');
  const { prepared, activation, resume, claims } = run.context ?? {};
  check(prepared && activation && resume && claims && same(run.target, prepared.target) && run.runId === prepared.request.runId &&
    run.preparedApprovalId === prepared.approvalId && run.resumeJournalId === resume.journalId &&
    run.artifactDigest === prepared.artifactDigest && run.bytesDigest === prepared.bytesDigest &&
    run.activatedVersion === activation.activatedVersion && run.until === activation.until &&
    run.from === resume.createdAt * 1000 && run.createdAt >= resume.completedAt &&
    run.context.source?.worker?.observedAt >= resume.completedAt && run.context.source.worker.observedAt <= run.createdAt &&
    same(run.queueSnapshot, claims.queueSnapshot) && same(run.queueBefore, { ...claims.queueSnapshot, currentPaused: false }),
  'queue_close_run_linkage_invalid');
}
/** Read-only loader for finish and the private facts exporter. Never include operator/credentials in exported facts. */
export async function loadQueueCaptureContext(options) {
  const run = (await readPrivateJSON(options.runFile, 1048576)).value; validatePaused(run);
  const context = await contextFrom(run.context, options);
  check(run.completedAt <= context.now(), 'queue_close_clock_invalid');
  return { ...context, run };
}
const FIELDS = {
  configs: ['id','business_id','revision','config_json','source_commit','created_at'], keywords: ['id','config_id','term','series_key'],
  grid_points: ['config_id','point_index','row_index','column_index','latitude','longitude'],
  scans: ['id','business_id','config_id','schedule_slot','scheduled_at','budget_month','spend_phase','expected_jobs',
    'unit_reservation_microusd','reserved_microusd','state','created_at','deadline_at','finished_at'],
  jobs: ['id','scan_id','config_id','keyword_id','point_index','state','claim_token','lease_until','last_enqueued_at',
    'started_at','finished_at','paid_attempts','outcome','rank','observed_at','provider_task_id','provider_cost_microusd','error_code'],
  audit_events: ['id','event_type','subject_id','created_at','details_json'],
};
function rows(table, columns, where = '', order = 'id') {
  return `json((SELECT json_group_array(json_object(${columns.map(key => `'${key}',${key}`).join(',')}))
    FROM(SELECT ${columns.join(',')} FROM ${table}${where ? ` WHERE ${where}` : ''} ORDER BY ${order} LIMIT 5001)))`;
}
function captureQuery(c, accountingThrough) {
  const { prepared, claims, activation, resume, source } = c;
  const scans = 'IN(SELECT value FROM wanted_scans)', configs = 'IN(SELECT value FROM wanted_configs)';
  const armId = lostHintArmId(prepared.approvalId), markerIds = [prepared.approvalId, claims.profile.journalId,
    claims.claimReceipt.claimApprovalId, activation.approvalId, resume.journalId, armId, lostHintDropId(armId), lostHintAckId(armId)];
  const data = {
    configs: rows('configs', FIELDS.configs, `id ${configs}`), keywords: rows('keywords', FIELDS.keywords, `config_id ${configs}`),
    points: rows('grid_points', FIELDS.grid_points, `config_id ${configs}`, 'config_id,point_index'),
    scans: rows('scans', FIELDS.scans, `id ${scans}`), jobs: rows('jobs', FIELDS.jobs, `scan_id ${scans}`),
    audit: rows('audit_events', FIELDS.audit_events, `id IN(SELECT value FROM json_each(?)) OR subject_id ${scans}
      OR subject_id IN(SELECT id FROM jobs WHERE scan_id ${scans}) OR (subject_id=? AND event_type IN(
        'staging_fixture_prepared','staging_fixture_profile','staging_fixture_claims_prepared','staging_fixture_activated',
        'staging_fixture_queue_resume_intent','staging_fixture_loss_probe_armed'))
      OR (event_type='staging_fixture_loss_probe_armed' AND json_extract(details_json,'$.jobId') IN(SELECT id FROM jobs WHERE scan_id ${scans}))
      OR (event_type='release_record' AND subject_id='release'
        AND (id=? OR (json_extract(details_json,'$.deployedVersion')=? AND json_extract(details_json,'$.restoration.originalReleaseId')=?)))`),
    control: rows('operational_control', ['id','scans_paused','reason','updated_at']),
  };
  const extra = {
    businesses: rows('businesses', ['id','name','enabled'], 'id IN(SELECT value FROM wanted_businesses)'),
    recovery: rows('recovery_control', ['id','active','recovery_id','blocked_before','checkpoint_digest','updated_at']),
    phases: rows('spending_phases', ['id','cumulative_cap_microusd','enabled']),
    months: rows('monthly_budgets', ['month','cap_microusd','policy_revision'], '', 'month'),
    holds: rows('recovery_reservations', ['recovery_id','kind','group_key','amount_microusd','captured_at'], '', 'recovery_id,kind,group_key'),
    ledger: rows('scans', ['id','budget_month','spend_phase','reserved_microusd']),
    closure: rows('audit_events', FIELDS.audit_events, 'id IN(SELECT value FROM json_each(?)) OR (subject_id=? AND event_type IN(\'staging_fixture_queue_close_intent\',\'staging_fixture_queue_close_paused\',\'staging_fixture_queue_capture_closed\'))'),
    schedules: '(SELECT COUNT(*) FROM schedules)', enabledBusinesses: '(SELECT COUNT(*) FROM businesses WHERE enabled<>0)',
    unrelatedJobs: `(SELECT COUNT(*) FROM jobs WHERE state IN('pending','claimed','request_started') AND scan_id NOT ${scans})`,
    unrelatedScans: `(SELECT COUNT(*) FROM scans WHERE state IN('planned','running') AND id NOT ${scans})`,
    recoveredJobs: `(SELECT COUNT(*) FROM recovery_evidence WHERE job_id IN(SELECT id FROM jobs WHERE scan_id ${scans}))`,
    // Only qualified post-closure evidence includes this bounded index-backed
    // existence check. Safe pause/closure must not depend on its result.
    ...(accountingThrough === undefined ? {} : { accountingAnomaly: `(SELECT EXISTS(SELECT 1 FROM audit_events
      WHERE event_type='queue_unreserved_delivery' AND created_at>=? AND created_at<=?))` }),
  };
  const object = values => `json_object(${Object.entries(values).map(([key, value]) => `'${key}',${value}`).join(',')})`;
  return { sql: `WITH wanted_scans AS(SELECT value FROM json_each(?)),wanted_configs AS(SELECT value FROM json_each(?)),
    wanted_businesses AS(SELECT value FROM json_each(?)) SELECT json_object('rows',${object(data)},'extra',${object(extra)}) AS snapshot`,
  params: [JSON.stringify(prepared.scanIds), JSON.stringify(prepared.configIds), JSON.stringify(prepared.businessIds),
    JSON.stringify(markerIds), prepared.approvalId, source.release.originalId, prepared.request.release.versionId, source.release.originalId,
    JSON.stringify(Object.values(queueCloseIds(prepared.approvalId))), prepared.approvalId,
    ...(accountingThrough === undefined ? [] : [activation.createdAt, accountingThrough])] };
}
/** One bounded D1 snapshot; no pause, mutation or quiescence claim. */
export async function inspectQueueCaptureState(c, { paused, accountingThrough } = {}) {
  check(paused === undefined || typeof paused === 'boolean', 'queue_close_invalid_pause');
  check(accountingThrough === undefined || paused === true && Number.isSafeInteger(c.activation.createdAt) && c.activation.createdAt > 0 &&
    Number.isSafeInteger(accountingThrough) && accountingThrough >= c.resume.createdAt && accountingThrough >= c.activation.createdAt &&
    accountingThrough <= c.now(), 'queue_accounting_window_invalid');
  const query = captureQuery(c, accountingThrough), result = await c.operator.query(query.sql, query.params);
  check(result.length === 1 && typeof result[0].snapshot === 'string' && Buffer.byteLength(result[0].snapshot) <= 2097152,
    'queue_close_snapshot_unavailable');
  const raw = result[0].snapshot, snapshot = JSON.parse(raw), { rows: data, extra } = snapshot;
  check([...Object.values(data), ...Object.values(extra)].every(value => !Array.isArray(value) || value.length <= 5000),
    'queue_close_snapshot_limit');
  if (accountingThrough !== undefined) check(extra.accountingAnomaly === 0, 'queue_accounting_anomaly');
  await validateCompletedQueueCohort({ ...c, rows: data, now: c.now() });
  check(data.control.length === 1 && data.control[0].id === 1 &&
    (paused === undefined || data.control[0].scans_paused === Number(paused)) &&
    extra.recovery.length === 1 && extra.recovery[0].id === 1 && extra.recovery[0].active === 0 &&
    extra.recovery[0].blocked_before < c.prepared.request.scheduledAt && extra.enabledBusinesses === 2,
  'queue_close_controls_mismatch');
  const businesses = data.configs.map(row => JSON.parse(row.config_json).business).map(value => ({ id: value.id, name: value.name, enabled: 1 }));
  check(same(extra.businesses, businesses.sort((a, b) => a.id.localeCompare(b.id))), 'queue_close_business_mismatch');
  for (const key of ['schedules','unrelatedJobs','unrelatedScans','recoveredJobs']) check(extra[key] === 0, 'queue_close_unrelated_work');
  validateRepairBudgets(extra);
  return { rows: data, source: c.source, extra,
    baselineDeliveries: data.audit.filter(row => row.event_type === 'queue_delivery'),
    baselineDigest: queueCaptureBaselineDigest(data), snapshotDigest: hash(snapshot),
    guard: { sql: `SELECT CASE WHEN (${query.sql}) IS ? THEN 1 ELSE json_extract('queue_close_snapshot_changed','$') END`,
      params: [...query.params, raw] } };
}
function journal(c, phase, value, createdAt) {
  return { id: queueCloseIds(c.prepared.approvalId)[phase], event_type: EVENTS[phase], subject_id: c.prepared.approvalId,
    created_at: createdAt, details_json: JSON.stringify(value) };
}
function journalStatement(row) {
  return { sql: 'INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json) VALUES(?,?,?,?,?) RETURNING details_json',
    params: [row.id,row.event_type,row.subject_id,row.created_at,row.details_json] };
}
function sameJournalRows(actual, expected) {
  check(same(actual, [...expected].sort((a, b) => a.id.localeCompare(b.id))), 'queue_close_journal_changed');
}
function baselineMatches(snapshot, intent) {
  check(snapshot.baselineDigest === intent.baselineDigest && Array.isArray(intent.baselineDeliveries) &&
    intent.baselineDeliveries.every(row => snapshot.baselineDeliveries.some(current => same(row, current))), 'queue_close_cohort_changed');
}
async function current(c, { crons, paused, deliveryPaused, intent, journals = [] }) {
  const worker = await workerReadback(c, crons);
  const queue = await inspectFixtureQueue({ api: c.api, accountId: c.accountId, state: c.state, deliveryPaused });
  check(same(queue.stableConfig, c.claims.queueSnapshot.stableConfig), 'queue_close_queue_changed');
  const snapshot = await inspectQueueCaptureState(c, { paused });
  if (intent) baselineMatches(snapshot, intent);
  sameJournalRows(snapshot.extra.closure, journals);
  return { worker, queue, snapshot };
}
function confirmed(result, expected) {
  check(result?.results?.length === 1 && result.results[0].details_json === expected.details_json, 'queue_close_journal_unconfirmed');
}
/** D1 pause, owned Cron removal, then owned Queue pause. No Worker settings mutation. */
export async function beginQueueCaptureClose(options) {
  const writeEvidence = phaseJSONWriter({writer:options.phaseEvidenceWriter,phase:'oversized-close-begin',outputDir:options.outputDir});
  const armed = (await readPrivateJSON(options.armFile, 1048576)).value;
  const resume = (await readPrivateJSON(options.resumeFile, 262144)).value;
  check(exact(armed, ['schemaVersion','operation','state','createdAt','target','runId','stage','armId','arm','prepared','claims',
    'activation','source','artifactDigest','bytesDigest','activatedVersion','publication','proof','headroomReviewed','headroom',
    'queueSnapshot','queueDeliveryPaused','measurementGate','completedAt']) && armed.schemaVersion === 1 &&
    armed.operation === 'arm_staging_fixture_loss_probe' && armed.state === 'armed' && armed.stage === 'oversized' &&
    armed.queueDeliveryPaused === true && armed.measurementGate === 'not_evaluated' && armed.headroomReviewed === true &&
    integer(armed.createdAt) && integer(armed.completedAt) && armed.completedAt >= armed.createdAt &&
    armed.completedAt <= resume.createdAt, 'queue_close_arm_receipt_invalid');
  const arm = parseLostHintArm(armed.arm);
  check(armed.armId === lostHintArmId(armed.prepared.approvalId) && same(resume.proof?.lossProbe, { armId: armed.armId, arm }) &&
    same(armed.proof.lossProbe, resume.proof.lossProbe) && same(armed.target, armed.prepared.target) &&
    armed.artifactDigest === arm.artifactDigest && armed.bytesDigest === arm.bytesDigest &&
    armed.activatedVersion === arm.activatedVersion && armed.runId === arm.runId, 'queue_close_arm_linkage_invalid');
  const c = await contextFrom({ prepared: armed.prepared, claims: armed.claims, activation: armed.activation, resume,
    source: { release: armed.source, worker: null } }, options);
  c.source.worker = await workerReadback(c, [CRON]);
  const before = await current(c, { crons: [CRON], deliveryPaused: false });
  const output = await outputDirectory(options.outputDir, ['intent.json','result.json','database-result.json',
    'cron-intent.json','cron-result.json','queue-intent.json','queue-result.json']);
  const { prepared, claims, activation, source } = c, createdAt = c.now();
  const intent = { schemaVersion: 1, operation: 'begin_staging_queue_capture_close', state: 'intent', createdAt,
    target: prepared.target, runId: prepared.request.runId, preparedApprovalId: prepared.approvalId, resumeJournalId: resume.journalId,
    artifactDigest: prepared.artifactDigest, bytesDigest: prepared.bytesDigest, activatedVersion: activation.activatedVersion,
    until: activation.until, from: resume.createdAt * 1000, context: { prepared, claims, activation, resume, source },
    baselineDigest: before.snapshot.baselineDigest, baselineDeliveries: before.snapshot.baselineDeliveries, queueBefore: before.queue };
  await writeEvidence(join(output, 'intent.json'), intent);
  const ready = await current(c, { crons: [CRON], deliveryPaused: false, intent });
  const beginRow = journal(c, 'beginIntent', intent, createdAt);
  const result = await c.operator.batch([ready.snapshot.guard, journalStatement(beginRow), {
    sql: "UPDATE operational_control SET scans_paused=1,reason='queue_capture_close',updated_at=? WHERE id=1 RETURNING scans_paused",
    params: [createdAt],
  }]);
  confirmed(result[1], beginRow);
  check(result.at(-1)?.results?.length === 1 && result.at(-1).results[0].scans_paused === 1, 'queue_close_pause_unconfirmed');
  await writeEvidence(join(output, 'database-result.json'), { schemaVersion: 1, scansPaused: true, completedAt: c.now() });
  await current(c, { crons: [CRON], paused: true, deliveryPaused: false, intent, journals: [beginRow] });
  await writeEvidence(join(output, 'cron-intent.json'), { schemaVersion: 1, target: prepared.target,
    before: [{ cron: CRON }], requested: [], createdAt: c.now() });
  await current(c, { crons: [CRON], paused: true, deliveryPaused: false, intent, journals: [beginRow] });
  await c.api.write('PUT', `${c.operator.worker}/schedules`, []);
  await current(c, { crons: [], paused: true, deliveryPaused: false, intent, journals: [beginRow] });
  await writeEvidence(join(output, 'cron-result.json'), { schemaVersion: 1, schedules: [], completedAt: c.now() });
  let queuePausedAt;
  await setFixtureQueueDelivery({ api: c.api, accountId: c.accountId, state: c.state, paused: true,
    expected: before.queue.stableConfig,
    recordIntent: async value => {
      check(value.beforePaused === false && value.changed === true, 'queue_close_queue_already_paused');
      await writeEvidence(join(output, 'queue-intent.json'), value);
      await current(c, { crons: [], paused: true, deliveryPaused: false, intent, journals: [beginRow] });
    },
    recordResult: async value => {
      await current(c, { crons: [], paused: true, deliveryPaused: true, intent, journals: [beginRow] });
      queuePausedAt = c.now(); await writeEvidence(join(output, 'queue-result.json'), value);
    },
  });
  const final = await current(c, { crons: [], paused: true, deliveryPaused: true, intent, journals: [beginRow] });
  const completedAt = c.now();
  check(integer(queuePausedAt) && queuePausedAt >= createdAt && completedAt >= queuePausedAt, 'queue_close_clock_invalid');
  const paused = { ...intent, state: 'paused', queuePausedAt, completedAt, queueSnapshot: final.queue, quiescenceVerified: false };
  const pausedRow = journal(c, 'paused', paused, completedAt);
  const saved = await c.operator.batch([final.snapshot.guard, journalStatement(pausedRow)]); confirmed(saved.at(-1), pausedRow);
  await current(c, { crons: [], paused: true, deliveryPaused: true, intent, journals: [beginRow, pausedRow] });
  await writeEvidence(join(output, 'result.json'), paused);
  return paused;
}
/** No waiting loop. The owner must observe prior invocations finished after the first phase. */
export async function finishQueueCaptureClose(options) {
  const writeEvidence = phaseJSONWriter({writer:options.phaseEvidenceWriter,phase:'oversized-close-finish',outputDir:options.outputDir});
  check(options.quiescenceVerified === true && integer(options.quiescenceObservedAt), 'queue_close_quiescence_required');
  const c = await loadQueueCaptureContext(options), { run, prepared, activation, resume } = c;
  const observedAt = options.quiescenceObservedAt;
  check(observedAt > run.queuePausedAt && observedAt > run.completedAt && observedAt <= c.now(), 'queue_close_quiescence_time_invalid');
  const intent = beginIntentFrom(run), beginRow = journal(c, 'beginIntent', intent, intent.createdAt),
    pausedRow = journal(c, 'paused', run, run.completedAt), journals = [beginRow, pausedRow];
  const before = await current(c, { crons: [], paused: true, deliveryPaused: true, intent, journals });
  check(before.snapshot.rows.audit.every(row => row.created_at <= observedAt) &&
    before.snapshot.rows.control[0].updated_at <= observedAt, 'queue_close_quiescence_contradicted');
  const output = await outputDirectory(options.outputDir, ['intent.json','result.json']);
  await writeEvidence(join(output, 'intent.json'), { schemaVersion: 1, operation: 'finish_staging_queue_capture_close',
    state: 'intent', createdAt: c.now(), run, quiescenceVerified: true, quiescenceObservedAt: observedAt });
  const ready = await current(c, { crons: [], paused: true, deliveryPaused: true, intent, journals });
  check(same(ready.snapshot.rows, before.snapshot.rows), 'queue_close_quiescence_contradicted');
  const completedAt = c.now();
  check(completedAt >= observedAt, 'queue_close_clock_invalid');
  const close = { schemaVersion: 1, operation: 'close_staging_queue_capture', state: 'closed', target: prepared.target,
    runId: prepared.request.runId, preparedApprovalId: prepared.approvalId, resumeJournalId: resume.journalId,
    artifactDigest: prepared.artifactDigest, bytesDigest: prepared.bytesDigest, activatedVersion: activation.activatedVersion,
    until: activation.until, from: resume.createdAt * 1000, to: observedAt * 1000,
    queuePausedAt: run.queuePausedAt, quiescenceObservedAt: observedAt, quiescenceVerified: true,
    completedAt, queueSnapshot: ready.queue, schedules: [], worker: ready.worker };
  const closedRow = journal(c, 'closed', close, completedAt);
  const result = await c.operator.batch([ready.snapshot.guard, journalStatement(closedRow)]); confirmed(result.at(-1), closedRow);
  const after = await current(c, { crons: [], paused: true, deliveryPaused: true, intent, journals: [...journals, closedRow] });
  check(same(after.snapshot.rows, ready.snapshot.rows), 'queue_close_quiescence_contradicted');
  await writeEvidence(join(output, 'result.json'), close);
  return close;
}
export function argumentsFor(argv) {
  check(['begin','finish'].includes(argv[0]), 'invalid_queue_close_command');
  const options = {}, phase = argv[0], flags = phase === 'finish' ? ['--apply','--quiescence-verified'] : ['--apply'];
  const fields = ['--environment','--artifact-dir','--output-dir','--manifest-dir',
    ...(phase === 'begin' ? ['--arm','--resume'] : ['--run','--quiescence-observed-at'])];
  for (let index = 1; index < argv.length; index++) {
    const key = argv[index];
    check([...flags,...fields].includes(key) && !Object.hasOwn(options,key), 'invalid_queue_close_arguments');
    options[key] = flags.includes(key) ? true : argv[++index];
    check(options[key] === true || typeof options[key] === 'string' && options[key].length > 0 && !options[key].startsWith('--'),
      'invalid_queue_close_arguments');
  }
  check(flags.every(key => options[key] === true) && options['--environment'] === 'staging' &&
    fields.filter(key => key !== '--manifest-dir').every(key => options[key]), 'explicit_staging_queue_close_required');
  if (phase === 'finish') check(/^[1-9][0-9]{0,12}$/.test(options['--quiescence-observed-at']) &&
    integer(Number(options['--quiescence-observed-at'])), 'queue_close_quiescence_time_invalid');
  return { phase, options };
}
export async function main(argv = process.argv.slice(2), env = process.env) {
  const { phase, options: args } = argumentsFor(argv);
  const options = { artifactDir: args['--artifact-dir'], outputDir: args['--output-dir'], manifestDir: args['--manifest-dir'], env };
  if (phase === 'begin') await beginQueueCaptureClose({ ...options, armFile: args['--arm'], resumeFile: args['--resume'] });
  else await finishQueueCaptureClose({ ...options, runFile: args['--run'], quiescenceVerified: true,
    quiescenceObservedAt: Number(args['--quiescence-observed-at']) });
  console.log(JSON.stringify({ ok: true, operation: 'close_staging_queue_capture', phase,
    quiescenceVerified: phase === 'finish', measurementGate: 'not_evaluated' }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { console.error(JSON.stringify({ ok: false, operation: 'close_staging_queue_capture',
    code: 'queue_capture_close_failed_review_private_intent_no_retry',
    containment: 'inspect_current_ownership_before_separate_stop_and_queue_pause', measurementGate: 'not_evaluated' })); process.exitCode = 1; });
}
