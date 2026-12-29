import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { evidenceSchema, matchesSchema } from '../../scripts/gates/contract.mjs';
import { evaluate } from '../../scripts/gates/evaluate.mjs';
import { readPrivateJSON, writePrivateJSON } from '../../scripts/gates/private-files.mjs';
import { syntheticFixture } from './fixtures.mjs';

const run = f => evaluate(f.evidence, f.release, f.options);
test('synthetic evidence is explicitly labelled and cannot pass deployment validation', () => {
  const fixture = syntheticFixture(), report = run(fixture);
  assert.equal(matchesSchema(fixture.evidence), true);
  assert.equal(report.public.status, 'failed'); assert.equal(report.public.checks.provenance, 'failed');
  for (const [name, status] of Object.entries(report.public.checks)) if (name !== 'provenance') assert.equal(status, 'passed', name);
});
test('JSON schema matches the executable canonical contract', async () => {
  assert.deepEqual(JSON.parse(await readFile('scripts/gates/evidence.schema.json', 'utf8')), evidenceSchema);
});
test('missing, unknown, null and non-finite metrics or private extra fields fail closed', () => {
  for (const alter of [
    e => { delete e.scenarios[0].samples[0].cpuMs; }, e => { e.scenarios[0].samples[0].cpuMs = null; },
    e => { e.scenarios[0].samples[0].wallMs = NaN; }, e => { e.scenarios[0].operations.d1RowsWritten = undefined; },
    e => { e.quotas[0].used = 'unknown'; }, e => { e.quotas[0].used = -1; }, e => { e.identity = 'private@example.test'; },
  ]) { const f = syntheticFixture(); alter(f.evidence); assert.equal(run(f).public.checks.schema, 'failed'); }
});
test('all scenarios require at least 100 complete distinct deployed invocations and exact version identity', () => {
  for (const alter of [
    e => { e.scenarios[0].samples.pop(); e.scenarios[0].expectedInvocations--; }, e => { e.scenarios[0].complete = false; },
    e => { e.scenarios.pop(); }, e => { e.scenarios[1] = structuredClone(e.scenarios[0]); },
    e => { e.scenarios[0].samples[1].id = e.scenarios[0].samples[0].id; }, e => { e.scenarios[0].samples[0].versionId = 'another-version'; },
    e => { e.scenarios[0].samples[0].at = 0; }, e => { e.telemetry.samplingRate = .1; },
    e => { e.telemetry.invocationLogs = false; }, e => { e.scenarios[0].cold.observedInvocations = 0; },
  ]) { const f = syntheticFixture(); alter(f.evidence); assert.equal(run(f).public.checks.telemetry, 'failed'); }
});
test('rounded CPU boundary, any CPU-limit failure and unexpected outcome block the CPU check', () => {
  for (const metrics of [{ cpuMs: 10 }, { cpuMs: 11 }, { cpuMs: 0, outcome: 'exceededCpu' }, { outcome: 'exception' }, { outcome: 'unknown' }, { cpuMs: 9.5 }]) {
    const f = syntheticFixture(); Object.assign(f.evidence.scenarios[0].samples[0], metrics); assert.equal(run(f).public.checks.cpu, 'failed');
  }
  const f = syntheticFixture(); f.evidence.scenarios[0].samples[0].cpuMs = 0; assert.equal(run(f).public.checks.cpu, 'passed');
});
test('scheduled samples disclose their workload mix and include measured maximum work', () => {
  const f = syntheticFixture(), scenario = f.evidence.scenarios.find(s => s.id === 'scheduled_dispatch_25');
  scenario.workload = { maximumInvocations: 9, partialInvocations: 1, idleInvocations: 90 };
  assert.equal(run(f).public.checks.telemetry, 'passed');
  assert.deepEqual(run(f).private.scenarios.scheduled_dispatch_25.workload, scenario.workload);
  scenario.workload = { maximumInvocations: 0, partialInvocations: 10, idleInvocations: 90 };
  assert.equal(run(f).public.checks.telemetry, 'failed');
  scenario.workload = { maximumInvocations: 9, partialInvocations: 0, idleInvocations: 90 };
  assert.equal(run(f).public.checks.telemetry, 'failed');
  scenario.workload = { maximumInvocations: 9, partialInvocations: 1, idleInvocations: 90 };
  const queue = f.evidence.scenarios.find(s => s.id === 'queue_results_100');
  queue.workload = { maximumInvocations: 99, partialInvocations: 0, idleInvocations: 1 };
  assert.equal(run(f).public.checks.telemetry, 'failed');
});
test('scheduled workload hashes require semantic verification, not only matching file bytes', () => {
  const f = syntheticFixture();
  f.options.verifiedWorkloads.clear();
  assert.equal(run(f).public.checks.telemetry, 'failed');
  assert.equal(run(f).public.checks.proofs, 'passed');
});
test('the loss probe requires verified durable facts, 100 full jobs and at least one classified extra invocation', () => {
  for (const alter of [
    f => f.options.verifiedQueueWorkloads.clear(),
    f => { const s = f.evidence.scenarios.find(s => s.id === 'queue_over_limit'); s.workload.maximumInvocations = 99; s.workload.partialInvocations = 2; },
    f => { const s = f.evidence.scenarios.find(s => s.id === 'queue_over_limit'); s.workload.maximumInvocations = 101; s.workload.partialInvocations = 0; },
    f => { const s = f.evidence.scenarios.find(s => s.id === 'queue_over_limit'); s.workload.partialInvocations = 0; s.workload.idleInvocations = 1; },
  ]) { const f = syntheticFixture(); alter(f); assert.equal(run(f).public.checks.telemetry, 'failed'); }
  const f = syntheticFixture(), s = f.evidence.scenarios.find(s => s.id === 'queue_over_limit');
  f.options.verifiedQueueWorkloads.set(s.workloadProofSha256, 'f'.repeat(64));
  assert.equal(run(f).public.checks.proofs, 'failed');
});
test('extra loss-probe invocations remain subject to the unchanged CPU and outcome check', () => {
  for (const metrics of [{ cpuMs: 10 }, { outcome: 'exceededCpu' }, { outcome: 'exception' }]) {
    const f = syntheticFixture(), s = f.evidence.scenarios.find(s => s.id === 'queue_over_limit');
    Object.assign(s.samples.at(-1), metrics);
    assert.equal(run(f).public.checks.cpu, 'failed');
  }
});
test('HTTP API p95 above five seconds adds only an advisory', () => {
  const f = syntheticFixture(); f.evidence.scenarios.find(s => s.id === 'fetch_max_grid').samples.forEach(s => { s.wallMs = 6000; });
  const report = run(f); assert.deepEqual(report.public.advisories, ['http_api_p95_over_5_seconds']);
  assert.equal(report.public.checks.cpu, 'passed'); assert.equal(report.public.checks.telemetry, 'passed');
});
test('mismatched sealed commit, bundle, artifact or deployment association fails', () => {
  for (const alter of [
    f => { f.evidence.artifact.commit = 'c'.repeat(40); }, f => { f.evidence.artifact.bytesDigest = 'c'.repeat(64); },
    f => { f.evidence.deployments[0].artifactDigest = 'c'.repeat(64); }, f => { f.release.runId = '101'; },
  ]) { const f = syntheticFixture(); alter(f); assert.equal(run(f).public.checks.artifact, 'failed'); }
});
test('245 fixture jobs require complete outcomes, no paid calls or duplicate attempts, and bounded consumption', () => {
  for (const metrics of [{ completed: 244 }, { failed: 1 }, { unknown: 1 }, { duplicateAttempts: 1 }, { externalProviderCalls: 1 }, { maxDispatchBatch: 26 }, { maxQueueBatch: 2 }, { maxQueueConcurrency: 3 }]) {
    const f = syntheticFixture(); Object.assign(f.evidence.syntheticRun, metrics); assert.equal(run(f).public.checks.completion, 'failed');
  }
});
test('every auth, alternate-host, pause and recovery check must pass with recent evidence', () => {
  for (const alter of [e => { e.checks.pop(); }, e => { e.checks[0].result = 'unknown'; }, e => { e.checks[1] = e.checks[0]; }, e => { e.checks[0].observedAt = 0; }]) {
    const f = syntheticFixture(); alter(f.evidence); assert.equal(run(f).public.checks.controls, 'failed');
  }
});
test('headroom includes all account quotas, operational stops, current UTC windows and tenfold queue repair budget', () => {
  for (const alter of [
    e => { e.quotas.pop(); }, e => { e.quotas[0].used = 100000; }, e => { e.quotas[0].observedAt -= 3600001; },
    e => { e.quotas[0].windowStart -= 86400000; }, e => { e.quotas[0].scope = 'application'; },
    e => { e.forecast.queueRetryRepairMultiplier = 9; }, e => { e.quotas.find(q => q.id === 'account_queue_operations').plannedAdditional = 735; },
    e => { e.quotas.find(q => q.id === 'application_queue_operations').used = 151; },
    e => { e.quotas.find(q => q.id === 'database_bytes').used = 350_000_000; },
  ]) { const f = syntheticFixture(); alter(f.evidence); assert.equal(run(f).public.checks.headroom, 'failed'); }
});
test('all private proofs must be present and byte verified; public output contains aggregate status only', () => {
  const f = syntheticFixture(); f.options.verifiedProofs.clear(); const report = run(f);
  assert.equal(report.public.checks.proofs, 'failed');
  const text = JSON.stringify(report.public);
  for (const excluded of ['synthetic-version', f.release.commit, f.release.bytesDigest, 'cpuMs', 'invocationCount', 'proofs/']) assert.ok(!text.includes(excluded));
  assert.deepEqual(Object.keys(report.public).sort(), ['advisories', 'checks', 'gate', 'status']);
});
test('private evidence is written exclusively with restricted permissions, outside the repository', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'tallyman-gate-test-'));
  try {
    const file = join(folder, 'private.json'); await writePrivateJSON(file, { synthetic: true });
    assert.deepEqual((await readPrivateJSON(file)).value, { synthetic: true });
    await assert.rejects(writePrivateJSON(file, {}));
    const publicFile = join(folder, 'world-readable.json'); await writeFile(publicFile, '{}', { mode: 0o644 });
    await chmod(publicFile, 0o644);
    await assert.rejects(readPrivateJSON(publicFile), error => error.code === 'private_file_invalid');
    await assert.rejects(writePrivateJSON('scripts/gates/forbidden-private.json', {}), error => error.code === 'private_path_required');
  } finally { await rm(folder, { recursive: true, force: true }); }
});
test('CLI failures do not echo private paths, identities or exception details', () => {
  const result = spawnSync(process.execPath, ['scripts/gates/cli.mjs', '--private@example.test'], { encoding: 'utf8' });
  assert.equal(result.status, 1); assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), { gate: 'deployed_cloudflare_free', status: 'failed', checks: { inputs: 'failed' }, advisories: [] });
});
