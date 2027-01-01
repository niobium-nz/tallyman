import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveScheduledWorkload, verifyScheduledWorkload } from '../../scripts/gates/workload.mjs';
import { deriveScheduledTickWitness } from '../../scripts/gates/scheduled-tick-witness.mjs';
import { normalizeInvocations } from '../../scripts/gates/collect.mjs';
import { sha256 } from '../../scripts/gates/evaluate.mjs';
import { NOW } from './fixtures.mjs';
import { malformedMarkerCandidates, duplicatedMarkerVersion } from './log-marker-fixtures.mjs';

// Synthetic REST-shaped records only. No fixture claims deployed provenance.
const empty = () => ({ unpaidClaimsRecovered: 0, paidClaimsUnknown: 0, deadlineJobsCancelled: 0,
  deadlinePaidUnknown: 0, publishedJobs: 0, deletedJobs: 0, deletedSummaries: 0, deletedAuditEvents: 0 });
const payload = (counts = {}, branch = 'collector') => {
  const values = { ...empty(), ...counts };
  return { event: 'tallyman_scheduled_workload', schemaVersion: 1, branch,
    status: Object.values(values).some(value => value > 0) ? 'worked' : 'idle', completed: true, counts: values };
};
function capture(id = 'scheduled_dispatch_25') {
  const scenario = { id, workerName: 'tallyman-staging', versionId: 'synthetic-version',
    from: NOW - 60000, to: NOW - 1000, expectedInvocations: 100 };
  const events = [];
  for (let index = 0; index < 100; index++) {
    const common = { dataset: 'cloudflare-workers', timestamp: NOW - 5000 + index,
      $workers: { scriptName: scenario.workerName, scriptVersion: { id: scenario.versionId }, eventType: index % 2 ? 'scheduled' : 'cron' } };
    events.push({ ...structuredClone(common), source: { synthetic: true },
      $metadata: { id: `synthetic-event-${index}`, requestId: `synthetic-request-${index}`, type: 'cf-worker-event' },
      $workers: { ...common.$workers, cpuTimeMs: 0, wallTimeMs: 20, outcome: 'ok' } });
    const counts = index === 0 ? id === 'scheduled_dispatch_25' ? { publishedJobs: 25 } :
      id === 'scheduled_repair_25' ? { unpaidClaimsRecovered: 25 } : { deletedJobs: 25, deletedSummaries: 25 } :
      index === 1 ? id === 'scheduled_operations' ? { deletedJobs: 25, deletedSummaries: 24 } : { paidClaimsUnknown: 1 } : {};
    const value = payload(counts, id === 'scheduled_operations' ? 'operations' : 'collector');
    events.push({ ...structuredClone(common), source: index % 2 ? JSON.stringify(value) : value,
      $metadata: { id: `synthetic-log-${index}`, requestId: `synthetic-request-${index}`, type: 'cf-worker-log', level: 'log' } });
  }
  return { source: 'cloudflare_workers_logs', capturedAt: NOW, scenario,
    pages: [{ success: true, result: { run: { status: 'COMPLETED' }, events: { count: events.length, events } } }] };
}
const events = raw => raw.pages.flatMap(page => page.result.events.events);
const log = raw => events(raw).find(event => event.$metadata.type === 'cf-worker-log');
const invocation = raw => events(raw).find(event => event.$metadata.type === 'cf-worker-event');
const hash = raw => sha256(`${JSON.stringify(raw, null, 2)}\n`);
const derive = raw => deriveScheduledWorkload(raw, { rawProofSha256: hash(raw), now: NOW });
function append(raw, event) {
  raw.pages[0].result.events.events.push(event);
  raw.pages[0].result.events.count++;
}
function normalized(raw, receipt) {
  return { id: raw.scenario.id, handler: 'scheduled', from: raw.scenario.from, to: raw.scenario.to,
    expectedInvocations: raw.scenario.expectedInvocations, rawProofSha256: hash(raw), workload: receipt.workload,
    samples: normalizeInvocations(events(raw), raw.scenario) };
}

