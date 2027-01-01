import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { queueWorkloadFixture } from './queue-workload-fixture.mjs';
import { malformedMarkerCandidates, duplicatedMarkerVersion } from './log-marker-fixtures.mjs';
import { deriveQueueWorkload, verifyQueueWorkload } from '../../scripts/gates/queue-workload.mjs';
import { normalizeInvocations } from '../../scripts/gates/collect.mjs';
import { sha256 } from '../../scripts/gates/evaluate.mjs';
import { queueCaptureBaselineDigest } from '../../scripts/gates/queue-capture-baseline.mjs';
import { LOST_HINT_ARM_EVENT, LOST_HINT_DROP_EVENT, LOST_HINT_ACK_EVENT } from '../../src/db/lost-hint.ts';
const cleanups = []; let base;
before(async () => { base = await queueWorkloadFixture({ after: fn => cleanups.push(fn) }); });
after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });
const bytes = value => `${JSON.stringify(value, null, 2)}\n`;
const options = f => ({ rawProofSha256: sha256(bytes(f.raw)), factsProofSha256: sha256(bytes(f.facts)), now: f.now });
const derive = f => deriveQueueWorkload(f.raw, f.facts, options(f));
const events = f => f.raw.pages[0].result.events.events;
const logs = f => events(f).filter(event => event.$metadata.type === 'cf-worker-log');
const changeLog = (f, kind, change) => { const log = logs(f).find(event => event.source.kind === kind); change(log.source, log); };
const changeAudit = (f, kind, change) => { const row = f.facts.rows.audit.find(row => row.event_type === kind); const value = JSON.parse(row.details_json); change(value, row); row.details_json = JSON.stringify(value); };
const append = (f, event) => { events(f).push(event); f.raw.pages[0].result.events.count++; };

