import { bindings, defineConfig, triggers } from 'cf/config';

// Local only. Release tooling supplies reviewed environment bindings separately.
export default defineConfig(({ mode }) => {
  if (!['fixture', 'development', 'test'].includes(mode ?? '')) {
    throw new Error('An explicit reviewed environment is required. Use --mode fixture for credential-free builds.');
  }
  return {
  worker: {
    name: 'tallyman-local', entrypoint: './src/worker/index.ts', compatibilityDate: '2026-12-17',
    env: {
      ASSETS: bindings.assets(),
      DB: bindings.d1({ id: '00000000-0000-4000-8000-000000000001', name: 'tallyman-local', dev: { remote: false } }),
      JOBS: bindings.queue({ name: 'tallyman-local-jobs' }),
      ENVIRONMENT: bindings.text('local'), PROVIDER_MODE: bindings.text('fixture'),
      LOCAL_IDENTITY: bindings.text('true'), SCANS_ENABLED: bindings.text('false'),
      APPLICATION_VERSION: bindings.text('development'),
    },
    assets: { notFoundHandling: 'single-page-application', runWorkerFirst: true },
    triggers: [triggers.queue({ name: 'tallyman-local-jobs', maxBatchSize: 1, maxBatchTimeout: 1, maxConcurrency: 2, maxRetries: 3, retryDelay: 60 })],
    workersDev: false, previewUrls: false,
  },
  };
});
