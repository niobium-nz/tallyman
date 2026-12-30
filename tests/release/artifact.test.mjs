import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, symlink, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readBuildOutput } from '@cloudflare/build-output-utils';
import { convertToWranglerConfig } from '@cloudflare/config';
import { prepareArtifact, verifyArtifact, loadManifests, sealArtifact, verifyStageReceipt } from '../../scripts/release/artifact.mjs';
import { readJSON, writeJSON, trustedContext } from '../../scripts/release/common.mjs';
import { fixture, manifest, context, github } from './helpers.mjs';

test('promotion modifies metadata only; pinned cf parser accepts both outputs', async t => {
  const f = await fixture(t);
  for (const environment of ['staging', 'production']) {
    const state = manifest(environment), outputDir = join(f.root, environment, '.cloudflare/output/v1');
    await mkdir(join(f.root, environment, '.cloudflare/output'), { recursive: true });
    const result = await prepareArtifact({ ...f, state, outputDir });
    assert.equal(result.bytesDigest, f.release.bytesDigest);
    assert.deepEqual(await readFile(join(outputDir, 'config.json')), await readFile(join(f.sourceDir, 'config.json')));
    const worker = await readJSON(join(outputDir, 'workers/default/worker.config.json'));
    assert.equal(worker.env.SCANS_ENABLED.value, 'false'); assert.equal(worker.env.LOCAL_IDENTITY.value, 'false');
    assert.equal(worker.env.PROVIDER_MODE.value, environment === 'production' ? 'live' : 'fixture');
    assert.equal(worker.env.APPLICATION_VERSION.value, context.commit);
    assert.equal(worker.env.DB.id, state.database.id); assert.equal(worker.env.JOBS.name, state.queue.name);
    assert.deepEqual(worker.triggers, [{ type: 'queue', name: state.queue.name,
      maxBatchSize: 1, maxBatchTimeout: 1, maxConcurrency: 2, maxRetries: 3, retryDelay: 60 }]);
    assert.equal(worker.workersDev, false); assert.equal(worker.previewUrls, false);
    assert.equal(Object.keys(worker.env).some(key => key.startsWith('DATAFORSEO')), false);
    const parsed = await readBuildOutput(join(f.root, environment));
    const raw = convertToWranglerConfig({ worker: parsed.workers.default.config });
    assert.deepEqual(raw.queues.consumers, [{ queue: state.queue.name, max_batch_size: 1,
      max_batch_timeout: 1, max_concurrency: 2, max_retries: 3, retry_delay: 60 }]);
    // Read-only trace of the pinned CLI consumer body construction. In this
    // exact version the payload omits max_wait_time_ms if the input is absent;
    // positive parser evidence + this conversion proves 1 second becomes 1000.
    // No CLI execution, Cloudflare calls or fabricated API receipt.
    const cfPackage = await readJSON(new URL('../../node_modules/cf/package.json', import.meta.url));
    assert.equal(cfPackage.version, '1.4.0');
    const uploadSource = await readFile(new URL('../../node_modules/cf/dist/upload-error-79b56249.mjs', import.meta.url),'utf8');
    assert.match(uploadSource, /settings:\{batch_size:r\.max_batch_size,max_retries:r\.max_retries,max_wait_time_ms:r\.max_batch_timeout===void 0\?void 0:1e3\*r\.max_batch_timeout,max_concurrency:r\.max_concurrency,retry_delay:r\.retry_delay\}/);
    assert.equal(raw.queues.consumers[0].max_batch_timeout * 1000, 1000);
    if(environment==='staging'){assert.equal(raw.logpush,false);assert.deepEqual(raw.observability,{enabled:true,head_sampling_rate:1,redact_query_string:true,issues:{enabled:false},logs:{enabled:true,head_sampling_rate:1,invocation_logs:true,persist:true,destinations:[]},traces:{enabled:false,destinations:[]}});}
    else {assert.equal(raw.observability,undefined);assert.equal(raw.logpush,undefined);}
  }
});
for (const file of ['build/workers/default/bundle/index.js', 'build/workers/default/assets/index.html', 'migrations/0001_initial.sql', 'build/config.json']) {
  test(`mutated artifact bytes are rejected: ${file}`, async t => {
    const f = await fixture(t); await writeFile(join(f.artifactDir, file), 'tampered');
    await assert.rejects(verifyArtifact(f), { code: 'artifact_bytes_mismatch' });
  });
}
test('symlinks, wrong lockfile and unrelated run cannot be promoted', async t => {
  const f = await fixture(t);
  await assert.rejects(verifyArtifact({ ...f, context: { ...context, runId: '999' } }), { code: 'artifact_source_mismatch' });
  await assert.rejects(verifyArtifact({ ...f, context: { ...context, runAttempt: '2' } }), { code: 'artifact_source_mismatch' });
  await writeFile(f.lockfile, 'different');
  await assert.rejects(verifyArtifact(f), { code: 'artifact_lock_mismatch' });
  await writeFile(f.lockfile, '{"lockfileVersion":3}');
  await symlink('/etc/passwd', join(f.artifactDir, 'build/workers/default/assets/leak'));
  await assert.rejects(verifyArtifact(f), { code: 'artifact_symlink' });
});
test('manifest digest and unexpected top-level files fail closed', async t => {
  const f = await fixture(t);
  await writeFile(join(f.artifactDir, 'extra'), 'data');
  await assert.rejects(verifyArtifact(f), { code: 'unexpected_artifact_file' });
  await writeJSON(join(f.artifactDir, 'release.json'), { ...f.release, bytesDigest: 'bad' });
  await assert.rejects(verifyArtifact(f), { code: 'artifact_manifest_mismatch' });
});
test('sealing refuses unreviewed build metadata and output reuse', async t => {
  const f = await fixture(t);
  await assert.rejects(sealArtifact(f), { code: 'artifact_destination_exists' });
  const path = join(f.sourceDir, 'workers/default/worker.config.json');
  const config = await readJSON(path); config.routes = ['*/*']; await writeJSON(path, config);
  await assert.rejects(sealArtifact({ ...f, artifactDir: join(f.root, 'new') }), { code: 'unexpected_worker_metadata' });
});
test('sealing refuses missing, modified or extra Queue consumer controls', async t => {
  const f = await fixture(t), path = join(f.sourceDir, 'workers/default/worker.config.json');
  const original = await readJSON(path);
  const fields = { maxBatchSize: 1, maxBatchTimeout: 1, maxConcurrency: 2, maxRetries: 3, retryDelay: 60 };
  let index = 0;
  for (const [key, value] of Object.entries(fields)) for (const change of [undefined, value+1]) {
    const altered = structuredClone(original);
    if (change === undefined) delete altered.triggers[0][key]; else altered.triggers[0][key] = change;
    await writeJSON(path, altered);
    await assert.rejects(sealArtifact({ ...f, artifactDir: join(f.root, `new-${++index}`) }), {code:'unexpected_queue_trigger'});
  }
  for (const mutate of [x => x.triggers.push(x.triggers[0]), x => {x.triggers[0].name='foreign-jobs';},
    x => {x.triggers[0].deadLetterQueue='foreign';}]) {
    const altered = structuredClone(original); mutate(altered); await writeJSON(path,altered);
    await assert.rejects(sealArtifact({ ...f, artifactDir: join(f.root, `new-${++index}`) }), {code:'unexpected_queue_trigger'});
  }
});
test('both complete, isolated ownership manifests are required', async t => {
  const f = await fixture(t), directory = join(f.root, 'manifests'); await mkdir(directory);
  await writeJSON(join(directory, 'staging.json'), f.state); await writeJSON(join(directory, 'production.json'), f.peer);
  assert.equal((await loadManifests(directory, 'staging')).state.workerName, 'tallyman-staging');
  f.peer.database.id = null; await writeJSON(join(directory, 'production.json'), f.peer);
  await assert.rejects(loadManifests(directory, 'staging'), { code: 'incomplete_infrastructure' });
  f.peer.database.id = f.state.database.id; await writeJSON(join(directory, 'production.json'), f.peer);
  await assert.rejects(loadManifests(directory, 'staging'), { code: 'cross_environment' });
});
test('promotion requires matching successful staging receipt from exact attempt', async t => {
  const f = await fixture(t), path = join(f.root, 'receipt.json');
  const receipt = { ...context, environment: 'staging', result: 'passed', scansPaused: true, artifactDigest: f.release.artifactDigest, bytesDigest: f.release.bytesDigest };
  await writeJSON(path, receipt); await verifyStageReceipt(path, f.release);
  for (const mutation of [{ scansPaused: false }, { environment: 'production' }, { bytesDigest: 'bad' }, { runAttempt: '2' }]) {
    await writeJSON(path, { ...receipt, ...mutation });
    await assert.rejects(verifyStageReceipt(path, f.release), { code: 'staging_receipt_mismatch' });
  }
});
test('no fork, pull request or arbitrary branch can invoke privileged release', () => {
  assert.deepEqual(trustedContext(github), context);
  for (const mutation of [{ GITHUB_REPOSITORY: 'fork/tallyman' }, { GITHUB_REF: 'refs/heads/feature' }, { GITHUB_EVENT_NAME: 'pull_request_target' }]) {
    assert.throws(() => trustedContext({ ...github, ...mutation }), { code: 'untrusted_release_context' });
  }
});
