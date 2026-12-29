// Containment only. Never resets a job, releases a reservation, retries a mutation or approves launch.
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { inspectCalibrationTarget } from './preflight.mjs';
import { inspectCalibrationState } from './state.mjs';
import { validateAuthorization } from './handoff.mjs';
import { writePrivateJSON } from '../gates/private-files.mjs';
import { check, exact, digest, CRON, targetOf, approvalRow, phaseRow, insertJournal, confirmJournal,
  requireJournals, privateOutput, loadPreparedCalibration } from './control.mjs';

const PHASES = ['activation-intent','secret-sync-intent','secret-synced','switch-intent','worker-enabled','active','dispatcher-installed'];
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const time = value => Number.isSafeInteger(value) && value > 0;
const inventory = values => [...values].sort((a,b) => a.name.localeCompare(b.name));
const bindingMatch = (left,right) => Array.isArray(left) && Array.isArray(right) && same(inventory(left),inventory(right));
const enabled = bindings => bindings.find(row => row.name === 'SCANS_ENABLED')?.text === 'true';
const hardOffBindings = bindings => bindings.map(row => row.name === 'SCANS_ENABLED' ? { ...row,text:'false' } : row);
const secretBindings = bindings => [...bindings.filter(row => row.name !== 'DATAFORSEO_APIKEY_BASE64'),
  { name:'DATAFORSEO_APIKEY_BASE64',type:'secret_text' }];

/** Accept only a contiguous prefix written by startCalibration. No missing receipt
 * authorizes adoption of the current Worker after an ambiguous settings mutation.
 */
export function validateStopLineage(c,rows) {
  check(Array.isArray(rows) && rows.length >= 1 && rows.length <= 8,'calibration_stop_lineage_invalid');
  const byId = new Map(rows.map(row => [row.id,row]));
  check(byId.size === rows.length && same(byId.get(c.plan.approvalJournalId),approvalRow(c.plan)), 'calibration_stop_lineage_invalid');
  let worker = { version:c.run.sourceVersion,bindings:c.run.sourceBindings }, latestAt = c.run.completedAt;
  let intent, switchIntent, active = false, dispatcherInstalled = false, ended = false;
  const journals = [approvalRow(c.plan)];
  for (const phase of PHASES) {
    const row = byId.get(`${c.plan.approvalJournalId}-${phase}`);
    if (!row) { ended = true; continue; }
    check(!ended && typeof row.details_json === 'string' && Buffer.byteLength(row.details_json) <= 65536,
      'calibration_stop_lineage_invalid');
    let value; try { value = JSON.parse(row.details_json); } catch { check(false,'calibration_stop_lineage_invalid'); }
    check(time(value.createdAt) && value.createdAt >= latestAt && value.createdAt <= c.now() && value.schemaVersion === 1 &&
      value.approvalId === c.plan.approvalId && value.planDigest === c.run.planDigest &&
      same(row,phaseRow(c,phase,value,value.createdAt)), 'calibration_stop_lineage_invalid');
    latestAt = value.createdAt;
    if (phase === 'activation-intent') {
      intent = validateAuthorization(c,row,{ requireFresh:false });
    } else if (phase === 'secret-sync-intent') {
      check(exact(value,['schemaVersion','operation','createdAt','approvalId','planDigest','authorizationDigest','sourceVersion','workflow']) &&
        value.operation === 'attempt_calibration_secret_sync' && value.authorizationDigest === digest(intent) &&
        value.sourceVersion === worker.version && value.createdAt < intent.expiresAt &&
        exact(value.workflow,['commit','runId','runAttempt']) && value.workflow.commit === c.plan.audit.sourceCommit &&
        typeof value.workflow.runId === 'string' && /^\d{1,30}$/.test(value.workflow.runId) &&
        typeof value.workflow.runAttempt === 'string' && /^\d{1,10}$/.test(value.workflow.runAttempt),
      'calibration_stop_lineage_invalid');
    } else if (phase === 'secret-synced' || phase === 'worker-enabled') {
      const secret = phase === 'secret-synced';
      check(exact(value,['schemaVersion','operation','createdAt','approvalId','planDigest','beforeVersion','version','bindings']) &&
        value.operation === (secret ? 'sync_calibration_secret' : 'calibration_worker_enabled') &&
        value.beforeVersion === worker.version && uuid(value.version) &&
        bindingMatch(value.bindings,secret ? secretBindings(worker.bindings) : worker.bindings.map(row =>
          row.name === 'SCANS_ENABLED' ? { ...row,text:'true' } : row)), 'calibration_stop_lineage_invalid');
      worker = { version:value.version,bindings:value.bindings };
    } else if (phase === 'switch-intent') {
      check(exact(value,['schemaVersion','operation','createdAt','approvalId','planDigest','beforeVersion','beforeBindings','requestedBindings',
        'evidenceSha256','providerReviewSha256','providerProofSha256','quiescenceVerified']) &&
        value.operation === 'enable_calibration_worker' && value.beforeVersion === worker.version && same(value.beforeBindings,worker.bindings) &&
        same(value.requestedBindings,worker.bindings.map(row => row.name === 'SCANS_ENABLED' ? { ...row,text:'true' } : row)) &&
        value.evidenceSha256 === intent.evidenceSha256 && sha(value.providerReviewSha256) && sha(value.providerProofSha256) &&
        value.quiescenceVerified === true,
      'calibration_stop_lineage_invalid');
      switchIntent = value;
    } else if (phase === 'active') {
      check(exact(value,['schemaVersion','operation','state','createdAt','approvalId','planDigest','target','workerVersion','workerBindings',
        'queueSnapshot','evidenceSha256','providerReviewSha256','providerProofSha256','scansPaused','workerHardOff','cron']) &&
        value.operation === 'activate_production_calibration' && value.state === 'active' && same(value.target,targetOf(c)) &&
        value.workerVersion === worker.version && same(value.workerBindings,worker.bindings) && same(value.queueSnapshot,c.run.queueSnapshot) &&
        value.evidenceSha256 === switchIntent.evidenceSha256 && value.providerReviewSha256 === switchIntent.providerReviewSha256 &&
        value.providerProofSha256 === switchIntent.providerProofSha256 && value.scansPaused === false && value.workerHardOff === false &&
        value.cron === CRON,'calibration_stop_lineage_invalid');
      active = true;
    } else {
      check(exact(value,['schemaVersion','operation','createdAt','approvalId','planDigest','workerVersion','cron']) &&
        value.operation === 'install_calibration_dispatcher' && value.workerVersion === worker.version && value.cron === CRON,
      'calibration_stop_lineage_invalid');
      dispatcherInstalled = true;
    }
    journals.push(row);
  }
  check(rows.length === journals.length && uuid(worker.version) && Array.isArray(worker.bindings),'calibration_stop_lineage_invalid');
  return { worker,journals,active,dispatcherInstalled };
}

