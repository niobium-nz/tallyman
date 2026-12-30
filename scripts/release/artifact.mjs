import { createHash } from 'node:crypto';
import { cp, lstat, readdir, readFile, mkdir } from 'node:fs/promises';
import { join, resolve, relative } from 'node:path';
import {STAGING_OBSERVABILITY} from './staging-observability.mjs';
import { validateManifest } from '../infra/reconcile.mjs';
import { check, isMain, readJSON, reportError, trustedContext, writeJSON } from './common.mjs';

export const CF_VERSION = '1.4.0';
export const WORKER_CONFIG = 'workers/default/worker.config.json';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// Both the sealed fixture and derived deployments carry the complete bounded
// Queue consumer contract; maxBatchTimeout is seconds in pinned cf Build Output.
const queueTrigger = name => ({ type: 'queue', name, maxBatchSize: 1, maxBatchTimeout: 1, maxConcurrency: 2, maxRetries: 3, retryDelay: 60 });
function assertQueueTrigger(worker, name) {
  const expected = queueTrigger(name), actual = worker.triggers?.[0];
  check(Array.isArray(worker.triggers) && worker.triggers.length === 1 && actual &&
    Object.keys(actual).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, value]) => actual[key] === value), 'unexpected_queue_trigger');
}
const protectedBytes = path => path.startsWith('workers/default/bundle/') || path.startsWith('workers/default/assets/');

