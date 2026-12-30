import { mkdtemp, mkdir, cp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { emptyManifest } from '../../scripts/infra/reconcile.mjs';
import { sealArtifact } from '../../scripts/release/artifact.mjs';
import { writeJSON } from '../../scripts/release/common.mjs';

export const context = { commit: 'a'.repeat(40), runId: '12345', runAttempt: '1' };
export const github = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'niobium-nz/tallyman', GITHUB_REF: 'refs/heads/main',
  GITHUB_EVENT_NAME: 'push', GITHUB_SHA: context.commit, GITHUB_RUN_ID: context.runId, GITHUB_RUN_ATTEMPT: context.runAttempt };
export function manifest(environment) {
  const state = emptyManifest(environment), prefix = environment === 'staging' ? 'stage' : 'prod';
  state.ownership.workerCreated = true;
  state.database.id = `${prefix}-database`; state.queue.id = `${prefix}-queue-id`;
  Object.assign(state.access, { applicationId: `${prefix}-application`, policyId: `${prefix}-policy-id`,
    audience: `${prefix}-audience`, issuer: 'https://example.cloudflareaccess.com' });
  if ('servicePolicyId' in state.access) state.access.servicePolicyId = `${prefix}-service-policy`;
  state.domain.id = `${prefix}-domain-id`;
  return state;
}
export async function fixture(t, { realMigrations = false, canonicalResources = false } = {}) {
  await mkdir('.cloudflare/release/tests', { recursive: true });
  const root = await mkdtemp('.cloudflare/release/tests/case-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceDir = join(root, 'source'), worker = join(sourceDir, 'workers/default'), migrationsDir = join(root, 'migrations');
  await mkdir(join(worker, 'bundle'), { recursive: true }); await mkdir(join(worker, 'assets/assets'), { recursive: true });
  await mkdir(migrationsDir);
  await writeJSON(join(sourceDir, 'config.json'), { producer: { name: '@cloudflare/vite-plugin', version: '2.2.3' }, buildContext: { isPreview: false, mode: 'fixture' } });
  await writeJSON(join(worker, 'worker.config.json'), {
    name: 'tallyman-local', compatibilityDate: '2026-12-17',
    assets: { notFoundHandling: 'single-page-application', runWorkerFirst: true },
    triggers: [{ type: 'queue', name: 'tallyman-local-jobs', maxBatchSize: 1, maxBatchTimeout: 1, maxConcurrency: 2, maxRetries: 3, retryDelay: 60 }],
    workersDev: false, previewUrls: false,
    env: { ASSETS: { type: 'assets' }, DB: { type: 'd1', name: 'tallyman-local', id: '00000000-0000-4000-8000-000000000001', dev: { remote: false } },
      JOBS: { type: 'queue', name: 'tallyman-local-jobs' },
      ...Object.fromEntries(Object.entries({ ENVIRONMENT: 'local', PROVIDER_MODE: 'fixture', LOCAL_IDENTITY: 'true', SCANS_ENABLED: 'false', APPLICATION_VERSION: 'development' })
        .map(([key, value]) => [key, { type: 'text', value }])) },
    manifest: { type: 'partial', mainModule: 'index.js', modules: {} },
  });
  await writeFile(join(worker, 'bundle/index.js'), 'export default {fetch(){return new Response("fixture")}};\n');
  await writeFile(join(worker, 'assets/index.html'), '<html><head><link href="/assets/site-a.css" rel="stylesheet"></head><body><script src="/assets/site-a.js"></script></body></html>');
  await writeFile(join(worker, 'assets/assets/site-a.js'), 'console.log("synthetic");');
  await writeFile(join(worker, 'assets/assets/site-a.css'), 'body {color: black;}');
  if (realMigrations) await cp('migrations', migrationsDir, { recursive: true });
  else await writeFile(join(migrationsDir, '0001_initial.sql'), 'CREATE TABLE test(id INTEGER PRIMARY KEY);');
  const lockfile = join(root, 'package-lock.json'); await writeFile(lockfile, '{"lockfileVersion":3}');
  const artifactDir = join(root, 'artifact');
  const release = await sealArtifact({ sourceDir, artifactDir, migrationsDir, lockfile, context });
  const state = manifest('staging'), peer = manifest('production');
  if (canonicalResources) {
    state.database.id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'; state.queue.id = '2'.repeat(32);
    peer.database.id = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'; peer.queue.id = '3'.repeat(32);
  }
  return { root, sourceDir, migrationsDir, lockfile, artifactDir, release, context,
    state, peer, outputDir: join(root, 'output'), privateFile: join(root, 'private/record.json') };
}
export async function applyMigrations(database, directory) {
  for (const file of (await readdir(directory)).sort()) database.exec(await readFile(join(directory, file), 'utf8'));
}
