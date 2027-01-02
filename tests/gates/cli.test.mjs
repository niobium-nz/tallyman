import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fixture } from '../release/helpers.mjs';
import { syntheticFixture } from './fixtures.mjs';
import { queueWorkloadFixture } from './queue-workload-fixture.mjs';
import { deriveQueueWorkload } from '../../scripts/gates/queue-workload.mjs';
import { normalizeInvocations } from '../../scripts/gates/collect.mjs';
import { QUOTAS } from '../../scripts/gates/contract.mjs';
import { sha256 } from '../../scripts/gates/evaluate.mjs';
import { verifyGateEvidence, main } from '../../scripts/gates/cli.mjs';

// All evidence remains explicitly synthetic, never a passing deployed gate.
async function setup(t, { queue = false } = {}) {
  const f = await fixture(t, { realMigrations: queue });
  const directory = await mkdtemp(join(tmpdir(), 'tallyman-gate-api-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'proofs'), { mode: 0o700 });
  const { evidence } = syntheticFixture(), now = queue ? (await queueWorkloadFixture(t)) : null;
  let clock = Date.now(), raw, facts;
  if (queue) { raw = now.raw; facts = now.facts; clock = now.now; }
  else {
    const scenario = { id: 'fetch_max_grid', workerName: 'tallyman-staging', versionId: 'synthetic-version',
      from: clock - 60000, to: clock - 1000, expectedInvocations: 100 };
    const events = Array.from({ length: 100 }, (_, index) => ({ timestamp: clock - 2000, source: 'SYNTHETIC TEST ONLY',
      $metadata: { id: `synthetic-event-${index}`, requestId: `synthetic-request-${index}`, type: 'cf-worker-event' },
      $workers: { scriptName: scenario.workerName, scriptVersion: { id: scenario.versionId }, eventType: 'fetch',
        cpuTimeMs: 1, wallTimeMs: 20, outcome: 'ok' } }));
    raw = { source: 'cloudflare_workers_logs', capturedAt: clock, scenario,
      pages: [{ success: true, result: { run: { status: 'COMPLETED' }, events: { count: events.length, events } } }] };
  }
  const proof = async value => {
    const bytes = `\n${JSON.stringify(value)}\n`, digest = sha256(bytes), file = `proofs/${digest}.json`;
    await writeFile(join(directory, file), bytes, { mode: 0o600 }); return { sha256: digest, file };
  };
  const rawProof = await proof(raw), originalHash = evidence.proofs[0].sha256;
  const replace = value => {
    if (Array.isArray(value)) return value.map(replace);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replace(item)]));
    return value === originalHash ? rawProof.sha256 : value;
  };
  const complete = replace(evidence), scenario = complete.scenarios.find(value => value.id === raw.scenario.id);
  Object.assign(scenario, { from: raw.scenario.from, to: raw.scenario.to,
    samples: normalizeInvocations(raw.pages[0].result.events.events, raw.scenario) });
  scenario.expectedInvocations = scenario.samples.length;
  complete.proofs = [rawProof];
  let factsProof, workloadProof;
  if (queue) {
    factsProof = await proof(facts);
    const workload = await deriveQueueWorkload(raw, facts, { rawProofSha256: rawProof.sha256, factsProofSha256: factsProof.sha256, now: clock });
    workloadProof = await proof(workload);
    assert.equal(workload.artifactDigest, f.release.artifactDigest);
    scenario.workloadProofSha256 = workloadProof.sha256;
    scenario.workload = Object.fromEntries(['maximumInvocations', 'partialInvocations', 'idleInvocations'].map(key => [key, workload.workload[key]]));
    complete.proofs.push(factsProof, workloadProof);
  }
  complete.scenarios = [scenario]; complete.capturedAt = clock;
  complete.artifact = Object.fromEntries(['commit','artifactDigest','bytesDigest'].map(key => [key, f.release[key]]));
  complete.deployments = [{ versionId: raw.scenario.versionId, artifactDigest: f.release.artifactDigest,
    bytesDigest: f.release.bytesDigest, readbackProofSha256: rawProof.sha256 }];
  const evidenceFile = join(directory, 'evidence.json');
  const save = () => writeFile(evidenceFile, `\n${JSON.stringify(complete, null, 2)}\n`, { mode: 0o600 });
  await save();
  const oldNow = Date.now; Date.now = () => clock; t.after(() => { Date.now = oldNow; });
  return { ...f, directory, evidence: complete, raw, facts, rawProof, factsProof, workloadProof, save,
    input: { evidenceFile, artifactDir: f.artifactDir, lockfile: f.lockfile, commit: f.context.commit } };
}

