// Protected operator lifecycle. No function calls the ranking provider directly.
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { buildCalibrationPlan } from './plan.mjs';
import { loadCalibrationContext, loadCalibrationSource, inspectCalibrationTarget } from './preflight.mjs';
import { inspectCalibrationState } from './state.mjs';
import { gateError, privatePath, readPrivateJSON, writePrivateJSON } from '../gates/private-files.mjs';

export const check = (value, code) => { if (!value) gateError(code); };
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
export const CRON = '*/15 * * * *';
export const targetOf = c => ({ environment: 'production', workerName: c.state.workerName,
  databaseId: c.state.database.id, queueId: c.state.queue.id });
export const planInput = (c, at) => ({ approvalId: c.request.approvalId, pilotConfig: c.request.pilotConfig,
  keyword: c.request.keyword, outerPointIndexes: c.request.outerPointIndexes,
  sourceCommit: c.release.commit, artifactDigest: c.release.artifactDigest, bytesDigest: c.release.bytesDigest,
  gateEvidenceSha256: c.evidenceSha256, now: at });
export const planValue = plan => { const { statements: _statements, ...value } = plan; return value; };
export const approvalRow = plan => ({ id: plan.approvalJournalId, event_type: 'calibration_approved',
  subject_id: plan.approvalId, created_at: plan.createdAt, details_json: JSON.stringify(plan.audit) });
export function phaseRow(c, phase, value, at = c.now()) {
  return { id: `${c.plan.approvalJournalId}-${phase}`, event_type: `calibration_${phase.replaceAll('-', '_')}`,
    subject_id: c.plan.approvalId, created_at: at, details_json: JSON.stringify(value) };
}
export const insertJournal = row => ({ sql: 'INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json) VALUES(?,?,?,?,?) RETURNING details_json',
  params: [row.id,row.event_type,row.subject_id,row.created_at,row.details_json] });
export function confirmJournal(result, row) {
  check(result?.results?.length === 1 && result.results[0].details_json === row.details_json, 'calibration_journal_unconfirmed');
}
export async function requireJournals(c, expected) {
  const rows = await c.operator.query(`SELECT id,event_type,subject_id,created_at,details_json FROM audit_events
    WHERE subject_id=? AND event_type LIKE 'calibration_%' OR id=? OR id LIKE ? ORDER BY id LIMIT 21`,
  [c.plan.approvalId,c.plan.approvalJournalId,`${c.plan.approvalJournalId}-%`]);
  check(rows.length <= 20 && same(JSON.parse(JSON.stringify(rows)), [...expected].sort((a,b) => a.id.localeCompare(b.id))),
    'calibration_journal_changed');
}
export async function privateOutput(value, names) {
  check(typeof value === 'string' && value.length > 0, 'calibration_private_output_required');
  const output = resolve(value); await privatePath(join(output, 'intent.json'), { createParent: true });
  const directory = await lstat(output);
  check(directory.isDirectory() && !directory.isSymbolicLink() && (directory.mode & 0o077) === 0, 'private_output_directory_required');
  for (const name of names) {
    try { await lstat(join(output,name)); gateError('calibration_output_exists'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return output;
}
export async function refreshApproval(c, options) {
  const fresh = await loadCalibrationContext(options);
  check(same(fresh.request,c.request) && same(fresh.source,c.source) &&
    fresh.release.artifactDigest === c.release.artifactDigest && fresh.release.bytesDigest === c.release.bytesDigest &&
    fresh.evidenceSha256 === c.evidenceSha256 && fresh.providerReviewSha256 === c.providerReviewSha256 &&
    fresh.providerProofSha256 === c.providerProofSha256 && same(fresh.headroom,c.headroom), 'calibration_inputs_changed');
}

/** One atomic ordinary-schema preparation. Both collection stops remain active. */
export async function prepareCalibration(options) {
  const c = await loadCalibrationContext(options), createdAt = c.now();
  c.plan = await buildCalibrationPlan(planInput(c,createdAt));
  const before = await inspectCalibrationTarget(c,{ expectedVersion:c.request.release.versionId });
  const database = await inspectCalibrationState(c,{ phase:'empty' });
  await requireJournals(c,[]);
  const output = await privateOutput(options.outputDir,['intent.json','result.json']);
  const intent = { schemaVersion:1,operation:'prepare_production_calibration',state:'intent',createdAt,
    request:c.request,target:targetOf(c),source:c.source,sourceVersion:before.version,sourceBindings:before.bindings,
    queueSnapshot:before.queueSnapshot,plan:planValue(c.plan),planDigest:digest(planValue(c.plan)),
    evidenceSha256:c.evidenceSha256,providerReviewSha256:c.providerReviewSha256,providerProofSha256:c.providerProofSha256,
    headroom:c.headroom,scansPaused:true,workerHardOff:true };
  await writePrivateJSON(join(output,'intent.json'),intent);
  await refreshApproval(c,options);
  const ready = await inspectCalibrationTarget(c,{ expectedVersion:before.version,expectedBindings:before.bindings });
  check(same(ready,before),'calibration_target_changed');
  // The snapshot guard and all preparation statements execute in one transaction, once.
  await c.operator.batch([database.guard,...c.plan.statements]);
  await inspectCalibrationState(c,{ phase:'prepared' });
  await requireJournals(c,[approvalRow(c.plan)]);
  check(same(before,await inspectCalibrationTarget(c,{ expectedVersion:before.version,expectedBindings:before.bindings })),
    'calibration_target_changed');
  const result = { ...intent,state:'prepared',completedAt:c.now() };
  await writePrivateJSON(join(output,'result.json'),result);
  return result;
}

/** No permission to spend is obtained by loading a receipt. Activation rechecks the complete gate. */
export async function loadPreparedCalibration(options,{ activation = false } = {}) {
  const run = (await readPrivateJSON(options.preparedFile,262144)).value;
  return loadPreparedValue(run,options,{ activation });
}

/** The protected secret-sync job obtains this same private receipt from its durable authorization.
 * Loading it verifies source/plan identity; it never grants permission to activate collection. */
export async function loadPreparedValue(run,options,{ activation = false } = {}) {
  check(exact(run,['schemaVersion','operation','state','createdAt','request','target','source','sourceVersion','sourceBindings',
    'queueSnapshot','plan','planDigest','evidenceSha256','providerReviewSha256','providerProofSha256','headroom',
    'scansPaused','workerHardOff','completedAt']) && run.schemaVersion === 1 && run.operation === 'prepare_production_calibration' &&
    run.state === 'prepared' && run.scansPaused === true && run.workerHardOff === true &&
    Number.isSafeInteger(run.createdAt) && Number.isSafeInteger(run.completedAt) && run.completedAt >= run.createdAt,
  'calibration_prepared_receipt_invalid');
  const c = activation ? await loadCalibrationContext(options) : await loadCalibrationSource({ ...options,request:run.request });
  check(same(c.request,run.request) && same(c.source,run.source) && same(targetOf(c),run.target) &&
    c.now() >= run.completedAt && run.sourceVersion === run.request.release.versionId,'calibration_prepared_source_changed');
  if (activation) check(c.evidenceSha256 === run.evidenceSha256,'calibration_evidence_changed');
  else c.evidenceSha256 = run.evidenceSha256;
  c.plan = await buildCalibrationPlan(planInput(c,run.createdAt));
  check(same(run.plan,planValue(c.plan)) && run.planDigest === digest(planValue(c.plan)),'calibration_plan_changed');
  return { ...c,run };
}
