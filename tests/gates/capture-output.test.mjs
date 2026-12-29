import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../../scripts/gates/collect.mjs';
import { sha256 } from '../../scripts/gates/evaluate.mjs';
import { verifyScheduledWorkload } from '../../scripts/gates/workload.mjs';

async function capture(t, alter = () => {}) {
  const folder = await mkdtemp(join(tmpdir(), 'tallyman-workload-capture-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const now = Date.now(), plan = { schemaVersion: 1, scenarios: [{ id: 'scheduled_repair_25',
    workerName: 'tallyman-staging', versionId: 'synthetic-test-version', from: now - 60000, to: now - 1000, expectedInvocations: 100 }] };
  const planned = plan.scenarios[0], rows = [];
  for (let index = 0; index < 100; index++) {
    const counts = { unpaidClaimsRecovered: index === 0 ? 25 : index === 1 ? 1 : 0, paidClaimsUnknown: 0,
      deadlineJobsCancelled: 0, deadlinePaidUnknown: 0, publishedJobs: 0, deletedJobs: 0, deletedSummaries: 0, deletedAuditEvents: 0 };
    const worker = { scriptName: planned.workerName, scriptVersion: { id: planned.versionId }, eventType: 'cron' };
    rows.push({ timestamp: now - 3000, source: 'SYNTHETIC TEST INVOCATION',
      $metadata: { id: `synthetic-invocation-${index}`, requestId: `synthetic-request-${index}`, type: 'cf-worker-event' },
      $workers: { ...worker, outcome: 'ok', cpuTimeMs: 1, wallTimeMs: 100 } });
    rows.push({ timestamp: now - 3000, source: JSON.stringify({ event: 'tallyman_scheduled_workload', schemaVersion: 1,
      branch: 'collector', status: index < 2 ? 'worked' : 'idle', completed: true, counts }),
      $metadata: { id: `synthetic-log-${index}`, requestId: `synthetic-request-${index}`, type: 'cf-worker-log' }, $workers: worker });
  }
  alter(rows);
  const planFile = join(folder, 'plan.json'), output = join(folder, 'output'), printed = [];
  await writeFile(planFile, JSON.stringify(plan), { mode: 0o600 });
  const originalFetch = globalThis.fetch, originalLog = console.log;
  t.after(() => { globalThis.fetch = originalFetch; console.log = originalLog; });
  globalThis.fetch = async (url, options) => {
    assert.ok(url.endsWith('/workers/observability/telemetry/query')); assert.equal(options.method, 'POST');
    return new Response(JSON.stringify({ success: true, result: { run: { status: 'COMPLETED' },
      events: { count: rows.length, events: rows } } }));
  };
  console.log = text => printed.push(JSON.parse(text));
  const code = await main(['--collect', '--plan', planFile, '--output-dir', output],
    { CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_API_TOKEN: 'SYNTHETIC-TEST-ONLY' });
  const telemetry = JSON.parse(await readFile(join(output, 'telemetry.json'), 'utf8'));
  const proof = async digest => {
    const path = join(output, 'proofs', `${digest}.json`), bytes = await readFile(path, 'utf8');
    assert.equal(sha256(bytes), digest); assert.equal((await stat(path)).mode & 0o777, 0o600);
    return JSON.parse(bytes);
  };
  return { code, printed, telemetry, proof };
}

test('collection writes a byte-hashed, independently re-derived scheduled workload proof with the raw capture', async t => {
  const result = await capture(t), scenario = result.telemetry.scenarios[0];
  assert.equal(result.code, 0); assert.equal(result.telemetry.proofs.length, 2);
  assert.deepEqual(scenario.workload, { maximumInvocations: 1, partialInvocations: 1, idleInvocations: 98 });
  assert.deepEqual(result.telemetry.workloadCapture, [{ scenarioId: scenario.id, status: 'verified' }]);
  const raw = await result.proof(scenario.rawProofSha256), workload = await result.proof(scenario.workloadProofSha256);
  assert.equal(verifyScheduledWorkload(raw, workload, scenario, { rawProofSha256: scenario.rawProofSha256 }), true);
  const edited = structuredClone(scenario); edited.workload.maximumInvocations++;
  assert.throws(() => verifyScheduledWorkload(raw, workload, edited, { rawProofSha256: scenario.rawProofSha256 }));
  assert.deepEqual(result.printed, [{ telemetry_collection: 'passed', workload_collection: 'passed', validation_gate: 'not_evaluated' }]);
});

test('a CPU failure and missing completion keep their raw sample instead of manufacturing idle workload proof', async t => {
  const result = await capture(t, rows => {
    rows[0].$workers.outcome = 'exceededCpu'; rows[0].$workers.cpuTimeMs = 10; rows.splice(1, 1);
  }), scenario = result.telemetry.scenarios[0];
  assert.equal(result.code, 1); assert.equal(result.telemetry.proofs.length, 1);
  assert.equal(scenario.samples.length, 100); assert.equal(scenario.samples[0].outcome, 'exceededCpu');
  assert.equal(scenario.samples[0].cpuMs, 10); assert.equal(Object.hasOwn(scenario, 'workloadProofSha256'), false);
  assert.equal(Object.hasOwn(scenario, 'workload'), false);
  assert.deepEqual(result.telemetry.workloadCapture, [{ scenarioId: scenario.id, status: 'unavailable' }]);
  const raw = await result.proof(scenario.rawProofSha256); assert.equal(raw.pages[0].result.events.events.length, 199);
  assert.deepEqual(result.printed, [{ telemetry_collection: 'passed', workload_collection: 'incomplete', validation_gate: 'not_evaluated' }]);
});