function refreshBaseline(f) {
  for (const key of ['beginIntent', 'paused']) {
    const row = f.facts.closure[key], value = JSON.parse(row.details_json);
    value.baselineDigest = queueCaptureBaselineDigest(f.facts.rows); row.details_json = JSON.stringify(value);
  }
}
function scenarioFor(f, receipt) {
  return { id: 'queue_over_limit', handler: 'queue', from: f.raw.scenario.from, to: f.raw.scenario.to,
    expectedInvocations: receipt.expectedInvocations, rawProofSha256: options(f).rawProofSha256,
    factsProofSha256: options(f).factsProofSha256, workload: Object.fromEntries(['maximumInvocations','partialInvocations','idleInvocations'].map(key => [key, receipt.workload[key]])), samples: normalizeInvocations(events(f), f.raw.scenario) };
}
test('derives 100 full outcomes plus one loss and both duplicate classes without discarding invocations', async () => {
  const f = structuredClone(base), receipt = await derive(f);
  assert.equal(receipt.expectedInvocations, 103);
  assert.deepEqual(receipt.workload, { maximumInvocations: 100, partialInvocations: 3, idleInvocations: 0,
    providerOutcomes: 100, lossProbeAcks: 1, suppressedOriginalAcks: 1, terminalAcks: 1 });
  assert.equal(receipt.invocations.length, 103);
  assert.equal(receipt.artifactDigest, f.facts.prepared.artifactDigest);
  assert.equal(Object.hasOwn(receipt, 'gate'), false); assert.equal(Object.hasOwn(receipt, 'origin'), false);
  assert.equal(JSON.stringify(receipt).includes(f.facts.rows.jobs[0].id), false);
  assert.equal(await verifyQueueWorkload(f.raw, f.facts, receipt, scenarioFor(f, receipt),
    { rawBytes: bytes(f.raw), factsBytes: bytes(f.facts), now: f.now }), true);
});
test('accepts JSON-encoded workload logs and ordinary associated logs while preserving invocation count', async () => {
  const f = structuredClone(base);
  for (const log of logs(f)) log.source = JSON.stringify(log.source);
  const extra = structuredClone(logs(f)[0]); extra.$metadata.id = 'unrelated'; extra.source = 'ordinary diagnostic'; append(f, extra);
  assert.equal((await derive(f)).expectedInvocations, 103);
});
for (const [name, mutate] of [
  ['missing quiescence', f => { f.facts.close.quiescenceVerified = false; }],
  ['pre-pause quiescence', f => { f.facts.close.queuePausedAt = f.facts.close.quiescenceObservedAt; }],
  ['cropped window', f => { f.raw.scenario.from++; }],
  ['active dispatcher', f => { f.facts.close.schedules = [{ cron: '*/15 * * * *' }]; }],
  ['Queue unpaused', f => { f.facts.close.queueSnapshot.currentPaused = false; }],
  ['D1 unpaused', f => { f.facts.rows.control[0].scans_paused = 0; }],
  ['wrong active version', f => { f.facts.close.worker.deployments[0].version_id = randomUUID(); }],
  ['unattributed latest version', f => { f.facts.source.worker.latestVersion = randomUUID(); }],
  ['split deployment', f => { f.facts.close.worker.deployments[0].percentage = 99; }],
  ['provider secret', f => { f.facts.close.worker.settingsBindings.push({ name: 'DATAFORSEO_SECRET', type: 'secret_text' }); }],
  ['profile drift', f => { f.facts.close.worker.versionBindings.find(row => row.name === 'FIXTURE_SCENARIO').text = 'near_limit'; }],
  ['changed sealed bytes', f => { f.facts.prepared.bytesDigest = '0'.repeat(64); }],
  ['unpassed source', f => { f.facts.source.release.record.state = 'failed'; }],
  ['config response limit', f => { const row = f.facts.rows.configs[0]; const value = JSON.parse(row.config_json); value.limits.maxProviderResponseBytes++; row.config_json = JSON.stringify(value); }],
  ['changed coordinates', f => { f.facts.rows.points[0].latitude += 0.01; }],
  ['missing canonical job', f => { f.facts.rows.jobs.pop(); }],
  ['paid attempts reset', f => { f.facts.rows.jobs[0].paid_attempts = 0; }],
  ['double paid claim', f => { f.facts.rows.jobs[0].paid_attempts = 2; }],
  ['different provider error', f => { f.facts.rows.jobs[0].error_code = 'transport_error'; }],
  ['changed reservation', f => { f.facts.rows.scans[0].reserved_microusd--; }],
  ['unfinished finalization', f => { f.facts.rows.scans[0].state = 'running'; f.facts.rows.scans[0].finished_at = null; }],
  ['missing durable ack', f => { f.facts.rows.audit = f.facts.rows.audit.filter(row => row.event_type !== LOST_HINT_ACK_EVENT); }],
  ['missing durable drop', f => { f.facts.rows.audit = f.facts.rows.audit.filter(row => row.event_type !== LOST_HINT_DROP_EVENT); }],
  ['missing durable arm', f => { f.facts.rows.audit = f.facts.rows.audit.filter(row => row.event_type !== LOST_HINT_ARM_EVENT); }],
  ['ack token differs', f => changeAudit(f, LOST_HINT_ACK_EVENT, value => { value.token = randomUUID(); })],
  ['drop delivery differs', f => changeAudit(f, LOST_HINT_DROP_EVENT, value => { value.deliveryId = randomUUID(); })],
  ['missing original recovery', f => { const row = f.facts.rows.audit.find(row => row.event_type === 'claim_recovered'); f.facts.rows.audit.splice(f.facts.rows.audit.indexOf(row), 1); }],
  ['publication only intended', f => changeAudit(f, 'queue_publication', value => { value.status = 'intent'; })],
  ['publication foreign job', f => changeAudit(f, 'queue_publication', (_value, row) => { row.subject_id = 'outside'; })],
  ['delivery unlinked', f => changeAudit(f, 'queue_delivery', value => { value.publicationId = randomUUID(); })],
  ['extra audit', f => { f.facts.rows.audit.push({ ...f.facts.rows.audit[0], id: randomUUID() }); }],
]) test(`rejects ${name}`, async () => { const f = structuredClone(base); mutate(f); await assert.rejects(derive(f)); });
for (const [name, mutate] of [
  ['missing workload', f => { logs(f)[0].source = 'no completion'; }],
  ['double encoded candidate', f => { const event = logs(f)[0]; event.source = JSON.stringify(JSON.stringify(event.source)); }],
  ['wrapped candidate', f => { const event = logs(f)[0]; event.source = { message: event.source }; }],
  ['extra workload field', f => { logs(f)[0].source.extra = true; }],
  ['incomplete retry', f => changeLog(f, 'provider_result', value => { value.kind = 'retry'; value.completed = false; })],
  ['legacy suppressed delivery', f => changeLog(f, 'suppressed_original_ack', value => { value.kind = 'suppressed_legacy_ack'; value.publicationId = null; })],
  ['test injected adapter', f => changeLog(f, 'provider_result', value => { value.providerCalls = 0; value.reason = 'test_injected_transport'; })],
  ['wrong attempt token', f => changeLog(f, 'provider_result', value => { value.attemptId = randomUUID(); })],
  ['missing saved outcome', f => changeLog(f, 'provider_result', value => { value.outcomeSaved = false; })],
  ['wrong application version', f => changeLog(f, 'provider_result', value => { value.applicationVersion = 'f'.repeat(40); })],
  ['wrong benchmark expiry', f => changeLog(f, 'provider_result', value => { value.benchmarkUntil++; })],
  ['batch two', f => changeLog(f, 'provider_result', value => { value.batchSize = 2; })],
  ['drop without post-ack ID', f => changeLog(f, 'loss_probe_ack', value => { value.ackId = null; })],
  ['drop promoted to provider work', f => changeLog(f, 'loss_probe_ack', value => { value.providerCalls = 1; })],
  ['metadata request-ID fallback', f => { delete events(f)[0].$metadata.requestId; }],
  ['inconsistent request IDs', f => { events(f)[0].$workers.requestId = 'other'; }],
  ['wrong platform version', f => { events(f)[0].$workers.scriptVersion.id = randomUUID(); }],
  ['wrong handler', f => { events(f)[0].$workers.eventType = 'scheduled'; }],
  ['CPU failure', f => { events(f)[0].$workers.outcome = 'exceededCpu'; }],
  ['truncated platform event', f => { events(f)[0].$workers.truncated = true; }],
  ['duplicate platform event ID', f => { append(f, structuredClone(events(f)[0])); }],
  ['two completions', f => { const event = structuredClone(logs(f)[0]); event.$metadata.id = 'extra-completion'; append(f, event); }],
  ['same request two invocations', f => { const event = structuredClone(events(f)[0]); event.$metadata.id = 'extra-invocation'; append(f, event); }],
  ['unassociated log', f => { logs(f)[0].$metadata.requestId = 'foreign-request'; }],
  ['omitted delivery invocation', f => { events(f).splice(0, 2); f.raw.pages[0].result.events.count -= 2; }],
  ['fixed rather than observed count', f => { f.raw.scenario.expectedInvocations = 103; }],
]) test(`retains but rejects ${name}`, async () => { const f = structuredClone(base); mutate(f); await assert.rejects(derive(f)); });
test('null or earlier genuine enqueue observations for unarmed jobs retain full publication attribution', async () => {
  const f = structuredClone(base), claimIds = new Set(f.facts.claims.claimReceipt.claims.map(claim => claim.jobId));
  const job = f.facts.rows.jobs.find(row => !claimIds.has(row.id));
  job.last_enqueued_at = null; refreshBaseline(f);
  assert.equal((await derive(f)).workload.providerOutcomes, 100);
  const publication = f.facts.rows.audit.find(row => row.event_type === 'queue_publication' && row.subject_id === job.id);
  job.last_enqueued_at = publication.created_at;
  f.facts.rows.audit.push({ ...publication, id: randomUUID(), created_at: publication.created_at + 1 }); refreshBaseline(f);
  assert.equal((await derive(f)).workload.providerOutcomes, 100);
  job.last_enqueued_at = publication.created_at + 2; refreshBaseline(f);
  await assert.rejects(derive(f), { code: 'queue_workload_publication_order' });
});
test('armed job requires genuine enqueue and a distinct publication at least one hour later', async () => {
  const f = structuredClone(base), arm = f.facts.resume.proof.lossProbe.arm;
  f.facts.rows.jobs.find(row => row.id === arm.jobId).last_enqueued_at = null; refreshBaseline(f);
  await assert.rejects(derive(f), { code: 'queue_workload_armed_enqueue_missing' });
  const g = structuredClone(base), selected = g.facts.rows.jobs.find(row => row.id === arm.jobId);
  const later = g.facts.rows.audit.find(row => row.event_type === 'queue_publication' && row.subject_id === arm.jobId && row.id !== arm.publicationId);
  later.created_at--; selected.last_enqueued_at--; refreshBaseline(g);
  await assert.rejects(derive(g), { code: 'queue_workload_provider_delivery_missing' });
});
test('request identity joins logs without assuming platform start or completion timestamp ordering', async () => {
  const f = structuredClone(base); events(f)[0].timestamp += 100;
  assert.equal((await derive(f)).expectedInvocations, 103);
});
test('byte boundary independently verifies original raw and facts bytes, receipt hashes and normalized aggregate', async () => {
  const f = structuredClone(base), receipt = await derive(f), scenario = scenarioFor(f, receipt);
  for (const [rawBytes, factsBytes] of [[bytes({ ...f.raw, capturedAt: f.raw.capturedAt + 1 }), bytes(f.facts)],
    [bytes(f.raw), bytes({ ...f.facts, capturedAt: f.facts.capturedAt + 1 })]]) {
    await assert.rejects(verifyQueueWorkload(f.raw, f.facts, receipt, scenario, { rawBytes, factsBytes, now: f.now }),
      { code: 'queue_workload_original_bytes_mismatch' });
  }
  for (const key of ['rawProofSha256', 'factsProofSha256']) {
    await assert.rejects(verifyQueueWorkload(f.raw, f.facts, { ...receipt, [key]: '0'.repeat(64) }, scenario,
      { rawBytes: bytes(f.raw), factsBytes: bytes(f.facts), now: f.now }), { code: 'queue_workload_receipt_mismatch' });
  }
  const edited = structuredClone(scenario); edited.workload.maximumInvocations++;
  await assert.rejects(verifyQueueWorkload(f.raw, f.facts, receipt, edited,
    { rawBytes: bytes(f.raw), factsBytes: bytes(f.facts), now: f.now }), { code: 'queue_workload_scenario_mismatch' });
  await assert.rejects(verifyQueueWorkload(f.raw, f.facts, receipt, scenario, { now: f.now }), { code: 'queue_workload_original_bytes_required' });
});
for (const [name, mutate] of [
  ['missing closure journal', f => { delete f.facts.closure.paused; }],
  ['foreign closure journal', f => { f.facts.closure.beginIntent.subject_id = 'another-cohort'; }],
  ['closure context drift', f => { const row = f.facts.closure.beginIntent, value = JSON.parse(row.details_json); value.context.source.worker.latestVersion = randomUUID(); row.details_json = JSON.stringify(value); }],
  ['paused marker falsely claims quiescence', f => { const row = f.facts.closure.paused, value = JSON.parse(row.details_json); value.quiescenceVerified = true; row.details_json = JSON.stringify(value); }],
  ['edited closed window', f => { const row = f.facts.closure.closed, value = JSON.parse(row.details_json); value.to--; row.details_json = JSON.stringify(value); }],
]) test(`rejects ${name}`, async () => { const f = structuredClone(base); mutate(f); await assert.rejects(derive(f)); });
test('cannot hide an acknowledged duplicate by omitting its prior delivery row and both telemetry records', async () => {
  const f = structuredClone(base), log = logs(f).find(event => event.source.kind === 'suppressed_original_ack');
  f.facts.rows.audit = f.facts.rows.audit.filter(row => row.id !== log.source.deliveryId);
  const requestId = log.$metadata.requestId;
  f.raw.pages[0].result.events.events = events(f).filter(event => event.$metadata.requestId !== requestId);
  f.raw.pages[0].result.events.count -= 2;
  await assert.rejects(derive(f), { code: 'queue_workload_closure_delivery_changed' });
});
test('retains a legitimate in-flight terminal duplicate observed after Queue pause and before fresh quiescence', async () => {
  const f = structuredClone(base), log = structuredClone(logs(f).find(event => event.source.kind === 'terminal_ack'));
  const invocation = structuredClone(events(f).find(event => event.$metadata.type === 'cf-worker-event' && event.$metadata.requestId === log.$metadata.requestId));
  const deliveryId = randomUUID(), at = f.facts.close.queuePausedAt + 1;
  const row = structuredClone(f.facts.rows.audit.find(row => row.id === log.source.deliveryId));
  row.id = deliveryId; row.created_at = at; f.facts.rows.audit.push(row);
  log.$metadata.id = 'late-duplicate-log'; invocation.$metadata.id = 'late-duplicate-event';
  log.$metadata.requestId = invocation.$metadata.requestId = 'late-duplicate-request';
  log.timestamp = invocation.timestamp = at * 1000; log.source.at = at; log.source.deliveryId = deliveryId;
  append(f, invocation); append(f, log);
  const receipt = await derive(f);
  assert.equal(receipt.expectedInvocations, 104); assert.equal(receipt.workload.terminalAcks, 2);
});
test('terminal acknowledgement may reserve its delivery before the paid owner finishes, then observe terminal state', async () => {
  const f = structuredClone(base), log = logs(f).find(event => event.source.kind === 'terminal_ack');
  const job = f.facts.rows.jobs.find(row => row.id === log.source.jobId);
  const delivery = f.facts.rows.audit.find(row => row.id === log.source.deliveryId);
  delivery.created_at = job.finished_at - 1; log.source.at = job.finished_at;
  for (const key of ['beginIntent', 'paused']) {
    const row = f.facts.closure[key], value = JSON.parse(row.details_json);
    value.baselineDeliveries.find(item => item.id === delivery.id).created_at = delivery.created_at;
    row.details_json = JSON.stringify(value);
  }
  assert.equal((await derive(f)).workload.terminalAcks, 1);
  log.source.at = job.finished_at - 1;
  await assert.rejects(derive(f), { code: 'queue_workload_terminal_duplicate_mismatch' });
});


test('ambiguous Queue workload strings cannot replace or hide beside complete marker populations', async () => {
  for(const source of malformedMarkerCandidates('tallyman_queue_workload')){
    const f=structuredClone(base),extra=structuredClone(logs(f)[0]);extra.$metadata.id='ambiguous-extra';extra.source=source;append(f,extra);
    await assert.rejects(derive(f));
  }
  const f=structuredClone(base);logs(f)[0].source=duplicatedMarkerVersion(logs(f)[0].source);await assert.rejects(derive(f));
});
