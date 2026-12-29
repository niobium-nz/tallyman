import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectScenario, validatePlan, verifyCapturedScenario } from '../../scripts/gates/collect.mjs';
import { sha256 } from '../../scripts/gates/evaluate.mjs';
import { NOW } from './fixtures.mjs';
const scenario = { id: 'queue_near_limit', workerName: 'tallyman-staging', versionId: 'synthetic-version', from: NOW - 60000, to: NOW - 1000, expectedInvocations: 100 };
const event = index => ({ dataset: 'cloudflare-workers', source: 'SYNTHETIC TEST EVENT', timestamp: NOW - 2000,
  $metadata: { id: `synthetic-event-${index}`, type: 'cf-worker-event', requestId: `synthetic-request-${index}` },
  $workers: { scriptName: scenario.workerName, scriptVersion: { id: scenario.versionId }, eventType: 'queue', outcome: 'ok', cpuTimeMs: 0, wallTimeMs: 100 } });
const events = () => Array.from({ length: 100 }, (_, index) => event(index));
const response = (items, count = items.length) => new Response(JSON.stringify({ success: true, result: { run: { status: 'COMPLETED' }, events: { count, events: items } } }));
const credentials = { accountId: 'a'.repeat(32), token: 'synthetic-secret', now: NOW };

test('collector executes only bounded read-only telemetry queries and preserves floor precision plus private raw evidence', async () => {
  let calls = 0;
  const result = await collectScenario(scenario, { ...credentials, fetcher: async (url, options) => {
    calls++; assert.ok(url.endsWith('/workers/observability/telemetry/query')); assert.equal(options.method, 'POST');
    const body = JSON.parse(options.body); assert.equal(body.dry, true); assert.equal(body.view, 'events'); assert.equal(body.limit, 2000);
    assert.deepEqual(body.parameters.filters.map(filter => filter.key), ['$workers.scriptName', '$workers.scriptVersion.id', '$workers.eventType']);
    assert.ok(!options.body.includes('cpuTimeMs')); return response(events());
  } });
  assert.equal(calls, 1); assert.equal(result.partial.samples.length, 100); assert.equal(result.partial.samples[0].cpuMs, 0);
  assert.equal(result.partial.cpuPrecision, 'floor-ms'); assert.equal(sha256(result.rawBytes), result.digest);
  assert.equal(result.partial.samples[0].id, sha256('synthetic-request-0'));
  assert.equal(Object.hasOwn(result.partial, 'operations'), false); // Collection cannot invent D1/Queue metrics.
});
test('pagination follows exact event cursors and verifies the complete immutable window', async () => {
  let calls = 0; const all = events();
  const result = await collectScenario(scenario, { ...credentials, fetcher: async (_url, options) => {
    const body = JSON.parse(options.body); calls++;
    if (calls === 1) return response(all.slice(0, 50), 100);
    assert.equal(body.offset, 'synthetic-event-49'); assert.equal(body.offsetDirection, 'next'); return response(all.slice(50), 100);
  } });
  assert.equal(calls, 2); assert.equal(result.partial.samples.length, 100);
});
test('missing metrics, wrong version, truncated logs and incomplete or duplicate data fail collection', async () => {
  for (const alter of [
    rows => { delete rows[0].$workers.cpuTimeMs; }, rows => { rows[0].$workers.scriptVersion.id = 'other-version'; },
    rows => { rows[0].$workers.truncated = true; }, rows => { rows.pop(); }, rows => { rows[1] = rows[0]; },
    rows => { rows[0].$metadata.type = 'cf-worker-log'; }, rows => { rows[0].timestamp = 0; },
  ]) {
    const rows = events(); alter(rows);
    await assert.rejects(collectScenario(scenario, { ...credentials, fetcher: async () => response(rows) }));
  }
});
test('CPU exceptions and boundary values are retained for the evaluator instead of being filtered away', async () => {
  const rows = events(); rows[0].$workers.outcome = 'exceededCpu'; rows[0].$workers.cpuTimeMs = 10;
  const result = await collectScenario(scenario, { ...credentials, fetcher: async () => response(rows) });
  assert.equal(result.partial.samples[0].outcome, 'exceededCpu'); assert.equal(result.partial.samples[0].cpuMs, 10);
});

