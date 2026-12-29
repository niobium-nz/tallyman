import assert from 'node:assert/strict';
import { readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { randomUUID } from 'node:crypto';
import { queueCaptureBaselineDigest } from '../../scripts/gates/queue-capture-baseline.mjs';
import { setupClaims } from './claim-helpers.mjs';
import { prepareClaims } from '../../scripts/gates/prepare-claims.mjs';
import { startFixtures } from '../../scripts/gates/start.mjs';
import { buildLossProbeArm } from '../../scripts/gates/loss-probe.mjs';
import { inspectRepairReady } from '../../scripts/gates/repair-state.mjs';
import { resolveFixtureRelease } from '../../scripts/gates/release-record.mjs';
import { SqliteD1 } from '../db/sqlite-d1.ts';
import { dispatchPending, reserveDeliveryOperations } from '../../src/worker/dispatcher.ts';
import { LOST_HINT_ARM_EVENT, LOST_HINT_DROP_EVENT, LOST_HINT_ACK_EVENT, lostHintDropId, lostHintAckId } from '../../src/db/lost-hint.ts';

// Synthetic telemetry only; D1 admission, claims, recovery, publication, drop/ack and
// outcomes use real repository SQL. These fixtures never establish deployed provenance.
const repositoryURL = new URL('../../src/db/repository.ts', import.meta.url);
const repositoryCode = (await readFile(repositoryURL, 'utf8')).replace(/from '(\.\/[^']+)'/g,
  (_match, path) => `from '${new URL(`${path}.ts`, repositoryURL)}'`);
