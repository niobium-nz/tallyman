import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadCalibrationContext, inspectCalibrationTarget,
  validateCalibrationHeadroom, validateCalibrationProvider } from '../../scripts/calibration/preflight.mjs';
import { setupCalibrationPreflight as setup, calibrationProvider as provider, calibrationHeadroom as headroom,
  CALIBRATION_NOW as NOW, CALIBRATION_VERSION as VERSION } from './helpers.mjs';

test('source loading preserves exact passed row for CAS and does not require current original version or fresh reviews', async t => {
  const f = await setup(t); f.remote.version = f.remote.latest = '00000000-0000-4000-8000-000000000002';
  const result = await f.context();
  assert.deepEqual(result.source, f.source); assert.equal(result.source.details_json, ` ${JSON.stringify(f.record)} `);
  assert.equal(result.release.artifactDigest, f.release.artifactDigest); assert.equal(result.state.environment, 'production');
  assert.equal(f.remote.queries, 1); assert.equal(f.remote.reads, 0);
});
test('target checks original or explicitly journaled version with exact bindings and optional safe secret metadata', async t => {
  const f = await setup(t), context = await f.context();
  const initial = await inspectCalibrationTarget(context, { expectedVersion: VERSION });
  assert.equal(initial.version, VERSION); assert.deepEqual(initial.bindings, f.remote.bindings);
  f.remote.bindings.push({ name: 'DATAFORSEO_APIKEY_BASE64', type: 'secret_text' });
  f.remote.version = f.remote.latest = '00000000-0000-4000-8000-000000000002';
  const result = await inspectCalibrationTarget(context, { expectedVersion: f.remote.version, expectedBindings: f.remote.bindings });
  assert.equal(result.version, f.remote.version); assert.equal(result.queueSnapshot.queue.settings.delivery_paused, false);
  f.remote.bindings.find(binding => binding.name === 'SCANS_ENABLED').text = 'true'; f.remote.schedules = [{ cron: '*/15 * * * *' }];
  await inspectCalibrationTarget(context, { expectedVersion: f.remote.version, expectedBindings: f.remote.bindings, enabled: true, crons: ['*/15 * * * *'] });
  assert.equal(f.remote.queries, 1);
});
for (const [name, mutate] of [
  ['paid plan', f => { f.remote.subscriptions = [{ state: 'Paid', rate_plan: { id: 'workers_paid', public_name: 'Workers Paid' }, price: 5 }]; }],
  ['wrong version', f => { f.remote.version = f.remote.latest = '00000000-0000-4000-8000-000000000099'; }],
  ['inactive latest upload', f => { f.remote.latest = '00000000-0000-4000-8000-000000000099'; }],
  ['live binding changed to fixture', f => { f.remote.bindings.find(b => b.name === 'PROVIDER_MODE').text = 'fixture'; }],
  ['local identity', f => { f.remote.bindings.find(b => b.name === 'LOCAL_IDENTITY').text = 'true'; }],
  ['fixture scenario', f => { f.remote.bindings.push({ name: 'FIXTURE_SCENARIO', type: 'plain_text', text: 'oversized' }); }],
  ['benchmark expiry', f => { f.remote.bindings.push({ name: 'STAGING_BENCHMARK_UNTIL', type: 'plain_text', text: String(NOW + 1000) }); }],
  ['recovery lock', f => { f.remote.bindings.push({ name: 'RECOVERY_LOCK', type: 'plain_text', text: 'incident' }); }],
  ['legacy provider secret name', f => { f.remote.bindings.push({ name: 'DATAFORSEO_LOGIN', type: 'secret_text' }); }],
  ['unexpected secret', f => { f.remote.bindings.push({ name: 'OTHER_SECRET', type: 'secret_text' }); }],
  ['Queue paused', f => { f.remote.queue.settings.delivery_paused = true; }],
  ['foreign producer', f => { f.remote.queue.producers[0].script = 'unrelated-worker'; }],
  ['unbounded Queue batch', f => { f.remote.consumers[0].settings.batch_size = 2; }],
  ['unbounded concurrency', f => { f.remote.consumers[0].settings.max_concurrency = 3; }],
  ['dead letter queue', f => { f.remote.consumers[0].dead_letter_queue = 'other'; }],
  ['active Cron', f => { f.remote.schedules = [{ cron: '*/15 * * * *' }]; }],
]) test(`target rejects ${name} without any mutations`, async t => {
  const f = await setup(t), c = await f.context(); mutate(f);
  await assert.rejects(inspectCalibrationTarget(c, { expectedVersion: VERSION })); assert.equal(f.remote.queries, 1);
});
test('secret text is rejected in settings and version readback without reading its value', async t => {
  for (const versionOnly of [false, true]) {
    const f = await setup(t), c = await f.context(); let reads = 0;
    const secret = { name: 'DATAFORSEO_APIKEY_BASE64', type: 'secret_text' };
    Object.defineProperty(secret, 'text', { enumerable: true, get() { reads++; throw new Error('PRIVATE synthetic secret'); } });
    if (versionOnly) {
      f.remote.bindings.push({ name: secret.name, type: secret.type }); f.remote.versionBindings = [...f.remote.bindings.slice(0, -1), secret];
    } else f.remote.bindings.push(secret);
    await assert.rejects(inspectCalibrationTarget(c, { expectedVersion: VERSION }), { code: 'calibration_secret_metadata_unsafe' });
    assert.equal(reads, 0);
  }
});
test('post-mutation inspection requires exact expected bindings when the new version is not yet known', async t => {
  const f = await setup(t), c = await f.context();
  await assert.rejects(inspectCalibrationTarget(c), { code: 'calibration_target_expectation_invalid' });
  f.remote.version = f.remote.latest = '00000000-0000-4000-8000-000000000002';
  assert.equal((await inspectCalibrationTarget(c, { expectedBindings: f.remote.bindings })).version, f.remote.version);
  const expected = structuredClone(f.remote.bindings); expected.find(b => b.name === 'APPLICATION_VERSION').text = 'b'.repeat(40);
  await assert.rejects(inspectCalibrationTarget(c, { expectedBindings: expected }), { code: 'calibration_worker_binding_drift' });
});
for (const [name, mutate] of [
  ['unpassed release', f => { const row = JSON.parse(f.source.details_json); row.state = 'failed'; f.source.details_json = JSON.stringify(row); }],
  ['wrong artifact association', f => { const row = JSON.parse(f.source.details_json); row.artifactDigest = 'f'.repeat(64); f.source.details_json = JSON.stringify(row); }],
  ['missing release', f => { f.remote.source = null; }],
  ['staging request', f => { f.request.environment = 'staging'; }],
  ['duplicate outer point', f => { f.request.outerPointIndexes = [0,0]; }],
  ['inner point', f => { f.request.outerPointIndexes = [0,24]; }],
  ['unapproved keyword', f => { f.request.keyword = 'not selected'; }],
]) test(`source rejects ${name}`, async t => { const f = await setup(t); mutate(f); await assert.rejects(f.context()); });

