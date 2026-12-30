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

test('only Queue plans permit observed count, while numeric Queue and scheduled plans remain compatible', () => {
  for (const id of ['queue_results_100', 'queue_near_limit', 'queue_over_limit']) {
    const plan = { schemaVersion: 1, scenarios: [{ ...scenario, id, expectedInvocations: 'observed' }] };
    assert.deepEqual(validatePlan(plan, NOW), plan);
  }
  for (const id of ['scheduled_dispatch_25', 'scheduled_repair_25', 'scheduled_operations', 'fetch_cold_auth', 'fetch_protected_assets', 'fetch_max_grid']) {
    assert.throws(() => validatePlan({ schemaVersion: 1, scenarios: [{ ...scenario, id, expectedInvocations: 'observed' }] }, NOW),
      { code: 'invalid_collection_plan' });
    assert.doesNotThrow(() => validatePlan({ schemaVersion: 1, scenarios: [{ ...scenario, id }] }, NOW));
  }
  for (const count of ['100', 'Observed', 'auto', null, 0, 99, 2001]) {
    assert.throws(() => validatePlan({ schemaVersion: 1, scenarios: [{ ...scenario, expectedInvocations: count }] }, NOW));
  }
});

test('observed capture retains all invocation kinds and original plan, deriving the count independently of log records', async () => {
  const planned = { ...scenario, id: 'queue_over_limit', expectedInvocations: 'observed' }, invocations = [...events(), event(100), event(101)];
  invocations[100].source = { classification: 'deliberate_drop', jobId: 'same-synthetic-job' };
  invocations[101].source = { classification: 'duplicate_ack', jobId: 'same-synthetic-job' };
  invocations[101].$workers.outcome = 'exceededCpu'; invocations[101].$workers.cpuTimeMs = 10;
  const rows = invocations.flatMap((value, index) => [value, { ...structuredClone(value), source: { event: 'SYNTHETIC WORKLOAD' },
    $metadata: { ...value.$metadata, id: `synthetic-log-${index}`, type: 'cf-worker-log' } }]);
  let calls = 0, queryId;
  const captured = await collectScenario(planned, { ...credentials, fetcher: async (_url, options) => {
    const body = JSON.parse(options.body); calls++;
    assert.deepEqual(body.timeframe, { from: scenario.from, to: scenario.to });
    assert.deepEqual(body.parameters.filters, [
      { key: '$workers.scriptName', operation: 'eq', type: 'string', value: scenario.workerName },
      { key: '$workers.scriptVersion.id', operation: 'eq', type: 'string', value: scenario.versionId },
      { key: '$workers.eventType', operation: 'eq', type: 'string', value: 'queue' },
    ]);
    if (calls === 1) { queryId = body.queryId; return response(rows.slice(0, 120), rows.length); }
    assert.equal(body.queryId, queryId); assert.equal(body.offset, 'synthetic-log-59');
    return response(rows.slice(120), rows.length);
  } });
  assert.equal(calls, 2); assert.equal(planned.expectedInvocations, 'observed');
  assert.equal(captured.partial.expectedInvocations, 102); assert.equal(captured.partial.samples.length, 102);
  assert.equal(captured.partial.samples.at(-1).outcome, 'exceededCpu'); assert.equal(captured.partial.samples.at(-1).cpuMs, 10);
  const raw = JSON.parse(captured.rawBytes);
  assert.deepEqual(raw.scenario, planned); assert.equal(raw.pages.reduce((sum, page) => sum + page.result.events.events.length, 0), 204);
  assert.equal(verifyCapturedScenario(raw, captured.partial, NOW), true);
  const edited = structuredClone(captured.partial); edited.expectedInvocations = 100; edited.samples = edited.samples.slice(0, 100);
  assert.throws(() => verifyCapturedScenario(raw, edited, NOW), { code: 'telemetry_proof_mismatch' });
  assert.throws(() => verifyCapturedScenario(raw, { ...captured.partial, expectedInvocations: 'observed' }, NOW), { code: 'telemetry_proof_mismatch' });
});

test('observed counts enforce 100 through 2000 actual invocations rather than total records', async () => {
  const planned = { ...scenario, expectedInvocations: 'observed' };
  for (const count of [100, 2000]) {
    const captured = await collectScenario(planned, { ...credentials, fetcher: async () => response(Array.from({ length: count }, (_, index) => event(index))) });
    assert.equal(captured.partial.expectedInvocations, count);
    assert.equal(verifyCapturedScenario(JSON.parse(captured.rawBytes), captured.partial, NOW), true);
  }
  for (const count of [99, 2001]) {
    const rows = Array.from({ length: count }, (_, index) => event(index));
    if (count === 99) rows.push({ ...event(100), $metadata: { id: 'synthetic-extra-log', type: 'cf-worker-log' } });
    let calls = 0; const diagnostics = [];
    await assert.rejects(collectScenario(planned, { ...credentials, fetcher: async () => {
      const offset = calls++ * 2000; return response(rows.slice(offset, offset + 2000), rows.length);
    }, recordDiagnostic: value => diagnostics.push(value) }), { code: 'invocation_count_mismatch' });
    assert.equal(diagnostics.length, 1); assert.equal(diagnostics[0].eligibleForGate, false);
    assert.equal(diagnostics[0].scenario.expectedInvocations, 'observed');
    assert.equal(diagnostics[0].pages.reduce((sum, page) => sum + page.result.events.events.length, 0), rows.length);
  }
});

