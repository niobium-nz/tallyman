import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { queueWorkloadFixture } from './queue-workload-fixture.mjs';
import { main } from '../../scripts/gates/collect.mjs';
import { verifyQueueWorkload } from '../../scripts/gates/queue-workload.mjs';
import { sha256 } from '../../scripts/gates/evaluate.mjs';
const cleanups = []; let base;
before(async () => { base = await queueWorkloadFixture({ after: fn => cleanups.push(fn) }); });
after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });

async function capture(t, { includeFacts = true, alter = () => {} } = {}) {
  const fixture = structuredClone(base); alter(fixture);
  const folder = await mkdtemp(join(tmpdir(), 'tallyman-queue-capture-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const planFile = join(folder, 'plan.json'), factsFile = join(folder, 'facts.json'), output = join(folder, 'output');
  await writeFile(planFile, JSON.stringify({ schemaVersion: 1, scenarios: [fixture.raw.scenario] }), { mode: 0o600 });
  const factsBytes = `\n${JSON.stringify(fixture.facts)}\n`;
  await writeFile(factsFile, factsBytes, { mode: 0o600 });
  const originalFetch = globalThis.fetch, originalNow = Date.now, originalLog = console.log, printed = [];
  t.after(() => { globalThis.fetch = originalFetch; Date.now = originalNow; console.log = originalLog; });
  Date.now = () => fixture.now;
  console.log = value => printed.push(JSON.parse(value));
  globalThis.fetch = async (url, options) => {
    assert.ok(url.endsWith('/workers/observability/telemetry/query')); assert.equal(options.method, 'POST');
    const query = JSON.parse(options.body); assert.equal(query.dry, true);
    assert.deepEqual(query.timeframe, { from: fixture.raw.scenario.from, to: fixture.raw.scenario.to });
    assert.deepEqual(query.parameters.filters.map(filter => filter.key), ['$workers.scriptName', '$workers.scriptVersion.id', '$workers.eventType']);
    return new Response(JSON.stringify(fixture.raw.pages[0]));
  };
  const code = await main(['--collect', '--plan', planFile, '--output-dir', output,
    ...(includeFacts ? ['--queue-loss-facts', factsFile] : [])],
  { CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_API_TOKEN: 'SYNTHETIC-TEST-ONLY' });
  const telemetry = JSON.parse(await readFile(join(output, 'telemetry.json'), 'utf8'));
  const proof = async digest => {
    const path = join(output, 'proofs', `${digest}.json`), bytes = await readFile(path);
    assert.equal(sha256(bytes), digest); assert.equal((await stat(path)).mode & 0o777, 0o600);
    return { value: JSON.parse(bytes), bytes };
  };
  return { code, telemetry, proof, printed, fixture, factsBytes };
}

test('Queue capture preserves original fact bytes and derives independently verifiable workload proof for every invocation', async t => {
  const result = await capture(t), scenario = result.telemetry.scenarios[0];
  assert.equal(result.code, 0); assert.equal(result.telemetry.proofs.length, 3);
  assert.equal(scenario.expectedInvocations, 103);
  assert.deepEqual(scenario.workload, { maximumInvocations: 100, partialInvocations: 3, idleInvocations: 0 });
  const raw = await result.proof(scenario.rawProofSha256), workload = await result.proof(scenario.workloadProofSha256);
  const facts = await result.proof(workload.value.factsProofSha256);
  assert.equal(facts.bytes.toString(), result.factsBytes);
  assert.equal(raw.value.scenario.expectedInvocations, 'observed');
  assert.equal(await verifyQueueWorkload(raw.value, facts.value, workload.value, scenario,
    { rawBytes: raw.bytes, factsBytes: facts.bytes, now: result.fixture.now }), true);
  assert.deepEqual(result.printed, [{ telemetry_collection: 'passed', workload_collection: 'passed', validation_gate: 'not_evaluated' }]);
});

test('a failed Queue invocation retains all CPU samples and facts without a qualifying workload receipt', async t => {
  const result = await capture(t, { alter: fixture => {
    const event = fixture.raw.pages[0].result.events.events.find(row => row.$metadata.type === 'cf-worker-event');
    event.$workers.cpuTimeMs = 10; event.$workers.outcome = 'exceededCpu';
  } }), scenario = result.telemetry.scenarios[0];
  assert.equal(result.code, 1); assert.equal(result.telemetry.proofs.length, 2);
  assert.equal(scenario.samples.length, 103); assert.equal(scenario.samples[0].outcome, 'exceededCpu');
  assert.equal(Object.hasOwn(scenario, 'workloadProofSha256'), false);
  assert.equal((await result.proof(scenario.rawProofSha256)).value.pages[0].result.events.events.length, 206);
  assert.deepEqual(result.telemetry.workloadCapture, [{ scenarioId: 'queue_over_limit', status: 'unavailable' }]);
});

test('Queue capture without durable facts remains useful raw evidence but cannot manufacture workload eligibility', async t => {
  const result = await capture(t, { includeFacts: false }), scenario = result.telemetry.scenarios[0];
  assert.equal(result.code, 1); assert.equal(result.telemetry.proofs.length, 1);
  assert.equal(scenario.samples.length, 103); assert.equal(Object.hasOwn(scenario, 'workload'), false);
  assert.deepEqual(result.printed, [{ telemetry_collection: 'passed', workload_collection: 'incomplete', validation_gate: 'not_evaluated' }]);
});