test('fresh provider proof permits reviewed concurrent commitments without requiring unrelated work to stop', () => {
  const input = provider(); assert.deepEqual(validateCalibrationProvider(input), { review: input.review, proof: input.proof });
  input.proof.limit.period = 'non_resetting'; input.proof.limit.windowEnd = null;
  assert.doesNotThrow(() => validateCalibrationProvider(input));
});
for (const [name, mutate] of [
  ['wrong proof hash', value => { value.review.proofSha256 = 'f'.repeat(64); }],
  ['stale observation', value => { value.proof.observedAt = NOW - 3601; }],
  ['future review', value => { value.review.observedAt = NOW + 1; }],
  ['unknown commitments', value => { value.proof.outstandingCommitmentsMicrousd = null; }],
  ['insufficient remaining after commitments', value => { value.proof.outstandingCommitmentsMicrousd = 492501; }],
  ['development cap raised', value => { value.proof.limit.capMicrousd = 20000000; }],
  ['inconsistent remaining', value => { value.proof.limit.remainingMicrousd++; }],
  ['expired limit window', value => { value.proof.limit.windowEnd = NOW; }],
  ['unreviewed reset', value => { value.review.limitResetReviewed = false; }],
  ['unreviewed concurrent scope', value => { value.review.concurrentSpendReviewed = false; }],
  ['automatic top-up', value => { value.proof.autoTopUpEnabled = true; }],
  ['three tasks over reservation', value => { value.proof.pricing.maximumTaskMicrousd = 2501; value.proof.pricing.maximumTotalMicrousd = 7503; }],
  ['wrong depth', value => { value.proof.pricing.depth = 200; }],
  ['unknown provider field', value => { value.proof.credential = 'must not be accepted'; }],
]) test(`provider evidence rejects ${name}`, () => { const value = provider(); mutate(value); assert.throws(() => validateCalibrationProvider(value)); });

