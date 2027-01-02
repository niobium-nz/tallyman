import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, chmod, writeFile, readFile, stat, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { emptyManifest } from '../../scripts/infra/reconcile.mjs';
import { InfraError } from '../../scripts/infra/cloudflare.mjs';
import { captureUsage, parseArguments, outputPath } from '../../scripts/ops/usage-capture.mjs';
import { D1_DAILY_REPORT_LIMIT, projectReportedD1DailyUsage } from '../../scripts/ops/d1-daily-usage-projection.mjs';
import { writePrivateJSON } from '../../scripts/gates/private-files.mjs';
import { loadPrivateUsage } from '../../scripts/ops/usage-import.mjs';
import { parseUsageObservation, assessUsage, usageMetricFresh, USAGE_METRICS } from '../../src/worker/usage.ts';

const NOW = Date.parse('2026-12-30T06:00:00Z') / 1000, START = NOW - 21600;
const bin = new Date(START * 1000).toISOString();
function fixture() {
  const manifest = emptyManifest('staging'), peer = emptyManifest('production');
  for (const state of [manifest, peer]) {
    state.ownership.workerCreated = true; state.database.id = state.environment === 'staging' ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222';
    state.queue.id = (state.environment === 'staging' ? 'b' : 'c').repeat(32);
  }
  const bindings = [
    { name: 'ENVIRONMENT', type: 'plain_text', text: manifest.environment },
    { name: 'DB', type: 'd1', id: manifest.database.id },
    { name: 'JOBS', type: 'queue', queue_name: manifest.queue.name },
  ];
  const databaseRows = [
    { uuid: manifest.database.id, name: manifest.database.name, file_size: 351000000 },
    { uuid: peer.database.id, name: peer.database.name, file_size: 20 },
    { uuid: 'other-db-id', name: 'private-other-db', file_size: 10 },
  ];
  const envelope = { result: databaseRows, result_info: { total_count: 3, count: 3, page: 1, total_pages: 1 }};
  const breakdown = [
    { bin, dataset: 'workers', service: manifest.workerName, count: 3, eventSize: 50000001.5 },
    { bin, dataset: 'workers', service: 'private-other-service', count: 2, eventSize: 20 },
    { bin, dataset: 'queues', service: manifest.workerName, count: 1, eventSize: 40 },
  ];
  const insights = {
    result: [
      { database_id: manifest.database.id, database_name: manifest.database.name, queries: 100, rows_read: 3000000, rows_written: 60000 },
      { database_id: '33333333-3333-4333-8333-333333333333', database_name: 'private-deleted-db', queries: 8, rows_read: 500, rows_written: 100 },
      { database_id: peer.database.id, database_name: peer.database.name, queries: 2, rows_read: 3, rows_written: 1 },
    ],
    result_info: { count: 3, order_by: 'rows_read', query_window: { from: bin, to: new Date(NOW * 1000).toISOString() } },
  };
  const logged = { breakdown, events: 6 };
  const calls = [];
  const queue = { queue_id: manifest.queue.id, queue_name: manifest.queue.name };
  let clock = NOW;
  const api = {
    async get(path) {
      calls.push(['GET', path]);
      if (path.endsWith('/workers/scripts/tallyman-staging/settings')) return { bindings: structuredClone(bindings) };
      assert.ok(path.endsWith('/queues/' + manifest.queue.id));
      if (queue.error) throw queue.error;
      return structuredClone(queue);
    },
    async request(method, path, body, query) {
      assert.equal(method, 'GET'); assert.equal(body, undefined);
      calls.push([method, path, query]);
      if (path.endsWith('/d1/database')) {
        assert.deepEqual(query, { page: 1, per_page: 50 });
        if (envelope.error) throw envelope.error;
        return structuredClone(envelope);
      }
      if (path.endsWith('/d1/insights/databases')) {
        assert.deepEqual(query, { since: bin, until: new Date(clock * 1000).toISOString(), order_by: 'rows_read', limit: 100 });
        if (insights.error) throw insights.error;
        return structuredClone(insights);
      }
      assert.ok(path.endsWith('/workers/observability/usage'));
      assert.deepEqual(query, { from: String(START * 1000), to: String(clock * 1000), tz: 'UTC' });
      if (logged.error) throw logged.error;
      return { result: structuredClone(logged) };
    },
  };
  const run = (overrides = {}) => captureUsage({ api, accountId: 'a'.repeat(32), manifest, peer, now: () => clock, ...overrides });
  return { run, api, manifest, peer, bindings, queue, databaseRows, envelope, insights, logged, breakdown, calls, advance: n => { clock += n; } };
}