test('observed mode preserves failure diagnostics for missing metrics, duplicate records, sampling and unstable totals', async () => {
  const planned = { ...scenario, expectedInvocations: 'observed' };
  for (const kind of ['metrics', 'duplicate', 'sampled', 'unstable']) {
    const rows = [...events(), event(100)], diagnostics = []; let calls = 0;
    if (kind === 'metrics') delete rows[100].$workers.cpuTimeMs;
    if (kind === 'duplicate') rows[100] = rows[0];
    await assert.rejects(collectScenario(planned, { ...credentials, fetcher: async () => {
      calls++;
      const envelope = await response(kind === 'unstable' ? calls === 1 ? rows.slice(0, 50) : rows.slice(50) : rows,
        kind === 'unstable' && calls === 2 ? 102 : 101).json();
      if (kind === 'sampled') envelope.result.statistics = { abr_level: 2 };
      return new Response(JSON.stringify(envelope));
    }, recordDiagnostic: value => diagnostics.push(value) }));
    assert.equal(calls, kind === 'unstable' ? 2 : 1); assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].eligibleForGate, false); assert.equal(diagnostics[0].scenario.expectedInvocations, 'observed');
    assert.throws(() => verifyCapturedScenario(diagnostics[0], { ...scenario, expectedInvocations: 101, samples: [] }, NOW),
      { code: 'invalid_telemetry_proof' });
  }
});

test('verification rederives observed count and metrics instead of accepting edited evidence or fixed-count substitutions', async () => {
  const captured = await collectScenario({ ...scenario, expectedInvocations: 'observed' },
    { ...credentials, fetcher: async () => response([...events(), event(100)]) });
  const raw = JSON.parse(captured.rawBytes);
  const altered = structuredClone(captured.partial); altered.samples[100].cpuMs = 9;
  assert.throws(() => verifyCapturedScenario(raw, altered, NOW), { code: 'telemetry_samples_mismatch' });
  for (const changes of [{ expectedInvocations: 100 }, { from: scenario.from + 1 }, { to: scenario.to - 1 }]) {
    assert.throws(() => verifyCapturedScenario(raw, { ...captured.partial, ...changes }, NOW), { code: 'telemetry_proof_mismatch' });
  }
  raw.scenario.expectedInvocations = 100;
  assert.throws(() => verifyCapturedScenario(raw, captured.partial, NOW), { code: 'invocation_count_mismatch' });
});

test('asynchronous page reads cannot replace the original fixed window or observed count mode', async () => {
  const planned = { ...scenario, expectedInvocations: 'observed' }, original = structuredClone(planned);
  const rows = [...events(), event(100)]; let calls = 0;
  const captured = await collectScenario(planned, { ...credentials, fetcher: async (_url, options) => {
    calls++; const body = JSON.parse(options.body);
    assert.deepEqual(body.timeframe, { from: original.from, to: original.to });
    if (calls === 1) {
      planned.expectedInvocations = 100; planned.from++; planned.to--;
      return response(rows.slice(0, 50), 101);
    }
    return response(rows.slice(50), 101);
  } });
  const raw = JSON.parse(captured.rawBytes);
  assert.deepEqual(raw.scenario, original); assert.equal(captured.partial.expectedInvocations, 101);
  assert.equal(verifyCapturedScenario(raw, captured.partial, NOW), true);
});

test('native envelope and every event reject contradictions, preserve diagnostic and generic CPU failures',async()=>{
 const variants=[v=>v.truncated=true,v=>v.result.events.errors=[{code:1}],v=>v.result.run.result_info={truncated:'false'},v=>v.result.run.result_info=null,v=>v.result.events.statistics=null,v=>v.result.events.statistics={abr_level:2},v=>v.result.events.statistics={abr_level:null},v=>v.result.events.sampleInterval=2,v=>v.result.events.series=[{data:[{sampleInterval:1,interval:2}]}],v=>v.result.events.series=[{data:[{sampleInterval:1,aggregates:{_interval:2}}]}],v=>v.result.events.series=[{data:[{count:100,errors:0}]}],v=>v.result.events.series=[{data:[{sampleInterval:1,errors:'0'}]}],v=>v.result.events.events[0].$metadata.truncated=true,v=>v.result.events.events[0].$cloudflare={sampleInterval:2}];
 const base=await response(events()).json(),good=await collectScenario(scenario,{...credentials,fetcher:async()=>Response.json(base)});
 for(const alter of variants){const v=structuredClone(base);alter(v);let diagnostic;await assert.rejects(collectScenario(scenario,{...credentials,fetcher:async()=>Response.json(v),recordDiagnostic:d=>{diagnostic=d;}}));assert.equal(diagnostic.eligibleForGate,false);const raw=JSON.parse(good.rawBytes);raw.pages=[v];assert.throws(()=>verifyCapturedScenario(raw,good.partial,NOW));}
 const v=structuredClone(base);v.result.events.events[0].$workers.outcome='exceededCpu';v.result.events.series=[{data:[{sampleInterval:1,interval:1,errors:1,count:100}]}];const result=await collectScenario(scenario,{...credentials,fetcher:async()=>Response.json(v)});assert.equal(result.partial.samples[0].outcome,'exceededCpu');assert.equal(JSON.parse(result.rawBytes).pages[0].result.events.series[0].data[0].errors,1);
});
