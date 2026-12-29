export interface Env {
  DB: D1Database;
  JOBS: Queue<JobMessage>;
  ASSETS: Fetcher;
  ENVIRONMENT: 'local' | 'staging' | 'production';
  PROVIDER_MODE: 'fixture' | 'live';
  LOCAL_IDENTITY: string;
  SCANS_ENABLED: string;
  APPLICATION_VERSION: string;
  ACCESS_ISSUER?: string;
  ACCESS_AUDIENCE?: string;
  DATAFORSEO_LOGIN?: string;
  DATAFORSEO_PASSWORD?: string;
}
export interface JobMessage { version: 1; jobId: string; scanId: string }

/** Fail closed on environment confusion before handling any event. */
export function validateEnvironment(env: Env): void {
  if (!['local', 'staging', 'production'].includes(env.ENVIRONMENT)) throw new Error('invalid_environment');
  if (!['fixture', 'live'].includes(env.PROVIDER_MODE)) throw new Error('invalid_provider_mode');
  if (!['true', 'false'].includes(env.SCANS_ENABLED)) throw new Error('invalid_scan_switch');
  if (env.ENVIRONMENT === 'production' && (env.LOCAL_IDENTITY !== 'false' || env.PROVIDER_MODE !== 'live')) throw new Error('unsafe_production_settings');
  if (env.ENVIRONMENT !== 'local' && env.LOCAL_IDENTITY !== 'false') throw new Error('unsafe_identity_settings');
  if (env.ENVIRONMENT !== 'production' && (env.PROVIDER_MODE !== 'fixture' || env.DATAFORSEO_LOGIN || env.DATAFORSEO_PASSWORD)) throw new Error('unsafe_nonproduction_provider');
  if (env.ENVIRONMENT !== 'local' && (!env.ACCESS_ISSUER || !env.ACCESS_AUDIENCE)) throw new Error('missing_access_settings');
}
export function isLocalIdentity(request: Request, env: Env): boolean {
  return env.ENVIRONMENT === 'local' && env.LOCAL_IDENTITY === 'true'
    && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(request.url).hostname);
}
