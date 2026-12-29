import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { inspectCalibrationTarget } from './preflight.mjs';
import { inspectCalibrationState } from './state.mjs';
import { writePrivateJSON } from '../gates/private-files.mjs';
import { validateStopLineage } from './stop.mjs';
import { check,digest,CRON,targetOf,phaseRow,insertJournal,confirmJournal,requireJournals,privateOutput,
  refreshApproval,loadPreparedCalibration } from './control.mjs';

const withSwitch = (bindings,enabled) => bindings.map(row => row.name === 'SCANS_ENABLED' ? { ...row,text:String(enabled) } : row);
function remaining(c) {
  check(c.plan.expected.deadlineAt - c.now() > 1200,'calibration_insufficient_remaining_time');
}
async function prepared(c,worker,journals,cpu) {
  remaining(c);
  const target = await inspectCalibrationTarget(c,{ expectedVersion:worker.version,expectedBindings:worker.bindings,
    enabled:worker.bindings.find(row => row.name === 'SCANS_ENABLED')?.text === 'true' });
  check(same(target.queueSnapshot,c.run.queueSnapshot),'calibration_queue_changed');
  const snapshot = await inspectCalibrationState(c,{ phase:'prepared',expectedCpu:cpu });
  await requireJournals(c,journals); return snapshot;
}
async function append(c,row,snapshot) {
  const result = await c.operator.batch([snapshot.guard,insertJournal(row)]); confirmJournal(result.at(-1),row);
}