async function inventory(root, prefix = '') {
  if (!prefix) {
    const stat = await lstat(root);
    check(stat.isDirectory() && !stat.isSymbolicLink(), 'artifact_symlink');
  }
  const files = [];
  for (const name of (await readdir(join(root, prefix))).sort()) {
    check(/^[A-Za-z0-9_.@+-]+$/.test(name) && !['.', '..'].includes(name), 'unsafe_artifact_path');
    const path = prefix ? `${prefix}/${name}` : name;
    const stat = await lstat(join(root, path));
    check(!stat.isSymbolicLink(), 'artifact_symlink');
    if (stat.isDirectory()) files.push(...await inventory(root, path));
    else {
      check(stat.isFile() && stat.size <= 20 * 1024 ** 2, 'artifact_file_limit');
      files.push({ path, size: stat.size, sha256: sha(await readFile(join(root, path))) });
    }
    check(files.length <= 2000 && files.reduce((n, f) => n + f.size, 0) <= 100 * 1024 ** 2, 'artifact_size_limit');
  }
  return files;
}
function digest(files) { return sha(JSON.stringify(files)); }
function identity(context) {
  check(/^[a-f0-9]{40}$/.test(context.commit) && /^\d+$/.test(context.runId) && /^\d+$/.test(context.runAttempt), 'invalid_artifact_identity');
}
function assertLocalBuild(root, worker) {
  check(root.producer?.name === '@cloudflare/vite-plugin' && root.buildContext?.mode === 'fixture' &&
    root.buildContext?.isPreview === false && Object.keys(root).sort().join(',') === 'buildContext,producer', 'unexpected_build_context');
  check(Object.keys(worker).sort().join(',') === 'assets,compatibilityDate,env,manifest,name,previewUrls,triggers,workersDev', 'unexpected_worker_metadata');
  check(worker.name === 'tallyman-local' && worker.workersDev === false && worker.previewUrls === false &&
    worker.assets?.runWorkerFirst === true && worker.assets?.notFoundHandling === 'single-page-application' &&
    worker.manifest?.type === 'partial' && worker.manifest?.mainModule === 'index.js', 'unsafe_local_build');
  check(Object.keys(worker.env).sort().join(',') === 'APPLICATION_VERSION,ASSETS,DB,ENVIRONMENT,JOBS,LOCAL_IDENTITY,PROVIDER_MODE,SCANS_ENABLED', 'unexpected_build_binding');
  check(worker.env.ENVIRONMENT.value === 'local' && worker.env.PROVIDER_MODE.value === 'fixture' &&
    worker.env.SCANS_ENABLED.value === 'false' && worker.env.LOCAL_IDENTITY.value === 'true', 'unsafe_local_build');
  assertQueueTrigger(worker, 'tallyman-local-jobs');
}
export async function sealArtifact({ sourceDir, artifactDir, migrationsDir, lockfile, context }) {
  identity(context);
  const source = resolve(sourceDir), target = resolve(artifactDir);
  check(source !== target && relative(source, target).startsWith('..') && relative(target, source).startsWith('..'), 'overlapping_artifact_paths');
  // Validate inputs before copying: cp must never follow a link outside the build.
  const build = await inventory(sourceDir), migrations = await inventory(migrationsDir);
  check(build.some(f => f.path === 'config.json') && build.some(f => f.path === WORKER_CONFIG) &&
    build.some(f => f.path === 'workers/default/bundle/index.js') && build.some(f => f.path === 'workers/default/assets/index.html'), 'incomplete_build');
  check(build.every(f => f.path === 'config.json' || f.path === WORKER_CONFIG || protectedBytes(f.path)), 'unexpected_build_file');
  check(migrations.length > 0 && migrations.every((f, i) => new RegExp(`^${String(i + 1).padStart(4, '0')}_[-_a-z0-9]+\\.sql$`).test(f.path)), 'invalid_migration_sequence');
  assertLocalBuild(await readJSON(join(sourceDir, 'config.json')), await readJSON(join(sourceDir, WORKER_CONFIG)));
  try { await mkdir(target, { recursive: false }); } catch { check(false, 'artifact_destination_exists'); }
  await cp(sourceDir, join(target, 'build'), { recursive: true, errorOnExist: true, force: false });
  await cp(migrationsDir, join(target, 'migrations'), { recursive: true, errorOnExist: true, force: false });
  const release = { schemaVersion: 1, ...context, cfVersion: CF_VERSION, lockDigest: sha(await readFile(lockfile)),
    schemaVersionExpected: String(migrations.length), build, migrations, bytesDigest: digest(build.filter(f => protectedBytes(f.path))) };
  release.artifactDigest = digest(release);
  await writeJSON(join(target, 'release.json'), release);
  return release;
}
export async function verifyArtifact({ artifactDir, context, lockfile }) {
  identity(context);
  const release = await readJSON(join(artifactDir, 'release.json'));
  const { artifactDigest, ...unsigned } = release;
  check(release.schemaVersion === 1 && release.cfVersion === CF_VERSION && artifactDigest === digest(unsigned), 'artifact_manifest_mismatch');
  for (const key of ['commit', 'runId', 'runAttempt']) check(release[key] === context[key], 'artifact_source_mismatch');
  check(release.lockDigest === sha(await readFile(lockfile)), 'artifact_lock_mismatch');
  check((await readdir(artifactDir)).sort().join(',') === 'build,migrations,release.json', 'unexpected_artifact_file');
  const build = await inventory(join(artifactDir, 'build')), migrations = await inventory(join(artifactDir, 'migrations'));
  check(same(build, release.build) && same(migrations, release.migrations), 'artifact_bytes_mismatch');
  check(release.bytesDigest === digest(build.filter(f => protectedBytes(f.path))), 'artifact_bytes_mismatch');
  assertLocalBuild(await readJSON(join(artifactDir, 'build/config.json')), await readJSON(join(artifactDir, `build/${WORKER_CONFIG}`)));
  return release;
}
export async function loadManifests(directory, environment) {
  check(['staging', 'production'].includes(environment), 'invalid_environment');
  const peerEnvironment = environment === 'staging' ? 'production' : 'staging';
  const state = await readJSON(join(directory, `${environment}.json`)), peer = await readJSON(join(directory, `${peerEnvironment}.json`));
  validateManifest(state, environment, peer); validateManifest(peer, peerEnvironment, state);
  for (const item of [state, peer]) check(item.ownership.workerCreated && item.database.id && item.queue.id && item.access.applicationId &&
    item.access.policyId && item.access.servicePolicyId && item.access.audience && item.access.issuer && item.domain.id, 'incomplete_infrastructure');
  return { state, peer };
}
export function environmentMetadata(local, state, commit) {
  const text = value => ({ type: 'text', value });
  return { ...local, ...(state.environment==='staging'?{observability:structuredClone(STAGING_OBSERVABILITY),logpush:false}:{}), name: state.workerName,
    domains: [{ hostname: state.hostname, production: true, previews: false }],
    env: { ASSETS: { type: 'assets' }, DB: { type: 'd1', name: state.database.name, id: state.database.id },
      JOBS: { type: 'queue', name: state.queue.name }, ENVIRONMENT: text(state.environment),
      PROVIDER_MODE: text(state.environment === 'production' ? 'live' : 'fixture'), LOCAL_IDENTITY: text('false'),
      SCANS_ENABLED: text('false'), APPLICATION_VERSION: text(commit),
      ACCESS_ISSUER: text(state.access.issuer), ACCESS_AUDIENCE: text(state.access.audience) },
    // Cron activation and provider credentials belong to the later bounded launch gate.
    triggers: [queueTrigger(state.queue.name)],
    workersDev: false, previewUrls: false };
}
export async function prepareArtifact({ artifactDir, outputDir, context, lockfile, state }) {
  const release = await verifyArtifact({ artifactDir, context, lockfile });
  const source = resolve(artifactDir), target = resolve(outputDir);
  check(target !== source && relative(source, target).startsWith('..'), 'overlapping_artifact_paths');
  // Never overwrite an existing output: clean deployment jobs have not run a build.
  try { await mkdir(target, { recursive: false }); } catch { check(false, 'deployment_output_exists'); }
  await cp(join(artifactDir, 'build'), target, { recursive: true });
  const worker = await readJSON(join(target, WORKER_CONFIG));
  const derived = environmentMetadata(worker, state, context.commit);
  assertQueueTrigger(derived, state.queue.name);
  await writeJSON(join(target, WORKER_CONFIG), derived);
  const prepared = await inventory(target);
  check(same(prepared.filter(f => f.path !== WORKER_CONFIG), release.build.filter(f => f.path !== WORKER_CONFIG)), 'prepared_bytes_mismatch');
  check(digest(prepared.filter(f => protectedBytes(f.path))) === release.bytesDigest, 'prepared_bytes_mismatch');
  return release;
}
export async function verifyStageReceipt(path, release) {
  const receipt = await readJSON(path);
  check(receipt.environment === 'staging' && receipt.result === 'passed' && receipt.scansPaused === true &&
    receipt.artifactDigest === release.artifactDigest && receipt.bytesDigest === release.bytesDigest &&
    ['commit', 'runId', 'runAttempt'].every(key => receipt[key] === release[key]), 'staging_receipt_mismatch');
}

if (isMain(import.meta)) {
  try {
    check(process.argv[2] === 'seal', 'invalid_release_command');
    await mkdir('.cloudflare/release', { recursive: true });
    const release = await sealArtifact({ sourceDir: '.cloudflare/output/v1', artifactDir: '.cloudflare/release/artifact',
      migrationsDir: 'migrations', lockfile: 'package-lock.json', context: trustedContext() });
    console.log(JSON.stringify({ artifactDigest: release.artifactDigest, bytesDigest: release.bytesDigest, commit: release.commit }));
  } catch (error) { reportError(error); }
}