test('derives one private hash-associated record per real invocation identity, accepting both documented source forms and scheduled aliases', () => {
  const raw = capture();
  const extra = structuredClone(log(raw)); extra.$metadata.id = 'synthetic-ordinary-log'; extra.source = 'routine unrelated log'; append(raw, extra);
  const receipt = derive(raw);
  assert.equal(receipt.scope, 'tracked_batch_work_only');
  assert.equal(receipt.operation, 'verify_scheduled_workload');
  assert.equal(receipt.rawProofSha256, hash(raw));
  assert.deepEqual(receipt.workload, { maximumInvocations: 1, partialInvocations: 1, idleInvocations: 98 });
  assert.equal(receipt.invocations.length, 100);
  const row = receipt.invocations.find(item => item.id === sha256('synthetic-request-0'));
  assert.deepEqual(row, { id: sha256('synthetic-request-0'), invocationEventSha256: sha256('synthetic-event-0'),
    workloadEventSha256: sha256('synthetic-log-0'), at: NOW - 5000, workloadAt: NOW - 5000,
    branch: 'collector', status: 'worked', counts: { ...empty(), publishedJobs: 25 }, classification: 'maximum' });
  assert.equal(JSON.stringify(receipt).includes('synthetic-request-'), false);
  assert.equal(Object.hasOwn(receipt, 'origin'), false);
  assert.equal(Object.hasOwn(receipt, 'gate'), false);
  assert.equal(verifyScheduledWorkload(raw, receipt, normalized(raw, receipt), { rawProofSha256: hash(raw), now: NOW }), true);
});

test('named batch maxima do not claim exhaustive operations or treat unrelated maximum counters as the scenario maximum', () => {
  const repair = capture('scheduled_repair_25');
  const repairLogs = events(repair).filter(event => event.$metadata.type === 'cf-worker-log');
  repairLogs[1].source = payload({ publishedJobs: 25 });
  assert.deepEqual(derive(repair).workload, { maximumInvocations: 1, partialInvocations: 1, idleInvocations: 98 });
  const operations = capture('scheduled_operations');
  const operationLogs = events(operations).filter(event => event.$metadata.type === 'cf-worker-log');
  operationLogs[2].source = payload({ deletedAuditEvents: 100 }, 'operations');
  const receipt = derive(operations);
  assert.deepEqual(receipt.workload, { maximumInvocations: 1, partialInvocations: 2, idleInvocations: 97 });
  assert.equal(receipt.invocations.find(item => item.id === sha256('synthetic-request-1')).classification, 'partial');
  assert.equal(receipt.invocations.find(item => item.id === sha256('synthetic-request-2')).classification, 'partial');
});

test('zero tracked counts can produce an idle counter receipt without inventing a maximum or whole-database idle claim', () => {
  const raw = capture();
  for (const event of events(raw)) if (event.$metadata.type === 'cf-worker-log') event.source = payload();
  const receipt = derive(raw);
  assert.deepEqual(receipt.workload, { maximumInvocations: 0, partialInvocations: 0, idleInvocations: 100 });
  assert.ok(receipt.invocations.every(item => item.classification === 'idle' && item.status === 'idle'));
  assert.equal(receipt.scope, 'tracked_batch_work_only');
});

test('only exact workload objects or one JSON string are supported, never message fallbacks, nested wrappers, or double encoding', () => {
  for (const mutate of [
    event => { event.$metadata.message = JSON.stringify(event.source); event.source = 'unstructured output'; },
    event => { event.source = { message: JSON.stringify(event.source) }; },
    event => { event.source = JSON.stringify(JSON.stringify(event.source)); },
    event => { event.source = [event.source]; },
    event => { event.source = `prefix ${JSON.stringify(event.source)}`; },
    event => { event.source.extra = 'unexpected'; },
    event => { event.source.counts.extra = 0; },
    event => { event.source.schemaVersion = 2; },
    event => { event.source = null; },
  ]) {
    const raw = capture(); mutate(log(raw)); assert.throws(() => derive(raw));
  }
  // An unsupported candidate cannot hide beside the valid completion.
  const raw = capture(), wrapper = structuredClone(log(raw));
  wrapper.$metadata.id = 'wrapped-candidate'; wrapper.source = { message: JSON.stringify(wrapper.source) }; append(raw, wrapper);
  assert.throws(() => derive(raw), error => error.code === 'unsupported_workload_log_shape');
});