async function schedules(c) {
  const response = await c.api.get(`${c.operator.worker}/schedules`), values = response?.schedules ?? response;
  check(Array.isArray(values) && (values.length === 0 || (values.length === 1 && values[0]?.cron === CRON)),
    'calibration_stop_unrelated_cron');
  return values.map(row => row.cron);
}
function terminalRequired(snapshot,required) {
  if (required) check(snapshot.jobs.length === 3 && snapshot.jobs.every(job =>
    ['succeeded','failed','unknown','cancelled'].includes(job.state)), 'calibration_not_terminal');
}
async function target(c,worker,crons) {
  const value = await inspectCalibrationTarget(c,{ expectedVersion:worker.version,expectedBindings:worker.bindings,
    enabled:enabled(worker.bindings),crons });
  check(same(value.queueSnapshot,c.run.queueSnapshot),'calibration_stop_queue_changed');
  return value;
}

/** Uses historical source evidence, never fresh spending approval. An incomplete
 * result requires private review; a new directory does not authorize replay.
 */
export async function stopCalibration(options,{ requireTerminal = false } = {}) {
  check(typeof requireTerminal === 'boolean','calibration_stop_mode_invalid');
  const c = await loadPreparedCalibration(options);
  const first = await inspectCalibrationState(c,{ phase:'owned' });
  const lineage = validateStopLineage(c,first.snapshot.journals);
  terminalRequired(first.snapshot,requireTerminal);
  const crons = await schedules(c);
  check(crons.length === 0 || lineage.active,'calibration_stop_unowned_cron');
  const before = await target(c,lineage.worker,crons);
  const output = await privateOutput(options.outputDir,['intent.json','database-result.json','worker-result.json',
    'cron-intent.json','cron-result.json','result.json','incomplete.json']);
  const createdAt = c.now();
  const intent = { schemaVersion:1,operation:'stop_production_calibration',state:'intent',createdAt,
    approvalId:c.plan.approvalId,planDigest:c.run.planDigest,target:targetOf(c),requireTerminal,
    priorJournalIds:lineage.journals.map(row => row.id),workerVersion:before.version,workerBindings:before.bindings,crons };
  await writePrivateJSON(join(output,'intent.json'),intent);
  const ready = await inspectCalibrationState(c,{ phase:'owned',expectedJournalRows:lineage.journals });
  terminalRequired(ready.snapshot,requireTerminal);
  await target(c,lineage.worker,crons);
  const intentRow = phaseRow(c,'stop-intent',intent,createdAt);
  let databasePaused = false, workerHardOff = false, cronRemoved = false, stoppedWorker;
  // One atomic database attempt; an ambiguous response is not replayed. The
  // independently attempted Worker stop can still contain a failed D1 write.
  try {
    const result = await c.operator.batch([ready.guard,insertJournal(intentRow),
      { sql:"UPDATE operational_control SET scans_paused=1,reason='calibration_stopped',updated_at=? WHERE id=1 RETURNING scans_paused",params:[createdAt] },
      { sql:'UPDATE businesses SET enabled=0 WHERE id=? RETURNING enabled',params:[c.plan.businessId] }]);
    confirmJournal(result[1],intentRow);
    check(result[2]?.results?.length === 1 && result[2].results[0].scans_paused === 1 &&
      result[3]?.results?.length === 1 && result[3].results[0].enabled === 0,'calibration_stop_database_unconfirmed');
    databasePaused = true;
    await writePrivateJSON(join(output,'database-result.json'),{ schemaVersion:1,scansPaused:true,businessEnabled:false,completedAt:c.now() });
  } catch { /* Continue the independent hard stop, preserving any ambiguous D1 commit. */ }
  try {
    await target(c,lineage.worker,crons);
    await c.operator.hardSwitch(false);
    stoppedWorker = await inspectCalibrationTarget(c,{ expectedBindings:hardOffBindings(lineage.worker.bindings),crons,
      ...(!enabled(lineage.worker.bindings) ? { expectedVersion:lineage.worker.version } : {}) });
    check(same(stoppedWorker.queueSnapshot,c.run.queueSnapshot),'calibration_stop_queue_changed');
    workerHardOff = true;
    await writePrivateJSON(join(output,'worker-result.json'),{ schemaVersion:1,workerHardOff:true,
      version:stoppedWorker.version,bindings:stoppedWorker.bindings,completedAt:c.now() });
  } catch { /* No adoption of a new version after an unconfirmed settings operation. */ }
  if (workerHardOff) {
    try {
      await target(c,stoppedWorker,crons);
      if (crons.length) {
        await writePrivateJSON(join(output,'cron-intent.json'),{ schemaVersion:1,createdAt:c.now(),before:crons,requested:[] });
        await c.api.write('PUT',`${c.operator.worker}/schedules`,[]);
      }
      await target(c,stoppedWorker,[]); cronRemoved = true;
      await writePrivateJSON(join(output,'cron-result.json'),{ schemaVersion:1,crons:[],completedAt:c.now() });
    } catch { /* An ambiguous Cron response also requires explicit private review. */ }
  }
  if (!(databasePaused && workerHardOff && cronRemoved)) {
    await writePrivateJSON(join(output,'incomplete.json'),{ schemaVersion:1,operation:'stop_production_calibration',state:'incomplete',
      approvalId:c.plan.approvalId,createdAt,completedAt:c.now(),databasePaused,workerHardOff,cronRemoved,manualReviewRequired:true });
    check(false,'calibration_stop_incomplete_review_private_intent_no_retry');
  }
  const journals = [...lineage.journals,intentRow];
  const final = await inspectCalibrationState(c,{ phase:'owned',expectedJournalRows:journals });
  check(final.snapshot.control[0].scans_paused === 1 && final.snapshot.businesses[0].enabled === 0,'calibration_stop_controls_unconfirmed');
  terminalRequired(final.snapshot,requireTerminal);
  await target(c,stoppedWorker,[]);
  const completedAt = c.now();
  const result = { schemaVersion:1,operation:'stop_production_calibration',state:'stopped',createdAt,completedAt,
    approvalId:c.plan.approvalId,planDigest:c.run.planDigest,target:targetOf(c),requireTerminal,
    workerVersion:stoppedWorker.version,workerBindings:stoppedWorker.bindings,scansPaused:true,workerHardOff:true,businessEnabled:false,
    crons:[],terminalJobs:final.snapshot.jobs.filter(job => ['succeeded','failed','unknown','cancelled'].includes(job.state)).length,
    unknownJobs:final.snapshot.jobs.filter(job => job.state === 'unknown').length,
    failedJobs:final.snapshot.jobs.filter(job => job.state === 'failed').length,launchApproved:false };
  const stoppedRow = phaseRow(c,'stopped',result,completedAt);
  const saved = await c.operator.batch([final.guard,insertJournal(stoppedRow)]); confirmJournal(saved.at(-1),stoppedRow);
  await requireJournals(c,[...journals,stoppedRow]);
  const confirmed = await inspectCalibrationState(c,{ phase:'owned',expectedJournalRows:[...journals,stoppedRow] });
  check(confirmed.snapshot.control[0].scans_paused === 1 && confirmed.snapshot.businesses[0].enabled === 0,'calibration_stop_controls_unconfirmed');
  await target(c,stoppedWorker,[]);
  await writePrivateJSON(join(output,'result.json'),result);
  return result;
}