test('read-only API returns exact evidence hash and verified artifact, explicitly failing synthetic provenance without printing or writing', async t => {
  const f = await setup(t), printed = [];
  t.mock.method(console, 'log', (...args) => printed.push(args));
  t.mock.method(console, 'error', (...args) => printed.push(args));
  const before = (await readdir(f.directory, { recursive: true })).sort();
  const result = await verifyGateEvidence(f.input);
  assert.deepEqual(Object.keys(result).sort(), ['evidenceSha256', 'release', 'report']);
  assert.deepEqual(result.release, f.release);
  assert.equal(result.evidenceSha256, sha256(await readFile(f.input.evidenceFile)));
  assert.equal(result.report.public.status, 'failed'); assert.equal(result.report.public.checks.provenance, 'failed');
  assert.equal(result.report.public.checks.artifact, 'passed');
  assert.deepEqual(printed, []); assert.deepEqual((await readdir(f.directory, { recursive: true })).sort(), before);
});

test('every proof hash is rechecked even when synthetic provenance already prevents passing', async t => {
  const f = await setup(t);
  await writeFile(join(f.directory, f.rawProof.file), '{"private":"PRIVATE-secret@example.invalid"}');
  await assert.rejects(verifyGateEvidence(f.input), { code: 'proof_digest_mismatch' });
});
test('private API omits only explicit unknown quota proof references; known and control proof bytes remain required', async t=>{
  const f=await setup(t), at=f.evidence.capturedAt;
  for(const q of f.evidence.quotas)Object.assign(q,{observedAt:at,windowEnd:at,windowStart:QUOTAS[q.id].daily?Math.floor(at/86400000)*86400000:at});
  Object.assign(f.evidence.quotas[0],{source:'unavailable',quality:'unknown',coverage:'unknown',reason:'not_collected',used:null,
    observedAt:null,windowEnd:null,windowStart:null,proofSha256:null});await f.save();
  const result=await verifyGateEvidence(f.input);
  assert.equal(result.report.public.checks.proofs,'passed');assert.equal(result.report.public.checks.capacity_review,'passed');
  assert.equal(result.report.public.status,'failed');assert.equal(result.report.public.checks.provenance,'failed');
  f.evidence.quotas[1].proofSha256='f'.repeat(64);await f.save();
  assert.equal((await verifyGateEvidence(f.input)).report.public.checks.proofs,'failed');
  f.evidence.quotas[1].proofSha256=f.rawProof.sha256;
  f.evidence.checks.find(c=>c.id==='quota_rate_limit_safe_deferral').proofSha256=null;await f.save();
  assert.equal((await verifyGateEvidence(f.input)).report.public.checks.schema,'failed');
});
test('rehashing edited telemetry cannot bypass independent sample rederivation', async t => {
  const f = await setup(t), oldHash = f.rawProof.sha256;
  f.raw.pages[0].result.events.events[0].$workers.cpuTimeMs = 10;
  const bytes = JSON.stringify(f.raw), digest = sha256(bytes), file = `proofs/${digest}.json`;
  await writeFile(join(f.directory, file), bytes, { mode: 0o600 });
  f.evidence = JSON.parse(JSON.stringify(f.evidence).replaceAll(oldHash, digest));
  await writeFile(f.input.evidenceFile, JSON.stringify(f.evidence), { mode: 0o600 });
  await assert.rejects(verifyGateEvidence(f.input), { code: 'telemetry_samples_mismatch' });
});
test('actual sealed artifact bytes and requested commit are independently verified', async t => {
  const f = await setup(t);
  await assert.rejects(verifyGateEvidence({ ...f.input, commit: 'f'.repeat(40) }), { code: 'artifact_source_mismatch' });
  await writeFile(join(f.artifactDir, 'build/workers/default/bundle/index.js'), 'PRIVATE tampered build');
  await assert.rejects(verifyGateEvidence(f.input), { code: 'artifact_bytes_mismatch' });
});
test('Queue loss facts are independently reverified after all changed file hashes are recomputed', async t => {
  const f = await setup(t, { queue: true });
  const valid = await verifyGateEvidence(f.input);
  assert.equal(valid.report.public.checks.provenance, 'failed');
  assert.equal(valid.report.private.scenarios.queue_over_limit.complete, true);
  f.facts.close.quiescenceVerified = false;
  const factsBytes = JSON.stringify(f.facts), factsHash = sha256(factsBytes);
  await writeFile(join(f.directory, 'proofs', `${factsHash}.json`), factsBytes, { mode: 0o600 });
  const workload = JSON.parse(await readFile(join(f.directory, f.workloadProof.file)));
  workload.factsProofSha256 = factsHash;
  const workloadBytes = JSON.stringify(workload), workloadHash = sha256(workloadBytes);
  await writeFile(join(f.directory, 'proofs', `${workloadHash}.json`), workloadBytes, { mode: 0o600 });
  const edited = JSON.stringify(f.evidence).replaceAll(f.factsProof.sha256, factsHash).replaceAll(f.workloadProof.sha256, workloadHash);
  await writeFile(f.input.evidenceFile, edited, { mode: 0o600 });
  await assert.rejects(verifyGateEvidence(f.input), { code: 'queue_workload_closure_invalid' });
});
test('CLI still prints aggregate status, returns failure and writes a private report only when requested', async t => {
  const f = await setup(t), printed = [], reportFile = join(f.directory, 'report.json');
  t.mock.method(console, 'log', value => printed.push(JSON.parse(value)));
  const code = await main(['--evidence', f.input.evidenceFile, '--artifact-dir', f.artifactDir,
    '--lockfile', f.lockfile, '--commit', f.context.commit, '--private-report', reportFile]);
  assert.equal(code, 1); assert.equal(printed.length, 1);
  const report = JSON.parse(await readFile(reportFile)); assert.deepEqual(printed[0], report.public);
  assert.equal((await stat(reportFile)).mode & 0o777, 0o600);
  const publicText = JSON.stringify(printed);
  for (const secret of [f.directory, f.release.commit, f.release.artifactDigest, f.rawProof.sha256, 'synthetic-version']) {
    assert.equal(publicText.includes(secret), false);
  }
});
test('CLI generic failure never prints private proof content, paths or artifact identity', async t => {
  const f = await setup(t);
  await writeFile(join(f.directory, f.rawProof.file), '{"identity":"PRIVATE-secret@example.invalid"}');
  const result = spawnSync(process.execPath, ['scripts/gates/cli.mjs', '--evidence', f.input.evidenceFile,
    '--artifact-dir', f.artifactDir, '--lockfile', f.lockfile, '--commit', f.context.commit], { encoding: 'utf8' });
  assert.equal(result.status, 1); assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), { gate: 'deployed_cloudflare_free', status: 'failed', checks: { inputs: 'failed' }, advisories: [] });
  for (const secret of ['PRIVATE-secret@example.invalid', f.directory, f.release.artifactDigest]) assert.equal(result.stdout.includes(secret), false);
});