test('completion, status, exact count keys, finite integer bounds, combined scan bounds, and branch counter segregation are enforced', () => {
  for (const mutate of [
    value => { value.completed = false; }, value => { value.status = 'benchmark_expired'; },
    value => { value.status = 'recovery_locked'; }, value => { value.status = 'idle'; },
    value => { value.branch = 'operations'; }, value => { value.branch = 'other'; },
    value => { delete value.counts.paidClaimsUnknown; }, value => { value.counts.publishedJobs = 26; },
    value => { value.counts.unpaidClaimsRecovered = 26; }, value => { value.counts.paidClaimsUnknown = 26; },
    value => { value.counts.deadlineJobsCancelled = 246; }, value => { value.counts.deadlinePaidUnknown = 246; },
    value => { value.counts.deadlineJobsCancelled = 245; value.counts.deadlinePaidUnknown = 1; },
    value => { value.counts.publishedJobs = -1; }, value => { value.counts.publishedJobs = 1.5; },
    value => { value.counts.publishedJobs = NaN; }, value => { value.counts.publishedJobs = Infinity; },
    value => { value.counts.publishedJobs = '25'; }, value => { value.counts.deletedJobs = 1; },
  ]) {
    const raw = capture(); mutate(log(raw).source); assert.throws(() => derive(raw));
  }
  for (const counts of [{ deletedJobs: 26 }, { deletedSummaries: 26 }, { deletedAuditEvents: 101 }, { publishedJobs: 1 }]) {
    const raw = capture('scheduled_operations'); log(raw).source = payload(counts, 'operations'); assert.throws(() => derive(raw));
  }
  const workedZero = capture(); log(workedZero).source = { ...payload(), status: 'worked' };
  assert.throws(() => derive(workedZero), error => error.code === 'inconsistent_scheduled_workload_status');
});

test('every log requires exact worker, version and handler scope and metadata request identity, without worker or event ID fallbacks', () => {
  for (const select of [log, invocation]) for (const mutate of [
    event => { event.$workers.requestId = event.$metadata.requestId; delete event.$metadata.requestId; },
    event => { event.$metadata.requestId = ''; }, event => { event.$metadata.requestId = ' mismatched '; },
    event => { event.$workers.requestId = 'other-request'; }, event => { event.$workers.scriptName = 'tallyman-production'; },
    event => { delete event.$workers.scriptVersion; }, event => { event.$workers.scriptVersion.id = 'other-version'; },
    event => { event.$workers.eventType = 'fetch'; }, event => { event.timestamp = NOW; }, event => { event.$metadata.id = ''; },
  ]) {
    const raw = capture(); mutate(select(raw)); assert.throws(() => derive(raw));
  }
});

test('duplicate or missing workload records, duplicate invocation identities, unassociated logs, and reused event IDs fail closed', () => {
  const missing = capture(); log(missing).source = 'routine output';
  assert.throws(() => derive(missing), error => error.code === 'missing_scheduled_workload');
  const duplicate = capture(), extra = structuredClone(log(duplicate)); extra.$metadata.id = 'second-workload'; append(duplicate, extra);
  assert.throws(() => derive(duplicate), error => error.code === 'ambiguous_scheduled_workload');
  const duplicateInvocation = capture(), invocations = events(duplicateInvocation).filter(event => event.$metadata.type === 'cf-worker-event');
  invocations[1].$metadata.requestId = invocations[0].$metadata.requestId;
  assert.throws(() => derive(duplicateInvocation), error => error.code === 'ambiguous_workload_invocation');
  const unassociated = capture(); log(unassociated).$metadata.requestId = 'unknown-invocation';
  assert.throws(() => derive(unassociated), error => error.code === 'unmatched_workload_log');
  const reused = capture(); log(reused).$metadata.id = invocation(reused).$metadata.id;
  assert.throws(() => derive(reused), error => error.code === 'invalid_telemetry_proof');
});

