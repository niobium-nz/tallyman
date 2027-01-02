// Read-only authenticated capture. Receipts and raw D1 data remain private.
import { join, resolve } from 'node:path';
import { lstat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { loadQueueCaptureContext, inspectQueueCaptureState, queueCloseIds } from './close-queue-capture.mjs';
import { inspectRepairWorker } from './resume.mjs';
import { inspectFixtureQueue } from './queue-control.mjs';
import { validateQueueLossFacts } from './queue-workload.mjs';
import { gateError, privatePath, readPrivateJSON, writePrivateJSON } from './private-files.mjs';
import { phaseCaptureOutput } from './phase-evidence-writer.mjs';
const check = (condition, code) => { if (!condition) gateError(code); };
const EVENTS = { beginIntent: 'staging_fixture_queue_close_intent', paused: 'staging_fixture_queue_close_paused',
  closed: 'staging_fixture_queue_capture_closed' };

async function inspectClosedOwnership(context) {
  await inspectRepairWorker(context, { crons: [] });
  const queue = await inspectFixtureQueue({ api: context.api, accountId: context.accountId,
    state: context.state, deliveryPaused: true });
  check(same(queue, context.claims.queueSnapshot), 'queue_facts_queue_changed');
}
async function closureRows(context) {
  const ids = queueCloseIds(context.prepared.approvalId);
  const rows = await context.operator.query(`SELECT id,event_type,subject_id,created_at,details_json FROM audit_events
    WHERE subject_id=? AND event_type IN(?,?,?) ORDER BY id LIMIT 4`,
  [context.prepared.approvalId, ...Object.values(EVENTS)]);
  check(rows.length === 3, 'queue_facts_closure_missing_or_ambiguous');
  const closure = {};
  for (const [name, id] of Object.entries(ids)) {
    const matches = rows.filter(row => row.id === id && row.event_type === EVENTS[name]);
    check(matches.length === 1, 'queue_facts_closure_missing_or_ambiguous');
    closure[name] = matches[0];
  }
  return closure;
}

/** No application mutation, Queue action or provider request is made by this function. */
export async function captureQueueLossFacts({ closedFile, outputDir, writer, ...options }) {
  check(typeof outputDir === 'string' && outputDir.length > 0, 'queue_facts_output_required');
  const output = resolve(outputDir), outputFile = join(output, 'facts.json');
  await privatePath(outputFile, { createParent: true });
  const directory = await lstat(output);
  check(directory.isDirectory() && !directory.isSymbolicLink() && (directory.mode & 0o077) === 0,
    'private_output_directory_required');
  try { await lstat(outputFile); gateError('queue_facts_output_exists'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const durable=writer===undefined?null:phaseCaptureOutput({writer,phase:'capture-queue-facts',outputDir:output});
  const context = await loadQueueCaptureContext(options);
  const close = (await readPrivateJSON(closedFile, 1048576)).value;
  check(Number.isSafeInteger(close?.completedAt) && close.completedAt <= context.now(), 'queue_facts_closure_time_invalid');
  // The exact closure receipt is later revalidated against every durable
  // journal. Use the full owned activation through closure-completion
  // second, not a caller-selected narrower sample window, for anomaly refusal.
  const accountingThrough = close.completedAt;
  await inspectClosedOwnership(context);
  const before = await inspectQueueCaptureState(context, { paused: true, accountingThrough });
  const closure = await closureRows(context);
  const facts = { schemaVersion: 1, operation: 'capture_queue_loss_facts', capturedAt: context.now(),
    target: context.prepared.target, prepared: context.prepared, claims: context.claims,
    activation: context.activation, resume: context.resume, source: context.run.context.source,
    close, closure, rows: before.rows };
  await validateQueueLossFacts(facts, { now: context.now() * 1000 });
  await inspectClosedOwnership(context);
  const after = await inspectQueueCaptureState(context, { paused: true, accountingThrough });
  check(same(before.rows, after.rows) && same(closure, await closureRows(context)), 'queue_facts_changed_during_capture');
  check(Buffer.byteLength(JSON.stringify(facts, null, 2)) + 1 <= 4 * 1024 ** 2, 'queue_facts_output_limit');
  if(durable)await durable('facts',Buffer.from(JSON.stringify(facts,null,2)+'\n'));
  else await writePrivateJSON(outputFile, facts);
  return facts;
}

export function argumentsFor(argv) {
  check(argv[0] === 'capture', 'invalid_queue_facts_command');
  const args = {};
  for (let index = 1; index < argv.length; index++) {
    const key = argv[index];
    check(['--collect', '--environment', '--run', '--closed', '--artifact-dir', '--output-dir', '--manifest-dir'].includes(key) &&
      !Object.hasOwn(args, key), 'invalid_queue_facts_arguments');
    args[key] = key === '--collect' ? true : argv[++index];
    check(args[key] === true || typeof args[key] === 'string' && args[key].length > 0 && !args[key].startsWith('--'),
      'invalid_queue_facts_arguments');
  }
  check(args['--collect'] === true && args['--environment'] === 'staging' &&
    ['--run', '--closed', '--artifact-dir', '--output-dir'].every(key => args[key]), 'explicit_queue_facts_capture_required');
  return args;
}
export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = argumentsFor(argv);
  await captureQueueLossFacts({ runFile: args['--run'], closedFile: args['--closed'], artifactDir: args['--artifact-dir'],
    outputDir: args['--output-dir'], manifestDir: args['--manifest-dir'], env });
  console.log(JSON.stringify({ ok: true, operation: 'capture_queue_loss_facts', measurementGate: 'not_evaluated' }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { console.error(JSON.stringify({ ok: false, operation: 'capture_queue_loss_facts',
    code: 'queue_facts_capture_failed', measurementGate: 'not_evaluated' })); process.exitCode = 1; });
}