test('fixture produces exact existing import schema and scoped partial estimates; only GET calls', async () => {
  const f = fixture(), result = await f.run(), m = result.metrics;
  assert.deepEqual(parseUsageObservation(result, NOW), result);
  assert.deepEqual(Object.keys(m), Object.keys(USAGE_METRICS));
  assert.equal(m.databaseBytes.value, 351000000); assert.equal(m.accountDatabaseBytes.value, 351000030);
  assert.equal(m.databaseBytes.quality, 'measured'); assert.equal(m.accountDatabaseBytes.coverage, 'complete');
  assert.equal(m.logBytes.value, 50000001.5); assert.equal(m.accountLogBytes.value, 50000061.5);
  assert.equal(m.logBytes.quality, 'estimated'); assert.equal(m.accountLogBytes.coverage, 'partial');
  assert.equal(m.logBytes.windowStart, START); assert.equal(m.logBytes.windowEnd, NOW);
  assert.equal(usageMetricFresh(m.logBytes, 'logBytes', NOW), true);
  assert.equal(usageMetricFresh(m.logBytes, 'logBytes', NOW + 3601), false);
  assert.equal(m.d1RowsRead.value, 3000000); assert.equal(m.d1RowsWritten.value, 60000);
  assert.equal(m.accountD1RowsRead.value, 3000503); assert.equal(m.accountD1RowsWritten.value, 60101);
  assert.equal(m.d1RowsRead.quality, 'measured'); assert.equal(m.accountD1RowsRead.coverage, 'partial');
  assert.equal(m.d1RowsRead.windowStart, START); assert.equal(m.d1RowsRead.windowEnd, NOW);
  for (const key of ['dynamicRequests','accountDynamicRequests','cpuLimitTerminations','queueOperations','accountQueueOperations']) {
    assert.equal(m[key].quality, 'unknown'); assert.equal(m[key].value, null); assert.equal(m[key].reason, 'not_collected');
  }
  assert.ok(assessUsage(result, undefined, NOW).some(alert => alert.code === 'storage_stop'));
  assert.ok(assessUsage(result, undefined, NOW).some(alert => alert.code === 'usage_observation_incomplete'));
  assert.equal(f.calls.length, 7); assert.ok(f.calls.every(call => call[0] === 'GET'));
  assert.doesNotMatch(JSON.stringify(result), /private-other|private-deleted|aaaaaa/);
});

test('incomplete inventory and duplicate or missing size do not establish account totals', async () => {
  for (const modify of [
    f => { delete f.envelope.result_info; },
    f => { f.envelope.result_info.total_count = 4; },
    f => { f.databaseRows[2].uuid = f.databaseRows[0].uuid; },
  ]) {
    const f = fixture(); modify(f);
    const m = (await f.run()).metrics;
    assert.equal(m.accountDatabaseBytes.value, null); assert.equal(m.databaseBytes.value, null);
    assert.equal(m.databaseBytes.reason, 'incomplete');
  }
  const f = fixture(); delete f.databaseRows[2].file_size;
  const m = (await f.run()).metrics;
  assert.equal(m.accountDatabaseBytes.value, null); assert.equal(m.databaseBytes.value, 351000000);
  f.databaseRows[0].file_size = 0; assert.equal((await f.run()).metrics.databaseBytes.value, 0);
});

