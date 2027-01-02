import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile, writeFile, lstat, symlink, mkdir, chmod } from 'node:fs/promises';
import { setupClosedQueueCapture } from './close-queue-capture-fixture.mjs';
import { captureQueueLossFacts, argumentsFor } from '../../scripts/gates/capture-queue-facts.mjs';
import { validateQueueLossFacts } from '../../scripts/gates/queue-workload.mjs';

function options(f) {
  return { ...f.options, runFile: f.runFile, closedFile: f.closedFile,
    outputDir: join(f.privateDir, 'captured-facts') };
}
test('qualified read-only Queue evidence refuses external log sink drift after safe closure',async t=>{
  const f=await setupClosedQueueCapture(t),writes=[...f.remote.closeWrites];
  f.remote.settings.logpush=true;
  await assert.rejects(captureQueueLossFacts(options(f)),{code:'staging_external_log_sink_unverified'});
  assert.deepEqual(f.remote.closeWrites,writes);assert.deepEqual(f.remote.cron,[]);assert.equal(f.remote.queue.settings.delivery_paused,true);
});
test('qualified capture refuses any known unlinked exceptional aggregate within exact activation/closure window, no mutation or output',async t=>{
 const f=await setupClosedQueueCapture(t),writes=[...f.remote.closeWrites],requested=options(f);
 const insert=f.db.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)'),details=JSON.stringify({estimatedOps:4,receivedMessages:1,reason:'invalid_message'});
 insert.run('known-anomaly','queue_unreserved_delivery','queue-accounting',f.activation.createdAt,details);
 await assert.rejects(captureQueueLossFacts(requested),{code:'queue_accounting_anomaly'});
 assert.deepEqual(f.remote.closeWrites,writes);await assert.rejects(lstat(join(requested.outputDir,'facts.json')),{code:'ENOENT'});
 const old=await setupClosedQueueCapture(t);old.db.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)').run('earlier-anomaly','queue_unreserved_delivery','queue-accounting',old.activation.createdAt-1,details);
 await captureQueueLossFacts(options(old));
});
test('qualified second snapshot rejects newly appearing known aggregate within exact closed window',async t=>{
 const f=await setupClosedQueueCapture(t),requested=options(f),original=requested.api.get;let queueReads=0;
 requested.api={...requested.api,async get(path,...args){const result=await original(path,...args);
  if(path.endsWith(`/queues/${f.state.queue.id}`)&&++queueReads===2)f.db.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)').run('late-known-anomaly','queue_unreserved_delivery','queue-accounting',f.closed.completedAt,'{}');
  return result;}};
 await assert.rejects(captureQueueLossFacts(requested),{code:'queue_accounting_anomaly'});assert.ok(queueReads>=2);
 await assert.rejects(lstat(join(requested.outputDir,'facts.json')),{code:'ENOENT'});
});
test('read-only capture preserves actual begin ownership and exact closure journals in private facts', async t => {
  const f = await setupClosedQueueCapture(t), writes = [...f.remote.closeWrites];
  const requested = options(f), facts = await captureQueueLossFacts(requested);
  assert.deepEqual(JSON.parse(JSON.stringify(facts)), JSON.parse(await readFile(join(requested.outputDir, 'facts.json'), 'utf8')));
  await validateQueueLossFacts(facts, { now: f.remote.now * 1000 });
  assert.deepEqual(facts.source, f.paused.context.source);
  assert.ok(facts.source.worker.observedAt < facts.capturedAt);
  assert.equal(facts.rows.jobs.length, 100);
  assert.equal(Object.keys(facts.closure).length, 3);
  assert.deepEqual(f.remote.closeWrites, writes);
  assert.equal((await lstat(join(requested.outputDir, 'facts.json'))).mode & 0o777, 0o600);
  assert.equal((await lstat(requested.outputDir)).mode & 0o777, 0o700);
  for (const key of ['env', 'api', 'operator', 'ownerEmail', 'clientId']) assert.equal(Object.hasOwn(facts, key), false);
  await assert.rejects(captureQueueLossFacts(requested), { code: 'queue_facts_output_exists' });
});
test('capture refuses a changed private closed receipt without overwriting its durable source', async t => {
  const f = await setupClosedQueueCapture(t), changed = structuredClone(f.closed);
  changed.to -= 1000;
  await writeFile(f.closedFile, JSON.stringify(changed));
  await assert.rejects(captureQueueLossFacts(options(f)));
  await assert.rejects(lstat(join(options(f).outputDir, 'facts.json')), { code: 'ENOENT' });
});
test('capture refuses missing durable closure and unpaused Queue', async t => {
  const f = await setupClosedQueueCapture(t);
  f.remote.queue.settings.delivery_paused = false;
  await assert.rejects(captureQueueLossFacts(options(f)));
  f.remote.queue.settings.delivery_paused = true;
  f.db.prepare('DELETE FROM audit_events WHERE event_type=?').run('staging_fixture_queue_capture_closed');
  await assert.rejects(captureQueueLossFacts(options(f)));
  await assert.rejects(lstat(join(options(f).outputDir, 'facts.json')), { code: 'ENOENT' });
});
test('capture refuses D1 changes during ownership recheck', async t => {
  const f = await setupClosedQueueCapture(t), requested = options(f);
  const original = requested.api.get;
  let queueReads = 0;
  requested.api = { ...requested.api, async get(path, ...args) {
    const result = await original(path, ...args);
    if (path.endsWith(`/queues/${f.state.queue.id}`) && ++queueReads === 2) {
      f.db.prepare('UPDATE operational_control SET scans_paused=0').run();
    }
    return result;
  } };
  await assert.rejects(captureQueueLossFacts(requested));
  assert.ok(queueReads >= 2);
  await assert.rejects(lstat(join(requested.outputDir, 'facts.json')), { code: 'ENOENT' });
});
test('capture rejects public or symlinked output and explicit CLI scope is required', async t => {
  const f = await setupClosedQueueCapture(t), requested = options(f);
  await assert.rejects(captureQueueLossFacts({ ...requested, outputDir: process.cwd() }), { code: 'private_path_required' });
  const link = join(f.privateDir, 'linked-output');
  await symlink(process.cwd(), link);
  await assert.rejects(captureQueueLossFacts({ ...requested, outputDir: link }), { code: 'private_path_required' });
  const permissive = join(f.privateDir, 'permissive');
  await mkdir(permissive, { mode: 0o755 });
  await chmod(permissive, 0o755);
  await assert.rejects(captureQueueLossFacts({ ...requested, outputDir: permissive }), { code: 'private_output_directory_required' });
  const valid = ['capture','--collect','--environment','staging','--run','private-run','--closed','private-closed',
    '--artifact-dir','sealed','--output-dir','private-output'];
  assert.equal(argumentsFor(valid)['--collect'], true);
  for (const args of [[], valid.filter(x => x !== '--collect'), [...valid,'--apply'], [...valid,'--closed','again'],
    valid.map(x => x === 'staging' ? 'production' : x)]) assert.throws(() => argumentsFor(args));
});