test('truncation, errors, failed invocation outcomes, and incomplete completion signals cannot be hidden by a valid workload', () => {
  for (const select of [log, invocation]) for (const mutate of [
    event => { event.$workers.truncated = true; }, event => { event.$workers.truncated = 'false'; },
    event => { event.$metadata.error = 'synthetic error'; }, event => { event.$metadata.level = 'error'; },
    event => { event.$workers.outcome = 'exceededCpu'; },
  ]) {
    const raw = capture(); mutate(select(raw)); assert.throws(() => derive(raw));
  }
  const raw = capture(), error = structuredClone(log(raw)); error.$metadata.id = 'ordinary-error'; error.source = 'ordinary output';
  error.$metadata.level = 'error'; append(raw, error); assert.throws(() => derive(raw));
});

test('complete unsampled pagination and unique raw IDs are checked before derivation', () => {
  const paged = capture(), all = events(paged);
  paged.pages = [all.slice(0, 100), all.slice(100)].map(rows => ({ success: true,
    result: { run: { status: 'COMPLETED', statistics: { abr_level: null } }, statistics: { abr_level: 1 }, events: { count: 200, events: rows } } }));
  assert.equal(derive(paged).invocations.length, 100);
  for (const mutate of [
    raw => { raw.pages[1].result.run.status = 'STARTED'; }, raw => { raw.pages[1].result.statistics.abr_level = 2; },
    raw => { raw.pages[1].result.run.statistics.abr_level = 2; }, raw => { raw.pages[1].result.events.events.pop(); },
    raw => { raw.pages[1].result.events.count++; }, raw => { raw.pages[1].result.events.events[0] = raw.pages[0].result.events.events[0]; },
    raw => { raw.capturedAt = raw.scenario.to - 1; }, raw => { raw.scenario.from = 0; },
  ]) {
    const raw = structuredClone(paged); mutate(raw); assert.throws(() => derive(raw));
  }
});

test('record ordering and JSON property ordering cannot alter a canonical receipt', () => {
  const raw = capture(), first = derive(raw), rearranged = structuredClone(raw);
  rearranged.pages[0].result.events.events.reverse();
  // Same caller-verified hash is supplied here solely to compare ordering logic.
  const second = deriveScheduledWorkload(rearranged, { rawProofSha256: hash(raw), now: NOW });
  assert.deepEqual(second, first);
  const receipt = JSON.parse(JSON.stringify(first, null, 2));
  receipt.workload = { idleInvocations: 98, partialInvocations: 1, maximumInvocations: 1 };
  assert.equal(verifyScheduledWorkload(raw, receipt, normalized(raw, receipt), { rawProofSha256: hash(raw), now: NOW }), true);
});

