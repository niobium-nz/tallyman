import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, symlink, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readBuildOutput } from '@cloudflare/build-output-utils';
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
    assert.equal(worker.triggers.length, 1); assert.equal(worker.triggers[0].type, 'queue');
    assert.equal(worker.workersDev, false); assert.equal(worker.previewUrls, false);
    assert.equal(Object.keys(worker.env).some(key => key.startsWith('DATAFORSEO')), false);
    assert.ok(await readBuildOutput(join(f.root, environment)));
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
