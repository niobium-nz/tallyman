import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { queueWorkloadFixture } from './queue-workload-fixture.mjs';
import { beginQueueCaptureClose, finishQueueCaptureClose } from '../../scripts/gates/close-queue-capture.mjs';

/** Real migrations, immutable fixture artifact and complete paid-once cohort; APIs are synthetic only. */
export async function setupQueueCaptureClose(t, { closed = false } = {}) {
  const f = await queueWorkloadFixture(t, { open: true });
  const { prepared, claims, activation, resume, source, armed, remote, db } = f;
  const armReceipt = { schemaVersion: 1, operation: 'arm_staging_fixture_loss_probe', state: 'armed', createdAt: armed.arm.armedAt,
    target: prepared.target, runId: prepared.request.runId, stage: 'oversized', armId: armed.armId, arm: armed.arm,
    prepared, claims, activation, source, artifactDigest: prepared.artifactDigest, bytesDigest: prepared.bytesDigest,
    activatedVersion: activation.activatedVersion, publication: armed.publication, proof: resume.proof,
    headroomReviewed: true, headroom: activation.headroom, queueSnapshot: claims.queueSnapshot,
    queueDeliveryPaused: true, measurementGate: 'not_evaluated', completedAt: armed.arm.armedAt };
  const armFile = join(f.privateDir, 'arm-result.json'), resumeFile = join(f.privateDir, 'resume-result.json');
  await writeFile(armFile, JSON.stringify(armReceipt), { mode: 0o600 });
  await writeFile(resumeFile, JSON.stringify(resume), { mode: 0o600 });
  const outputDir = join(f.privateDir, 'close-begin'), finishDir = join(f.privateDir, 'close-finish');
  const runFile = join(outputDir, 'result.json'), closedFile = join(finishDir, 'result.json');
  remote.closeWrites = []; remote.closeBatches = 0; remote.closeCronWrites = 0; remote.closeQueueWrites = 0;
  const read = (name, finish = false) => readFile(join(finish ? finishDir : outputDir, name), 'utf8').then(JSON.parse);
  const underlying = f.options.api;
  const api = { ...underlying,
    async write(method, path, body) {
      if (method === 'PATCH' && path.endsWith('/settings')) assert.fail('Closure must never change Worker settings');
      if (method === 'PUT' && path.endsWith('/schedules')) {
        assert.deepEqual(body, []); assert.equal(db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
        assert.equal((await read('cron-intent.json')).requested.length, 0);
        remote.closeCronWrites++; remote.closeWrites.push('cron'); await remote.beforeCloseMutation?.('cron');
        remote.cron = []; remote.now++; await remote.afterCloseMutation?.('cron');
        if (remote.ambiguousClose === 'cron') throw new Error('PRIVATE synthetic Cron response lost'); return {};
      }
      if (method === 'PATCH' && path.endsWith(`/queues/${f.state.queue.id}`)) {
        assert.deepEqual(body, { settings: { delivery_paused: true } }); assert.deepEqual(remote.cron, []);
        assert.equal(db.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
        assert.equal((await read('queue-intent.json')).requestedPaused, true);
        remote.closeQueueWrites++; remote.closeWrites.push('queue'); await remote.beforeCloseMutation?.('queue');
        remote.queue.settings.delivery_paused = true; remote.now++; await remote.afterCloseMutation?.('queue');
        if (remote.ambiguousClose === 'queue') throw new Error('PRIVATE synthetic Queue response lost'); return {};
      }
      if (body?.batch?.some(statement => statement.params?.[1]?.startsWith?.('staging_fixture_queue_close') ||
        statement.params?.[1] === 'staging_fixture_queue_capture_closed')) {
        const insert = body.batch.find(statement => statement.sql.startsWith('INSERT INTO audit_events'));
        const phase = insert.params[1].endsWith('_intent') ? 'database' : insert.params[1].endsWith('_paused') ? 'paused' : 'closed';
        assert.equal((await read('intent.json', phase === 'closed')).state, 'intent');
        remote.closeBatches++; remote.closeWrites.push(phase); await remote.beforeCloseMutation?.(phase);
        db.exec('BEGIN IMMEDIATE'); let results;
        try { results = body.batch.map(statement => ({ success: true, results: db.prepare(statement.sql).all(...statement.params) })); db.exec('COMMIT'); }
        catch (error) { db.exec('ROLLBACK'); throw error; }
        remote.now++; await remote.afterCloseMutation?.(phase);
        if (remote.ambiguousClose === phase) throw new Error('PRIVATE synthetic D1 response lost');
        if (remote.badCloseResult === phase) results.at(-1).results = [];
        return results;
      }
      const result = await underlying.write(method, path, body);
      if (body?.sql?.startsWith('WITH wanted_scans') && result?.[0]?.results?.[0]?.snapshot && remote.transformCloseSnapshot) {
        const snapshot = JSON.parse(result[0].results[0].snapshot); remote.transformCloseSnapshot(snapshot);
        result[0].results[0].snapshot = JSON.stringify(snapshot);
      }
      return result;
    },
  };
  const options = { ...f.options, armFile, resumeFile, outputDir, api };
  const finishOptions = { ...options, runFile, outputDir: finishDir, quiescenceVerified: true,
    quiescenceObservedAt: remote.now + 30 };
  const start = async () => {
    const run = await beginQueueCaptureClose(options); remote.now = run.completedAt + 30;
    finishOptions.quiescenceObservedAt = remote.now; return run;
  };
  const finish = () => finishQueueCaptureClose(finishOptions);
  const result = { ...f, armReceipt, options, beginOptions: options, finishOptions, api, runFile, closedFile,
    read, start, finish, outputDir, finishDir };
  if (closed) { result.paused = await start(); result.closed = await finish(); }
  return result;
}
export const setupClosedQueueCapture = t => setupQueueCaptureClose(t, { closed: true });