test('verification re-derives exact receipts, raw hash associations, normalized metrics, and scenario totals', () => {
  const raw = capture(), receipt = derive(raw), scenario = normalized(raw, receipt), options = { rawProofSha256: hash(raw), now: NOW };
  for (const mutate of [
    value => { value.rawProofSha256 = 'a'.repeat(64); }, value => { value.scope = 'all_database_work'; },
    value => { value.workload.maximumInvocations++; }, value => { value.invocations[0].counts.publishedJobs++; },
    value => { value.invocations[0].id = 'b'.repeat(64); }, value => { value.extra = true; }, value => { value.invocations.reverse(); },
  ]) {
    const changed = structuredClone(receipt); mutate(changed);
    assert.throws(() => verifyScheduledWorkload(raw, changed, scenario, options), error => error.code === 'scheduled_workload_receipt_mismatch');
  }
  for (const mutate of [
    value => { value.workload.idleInvocations++; }, value => { value.rawProofSha256 = 'c'.repeat(64); },
    value => { value.handler = 'queue'; }, value => { value.samples[0].cpuMs = 9; },
    value => { value.samples[0].id = 'd'.repeat(64); }, value => { value.id = 'scheduled_repair_25'; },
  ]) {
    const changed = structuredClone(scenario); mutate(changed); assert.throws(() => verifyScheduledWorkload(raw, receipt, changed, options));
  }
  assert.throws(() => deriveScheduledWorkload(raw, { now: NOW }), error => error.code === 'invalid_workload_raw_hash');
  const nonscheduled = capture(); nonscheduled.scenario.id = 'queue_near_limit';
  assert.throws(() => derive(nonscheduled), error => error.code === 'scheduled_workload_scenario_required');
});


const FIRST_TICK = Math.floor((NOW - 100 * 900_000) / 900_000) * 900_000;
function tickCapture(id='scheduled_dispatch_25') {
  const raw = capture(id);
  raw.scenario.from = FIRST_TICK;
  raw.scenario.to = FIRST_TICK + 100 * 900_000 - 1;
  // Invented delivery times need not equal the intended instant.
  const original = [...events(raw)];
  for (let i = 0; i < 100; i++) {
    const scheduledTimeMs = FIRST_TICK + i * 900_000;
    const [event, workload] = original.slice(i * 2, i * 2 + 2);
    event.timestamp = scheduledTimeMs + 10; workload.timestamp = scheduledTimeMs + 30;
    const marker = structuredClone(workload);
    marker.timestamp = scheduledTimeMs + 20;
    marker.$metadata.id = 'synthetic-tick-'+i;
    const value = { event:'tallyman_scheduled_tick', schemaVersion:1, cron:'quarter_hour', scheduledTimeMs };
    marker.source = i % 2 ? JSON.stringify(value) : value;
    append(raw, marker);
  }
  return raw;
}
const tickReceipt = (raw, overrides = {}) => deriveScheduledTickWitness({
  rawBytes: Buffer.from(JSON.stringify(raw, null, 2)+'\n'), rawProofSha256: hash(raw), firstScheduledTimeMs: FIRST_TICK, now: NOW,
  ...overrides,
});
const markers = raw => events(raw).filter(event=>event.$metadata.id.startsWith('synthetic-tick-'));
test('associates 100 fictional tick markers by exact invocation identity; conveys no actual timing or authority', () => {
  for (const id of ['scheduled_dispatch_25','scheduled_repair_25']) {
    const raw = tickCapture(id), v=tickReceipt(raw);
    assert.equal(v.observations.length,100);
    assert.equal(v.firstScheduledTimeMs,FIRST_TICK); assert.equal(v.lastScheduledTimeMs,FIRST_TICK+99*900_000);
    assert.deepEqual(v.observations[9],{id:sha256('synthetic-request-9'),scheduledTimeMs:FIRST_TICK+9*900_000,markerEventSha256:sha256('synthetic-tick-9')});
    assert.equal(v.gateAcceptance,'not_evaluated'); assert.equal(v.actualWindow,'not_evaluated'); assert.equal(v.effectAuthority,false);
    assert.equal(JSON.stringify(v).includes('synthetic-request-'),false);
    // Existing tracked workload result remains valid without treating the separate markers as completion.
    assert.equal(derive(raw).workload.maximumInvocations,1);
  }
});
test('refuses missing, duplicate, shifted, foreign or malformed tick association without substituting the intended time for observation', () => {
  const raw=tickCapture();
  assert.throws(()=>tickReceipt(raw,{rawProofSha256:'a'.repeat(64)}));
  assert.throws(()=>tickReceipt(raw,{firstScheduledTimeMs:FIRST_TICK+900_000}));
  assert.throws(()=>tickReceipt(tickCapture('scheduled_operations')));
  const missing=structuredClone(raw);
  missing.pages[0].result.events.events=events(missing).filter(e=>e.$metadata.id!=='synthetic-tick-0');
  missing.pages[0].result.events.count--;
  assert.throws(()=>tickReceipt(missing));
  for(const mutate of [
    m=>{m[1].source=JSON.stringify({...JSON.parse(m[1].source),scheduledTimeMs:FIRST_TICK});},
    m=>{m[0].$metadata.requestId='foreign-request';},
    m=>{m[0].source={...m[0].source,scheduledTimeMs:FIRST_TICK+1};},
    m=>{m[0].source={...m[0].source,actualStart:'invented'};},
    m=>{m[0].source={...m[0].source,cron:'other'};},
  ]) {
    const invalid=structuredClone(raw); mutate(markers(invalid)); assert.throws(()=>tickReceipt(invalid));
  }
  const duplicate=structuredClone(raw), extra=structuredClone(markers(duplicate)[0]);
  extra.$metadata.id='extra-marker'; append(duplicate,extra); assert.throws(()=>tickReceipt(duplicate));
});

