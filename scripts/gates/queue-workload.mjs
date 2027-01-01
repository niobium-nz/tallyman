// Pure private evidence validation only. No APIs, D1 writes, gate eligibility or account authentication.
import { isDeepStrictEqual as same } from 'node:util';
import { capturedEvents, normalizeInvocations, verifyCapturedScenario } from './collect.mjs';
import { sha256 } from './evaluate.mjs';
import { gateError } from './private-files.mjs';
import { mentionsLogMarker } from './log-marker-text.mjs';
import { validateRepairInputs } from './resume.mjs';
import { canonicalRepairRows } from './repair-state.mjs';
import { prepareFixtureControl, buildFixtureActivation } from './activation.mjs';
import { resolveFixtureRelease } from './release-record.mjs';
import { queueCaptureBaselineDigest } from './queue-capture-baseline.mjs';
import { parseLostHintArm, publicationIdValid, lostHintArmId, lostHintDropId, lostHintAckId,
  LOST_HINT_ARM_EVENT, LOST_HINT_DROP_EVENT, LOST_HINT_ACK_EVENT } from '../../src/db/lost-hint.ts';
const EVENT = 'tallyman_queue_workload';
const check = (value, code = 'queue_workload_facts_mismatch') => { if (!value) gateError(code); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const seconds = value => Number.isSafeInteger(value) && value > 0;
const identity = value => typeof value === 'string' && value.length > 0 && value.trim() === value;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sorted = rows => [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
const inventory = rows => [...rows].sort((a, b) => a.name.localeCompare(b.name));
const AUDIT_KEYS = ['id', 'event_type', 'subject_id', 'created_at', 'details_json'];
const parse = row => { try { return JSON.parse(row.details_json); } catch { gateError('queue_workload_audit_invalid'); } };

/* Closed facts schema (seconds except close.from/to milliseconds):
 * {schemaVersion:1, operation:'capture_queue_loss_facts', capturedAt, target,
 *  prepared, claims, activation, resume, source, close, closure, rows}.
 * Existing receipts remain unchanged. rows contains complete cohort configs, keywords,
 * points, scans, jobs and relevant audit rows, plus the singleton operational control.
 * Audit coverage: preparation/profile/claims/activation/resume, selected+original release,
 * all cohort publications/deliveries/recovered claims and the one arm/drop/ack triple.
 * No deleted/truncated selection or outcome filtering is permitted by the future exporter.
 * source = {release:<resolveFixtureRelease result>, worker:<readback>};
 * readback = {observedAt, latestVersion, deployments:[{version_id,percentage}],
 *             settingsBindings, versionBindings} from actual operator API reads.
 * close = {schemaVersion:1, operation:'close_staging_queue_capture', state:'closed',
 *  target, runId, preparedApprovalId, resumeJournalId, artifactDigest, bytesDigest,
 *  activatedVersion, until, from, to, queuePausedAt, quiescenceObservedAt,
 *  quiescenceVerified:true, completedAt, queueSnapshot, schedules:[], worker:<readback>}.
 * Closing keeps the active Worker version unchanged while pausing D1 and Queue and
 * removing dispatcher Cron. Queue pause alone never proves old invocations ended.
 * The caller must obtain a fresh explicit owner quiescence observation after that pause.
 * closure = {beginIntent,paused,closed}: exact D1 audit rows for the three close
 * journals. Begin preserves baselineDeliveries; all must remain byte-for-byte in rows.
 * The shared baseline digest is rederived from immutable cohort rows, not trusted as a flag.
 * This checker cannot authenticate fabricated exports, source readbacks or attestations.
 */
function workerReadback(value, activation, earliest, latest) {
  check(exact(value, ['observedAt', 'latestVersion', 'deployments', 'settingsBindings', 'versionBindings']) &&
    seconds(value.observedAt) && value.observedAt >= earliest && value.observedAt <= latest &&
    value.latestVersion === activation.activatedVersion &&
    same(value.deployments, [{ version_id: activation.activatedVersion, percentage: 100 }]) &&
    Array.isArray(value.settingsBindings) && Array.isArray(value.versionBindings), 'queue_workload_version_mismatch');
  const expected = activation.profile.bindingsAfter.map(binding => binding.name === 'SCANS_ENABLED' ? { ...binding, text: 'true' } : binding);
  for (const bindings of [expected, value.settingsBindings, value.versionBindings]) {
    check(bindings.length > 0 && new Set(bindings.map(binding => binding.name)).size === bindings.length &&
      bindings.every(binding => object(binding) && identity(binding.name) && identity(binding.type)) &&
      !bindings.some(binding => binding.name.toUpperCase().startsWith('DATAFORSEO')), 'queue_workload_bindings_invalid');
    const text = name => bindings.find(binding => binding.name === name && binding.type === 'plain_text')?.text;
    check(text('ENVIRONMENT') === 'staging' && text('PROVIDER_MODE') === 'fixture' && text('LOCAL_IDENTITY') === 'false' &&
      text('SCANS_ENABLED') === 'true' && text('FIXTURE_SCENARIO') === 'oversized' &&
      text('APPLICATION_VERSION') === activation.request.release.commit && text('STAGING_BENCHMARK_UNTIL') === String(activation.until) &&
      !bindings.some(binding => binding.name === 'RECOVERY_LOCK' &&
        (binding.type !== 'plain_text' || !['', 'clear'].includes(binding.text))), 'queue_workload_bindings_invalid');
    check(same(inventory(bindings), inventory(expected)), 'queue_workload_binding_drift');
  }
}
async function validateFacts(facts, scenario, now, completionOnly = false) {
  check(exact(facts, ['schemaVersion', 'operation', 'capturedAt', 'target', 'prepared', 'claims', 'activation', 'resume', 'source', 'close', 'closure', 'rows']) &&
    facts.schemaVersion === 1 && facts.operation === 'capture_queue_loss_facts' && seconds(facts.capturedAt) && facts.capturedAt * 1000 <= now);
  const { prepared, claims, activation, resume, source, close, rows } = facts;
  await validateRepairInputs(activation, claims, resume?.createdAt);
  check(same(prepared, claims.prepared) && same(facts.target, prepared.target));
  const { batch } = await prepareFixtureControl({ prepared, now: activation.expected.activatedAt, until: activation.until, cpuSnapshot: null });
  const active = await buildFixtureActivation({ prepared, claimReceipt: claims.claimReceipt,
    now: activation.expected.activatedAt, until: activation.until, cpuSnapshot: null });
  check(exact(resume, ['schemaVersion', 'operation', 'state', 'createdAt', 'target', 'runId', 'stage', 'preparedApprovalId',
    'activationApprovalId', 'claimApprovalId', 'artifactDigest', 'bytesDigest', 'activatedVersion', 'until', 'journalId', 'proof',
    'queueSnapshot', 'headroomReviewed', 'headroom', 'measurementGate', 'quiescenceVerified', 'completedAt', 'queuePaused',
    'scansPaused', 'workerHardOff', 'recoveredJobs']) && resume.schemaVersion === 1 &&
    resume.operation === 'resume_staging_fixture_delivery' && resume.state === 'resumed' && resume.stage === 'oversized' &&
    resume.runId === prepared.request.runId && same(resume.target, prepared.target) && resume.preparedApprovalId === prepared.approvalId &&
    resume.activationApprovalId === activation.approvalId && resume.claimApprovalId === claims.claimReceipt.claimApprovalId &&
    resume.artifactDigest === prepared.artifactDigest && resume.bytesDigest === prepared.bytesDigest &&
    resume.activatedVersion === activation.activatedVersion && resume.until === activation.until &&
    resume.journalId === `${prepared.approvalId}-queue-resume` && same(resume.queueSnapshot, claims.queueSnapshot) &&
    resume.headroomReviewed === true && resume.measurementGate === 'not_evaluated' && resume.quiescenceVerified === false &&
    resume.queuePaused === false && resume.scansPaused === false && resume.workerHardOff === false && resume.recoveredJobs === 25 &&
    seconds(resume.createdAt) && resume.createdAt >= activation.completedAt && seconds(resume.completedAt) && resume.completedAt >= resume.createdAt);
  check(exact(source, ['release', 'worker']));
  if (!completionOnly) {
    check(exact(close, ['schemaVersion', 'operation', 'state', 'target', 'runId',
      'preparedApprovalId', 'resumeJournalId', 'artifactDigest', 'bytesDigest', 'activatedVersion', 'until', 'from', 'to',
      'queuePausedAt', 'quiescenceObservedAt', 'quiescenceVerified', 'completedAt', 'queueSnapshot', 'schedules', 'worker']) &&
      close.schemaVersion === 1 && close.operation === 'close_staging_queue_capture' && close.state === 'closed' &&
      same(close.target, prepared.target) && close.runId === prepared.request.runId && close.preparedApprovalId === prepared.approvalId &&
      close.resumeJournalId === resume.journalId && close.artifactDigest === prepared.artifactDigest && close.bytesDigest === prepared.bytesDigest &&
      close.activatedVersion === activation.activatedVersion && close.until === activation.until &&
      close.from === resume.createdAt * 1000 && close.from === scenario.from && close.to === scenario.to &&
      close.to === close.quiescenceObservedAt * 1000 && close.quiescenceVerified === true &&
      seconds(close.queuePausedAt) && close.queuePausedAt >= resume.completedAt && seconds(close.quiescenceObservedAt) &&
      close.quiescenceObservedAt > close.queuePausedAt && seconds(close.completedAt) && close.completedAt >= close.quiescenceObservedAt &&
      close.completedAt <= facts.capturedAt && same(close.queueSnapshot, claims.queueSnapshot) && same(close.schedules, []),
    'queue_workload_closure_invalid');
    workerReadback(close.worker, activation, close.quiescenceObservedAt, close.completedAt);
    validateClosure(facts);
  }
  workerReadback(source.worker, activation, resume.completedAt, completionOnly ? facts.capturedAt : close.queuePausedAt);
  check(scenario.versionId === activation.activatedVersion && scenario.workerName === prepared.target.workerName,
    'queue_workload_version_mismatch');
  check(exact(rows, ['configs', 'keywords', 'points', 'scans', 'jobs', 'audit', 'control']) &&
    Object.values(rows).every(values => Array.isArray(values) && values.length <= 5000) && rows.jobs.length === 100 && rows.scans.length === 2);
  check(rows.control.length === 1 && exact(rows.control[0], ['id', 'scans_paused', 'reason', 'updated_at']) &&
    rows.control[0].id === 1 && (completionOnly ? [0, 1].includes(rows.control[0].scans_paused) : rows.control[0].scans_paused === 1) && typeof rows.control[0].reason === 'string' &&
    seconds(rows.control[0].updated_at) && rows.control[0].updated_at <= facts.capturedAt &&
    (completionOnly || rows.control[0].updated_at >= resume.completedAt && rows.control[0].updated_at <= close.quiescenceObservedAt), 'queue_workload_not_closed');
  const audit = new Map();
  for (const row of rows.audit) {
    check(exact(row, AUDIT_KEYS) && identity(row.id) && identity(row.subject_id) && identity(row.event_type) &&
      seconds(row.created_at) && row.created_at <= facts.capturedAt && typeof row.details_json === 'string' &&
      Buffer.byteLength(row.details_json) <= 262144 && !audit.has(row.id), 'queue_workload_audit_invalid');
    audit.set(row.id, row);
  }
  const releaseRows = rows.audit.filter(row => row.event_type === 'release_record' && row.subject_id === 'release');
  const resolved = await resolveFixtureRelease({ release: prepared.request.release, bytesDigest: prepared.bytesDigest,
    operator: { query: async (_sql, params) => releaseRows.filter(row => params.length === 1 ? row.id === params[0] :
      parse(row).deployedVersion === params[0] && parse(row).restoration?.originalReleaseId === params[1]).map(({ id, details_json }) => ({ id, details_json })) } });
  check(same(source.release, resolved) && releaseRows.length === new Set([resolved.recordId, resolved.originalId]).size);
  const used = new Set(releaseRows.map(row => row.id));
  const marker = (id, event_type, subject_id, created_at, details) => {
    const row = audit.get(id);
    check(same(row, { id, event_type, subject_id, created_at, details_json: typeof details === 'string' ? details : JSON.stringify(details) }),
      'queue_workload_marker_mismatch'); used.add(id); return row;
  };
  marker(batch.approvalId, 'staging_fixture_prepared', batch.approvalId, prepared.createdAt, batch.statements[0].params.at(-1));
  const { bindingsAfter: _bindings, ...profileRecord } = claims.profile;
  marker(claims.profile.journalId, 'staging_fixture_profile', batch.approvalId, claims.profile.completedAt, profileRecord);
  marker(claims.claimReceipt.claimApprovalId, 'staging_fixture_claims_prepared', batch.approvalId, claims.claimReceipt.claimedAt, claims.claimReceipt);
  marker(active.approvalId, 'staging_fixture_activated', batch.approvalId, activation.expected.activatedAt, active.statements[0].params.at(-1));
  const { completedAt: _completed, queuePaused: _queue, scansPaused: _paused, workerHardOff: _hard, recoveredJobs: _jobs, ...resumeIntent } = resume;
  marker(resume.journalId, 'staging_fixture_queue_resume_intent', batch.approvalId, resume.createdAt, { ...resumeIntent, state: 'intent' });
  return { ...facts, batch, audit, used, marker };
}
function durableEvidence(context) {
  const { prepared, claims, activation, resume, close, rows, batch, audit, used, marker } = context;
  const observedAt = close?.quiescenceObservedAt ?? context.capturedAt, finishedBy = close?.queuePausedAt ?? context.capturedAt;
  const base = canonicalRepairRows(batch, prepared, new Map());
  for (const key of ['configs', 'keywords', 'points']) check(same(sorted(rows[key]), sorted(base[key])), 'queue_workload_config_mismatch');
  const jobs = new Map(), publications = new Map(), deliveries = new Map(), recovered = new Map();
  for (const expected of base.jobs) {
    const matches = rows.jobs.filter(row => row.id === expected.id); check(matches.length === 1, 'queue_workload_cohort_mismatch');
    const row = matches[0];
    check(publicationIdValid(row.claim_token) && row.state === 'unknown' && row.error_code === 'response_too_large' &&
      row.paid_attempts === 1 && seconds(row.started_at) && seconds(row.finished_at) && row.finished_at >= row.started_at &&
      row.started_at >= resume.createdAt && row.finished_at <= finishedBy && row.lease_until === row.started_at + 120 &&
      (row.last_enqueued_at === null || seconds(row.last_enqueued_at)), 'queue_workload_outcome_mismatch');
    check(same(row, { ...expected, state: 'unknown', error_code: 'response_too_large', paid_attempts: 1,
      claim_token: row.claim_token, lease_until: row.lease_until, started_at: row.started_at, finished_at: row.finished_at,
      last_enqueued_at: row.last_enqueued_at }), 'queue_workload_outcome_mismatch');
    jobs.set(row.id, row);
  }
  check(new Set([...jobs.values()].map(row => row.claim_token)).size === 100, 'queue_workload_reused_attempt');
  for (const expected of base.scans) {
    const matches = rows.scans.filter(row => row.id === expected.id); check(matches.length === 1);
    const row = matches[0], children = [...jobs.values()].filter(job => job.scan_id === row.id);
    check(children.length === row.expected_jobs && children.every(job => job.finished_at < row.deadline_at) &&
      (row.state === 'partial' && seconds(row.finished_at) &&
        row.finished_at >= Math.max(...children.map(job => job.finished_at)) && row.finished_at <= observedAt) &&
      same(row, { ...expected, state: row.state, finished_at: row.finished_at }), 'queue_workload_scan_mismatch');
  }
  const originalClaims = new Map(claims.claimReceipt.claims.map(claim => [claim.jobId, claim]));
  for (const row of rows.audit) {
    if (used.has(row.id) || [LOST_HINT_ARM_EVENT, LOST_HINT_DROP_EVENT, LOST_HINT_ACK_EVENT].includes(row.event_type)) continue;
    check(jobs.has(row.subject_id) && row.created_at >= activation.expected.activatedAt && row.created_at <= observedAt,
      'queue_workload_audit_scope');
    const value = parse(row);
    if (row.event_type === 'queue_publication') {
      check(publicationIdValid(row.id) && exact(value, ['estimatedOps', 'status']) && value.estimatedOps === 3 && value.status === 'published',
        'queue_workload_publication_invalid');
      const values = publications.get(row.subject_id) ?? []; values.push(row); publications.set(row.subject_id, values);
      check(values.length <= 4, 'queue_workload_publication_limit');
    } else if (row.event_type === 'queue_delivery') {
      check(publicationIdValid(row.id) && exact(value, ['estimatedOps', 'publicationId']) && value.estimatedOps === 2 &&
        publicationIdValid(value.publicationId) && row.created_at >= resume.createdAt, 'queue_workload_delivery_invalid');
      deliveries.set(row.id, { ...row, publicationId: value.publicationId });
    } else if (row.event_type === 'claim_recovered') {
      const claim = originalClaims.get(row.subject_id);
      check(claim && !recovered.has(claim.jobId) && row.id === `claim-recovered:${claim.jobId}:${claim.token}` &&
        row.created_at >= claim.leaseUntil && row.created_at <= resume.createdAt && same(value,
        { schemaVersion: 1, claimToken: claim.token, leaseUntil: claim.leaseUntil, recoveredAt: row.created_at }),
      'queue_workload_recovery_invalid'); recovered.set(claim.jobId, row);
    } else gateError('queue_workload_unrecognized_audit');
    used.add(row.id);
  }
  check(recovered.size === 25 && publications.size === 100, 'queue_workload_publication_missing');
  for (const job of jobs.values()) {
    const values = publications.get(job.id);
    check(values?.length && (job.last_enqueued_at === null || values.some(row => row.created_at === job.last_enqueued_at)) &&
      values.every(row => row.created_at <= job.started_at && (!recovered.has(job.id) || row.created_at >= recovered.get(job.id).created_at)),
    'queue_workload_publication_order');
  }
  for (const delivery of deliveries.values()) {
    const published = publications.get(delivery.subject_id)?.find(row => row.id === delivery.publicationId);
    check(published && published.created_at <= delivery.created_at, 'queue_workload_delivery_attribution');
  }
  const armId = lostHintArmId(prepared.approvalId), armRow = audit.get(armId);
  check(armRow, 'queue_workload_arm_missing');
  let arm; try { arm = parseLostHintArm(parse(armRow)); } catch { gateError('queue_workload_arm_invalid'); }
  check(arm.jobId === [...originalClaims.keys()].sort()[0] && arm.scanId === jobs.get(arm.jobId)?.scan_id &&
    arm.runId === prepared.request.runId && arm.preparedApprovalId === prepared.approvalId && arm.activationApprovalId === activation.approvalId &&
    arm.profileJournalId === claims.profile.journalId && arm.commit === prepared.request.release.commit &&
    arm.artifactDigest === prepared.artifactDigest && arm.bytesDigest === prepared.bytesDigest &&
    arm.sourceVersion === prepared.request.release.versionId && arm.activatedVersion === activation.activatedVersion &&
    arm.armedAt >= activation.completedAt && arm.armedAt <= resume.createdAt &&
    arm.until === Math.min(activation.until, ...batch.expected.scans.map(scan => scan.deadlineAt)) &&
    arm.until - arm.armedAt > 7200 && same(resume.proof?.lossProbe, { armId, arm }), 'queue_workload_arm_mismatch');
  marker(armId, LOST_HINT_ARM_EVENT, prepared.approvalId, arm.armedAt, arm);
  const originals = publications.get(arm.jobId).filter(row => row.created_at <= arm.armedAt);
  check(originals.length === 1 && originals[0].id === arm.publicationId && originals[0].created_at === arm.publishedAt,
    'queue_workload_original_publication_mismatch');
  check(publications.get(arm.jobId).some(row => row.created_at === jobs.get(arm.jobId).last_enqueued_at), 'queue_workload_armed_enqueue_missing');
  const dropId = lostHintDropId(armId), ackId = lostHintAckId(armId), dropRow = audit.get(dropId), ackRow = audit.get(ackId);
  check(dropRow && ackRow, 'queue_workload_ack_missing');
  const drop = parse(dropRow), ack = parse(ackRow);
  check(exact(drop, ['schemaVersion', 'armId', 'publicationId', 'deliveryId', 'token', 'attemptedAt']) &&
    drop.schemaVersion === 1 && drop.armId === armId && drop.publicationId === arm.publicationId && publicationIdValid(drop.deliveryId) &&
    publicationIdValid(drop.token) && seconds(drop.attemptedAt) && drop.attemptedAt >= resume.createdAt &&
    exact(ack, ['schemaVersion', 'armId', 'dropId', 'publicationId', 'deliveryId', 'token', 'ackedAt']) &&
    same(ack, { schemaVersion: 1, armId, dropId, publicationId: drop.publicationId, deliveryId: drop.deliveryId,
      token: drop.token, ackedAt: ack.ackedAt }) && seconds(ack.ackedAt) && ack.ackedAt >= drop.attemptedAt &&
    ack.ackedAt < jobs.get(arm.jobId).started_at && jobs.get(arm.jobId).finished_at < arm.until &&
    deliveries.get(drop.deliveryId)?.subject_id === arm.jobId && deliveries.get(drop.deliveryId)?.publicationId === arm.publicationId &&
    deliveries.get(drop.deliveryId)?.created_at <= drop.attemptedAt, 'queue_workload_drop_mismatch');
  marker(dropId, LOST_HINT_DROP_EVENT, arm.jobId, drop.attemptedAt, drop);
  marker(ackId, LOST_HINT_ACK_EVENT, arm.jobId, ack.ackedAt, ack);
  for (const job of jobs.values()) {
    check([...deliveries.values()].some(delivery => delivery.subject_id === job.id && delivery.created_at <= job.started_at &&
      (job.id !== arm.jobId || delivery.publicationId !== arm.publicationId && publications.get(job.id).some(publication =>
        publication.id === delivery.publicationId && publication.created_at >= arm.publishedAt + 3600 && publication.created_at >= ack.ackedAt))),
    'queue_workload_provider_delivery_missing');
  }
  check(used.size === audit.size, 'queue_workload_extra_audit');
  return { ...context, jobs, publications, deliveries, armId, arm, dropId, drop, ackId, ack };
}
/** Pure completed-cohort validation for begin/finish closure. It asserts neither Queue
 * pause nor quiescence. The caller separately verifies external ownership/controls and
 * uses its exact D1 snapshot as a mutation guard. Control may be 0 or 1 during closure.
 * Closure journal events are deliberately outside rows.audit's cohort selection. */
export async function validateCompletedQueueCohort({ prepared, claims, activation, resume, source, rows, now }) {
  check(seconds(now));
  const facts = { schemaVersion: 1, operation: 'capture_queue_loss_facts', capturedAt: now,
    target: prepared?.target, prepared, claims, activation, resume, source, close: null, closure: null, rows };
  return durableEvidence(await validateFacts(facts,
    { versionId: activation?.activatedVersion, workerName: prepared?.target?.workerName }, now * 1000, true));
}
/** Full exported-facts consistency. Provenance and original-byte integrity remain caller responsibilities. */
export async function validateQueueLossFacts(facts, { now = Date.now() } = {}) {
  return durableEvidence(await validateFacts(facts, { versionId: facts?.activation?.activatedVersion,
    workerName: facts?.target?.workerName, from: facts?.close?.from, to: facts?.close?.to }, now));
}

function eventIdentity(event, scenario) {
  const metadata = event?.$metadata, worker = event?.$workers;
  check(object(metadata) && ['cf-worker-event', 'cf-worker-log'].includes(metadata.type) && identity(metadata.id) && identity(metadata.requestId) &&
    worker?.scriptName === scenario.workerName && worker?.scriptVersion?.id === scenario.versionId && worker?.eventType === 'queue' &&
    Number.isSafeInteger(event.timestamp) && event.timestamp >= scenario.from && event.timestamp <= scenario.to &&
    (!Object.hasOwn(worker, 'requestId') || worker.requestId === metadata.requestId), 'queue_workload_event_identity');
  check((!Object.hasOwn(worker, 'truncated') || worker.truncated === false) && !Object.hasOwn(metadata, 'error') &&
    metadata.level !== 'error' && (!Object.hasOwn(worker, 'outcome') || worker.outcome === 'ok'), 'queue_workload_capture_error');
}
function payload(source) {
  let value = source;
  if (typeof source === 'string') {
    try { value = JSON.parse(source); } catch { check(!mentionsLogMarker(source, EVENT), 'queue_workload_invalid_log'); return null; }
  } else check(object(source), 'queue_workload_invalid_log_source');
  if (!object(value) || value.event !== EVENT) {
    check(!mentionsLogMarker(source, EVENT) && !JSON.stringify(value)?.includes(EVENT), 'queue_workload_wrapped_log'); return null;
  }
  if (typeof source === 'string') check(JSON.stringify(value) === source, 'queue_workload_invalid_log');
  check(exact(value, ['event', 'schemaVersion', 'profile', 'applicationVersion', 'benchmarkUntil', 'at', 'kind', 'completed', 'batchSize',
    'jobId', 'scanId', 'publicationId', 'deliveryId', 'attemptId', 'armId', 'dropId', 'ackId', 'providerCalls', 'outcomeSaved',
    'resultState', 'errorCode', 'reason']) && value.schemaVersion === 1 && value.profile === 'oversized' && value.batchSize === 1 &&
    value.completed === true && value.reason === null && seconds(value.at) &&
    ['provider_result', 'loss_probe_ack', 'suppressed_original_ack', 'terminal_ack'].includes(value.kind), 'queue_workload_nonqualifying_log');
  return value;
}

/** Derive semantic coverage, retaining every actual invocation. This is not gate eligibility.
 * rawProofSha256/factsProofSha256 identify the separately saved private byte streams;
 * derivation alone does not authenticate those files. verifyQueueWorkload below rehashes
 * both supplied byte streams and reparses them before independently deriving the receipt.
 */
export async function deriveQueueWorkload(raw, facts, { rawProofSha256, factsProofSha256, now = Date.now() } = {}) {
  check(digest(rawProofSha256) && digest(factsProofSha256), 'queue_workload_hash_required');
  const events = capturedEvents(raw, now), scenario = raw.scenario;
  check(scenario.id === 'queue_over_limit' && scenario.expectedInvocations === 'observed', 'queue_workload_observed_plan_required');
  const samples = normalizeInvocations(events, scenario), context = durableEvidence(await validateFacts(facts, scenario, now));
  const { jobs, publications, deliveries, activation, prepared, arm, armId, drop, dropId, ack, ackId } = context;
  const invocations = new Map(), logs = new Map();
  for (const event of events) {
    eventIdentity(event, scenario);
    if (event.$metadata.type === 'cf-worker-event') {
      check(!invocations.has(event.$metadata.requestId), 'queue_workload_ambiguous_invocation');
      invocations.set(event.$metadata.requestId, event);
    }
  }
  for (const event of events) {
    if (event.$metadata.type !== 'cf-worker-log') continue;
    const requestId = event.$metadata.requestId;
    check(invocations.has(requestId), 'queue_workload_unmatched_log');
    const value = payload(event.source); if (!value) continue;
    check(!logs.has(requestId), 'queue_workload_ambiguous_log'); logs.set(requestId, { event, value });
  }
  const outcomes = new Set(), deliveryIds = new Set(), result = [];
  const workload = { maximumInvocations: 0, partialInvocations: 0, idleInvocations: 0,
    providerOutcomes: 0, lossProbeAcks: 0, suppressedOriginalAcks: 0, terminalAcks: 0 };
  for (const [requestId, invocation] of invocations) {
    const log = logs.get(requestId); check(log, 'queue_workload_missing_log');
    const value = log.value, job = jobs.get(value.jobId), delivery = deliveries.get(value.deliveryId);
    const publication = publications.get(value.jobId)?.find(row => row.id === value.publicationId);
    check(job && value.scanId === job.scan_id && publication && delivery && !deliveryIds.has(value.deliveryId) &&
      delivery.subject_id === job.id && delivery.publicationId === publication.id && value.at >= delivery.created_at &&
      value.at * 1000 >= scenario.from && value.at * 1000 <= scenario.to && value.at < activation.until &&
      value.applicationVersion === prepared.request.release.commit &&
      value.benchmarkUntil === activation.until, 'queue_workload_delivery_mismatch');
    deliveryIds.add(value.deliveryId);
    const armed = job.id === arm.jobId;
    check(value.armId === (armed ? armId : null) || value.kind === 'terminal_ack' && value.armId === null, 'queue_workload_arm_attribution');
    if (value.kind === 'provider_result') {
      check(value.providerCalls === 1 && value.outcomeSaved === true && value.resultState === 'unknown' &&
        value.errorCode === 'response_too_large' && value.attemptId === job.claim_token && value.dropId === null && value.ackId === null &&
        !outcomes.has(job.id) && delivery.created_at <= job.started_at && value.at >= job.finished_at &&
        (!armed || publication.id !== arm.publicationId && publication.created_at >= arm.publishedAt + 3600 &&
          publication.created_at >= ack.ackedAt && job.started_at >= publication.created_at), 'queue_workload_provider_mismatch');
      outcomes.add(job.id); workload.providerOutcomes++; workload.maximumInvocations++;
    } else {
      check(value.providerCalls === 0 && value.outcomeSaved === false && value.attemptId === null && value.resultState === null &&
        value.errorCode === null, 'queue_workload_ack_has_provider_work');
      if (value.kind === 'loss_probe_ack') {
        check(armed && publication.id === arm.publicationId && value.deliveryId === drop.deliveryId &&
          value.dropId === dropId && value.ackId === ackId && value.at >= ack.ackedAt, 'queue_workload_loss_ack_mismatch');
        workload.lossProbeAcks++;
      } else {
        check(value.dropId === null && value.ackId === null, 'queue_workload_duplicate_drop_fields');
        if (value.kind === 'suppressed_original_ack') {
          check(armed && publication.id === arm.publicationId, 'queue_workload_original_duplicate_mismatch'); workload.suppressedOriginalAcks++;
        } else {
          check((!armed || publication.id !== arm.publicationId) && value.at >= job.finished_at,
            'queue_workload_terminal_duplicate_mismatch'); workload.terminalAcks++;
        }
      }
      workload.partialInvocations++;
    }
    result.push({ id: sha256(requestId), invocationEventSha256: sha256(invocation.$metadata.id), workloadEventSha256: sha256(log.event.$metadata.id),
      at: invocation.timestamp, workloadAt: log.event.timestamp, kind: value.kind, classification: value.kind === 'provider_result' ? 'maximum' : 'partial',
      jobSha256: sha256(job.id), publicationSha256: sha256(publication.id), deliverySha256: sha256(delivery.id),
      attemptSha256: value.attemptId === null ? null : sha256(value.attemptId) });
  }
  check(outcomes.size === 100 && workload.lossProbeAcks === 1 && deliveryIds.size === deliveries.size && deliveries.size === invocations.size,
    'queue_workload_coverage_incomplete');
  result.sort((a, b) => a.id.localeCompare(b.id));
  return { schemaVersion: 1, operation: 'verify_queue_loss_workload', source: 'cloudflare_workers_logs_and_private_d1_export',
    scope: 'oversized_provider_and_loss_probe_only', rawProofSha256, factsProofSha256, artifactDigest: prepared.artifactDigest,
    bytesDigest: prepared.bytesDigest, commit: prepared.request.release.commit, scenarioId: scenario.id, workerName: scenario.workerName,
    versionId: scenario.versionId, from: scenario.from, to: scenario.to, expectedInvocations: samples.length, workload, invocations: result };
}

/** Caller boundary: hashes cover exact original file bytes, never a reconstructed serialization.
 * A valid hash is integrity linkage, not evidence that a person did not fabricate the capture.
 */
export async function verifyQueueWorkload(raw, facts, receipt, scenario, { rawBytes, factsBytes, now = Date.now() } = {}) {
  check((typeof rawBytes === 'string' || Buffer.isBuffer(rawBytes)) && (typeof factsBytes === 'string' || Buffer.isBuffer(factsBytes)),
    'queue_workload_original_bytes_required');
  let parsedRaw, parsedFacts;
  try { parsedRaw = JSON.parse(rawBytes.toString()); parsedFacts = JSON.parse(factsBytes.toString()); }
  catch { gateError('queue_workload_original_bytes_invalid'); }
  check(same(raw, parsedRaw) && same(facts, parsedFacts), 'queue_workload_original_bytes_mismatch');
  const rawProofSha256 = sha256(rawBytes), factsProofSha256 = sha256(factsBytes);
  const derived = await deriveQueueWorkload(parsedRaw, parsedFacts, { rawProofSha256, factsProofSha256, now });
  check(same(receipt, derived), 'queue_workload_receipt_mismatch');
  check(scenario?.handler === 'queue' && scenario.rawProofSha256 === rawProofSha256 &&
    same(scenario.workload, Object.fromEntries(['maximumInvocations', 'partialInvocations', 'idleInvocations'].map(key => [key, derived.workload[key]]))), 'queue_workload_scenario_mismatch');
  verifyCapturedScenario(parsedRaw, scenario, now);
  return true;
}

// Separate closure journal rows preserve actual D1 serialization, never substitute counters.
function validateClosure(facts) {
  const { prepared, claims, activation, resume, source, close, closure } = facts;
  check(exact(closure, ['beginIntent', 'paused', 'closed']), 'queue_workload_closure_journal_missing');
  const row = (value, suffix, eventType) => {
    check(exact(value, AUDIT_KEYS) && value.id === `${prepared.approvalId}-${suffix}` &&
      value.event_type === eventType && value.subject_id === prepared.approvalId && seconds(value.created_at) &&
      typeof value.details_json === 'string' && Buffer.byteLength(value.details_json) <= 1048576, 'queue_workload_closure_journal_invalid');
    const details = parse(value);
    check(value.details_json === JSON.stringify(details), 'queue_workload_closure_journal_invalid');
    return details;
  };
  const intent = row(closure.beginIntent, 'queue-close-intent', 'staging_fixture_queue_close_intent');
  check(exact(intent, ['schemaVersion', 'operation', 'state', 'createdAt', 'target', 'runId', 'preparedApprovalId', 'resumeJournalId',
    'artifactDigest', 'bytesDigest', 'activatedVersion', 'until', 'from', 'context', 'baselineDigest', 'baselineDeliveries', 'queueBefore']) &&
    intent.schemaVersion === 1 && intent.operation === 'begin_staging_queue_capture_close' && intent.state === 'intent' &&
    seconds(intent.createdAt) && intent.createdAt >= resume.completedAt && intent.createdAt <= close.queuePausedAt &&
    same(intent.target, prepared.target) && intent.runId === prepared.request.runId && intent.preparedApprovalId === prepared.approvalId &&
    intent.resumeJournalId === resume.journalId && intent.artifactDigest === prepared.artifactDigest && intent.bytesDigest === prepared.bytesDigest &&
    intent.activatedVersion === activation.activatedVersion && intent.until === activation.until && intent.from === close.from &&
    same(intent.context, { prepared, claims, activation, resume, source }) && digest(intent.baselineDigest) &&
    intent.baselineDigest === queueCaptureBaselineDigest(facts.rows) &&
    same(intent.queueBefore, { ...claims.queueSnapshot, currentPaused: false }) && closure.beginIntent.created_at === intent.createdAt,
  'queue_workload_closure_intent_mismatch');
  const deliveries = new Map(facts.rows.audit.filter(item => item.event_type === 'queue_delivery').map(item => [item.id, item]));
  check(Array.isArray(intent.baselineDeliveries) && intent.baselineDeliveries.length >= 101 && intent.baselineDeliveries.length <= 2000 &&
    new Set(intent.baselineDeliveries.map(item => item.id)).size === intent.baselineDeliveries.length &&
    intent.baselineDeliveries.every(item => exact(item, AUDIT_KEYS) && item.event_type === 'queue_delivery' &&
      item.created_at <= close.queuePausedAt && same(item, deliveries.get(item.id))), 'queue_workload_closure_delivery_changed');
  const paused = row(closure.paused, 'queue-close-paused', 'staging_fixture_queue_close_paused');
  check(seconds(paused.completedAt) && paused.completedAt >= close.queuePausedAt && paused.completedAt < close.quiescenceObservedAt &&
    same(paused, { ...intent, state: 'paused', queuePausedAt: close.queuePausedAt, completedAt: paused.completedAt,
      queueSnapshot: close.queueSnapshot, quiescenceVerified: false }) && closure.paused.created_at === paused.completedAt,
  'queue_workload_closure_pause_mismatch');
  const closed = row(closure.closed, 'queue-capture-closed', 'staging_fixture_queue_capture_closed');
  check(same(closed, close) && closure.closed.created_at === close.completedAt, 'queue_workload_closure_result_mismatch');
}