test('wrong direct or peer target and binding drift abort the observation', async () => {
  for (const modify of [
    f => { f.databaseRows[0].name = 'renamed'; },
    f => { f.databaseRows[1].uuid = 'foreign-database-id'; },
    f => { f.bindings[1].id = 'foreign-db-id'; },
    f => { f.bindings.push({ name: 'extra', type: 'd1', id: f.peer.database.id }); },
    f => { f.bindings.push(f.bindings[1]); },
    f => { f.manifest.queue.id = f.peer.queue.id; },
  ]) { const f = fixture(); modify(f); await assert.rejects(f.run()); }
  const f = fixture(), original = f.api.get; let reads = 0;
  f.api.get = async p => { if (p.endsWith('/settings') && ++reads === 2) f.bindings[1].id = 'foreign-db-id'; return original(p); };
  await assert.rejects(f.run(), /capture_target_mismatch/);
});

test('Queue absence, replacement, renamed identity and mid-capture changes abort before producing a record', async () => {
  for (const change of [
    f => { f.queue.error = new InfraError('not_found', 'private queue identity', 404); },
    f => { f.queue.error = new InfraError('permission_denied', 'private queue identity', 403); },
    f => { f.queue.queue_id = 'replacement-queue-id'; },
    f => { f.queue.queue_name = 'private-renamed-queue'; },
    f => { delete f.queue.queue_id; },
  ]) {
    const f = fixture(); change(f);
    await assert.rejects(f.run(), error => /^capture_queue_identity_(unavailable|mismatch)$/.test(error.message) &&
      !error.message.includes('private'));
    assert.equal(f.calls.length, 2); // No metric requests or output handoff.
  }
  const f = fixture(), original = f.api.get; let queueReads = 0;
  f.api.get = async p => {
    if (p.includes('/queues/') && ++queueReads === 2) f.queue.queue_id = 'replacement-queue-id';
    return original(p);
  };
  await assert.rejects(f.run(), /capture_queue_identity_mismatch/);
  assert.equal(f.calls.length, 7); // A mismatch at final readback returns no record.
});

