// Arm one original staging hint; no job, Queue, Worker or accounting mutation.
import { join, resolve } from 'node:path';
import { lstat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { parseLostHintArm, lostHintArmId, LOST_HINT_ARM_EVENT } from '../../src/db/lost-hint.ts';
import { inspectFixtureQueue } from './queue-control.mjs';
import { inspectRepairReady } from './repair-state.mjs';
import { loadRepairContext, inspectRepairWorker, inspectRepairControls, repairCpuSnapshot,
  requireRepairTime, MIN_REPAIR_RESUME_SECONDS } from './resume.mjs';
import { validateHeadroom } from './start.mjs';
import { gateError, privatePath } from './private-files.mjs';
import { phaseJSONWriter } from './phase-evidence-writer.mjs';
const check = (value, code) => { if (!value) gateError(code); };
const integer = value => Number.isSafeInteger(value) && value > 0;

async function privateOutput(outputDir) {
  check(typeof outputDir === 'string' && outputDir.length > 0, 'loss_probe_private_output_required');
  const output = resolve(outputDir);
  await privatePath(join(output, 'intent.json'), { createParent: true });
  const stat = await lstat(output);
  check(stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'private_output_directory_required');
  for (const name of ['intent.json', 'result.json']) {
    try { await lstat(join(output, name)); gateError('loss_probe_output_exists'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return output;
}
async function requireUnused(context, armId) {
  const query = { sql: `SELECT COUNT(*) AS count FROM audit_events WHERE id IN(?,?)
    OR (subject_id=? AND event_type=?)`,
  params: [armId, `${context.prepared.approvalId}-queue-resume`, context.prepared.approvalId, LOST_HINT_ARM_EVENT] };
  const rows = await context.operator.query(query.sql, query.params);
  check(rows.length === 1 && rows[0].count === 0, 'loss_probe_already_attempted_or_resumed');
  return { sql: `SELECT CASE WHEN (${query.sql})=0 THEN 1 ELSE json_extract('loss_probe_already_attempted_or_resumed','$') END`,
    params: query.params };
}
async function selectOriginal(context) {
  // Fixed by the immutable original claim receipt, never by a caller-selected job.
  const jobId = context.claims.claimReceipt.claims.map(claim => claim.jobId).sort()[0];
  const rows = await context.operator.query(`SELECT j.id AS job_id,j.scan_id,j.last_enqueued_at,s.deadline_at,
    a.id AS publication_id,a.created_at AS published_at,a.details_json
    FROM jobs j JOIN scans s ON s.id=j.scan_id JOIN audit_events a ON a.subject_id=j.id AND a.event_type='queue_publication'
    WHERE j.id=? AND j.state='pending' AND j.paid_attempts=0 AND j.claim_token IS NULL AND j.lease_until IS NULL
      AND j.started_at IS NULL AND j.finished_at IS NULL ORDER BY a.created_at,a.id LIMIT 5`, [jobId]);
  check(rows.length === 1 && rows[0].job_id === jobId && context.prepared.scanIds.includes(rows[0].scan_id) &&
    rows[0].published_at === rows[0].last_enqueued_at &&
    same(JSON.parse(rows[0].details_json), { estimatedOps: 3, status: 'published' }), 'loss_probe_original_publication_required');
  return { ...rows[0] };
}
async function inspectEnvironment(context, cpu, expectedQueue, minimum = MIN_REPAIR_RESUME_SECONDS) {
  await inspectRepairWorker(context); await inspectRepairControls(context, cpu);
  const queue = await inspectFixtureQueue({ api: context.api, accountId: context.accountId,
    state: context.state, deliveryPaused: true });
  check(same(queue, expectedQueue), 'loss_probe_queue_changed');
  validateHeadroom(context.headroom, context.now() * 1000, 100); requireRepairTime(context, minimum);
}

/** Read-only D1 inspection plus one insert-only transaction, also used by offline recovery rehearsals. */
export async function buildLossProbeArm({ operator, prepared, claims, activation, source, now, armedAt = now }) {
  check(integer(now) && integer(armedAt) && now >= armedAt && armedAt >= activation.completedAt,
    'loss_probe_clock_changed');
  const context = { operator, prepared, claims }, armId = lostHintArmId(prepared.approvalId);
  const unused = await requireUnused(context, armId);
  const ready = await inspectRepairReady({ operator, prepared, claims, activation, source, now });
  const publication = await selectOriginal(context), until = Math.min(activation.until, publication.deadline_at);
  check(until - now > MIN_REPAIR_RESUME_SECONDS, 'loss_probe_insufficient_remaining_time');
  const arm = parseLostHintArm({ schemaVersion: 1, runId: prepared.request.runId, stage: 'oversized', preparedApprovalId: prepared.approvalId,
    activationApprovalId: activation.approvalId, profileJournalId: claims.profile.journalId,
    commit: prepared.request.release.commit, artifactDigest: prepared.artifactDigest, bytesDigest: prepared.bytesDigest,
    sourceVersion: activation.sourceVersion, activatedVersion: activation.activatedVersion, fixtureScenario: 'oversized',
    jobId: publication.job_id, scanId: publication.scan_id, publicationId: publication.publication_id,
    publishedAt: publication.published_at, armedAt, until });
  const details = JSON.stringify(arm);
  return { armId, arm, publication, proof: ready.proof, cpuSnapshot: ready.cpuSnapshot,
    statements: [ready.guard, unused, { sql: `INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
      VALUES(?,?,?,?,?) RETURNING details_json`, params: [armId, LOST_HINT_ARM_EVENT, prepared.approvalId, armedAt, details] }] };
}

/** Offline injection points only. Return value and input associations are private. */
export async function armLossProbe(options) {
  const writeEvidence = phaseJSONWriter({writer:options.phaseEvidenceWriter,phase:'oversized-loss-probe',outputDir:options.outputDir});
  const context = await loadRepairContext(options);
  const { prepared, claims, activation, operator, source, now, createdAt, artifact, headroom } = context;
  requireRepairTime(context, MIN_REPAIR_RESUME_SECONDS);
  const armId = lostHintArmId(prepared.approvalId);
  await requireUnused(context, armId);
  const cpu = await repairCpuSnapshot(operator);
  await inspectEnvironment(context, cpu, claims.queueSnapshot);
  const before = await buildLossProbeArm({ operator, prepared, claims, activation, source, now: now() });
  check(before.cpuSnapshot === cpu, 'loss_probe_cpu_changed');
  const output = await privateOutput(options.outputDir);
  const { arm, publication: selected } = before, { armedAt } = arm;
  check(armedAt >= createdAt, 'loss_probe_clock_changed');
  const intent = { schemaVersion: 1, operation: 'arm_staging_fixture_loss_probe', state: 'intent', createdAt,
    target: prepared.target, runId: prepared.request.runId, stage: 'oversized', armId, arm,
    prepared, claims, activation, source, artifactDigest: artifact.artifactDigest, bytesDigest: artifact.bytesDigest,
    activatedVersion: activation.activatedVersion, publication: selected, proof: before.proof,
    headroomReviewed: true, headroom, queueSnapshot: claims.queueSnapshot,
    queueDeliveryPaused: true, measurementGate: 'not_evaluated' };
  await writeEvidence(join(output, 'intent.json'), intent);
  await inspectEnvironment(context, cpu, claims.queueSnapshot);
  const ready = await buildLossProbeArm({ operator, prepared, claims, activation, source, now: now(), armedAt });
  check(ready.cpuSnapshot === cpu && same(ready.proof, before.proof) && same(ready.arm, arm) && same(ready.publication, selected),
    'loss_probe_evidence_changed');
  requireRepairTime(context, MIN_REPAIR_RESUME_SECONDS);
  const details = JSON.stringify(arm);
  const result = await operator.batch(ready.statements);
  check(result.at(-1)?.results?.length === 1 && result.at(-1).results[0].details_json === details,
    'loss_probe_journal_unconfirmed');
  const marker = await operator.query(`SELECT details_json FROM audit_events WHERE id=?
    AND event_type=? AND subject_id=? AND created_at=?`, [armId, LOST_HINT_ARM_EVENT, prepared.approvalId, armedAt]);
  check(marker.length === 1 && marker[0].details_json === details, 'loss_probe_journal_unconfirmed');
  await inspectEnvironment(context, cpu, claims.queueSnapshot, 0);
  const after = await inspectRepairReady({ operator, prepared, claims, activation, source, now: now() });
  check(after.cpuSnapshot === cpu && same(after.proof.lossProbe, { armId, arm }), 'loss_probe_evidence_changed');
  const completedAt = now();
  check(integer(completedAt) && completedAt >= armedAt, 'loss_probe_clock_changed');
  const receipt = { ...intent, state: 'armed', completedAt, proof: after.proof };
  await writeEvidence(join(output, 'result.json'), receipt);
  return receipt;
}

export function argumentsFor(argv) {
  check(argv[0] === 'arm', 'invalid_loss_probe_command');
  const options = {}, flags = ['--apply', '--headroom-reviewed'];
  for (let index = 1; index < argv.length; index++) {
    const key = argv[index];
    check([...flags, '--environment', '--activation', '--claims', '--artifact-dir', '--headroom', '--output-dir', '--manifest-dir'].includes(key) &&
      !Object.hasOwn(options, key), 'invalid_loss_probe_arguments');
    options[key] = flags.includes(key) ? true : argv[++index];
    check(options[key] === true || (typeof options[key] === 'string' && options[key].length > 0 && !options[key].startsWith('--')),
      'invalid_loss_probe_arguments');
  }
  check(flags.every(key => options[key] === true) && options['--environment'] === 'staging' &&
    ['--activation', '--claims', '--artifact-dir', '--headroom', '--output-dir'].every(key => options[key]),
  'explicit_staging_loss_probe_required');
  return options;
}
export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = argumentsFor(argv);
  await armLossProbe({ activationFile: args['--activation'], claimsFile: args['--claims'], artifactDir: args['--artifact-dir'],
    headroomFile: args['--headroom'], headroomReviewed: true, outputDir: args['--output-dir'], manifestDir: args['--manifest-dir'], env });
  console.log(JSON.stringify({ ok: true, operation: 'arm_staging_fixture_loss_probe', armedJobs: 1,
    queueDeliveryPaused: true, measurementGate: 'not_evaluated' }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { console.error(JSON.stringify({ ok: false, operation: 'arm_staging_fixture_loss_probe',
    code: 'loss_probe_failed_review_private_intent_no_retry', measurementGate: 'not_evaluated' })); process.exitCode = 1; });
}