/** Continue a confirmed secret handoff with fresh authorization. No credential value is read here. */
async function runCalibrationStart(options,trace) {
  check(options.quiescenceVerified === true,'calibration_quiescence_review_required');
  const c = await loadPreparedCalibration(options,{ activation:true });
  const initial = await inspectCalibrationState(c,{ phase:'prepared' });
  const lineage = validateStopLineage(c,initial.snapshot.journals);
  check(lineage.journals.length === 4 && lineage.journals[3].id === `${c.plan.approvalJournalId}-secret-synced` &&
    lineage.worker.bindings.find(row => row.name === 'SCANS_ENABLED')?.text === 'false','calibration_secret_handoff_required');
  const journals = [...lineage.journals], secretWorker = lineage.worker;
  const before = await prepared(c,secretWorker,journals,initial.cpuSnapshot);
  const output = await privateOutput(options.outputDir,['intent.json','switch-intent.json',
    'switch-result.json','activation-intent.json','activation-result.json','cron-intent.json','result.json']);
  const intent = { schemaVersion:1,operation:'continue_production_calibration',state:'intent',createdAt:c.now(),
    approvalId:c.plan.approvalId,planDigest:c.run.planDigest,target:targetOf(c),
    authorizationDigest:digest(JSON.parse(journals[1].details_json)),secretVersion:secretWorker.version,
    secretBindings:secretWorker.bindings,evidenceSha256:c.evidenceSha256,
    providerReviewSha256:c.providerReviewSha256,providerProofSha256:c.providerProofSha256,quiescenceVerified:true };
  await writePrivateJSON(join(output,'intent.json'),intent);
  await refreshApproval(c,options);
  const switchIntent = { schemaVersion:1,operation:'enable_calibration_worker',createdAt:c.now(),
    approvalId:c.plan.approvalId,planDigest:c.run.planDigest,beforeVersion:secretWorker.version,
    beforeBindings:secretWorker.bindings,requestedBindings:withSwitch(secretWorker.bindings,true),
    evidenceSha256:c.evidenceSha256,providerReviewSha256:c.providerReviewSha256,
    providerProofSha256:c.providerProofSha256,quiescenceVerified:true };
  await writePrivateJSON(join(output,'switch-intent.json'),switchIntent);
  const switchIntentRow = phaseRow(c,'switch-intent',switchIntent,switchIntent.createdAt);
  await append(c,switchIntentRow,await prepared(c,secretWorker,journals,before.cpuSnapshot)); journals.push(switchIntentRow);
  await prepared(c,secretWorker,journals,before.cpuSnapshot);
  await c.operator.hardSwitch(true);
  const activeWorker = await inspectCalibrationTarget(c,{ enabled:true,expectedBindings:switchIntent.requestedBindings });
  const switchReceipt = { schemaVersion:1,operation:'calibration_worker_enabled',createdAt:c.now(),
    approvalId:c.plan.approvalId,planDigest:c.run.planDigest,beforeVersion:secretWorker.version,
    version:activeWorker.version,bindings:activeWorker.bindings };
  const switchRow = phaseRow(c,'worker-enabled',switchReceipt,switchReceipt.createdAt);
  await append(c,switchRow,await prepared(c,activeWorker,journals,before.cpuSnapshot)); journals.push(switchRow);
  trace.contain = true;
  await writePrivateJSON(join(output,'switch-result.json'),switchReceipt);
  await refreshApproval(c,options);
  const ready = await prepared(c,activeWorker,journals,before.cpuSnapshot), createdAt = c.now();
  const active = { schemaVersion:1,operation:'activate_production_calibration',state:'active',createdAt,
    approvalId:c.plan.approvalId,planDigest:c.run.planDigest,target:targetOf(c),workerVersion:activeWorker.version,
    workerBindings:activeWorker.bindings,queueSnapshot:activeWorker.queueSnapshot,evidenceSha256:c.evidenceSha256,
    providerReviewSha256:c.providerReviewSha256,providerProofSha256:c.providerProofSha256,
    scansPaused:false,workerHardOff:false,cron:CRON };
  await writePrivateJSON(join(output,'activation-intent.json'),active);
  const activeRow = phaseRow(c,'active',active,createdAt);
  const activated = await c.operator.batch([ready.guard,insertJournal(activeRow),
    { sql:'UPDATE businesses SET enabled=1 WHERE id=? AND enabled=0 RETURNING enabled',params:[c.plan.businessId] },
    { sql:"UPDATE operational_control SET scans_paused=0,reason='calibration_active',updated_at=? WHERE id=1 AND scans_paused=1 RETURNING scans_paused",params:[createdAt] }]);
  confirmJournal(activated[1],activeRow); journals.push(activeRow);
  check(activated[2]?.results?.length === 1 && activated[2].results[0].enabled === 1 &&
    activated[3]?.results?.length === 1 && activated[3].results[0].scans_paused === 0,'calibration_activation_unconfirmed');
  await writePrivateJSON(join(output,'activation-result.json'),active);
  await inspectCalibrationTarget(c,{ enabled:true,expectedVersion:activeWorker.version,expectedBindings:activeWorker.bindings });
  await inspectCalibrationState(c,{ phase:'active' }); await requireJournals(c,journals);
  await writePrivateJSON(join(output,'cron-intent.json'),{ schemaVersion:1,before:[],requested:[{cron:CRON}],createdAt:c.now() });
  await inspectCalibrationTarget(c,{ enabled:true,expectedVersion:activeWorker.version,expectedBindings:activeWorker.bindings });
  await inspectCalibrationState(c,{ phase:'active' }); await requireJournals(c,journals);
  await c.api.write('PUT',`${c.operator.worker}/schedules`,[{cron:CRON}]);
  await inspectCalibrationTarget(c,{ enabled:true,crons:[CRON],expectedVersion:activeWorker.version,expectedBindings:activeWorker.bindings });
  const final = await inspectCalibrationState(c,{ phase:'active' }); await requireJournals(c,journals);
  check(final.snapshot.control[0].scans_paused === 0,'calibration_paused_during_activation');
  const cronReceipt = { schemaVersion:1,operation:'install_calibration_dispatcher',createdAt:c.now(),
    approvalId:c.plan.approvalId,planDigest:c.run.planDigest,workerVersion:activeWorker.version,cron:CRON };
  const cronRow = phaseRow(c,'dispatcher-installed',cronReceipt,cronReceipt.createdAt);
  await append(c,cronRow,final); journals.push(cronRow);
  const confirmed = await inspectCalibrationState(c,{ phase:'active',expectedJournalRows:journals });
  check(confirmed.snapshot.control[0].scans_paused === 0,'calibration_paused_during_activation');
  await inspectCalibrationTarget(c,{ enabled:true,crons:[CRON],expectedVersion:activeWorker.version,expectedBindings:activeWorker.bindings });
  const completed = { ...active,completedAt:c.now(),dispatcherInstalled:true };
  await writePrivateJSON(join(output,'result.json'),completed);
  return completed;
}

export async function startCalibration(options) {
  const trace = { contain:false };
  try { return await runCalibrationStart(options,trace); }
  catch (error) {
    // Once the enabled version has a confirmed durable owner, later failure can be contained.
    // Earlier ambiguous setting writes leave D1 paused and require inspection; never adopt an unknown version.
    if (trace.contain) {
      let confirmed = false;
      try {
        const { stopCalibration } = await import('./stop.mjs');
        await stopCalibration({ ...options,outputDir:join(options.outputDir,'containment') }); confirmed = true;
      } catch { /* Report incomplete containment without exposing a remote error or repeating a mutation. */ }
      try { await writePrivateJSON(join(options.outputDir,'containment-status.json'),{ attempted:true,confirmed }); }
      catch { /* Durable journals remain the source for an ambiguous local write. */ }
    }
    throw error;
  }
}