const { TallymanRepository } = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(repositoryCode, { mode: 'transform' })).toString('base64')}`);
export async function queueWorkloadFixture(t, { open = false } = {}) {
  const f = await setupClaims(t), claims = await prepareClaims(f.options);
  const claimsDir = join(f.privateDir, 'claims-prepared'); await rename(f.options.outputDir, claimsDir);
  f.options.claimsFile = join(claimsDir, 'result.json');
  f.remote.now = claims.claimReceipt.leaseUntil + 1; f.remote.repair = true;
  await startFixtures(f.options);
  const activation = await f.privateJSON('result.json'), prepared = claims.prepared;
  const d1 = Object.create(SqliteD1.prototype); d1.sqlite = f.db;
  const repository = new TallymanRepository(d1.asD1());
  const operator = { query: async (sql, params = []) => f.db.prepare(sql).all(...params) };
  const source = await resolveFixtureRelease({ operator, release: prepared.request.release, bytesDigest: prepared.bytesDigest });
  const dispatch = now => dispatchPending(repository, { SCANS_ENABLED: 'true', JOBS: { async sendBatch() {} } }, now);
  f.remote.now += 60; await repository.recoverExpiredClaims(f.remote.now);
  for (let i = 0; i < 4; i++) { assert.equal(await dispatch(f.remote.now), 25); if (i < 3) f.remote.now += 900; }
  const armed = await buildLossProbeArm({ operator, prepared, claims, activation, source, now: f.remote.now });
  f.db.exec('BEGIN'); for (const statement of armed.statements) f.db.prepare(statement.sql).all(...statement.params); f.db.exec('COMMIT');
  const ready = await inspectRepairReady({ operator, prepared, claims, activation, source, now: f.remote.now });
  const resumedAt = f.remote.now;
  const resumeIntent = { schemaVersion: 1, operation: 'resume_staging_fixture_delivery', state: 'intent', createdAt: resumedAt,
    target: prepared.target, runId: prepared.request.runId, stage: 'oversized', preparedApprovalId: prepared.approvalId,
    activationApprovalId: activation.approvalId, claimApprovalId: claims.claimReceipt.claimApprovalId,
    artifactDigest: prepared.artifactDigest, bytesDigest: prepared.bytesDigest, activatedVersion: activation.activatedVersion,
    until: activation.until, journalId: `${prepared.approvalId}-queue-resume`, proof: ready.proof, queueSnapshot: claims.queueSnapshot,
    headroomReviewed: true, headroom: activation.headroom, measurementGate: 'not_evaluated', quiescenceVerified: false };
  f.db.prepare("INSERT INTO audit_events VALUES(?,'staging_fixture_queue_resume_intent',?,?,?)")
    .run(resumeIntent.journalId, prepared.approvalId, resumedAt, JSON.stringify(resumeIntent));
  const resume = { ...resumeIntent, state: 'resumed', completedAt: resumedAt, queuePaused: false, scansPaused: false, workerHardOff: false, recoveredJobs: 25 };
  const telemetry = [], arm = armed.arm, armRecord = await repository.getLostHintArm(arm.jobId);
  function emit(job, publicationId, deliveryId, at, kind, extra = {}) {
    const value = { event: 'tallyman_queue_workload', schemaVersion: 1, profile: 'oversized', applicationVersion: prepared.request.release.commit,
      benchmarkUntil: activation.until, at, kind, completed: true, batchSize: 1, jobId: job.id, scanId: job.scan_id,
      publicationId, deliveryId, attemptId: null, armId: job.id === arm.jobId ? armed.armId : null, dropId: null, ackId: null,
      providerCalls: 0, outcomeSaved: false, resultState: null, errorCode: null, reason: null, ...extra };
    const index = telemetry.length / 2, common = { timestamp: at * 1000,
      $workers: { scriptName: 'tallyman-staging', scriptVersion: { id: activation.activatedVersion }, eventType: 'queue' } };
    telemetry.push({ ...structuredClone(common), source: { synthetic: true },
      $metadata: { id: `event-${index}`, requestId: `request-${index}`, type: 'cf-worker-event' },
      $workers: { ...common.$workers, cpuTimeMs: 0, wallTimeMs: 20, outcome: 'ok' } },
    { ...structuredClone(common), source: value, $metadata: { id: `log-${index}`, requestId: `request-${index}`, type: 'cf-worker-log', level: 'log' } });
  }
  const selected = await repository.getJob(arm.jobId), droppedAt = resumedAt + 1;
  const deliveryId = await reserveDeliveryOperations(repository, arm.jobId, droppedAt, arm.publicationId);
  const drop = await repository.beginLostHintDrop(armRecord, deliveryId, randomUUID(), droppedAt);
  assert.ok(drop); assert.equal(await repository.recordLostHintAck(armRecord, drop, droppedAt), true);
  emit(selected, arm.publicationId, deliveryId, droppedAt, 'loss_probe_ack', { dropId: lostHintDropId(armed.armId), ackId: lostHintAckId(armed.armId) });
  async function outcome(job, at, publicationId) {
    const delivery = await reserveDeliveryOperations(repository, job.id, at, publicationId), token = randomUUID();
    assert.ok(await repository.claimPublishedJob(job.id, token, at, publicationId));
    f.db.prepare("UPDATE scans SET state='running' WHERE id=?").run(job.scan_id);
    assert.ok(await repository.startPaidAttempt(job.id, token, at, true));
    assert.equal(await repository.recordOutcome(job.id, token, { state: 'unknown', errorCode: 'response_too_large' }, at + 1), true);
    emit(job, publicationId, delivery, at + 1, 'provider_result', { attemptId: token, providerCalls: 1, outcomeSaved: true,
      resultState: 'unknown', errorCode: 'response_too_large' });
  }
  const allJobs = f.db.prepare('SELECT * FROM jobs ORDER BY id').all();
  let clock = droppedAt + 1;
  for (const job of allJobs.filter(job => job.id !== arm.jobId)) {
    const pub = f.db.prepare("SELECT id FROM audit_events WHERE event_type='queue_publication' AND subject_id=?").get(job.id);
    await outcome(job, clock, pub.id); clock += 2;
  }
  const duplicate = await reserveDeliveryOperations(repository, arm.jobId, clock, arm.publicationId);
  emit(selected, arm.publicationId, duplicate, clock, 'suppressed_original_ack');
  clock = arm.publishedAt + 3600;
  assert.equal(await dispatch(clock), 1);
  const repair = f.db.prepare("SELECT id FROM audit_events WHERE event_type='queue_publication' AND subject_id=? ORDER BY created_at DESC").get(arm.jobId);
  await outcome(selected, clock + 1, repair.id); clock += 3;
  const terminal = await reserveDeliveryOperations(repository, arm.jobId, clock, repair.id);
  emit(selected, repair.id, terminal, clock, 'terminal_ack');
  if (open) {
    f.remote.now = clock; f.remote.queue.settings.delivery_paused = false;
    return { ...f, prepared, claims, activation, resume, source, armed, repository, completedAt: clock, telemetry };
  }
  const pausedAt = clock + 1, closedAt = pausedAt + 30;
  await repository.setPaused(true, 'synthetic capture closure', pausedAt);
  const readback = at => ({ observedAt: at, latestVersion: activation.activatedVersion,
    deployments: [{ version_id: activation.activatedVersion, percentage: 100 }],
    settingsBindings: structuredClone(f.remote.settings.bindings), versionBindings: structuredClone(f.remote.settings.bindings) });
  const close = { schemaVersion: 1, operation: 'close_staging_queue_capture', state: 'closed', target: prepared.target,
    runId: prepared.request.runId, preparedApprovalId: prepared.approvalId, resumeJournalId: resume.journalId,
    artifactDigest: prepared.artifactDigest, bytesDigest: prepared.bytesDigest, activatedVersion: activation.activatedVersion,
    until: activation.until, from: resumedAt * 1000, to: closedAt * 1000, queuePausedAt: pausedAt,
    quiescenceObservedAt: closedAt, quiescenceVerified: true, completedAt: closedAt, queueSnapshot: claims.queueSnapshot,
    schedules: [], worker: readback(closedAt) };
  const rows = Object.fromEntries(['configs', 'keywords', 'scans', 'jobs'].map(table => [table, f.db.prepare(`SELECT * FROM ${table}`).all()]));
  rows.points = f.db.prepare('SELECT * FROM grid_points').all(); rows.control = f.db.prepare('SELECT * FROM operational_control').all();
  rows.audit = f.db.prepare("SELECT * FROM audit_events WHERE event_type<>'collection_paused'").all();
  const facts = { schemaVersion: 1, operation: 'capture_queue_loss_facts', capturedAt: closedAt + 1, target: prepared.target,
    prepared, claims, activation, resume, source: { release: source, worker: readback(pausedAt - 1) }, close, rows };
  const beginIntent = { schemaVersion: 1, operation: 'begin_staging_queue_capture_close', state: 'intent', createdAt: pausedAt - 1,
    target: prepared.target, runId: prepared.request.runId, preparedApprovalId: prepared.approvalId, resumeJournalId: resume.journalId,
    artifactDigest: prepared.artifactDigest, bytesDigest: prepared.bytesDigest, activatedVersion: activation.activatedVersion,
    until: activation.until, from: close.from, context: { prepared, claims, activation, resume, source: facts.source },
    baselineDigest: queueCaptureBaselineDigest(rows), baselineDeliveries: rows.audit.filter(row => row.event_type === 'queue_delivery'), queueBefore: { ...claims.queueSnapshot, currentPaused: false } };
  const paused = { ...beginIntent, state: 'paused', queuePausedAt: pausedAt, completedAt: pausedAt,
    queueSnapshot: claims.queueSnapshot, quiescenceVerified: false };
  const journal = (suffix, eventType, value, at) => {
    f.db.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)').run(`${prepared.approvalId}-${suffix}`, eventType, prepared.approvalId, at, JSON.stringify(value));
    return f.db.prepare('SELECT * FROM audit_events WHERE id=?').get(`${prepared.approvalId}-${suffix}`);
  };
  facts.closure = { beginIntent: journal('queue-close-intent', 'staging_fixture_queue_close_intent', beginIntent, beginIntent.createdAt),
    paused: journal('queue-close-paused', 'staging_fixture_queue_close_paused', paused, paused.completedAt),
    closed: journal('queue-capture-closed', 'staging_fixture_queue_capture_closed', close, close.completedAt) };
  const raw = { source: 'cloudflare_workers_logs', capturedAt: (closedAt + 2) * 1000,
    scenario: { id: 'queue_over_limit', workerName: 'tallyman-staging', versionId: activation.activatedVersion,
      from: close.from, to: close.to, expectedInvocations: 'observed' },
    pages: [{ success: true, result: { run: { status: 'COMPLETED' }, events: { count: telemetry.length, events: telemetry } } }] };
  return structuredClone({ raw, facts, now: (closedAt + 3) * 1000 });
}