test('production headroom requires complete current quota observations and tenfold three-job Queue allowance', () => {
  assert.deepEqual(validateCalibrationHeadroom(headroom(), NOW * 1000), headroom());
  for (const mutate of [
    value => { value.environment = 'staging'; }, value => { value.quotas.pop(); },
    value => { value.capturedAt -= 3600001; }, value => { value.quotas[0].used = null; },
    value => { value.quotas[0].windowStart -= 86400000; },
    value => { value.quotas.find(row => row.id === 'account_queue_operations').plannedAdditional = 89; },
    value => { value.quotas[0].used = 100000; },
  ]) { const value = headroom(); mutate(value); assert.throws(() => validateCalibrationHeadroom(value, NOW * 1000)); }
});
test('fresh-context loader rejects incomplete gate evidence before reading protected account state or provider credentials', async t => {
  const f = await setup(t), requestFile = join(f.dir, 'request.json'), evidenceFile = join(f.dir, 'evidence.json');
  await writeFile(requestFile, JSON.stringify(f.request), { mode: 0o600 });
  await writeFile(evidenceFile, JSON.stringify({ schemaVersion: 1, origin: 'synthetic_test' }), { mode: 0o600 });
  await assert.rejects(loadCalibrationContext({ ...f.options, requestFile, evidenceFile }), { code: 'calibration_free_gate_not_passed' });
  assert.equal(f.remote.queries, 0); assert.equal(f.remote.reads, 0);
});
test('code-only v2 gate result with honest incomplete-capacity advisories supports offline lifecycle setup, but production remains strict and no deployable proof is fabricated', async t => {
  const f = await setup(t), requestFile = join(f.dir, 'request.json'), evidenceFile = join(f.dir, 'synthetic-only.json'),
    headroomFile = join(f.dir, 'headroom.json'), providerReviewFile = join(f.dir, 'provider-review.json'), providerProofFile = join(f.dir, 'provider-proof.json');
  f.remote.now = NOW + 10;
  const input = provider({ now: f.remote.now, approvalId: f.request.approvalId }), evidenceBytes = '{"synthetic_test_only":true}\n';
  await writeFile(requestFile, JSON.stringify(f.request), { mode: 0o600 });
  await writeFile(evidenceFile, evidenceBytes, { mode: 0o600 });
  await writeFile(headroomFile, JSON.stringify(headroom(f.remote.now)), { mode: 0o600 });
  await writeFile(providerReviewFile, JSON.stringify(input.review), { mode: 0o600 });
  await writeFile(providerProofFile, JSON.stringify(input.proof), { mode: 0o600 });
  let calls = 0;
  const verifyGateEvidence = async args => {
    calls++;
    assert.deepEqual(args, { evidenceFile, artifactDir: f.artifactDir, lockfile: f.lockfile, commit: f.request.release.commit });
    // The trusted verifier's result is stubbed in code only; this JSON cannot pass the real gate.
    return { release: f.release, report: { public: { status: 'passed', checks: { capacity_review: 'passed' },
      advisories: ['capacity_partial_or_estimated', 'capacity_unknown'] } }, evidenceSha256: 'e'.repeat(64) };
  };
  const common = { ...f.options, requestFile, evidenceFile, headroomFile, providerReviewFile, providerProofFile };
  const result = await loadCalibrationContext({ ...common, verifyGateEvidence });
  assert.equal(calls, 1); assert.equal(result.evidenceSha256, 'e'.repeat(64));
  assert.equal(result.providerProofSha256, input.proofSha256); assert.equal(result.now(), NOW + 10);
  assert.deepEqual(result.source, f.source); assert.equal(f.remote.queries, 1); assert.equal(f.remote.reads, 0);
  assert.equal(Object.getOwnPropertyDescriptor(f.env, 'DATAFORSEO_APIKEY_BASE64').configurable, true);
  await assert.rejects(loadCalibrationContext({ ...f.options, requestFile, evidenceFile, headroomFile, providerReviewFile, providerProofFile }),
    { code: 'calibration_free_gate_not_passed' });
  assert.equal(f.remote.queries, 1);
  // The hypothetical passed staging result is unchanged; it cannot make a
  // distinct v2/unknown current production review acceptable.
  const invalid = headroom(f.remote.now);
  invalid.schemaVersion = 2; invalid.capacityPolicy = 'risk_managed_free';
  invalid.quotas[0].used = null;
  await writeFile(headroomFile, JSON.stringify(invalid), { mode: 0o600 });
  await assert.rejects(loadCalibrationContext({ ...common, verifyGateEvidence }), { code: 'calibration_headroom_invalid' });
  assert.equal(calls, 2);
});

test('calibration verifies listed and embedded aliases against the same owned Queue and Worker', async t => {
  const f = await setup(t), c = await f.context(), row = f.remote.consumers[0];
  row.script = c.state.workerName; delete row.script_name; row.queue_id = c.state.queue.id; row.queue_name = c.state.queue.name;
  const embedded = { ...structuredClone(row), script_name: c.state.workerName };
  delete embedded.script; delete embedded.queue_id; delete embedded.queue_name;
  f.remote.queue.consumers = [embedded];
  await inspectCalibrationTarget(c, { expectedVersion: VERSION });
  embedded.script = 'another-worker';
  await assert.rejects(inspectCalibrationTarget(c, { expectedVersion: VERSION }), { code: 'calibration_queue_consumer_mismatch' });
  delete embedded.script; row.queue_id = 'foreign-queue';
  await assert.rejects(inspectCalibrationTarget(c, { expectedVersion: VERSION }), { code: 'calibration_queue_consumer_mismatch' });
});