test('normalised metrics must exactly match the complete byte-hashed private capture', async () => {
  const captured = await collectScenario(scenario, { ...credentials, fetcher: async () => response(events()) });
  const raw = JSON.parse(captured.rawBytes);
  assert.equal(verifyCapturedScenario(raw, captured.partial, NOW), true);
  const edited = structuredClone(captured.partial); edited.samples[0].cpuMs = 9;
  assert.throws(() => verifyCapturedScenario(raw, edited, NOW), error => error.code === 'telemetry_samples_mismatch');
  raw.pages[0].result.events.events.pop();
  assert.throws(() => verifyCapturedScenario(raw, captured.partial, NOW), error => error.code === 'incomplete_telemetry_capture');
});
test('collector never retries transport or API failures and rejects unsettled pagination totals', async () => {
  let calls = 0;
  await assert.rejects(collectScenario(scenario, { ...credentials, fetcher: async () => { calls++; throw new Error('SYNTHETIC PRIVATE'); } }));
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(collectScenario(scenario, { ...credentials, fetcher: async () => { calls++; return new Response('SYNTHETIC PRIVATE', { status: 403 }); } }), error => error.code === 'telemetry_query_failed');
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(collectScenario(scenario, { ...credentials, fetcher: async () => { calls++; return calls === 1 ? response(events().slice(0, 50), 100) : response(events().slice(50), 101); } }), error => error.code === 'unstable_telemetry_window');
});
test('collection requires explicit bounded staging scenarios, recent windows and protected credentials', async () => {
  for (const change of [{ workerName: 'tallyman-production' }, { from: 0 }, { to: NOW + 1 }, { expectedInvocations: 99 }, { id: 'unknown' }]) {
    assert.throws(() => validatePlan({ schemaVersion: 1, scenarios: [{ ...scenario, ...change }] }, NOW));
  }
  await assert.rejects(collectScenario(scenario, { now: NOW, fetcher: async () => assert.fail('must not query') }), error => error.code === 'missing_protected_credentials');
});

test('scheduled capture includes both documented handler names without filtering failures or console events', async () => {
  const planned = { ...scenario, id: 'scheduled_dispatch_25' }, rows = events();
  rows.forEach((row, index) => { row.$workers.eventType = index % 2 ? 'cron' : 'scheduled'; });
  rows.push({ ...structuredClone(rows[0]), source: { event: 'unrelated' },
    $metadata: { ...rows[0].$metadata, id: 'synthetic-console', type: 'cf-worker-log' } });
  const result = await collectScenario(planned, { ...credentials, fetcher: async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.deepEqual(body.parameters.filters.at(-1), { key: '$workers.eventType', operation: 'in', type: 'string', value: 'scheduled,cron' });
    return response(rows);
  } });
  assert.equal(result.partial.samples.length, 100);
  assert.equal(JSON.parse(result.rawBytes).pages[0].result.events.events.length, 101);
  assert.equal(verifyCapturedScenario(JSON.parse(result.rawBytes), result.partial, NOW), true);
});

test('unfinished queries and sampled results cannot establish complete telemetry, including re-read captures', async () => {
  for (const change of [
    envelope => { delete envelope.result.run; }, envelope => { envelope.result.run.status = 'STARTED'; },
    envelope => { envelope.result.statistics = { abr_level: 2 }; },
    envelope => { envelope.result.run.statistics = { abr_level: 2 }; },
    envelope => { envelope.result.statistics = { abr_level: '1' }; },
  ]) {
    const envelope = await response(events()).json(); change(envelope);
    await assert.rejects(collectScenario(scenario, { ...credentials, fetcher: async () => new Response(JSON.stringify(envelope)) }));
    const captured = await collectScenario(scenario, { ...credentials, fetcher: async () => response(events()) });
    const raw = JSON.parse(captured.rawBytes); change(raw.pages[0]);
    assert.throws(() => verifyCapturedScenario(raw, captured.partial, NOW));
  }
});

test('received invalid pages remain private diagnostic data and cannot be promoted to telemetry proof', async () => {
  for (const change of [
    envelope => { envelope.result.run.status = 'STARTED'; },
    envelope => { envelope.result.statistics = { abr_level: 2 }; },
    envelope => { envelope.result.events.events[0].$workers.truncated = true; },
    envelope => { delete envelope.result.events.events[0].$workers.cpuTimeMs; },
  ]) {
    const envelope = await response(events()).json(); change(envelope); const diagnostics = [];
    await assert.rejects(collectScenario(scenario, { ...credentials, fetcher: async () => new Response(JSON.stringify(envelope)),
      recordDiagnostic: value => diagnostics.push(value) }));
    assert.equal(diagnostics.length, 1); assert.equal(diagnostics[0].eligibleForGate, false);
    assert.deepEqual(diagnostics[0].pages, [envelope]);
    assert.throws(() => verifyCapturedScenario(diagnostics[0], { ...scenario, samples: [] }, NOW),
      error => error.code === 'invalid_telemetry_proof');
  }
});