test('Insights rejects ambiguous, truncated, malformed or wrong-window data; no omitted database becomes zero', async () => {
  for (const change of [
    f => { f.insights.result = []; f.insights.result_info.count = 0; },
    f => { delete f.insights.result_info; },
    f => { f.insights.result_info.count = 4; },
    f => { f.insights.result_info.order_by = 'rows_written'; },
    f => { f.insights.result_info.query_window.from = '2026-12-29T23:00:00Z'; },
    f => { f.insights.result_info.query_window.to = '2026-12-30T06:00:01Z'; },
    f => { f.insights.result.reverse(); },
    f => { f.insights.result[1].database_id = f.insights.result[0].database_id; },
    f => { f.insights.result[0].database_id = 'not-a-uuid'; },
    f => { f.insights.result[0].database_name = 'private-foreign-db'; },
    f => { f.insights.result[2].database_name = null; },
    f => { delete f.insights.result[1].rows_read; },
    f => { f.insights.result[1].rows_written = -1; },
    f => { f.insights.result[1].queries = 0.5; },
    f => { f.insights.result = Array.from({length: 100}, (_, i) => ({
      ...f.insights.result[0], database_id: '44444444-4444-4444-8444-' + String(i).padStart(12, '0'),
      database_name: 'private-deleted-db-' + i, rows_read: 100 - i,
    })); f.insights.result_info.count = 100; },
  ]) {
    const f = fixture(); change(f); const m = (await f.run()).metrics;
    for (const key of ['d1RowsRead','d1RowsWritten','accountD1RowsRead','accountD1RowsWritten'])
      assert.equal(m[key].value, null);
  }
  const f = fixture(); f.insights.result.shift(); f.insights.result_info.count = 2;
  const m = (await f.run()).metrics;
  assert.equal(m.d1RowsRead.value, null); assert.equal(m.d1RowsWritten.value, null);
  assert.equal(m.accountD1RowsRead.value, 503); assert.equal(m.accountD1RowsWritten.value, 101);
  assert.equal(m.accountD1RowsRead.coverage, 'partial');
});
test('Insights permission denial and unsafe account integer sum stay unknown', async () => {
  const f = fixture(); f.insights.error = new InfraError('permission_denied', 'private', 403);
  assert.equal((await f.run()).metrics.d1RowsRead.reason, 'permission_denied');
  delete f.insights.error;
  for (const row of f.insights.result) row.rows_written = Number.MAX_SAFE_INTEGER;
  const m = (await f.run()).metrics;
  assert.equal(m.accountD1RowsWritten.value, null); assert.equal(m.d1RowsWritten.value, Number.MAX_SAFE_INTEGER);
});
test('pure reusable D1 projection preserves the same four partial reported values, no raw identities or capture', async () => {
  const f=fixture(),args={envelope:f.insights,selectedDatabase:f.manifest.database,peerDatabase:f.peer.database,start:START,end:NOW};
  const out=projectReportedD1DailyUsage(args);
  assert.deepEqual(out,{disposition:'reported_partial_values',values:{d1RowsRead:3000000,d1RowsWritten:60000,accountD1RowsRead:3000503,accountD1RowsWritten:60101}});
  assert.equal(f.calls.length,0);assert.doesNotMatch(JSON.stringify(out),/private-deleted-db|tallyman-staging|11111111/);
  const captured=(await f.run()).metrics;
  for(const [key,value] of Object.entries(out.values)){
    assert.equal(captured[key].value,value);assert.equal(captured[key].quality,'measured');assert.equal(captured[key].coverage,'partial');
    assert.equal(captured[key].windowStart,START);assert.equal(captured[key].windowEnd,NOW);
  }
  // Pure supplied response cannot establish a complete or gate-known fact.
  assert.deepEqual(Object.keys(out),['disposition','values']);
  out.values.d1RowsRead=0;assert.equal(projectReportedD1DailyUsage(args).values.d1RowsRead,3000000);
});
test('pure D1 projection preserves bounds, exact UTC, casefold uniqueness, owner and independent overflow', () => {
  const f=fixture(),args={envelope:f.insights,selectedDatabase:f.manifest.database,peerDatabase:f.peer.database,start:START,end:NOW};
  const empty={d1RowsRead:null,d1RowsWritten:null,accountD1RowsRead:null,accountD1RowsWritten:null};
  const refused=patch=>assert.deepEqual(projectReportedD1DailyUsage({...args,...patch}),{disposition:'reported_partial_values',values:empty});
  refused({start:NOW,end:NOW});refused({start:START+1});refused({end:START+86400});refused({end:NOW-1});refused({end:NOW+0.5});
  refused({selectedDatabase:null});refused({peerDatabase:null});
  for(const change of [
    e=>e.result_info.query_window.from='2026-12-29T23:00:00Z',
    e=>e.result_info.query_window.to='2026-12-30T06:00:00+00:00',
    e=>e.result_info.count=4,e=>e.result_info.order_by='rows_written',e=>e.result.reverse(),
    e=>e.result[0].database_name='foreign',e=>e.result[2].database_name=null,
    e=>e.result[0].queries=-1,e=>e.result[1].rows_read=0.5,e=>e.result[1].rows_written=Number.MAX_SAFE_INTEGER+1,
    e=>e.result[1].database_id='bad',e=>delete e.result[1],
    e=>{e.result[1].database_id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';e.result[2].database_id='AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';}
  ]) {const e=structuredClone(f.insights);change(e);refused({envelope:e});}
  const below=structuredClone(f.insights);
  below.result=Array.from({length:D1_DAILY_REPORT_LIMIT-1},(_,i)=>({
    database_id:'44444444-4444-4444-8444-'+String(i).padStart(12,'0'),database_name:null,queries:1,rows_read:1,rows_written:1}));
  below.result_info.count=below.result.length;
  assert.deepEqual(projectReportedD1DailyUsage({...args,envelope:below}).values,{d1RowsRead:null,d1RowsWritten:null,accountD1RowsRead:99,accountD1RowsWritten:99});
  below.result.push({...below.result[0],database_id:'55555555-5555-4555-8555-555555555555'});below.result_info.count=below.result.length;
  refused({envelope:below});
  const missing=structuredClone(f.insights);missing.result.shift();missing.result_info.count=2;
  assert.deepEqual(projectReportedD1DailyUsage({...args,envelope:missing}).values,{d1RowsRead:null,d1RowsWritten:null,accountD1RowsRead:503,accountD1RowsWritten:101});
  const overflow=structuredClone(f.insights);for(const row of overflow.result)row.rows_written=Number.MAX_SAFE_INTEGER;
  assert.deepEqual(projectReportedD1DailyUsage({...args,envelope:overflow}).values,{d1RowsRead:3000000,d1RowsWritten:Number.MAX_SAFE_INTEGER,accountD1RowsRead:3000503,accountD1RowsWritten:null});
  const zeros=structuredClone(f.insights);for(const row of zeros.result){row.rows_read=0;row.rows_written=0;}
  assert.deepEqual(projectReportedD1DailyUsage({...args,envelope:zeros}).values,{d1RowsRead:0,d1RowsWritten:0,accountD1RowsRead:0,accountD1RowsWritten:0});
  assert.equal(f.calls.length,0);
});
test('D1 extraction preserves the existing post-response observed clock, query and partial metric labels', async () => {
  const f=fixture(),request=f.api.request;
  f.api.request=async(...args)=>{const envelope=await request(...args);if(args[1].endsWith('/d1/insights/databases'))f.advance(3);return envelope;};
  const result=await f.run();
  for(const key of ['d1RowsRead','d1RowsWritten','accountD1RowsRead','accountD1RowsWritten']){
    const m=result.metrics[key];assert.equal(m.windowStart,START);assert.equal(m.windowEnd,NOW);assert.equal(m.observedAt,NOW+3);
    assert.equal(m.quality,'measured');assert.equal(m.coverage,'partial');assert.equal(m.reason,null);
  }
  assert.equal(f.calls.length,7);assert.equal(result.capturedAt,NOW+3);
});
test('missing, duplicated, malformed or disagreeing log bins remain explicitly unknown', async () => {
  for (const modify of [
    f => { f.logged.breakdown = []; f.logged.events = 0; },
    f => { f.logged.events += 1; },
    f => { f.breakdown[0].eventSize = -1; },
    f => { f.breakdown[2].bin = '2026-12-29T00:00:00Z'; },
    f => { f.breakdown.push({ ...f.breakdown[0], bin: '2026-12-30T00:00:00Z' }); },
  ]) {
    const f = fixture(); modify(f); const m = (await f.run()).metrics;
    assert.equal(m.logBytes.value, null); assert.equal(m.accountLogBytes.value, null);
  }
  const f = fixture(); f.logged.breakdown = [f.breakdown[1]]; f.logged.events = 2;
  const m = (await f.run()).metrics; assert.equal(m.logBytes.value, null); assert.equal(m.accountLogBytes.value, 20);
});
test('permission failures and non-permission errors remain distinguishable', async () => {
  const f = fixture(); f.envelope.error = new InfraError('permission_denied','private',403);
  f.logged.error = new Error('private endpoint');
  const m = (await f.run()).metrics;
  assert.equal(m.databaseBytes.reason, 'permission_denied');
  assert.equal(m.accountLogBytes.reason, 'unavailable'); assert.equal(m.logBytes.value, null);
});
test('capture crossing UTC midnight must not be used', async () => {
  const f = fixture(), original = f.api.get; let calls = 0;
  f.api.get = async p => { if (p.endsWith('/settings') && ++calls === 2) f.advance(86400); return original(p); };
  await assert.rejects(f.run(), /capture_window_changed/);
});
test('CLI needs explicit target and output; private output is importer-compatible and immutable', async t => {
  assert.throws(() => parseArguments(['capture', '--environment', 'production']));
  assert.throws(() => parseArguments(['capture', '--environment', 'staging', '--out', 'report', '--apply']));
  assert.equal(parseArguments(['capture','--environment','production','--out','report'])['--out'], 'report');
  const dir = await mkdtemp(join(tmpdir(), 'tallyman-usage-capture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o700);
  const out = join(dir, 'usage.json'), result = await fixture().run();
  await writePrivateJSON(await outputPath(out), result);
  assert.equal((await stat(out)).mode & 0o777, 0o600);
  assert.deepEqual(await loadPrivateUsage(out), result);
  const original = await readFile(out);
  await assert.rejects(outputPath(out)); await assert.rejects(writePrivateJSON(out, {}));
  assert.deepEqual(await readFile(out), original);
  const link = join(dir, 'link.json'); await symlink(out, link);
  await assert.rejects(outputPath(link));
  await chmod(dir, 0o755); await assert.rejects(outputPath(join(dir, 'new.json')));
  await assert.rejects(outputPath('./private-usage.json'));
});

test('opt-in Queue estimates preserve the current usage schema, unknown Worker/CPU counters and explicit stop threshold', async () => {
  const f=fixture(); let requests=0;
  const fetcher=async (url, opts)=>{
    requests++; assert.equal(url,'https://api.cloudflare.com/client/v4/graphql');
    assert.equal(opts.method,'POST');
    const vars=JSON.parse(opts.body).variables;
    assert.equal(vars.queueId,f.manifest.queue.id);
    return Response.json({errors:null,data:{viewer:{accounts:[{
      owned:[{dimensions:{datetimeMinute:bin,queueId:f.manifest.queue.id},sum:{billableOperations:7501.5}}],
      accountTotals:[{dimensions:{datetimeMinute:bin},sum:{billableOperations:7600}}],
    }]}}});
  };
  const previous=await f.run();
  assert.equal(previous.metrics.queueOperations.reason,'not_collected'); assert.equal(requests,0);
  const result=await f.run({queueAnalytics:{token:'synthetic',fetcher}});
  assert.equal(requests,1); assert.equal(result.metrics.queueOperations.value,7501.5);
  assert.equal(result.metrics.accountQueueOperations.value,7600);
  assert.equal(result.metrics.queueOperations.quality,'estimated'); assert.equal(result.metrics.accountQueueOperations.coverage,'partial');
  assert.equal(result.metrics.queueOperations.windowStart,START);
  for(const k of ['dynamicRequests','accountDynamicRequests','cpuLimitTerminations'])
    assert.equal(result.metrics[k].value,null);
  assert.ok(assessUsage(result,undefined,NOW).some(a=>a.code==='queue_usage_stop'));
  assert.deepEqual(parseUsageObservation(result,NOW),result);
  const denied=await f.run({queueAnalytics:{token:'synthetic',fetcher:async()=>new Response('private',{status:403})}});
  assert.equal(denied.metrics.queueOperations.reason,'permission_denied');
  assert.equal(denied.metrics.databaseBytes.value,previous.metrics.databaseBytes.value);
});
test('only the optional flag enables Queue analytics and cannot supply a host, token, query or second flag',()=>{
  const args=['capture','--environment','staging','--out','report'];
  assert.equal(parseArguments([...args,'--queue-analytics'])['--queue-analytics'],true);
  for(const suffix of [['--queue-analytics','--queue-analytics'],['--queue-query','arbitrary'],['--token','arbitrary'],['--host','arbitrary']])
    assert.throws(()=>parseArguments([...args,...suffix]));
});

test('even a successful optional GraphQL query is discarded if the verified Queue identity changes during capture',async()=>{
  const f=fixture(); let calls=0;
  const fetcher=async()=>{
    calls++; f.queue.queue_id='replacement-queue-id';
    return Response.json({errors:null,data:{viewer:{accounts:[{
      owned:[{dimensions:{datetimeMinute:bin,queueId:f.manifest.queue.id},sum:{billableOperations:7500}}],
      accountTotals:[{dimensions:{datetimeMinute:bin},sum:{billableOperations:7600}}],
    }]}}});
  };
  await assert.rejects(f.run({queueAnalytics:{token:'synthetic',fetcher}}),/capture_queue_identity_mismatch/);
  assert.equal(calls,1);
});

test('opt-in Worker fetch estimates map exact 2 existing keys; CPU remains unknown, privacy and warning preserved', async () => {
  const f=fixture(); let calls=0;
  const s={id:f.manifest.workerName,default_environment:{script:{id:f.manifest.workerName,tag:'synthetic-worker-tag',tags:[f.manifest.ownership.marker]}}};
  const get=f.api.get;
  f.api.get=async path=>path.endsWith('/workers/services/tallyman-staging') ? (f.calls.push(['GET',path]), structuredClone(s)) : get(path);
  const fetcher=async(url,opts)=>{
    calls++;assert.equal(url,'https://api.cloudflare.com/client/v4/graphql');assert.equal(opts.method,'POST');
    const body=JSON.parse(opts.body);
    assert.deepEqual(body.variables,{accountTag:'a'.repeat(32),workerName:f.manifest.workerName,scriptTag:s.default_environment.script.tag});
    const row={datetimeMinute:bin,eventType:'fetch',httpResponseStatus:0};
    return Response.json({errors:null,data:{viewer:{accounts:[{owned:[{dimensions:{...row,
      scriptName:f.manifest.workerName,scriptTag:s.default_environment.script.tag,scriptVersion:'11111111-1111-4111-8111-111111111111'},
      sum:{requests:10001},avg:{sampleInterval:2}}],accountTotals:[{dimensions:row,sum:{requests:11000},avg:{sampleInterval:2}}],
      ownedUnknown:[],accountUnknown:[]}]}}});
  };
  const prior=await f.run();assert.equal(prior.metrics.dynamicRequests.reason,'not_collected');assert.equal(calls,0);
  const result=await f.run({workerAnalytics:{token:'synthetic',fetcher}});
  assert.equal(calls,1);assert.equal(result.metrics.dynamicRequests.value,10001);assert.equal(result.metrics.accountDynamicRequests.value,11000);
  assert.equal(result.metrics.dynamicRequests.source,'cloudflare_graphql_workers');assert.equal(result.metrics.dynamicRequests.quality,'estimated');
  assert.equal(result.metrics.accountDynamicRequests.coverage,'partial');assert.equal(result.metrics.cpuLimitTerminations.value,null);
  assert.equal(result.metrics.dynamicRequests.windowStart,START);assert.equal(result.metrics.dynamicRequests.windowEnd,NOW);
  assert.ok(assessUsage(result,undefined,NOW).some(a=>a.code==='worker_traffic_warning'));
  assert.deepEqual(parseUsageObservation(result,NOW),result);
  assert.doesNotMatch(JSON.stringify(result),/synthetic-worker-tag|aaaaaa/);
  assert.equal(f.calls.filter(x=>x[1].includes('/workers/services/')).length,2);
  const denied=await f.run({workerAnalytics:{token:'synthetic',fetcher:async()=>new Response('private',{status:403})}});
  assert.equal(denied.metrics.dynamicRequests.reason,'permission_denied');
  s.default_environment.script.tag='replacement-worker-tag';
  // Initial and final tags differ; no private observation may be published.
  const change=async()=>{s.default_environment.script.tag='another-replacement';return Response.json({errors:null,data:{viewer:{accounts:[]}}});};
  await assert.rejects(f.run({workerAnalytics:{token:'synthetic',fetcher:change}}),/capture_worker_identity_changed/);
});
test('optional Worker metadata denial is unknown without GraphQL request; wrong identity fails closed',async()=>{
  const f=fixture(),get=f.api.get;let calls=0;
  const workerAnalytics={token:'synthetic',fetcher:async()=>{calls++;return Response.json({});}};
  f.api.get=async path=>{if(path.includes('/workers/services/'))throw new InfraError('permission_denied','private',403);return get(path);};
  const m=(await f.run({workerAnalytics})).metrics;assert.equal(m.dynamicRequests.reason,'permission_denied');assert.equal(m.accountDynamicRequests.reason,'permission_denied');assert.equal(calls,0);
  f.api.get=async path=>path.includes('/workers/services/') ? {id:'unrelated-worker'} : get(path);
  await assert.rejects(f.run({workerAnalytics}),/capture_worker_identity_mismatch/);assert.equal(calls,0);
});
test('explicit Worker flag accepts Queue opt-in independently and rejects arbitrary input',()=>{
  const args=['capture','--environment','staging','--out','report'];
  assert.equal(parseArguments([...args,'--worker-analytics'])['--worker-analytics'],true);
  assert.equal(parseArguments([...args,'--worker-analytics','--queue-analytics'])['--queue-analytics'],true);
  for (const suffix of [['--worker-analytics','--worker-analytics'],['--worker-query','arbitrary'],['--worker-tag','fake']])
    assert.throws(()=>parseArguments([...args,...suffix]));
});