test('a correlated intended tick does not hide or pass a high-CPU sample', () => {
  const raw=tickCapture();
  invocation(raw).$workers.cpuTimeMs=16;
  const receipt=tickReceipt(raw);
  assert.equal(receipt.observations.length,100);
  assert.equal(receipt.rawProofSha256,hash(raw));
  assert.equal(receipt.gateAcceptance,'not_evaluated');
  assert.equal(normalizeInvocations(events(raw),raw.scenario).filter(s=>s.cpuMs===16).length,1);
});


test('scheduled marker strings must be exact compact emitter bytes, never ambiguous JSON', () => {
  const raw=tickCapture(), good=markers(raw)[1].source, value=JSON.parse(good);
  for (const invalid of [
    good.replace('"scheduledTimeMs":', '"scheduledTimeMs":1,"scheduledTimeMs":'),
    good.replace('"event":', '"event":"wrong","event":'),
    good.replace('"schemaVersion":1', '"schemaVersion":0,"schemaVersion":1'),
    good.replace('"cron":"quarter_hour"', '"cron":"wrong","cron":"quarter_hour"'),
    JSON.stringify(value,null,2),
    good.replace('"cron":','"\\u0063ron":'),
    good.slice(0,-1),
  ]) {
    assert.notEqual(invalid,good);
    const copy=structuredClone(raw); markers(copy)[1].source=invalid;
    assert.throws(()=>tickReceipt(copy));
  }
  // A valid marker cannot coexist with a shadowed marker string for the same request.
  for (const hidden of [
    good.replace('"event":"tallyman_scheduled_tick"', '"event":"tallyman_scheduled_tick","event":"unrelated"'),
    good.replace('"event":"tallyman_scheduled_tick"', '"event":"\\u0074allyman_scheduled_tick","event":"unrelated"'),
    good.replace('"event":"tallyman_scheduled_tick"', '"event":"\\u0074allyman_scheduled_tick"').slice(0,-1),
    '{"event":"\\u0074allyman_scheduled_tick',
  ]) {
    const copy=structuredClone(raw), extra=structuredClone(markers(copy)[1]);
    extra.$metadata.id='shadowed-marker'; extra.source=hidden; append(copy,extra);
    assert.throws(()=>tickReceipt(copy));
  }
  assert.equal(tickReceipt(raw).observations.length,100);
});


test('ambiguous scheduled workload strings cannot replace or hide beside complete marker populations', () => {
  for(const source of malformedMarkerCandidates('tallyman_scheduled_workload')){
    const raw=capture(),extra=structuredClone(log(raw));extra.$metadata.id='ambiguous-extra';extra.source=source;append(raw,extra);
    assert.throws(()=>derive(raw));
  }
  const raw=capture();log(raw).source=duplicatedMarkerVersion(log(raw).source);assert.throws(()=>derive(raw));
});
