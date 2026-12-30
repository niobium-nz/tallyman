export interface Env {
  DB: D1Database;
  JOBS: Queue<JobMessage>;
  ASSETS: Fetcher;
  ENVIRONMENT: 'local' | 'staging' | 'production';
  PROVIDER_MODE: 'fixture' | 'live';
  FIXTURE_SCENARIO?: 'ranked' | 'not_found' | 'paid_only' | 'insufficient_depth' | 'provider_error' | 'unexpected_cost' | 'malformed' | 'near_limit' | 'oversized';
  LOCAL_IDENTITY: string;
  SCANS_ENABLED: string;
  STAGING_BENCHMARK_UNTIL?: string;
  RECOVERY_LOCK?: string;
  APPLICATION_VERSION: string;
  ACCESS_ISSUER?: string;
  ACCESS_AUDIENCE?: string;
  DATAFORSEO_LOGIN?: string;
  DATAFORSEO_PASSWORD?: string;
  DATAFORSEO_APIKEY_BASE64?: string;
  /** Prohibited in all Workers; the sandbox credential belongs only to its trusted runner. */
  DATAFORSEO_SANDBOX_APIKEY_BASE64?: string;
}
export type JobMessage = { version: 1; jobId: string; scanId: string } |
  { version: 2; jobId: string; scanId: string; publicationId: string };

export const recoveryLocked = (env: Pick<Env, 'RECOVERY_LOCK'>): boolean => Boolean(env.RECOVERY_LOCK && env.RECOVERY_LOCK !== 'clear');

function benchmarkDeadline(value: unknown): number | null {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,12}$/.test(value)) return null;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) && seconds <= 8_640_000_000_000 ? seconds : null;
}

/** Uses the actual clock, independently of a scheduled event or injected job clock. */
export function stagingBenchmarkExpired(env: Pick<Env, 'ENVIRONMENT' | 'SCANS_ENABLED' | 'STAGING_BENCHMARK_UNTIL'>): boolean {
  if (env.ENVIRONMENT !== 'staging') return false;
  const deadline = benchmarkDeadline(env.STAGING_BENCHMARK_UNTIL);
  if (deadline === null) return env.SCANS_ENABLED === 'true' || env.STAGING_BENCHMARK_UNTIL !== undefined;
  return Date.now() >= deadline * 1000;
}

/** Fail closed on environment confusion before handling any event. */
export function validateEnvironment(env: Env): void {
  if (!['local', 'staging', 'production'].includes(env.ENVIRONMENT)) throw new Error('invalid_environment');
  if (env.DATAFORSEO_SANDBOX_APIKEY_BASE64 !== undefined || Object.keys(env).some(key => key.toUpperCase().startsWith('DATAFORSEO_SANDBOX'))) throw new Error('unsafe_sandbox_worker_credential');
  if (!['fixture', 'live'].includes(env.PROVIDER_MODE)) throw new Error('invalid_provider_mode');
  if (env.FIXTURE_SCENARIO && (!['ranked', 'not_found', 'paid_only', 'insufficient_depth', 'provider_error', 'unexpected_cost', 'malformed', 'near_limit', 'oversized'].includes(env.FIXTURE_SCENARIO) || env.ENVIRONMENT === 'production')) throw new Error('unsafe_fixture_settings');
  if (!['true', 'false'].includes(env.SCANS_ENABLED)) throw new Error('invalid_scan_switch');
  if (env.STAGING_BENCHMARK_UNTIL !== undefined && env.ENVIRONMENT !== 'staging') throw new Error('unsafe_benchmark_settings');
  if (env.ENVIRONMENT === 'staging' && (env.SCANS_ENABLED === 'true' || env.STAGING_BENCHMARK_UNTIL !== undefined)
    && benchmarkDeadline(env.STAGING_BENCHMARK_UNTIL) === null) throw new Error('invalid_benchmark_deadline');
  if (recoveryLocked(env) && env.SCANS_ENABLED === 'true') throw new Error('recovery_lock_active');
  if (env.ENVIRONMENT === 'production' && (env.LOCAL_IDENTITY !== 'false' || env.PROVIDER_MODE !== 'live')) throw new Error('unsafe_production_settings');
  if (env.ENVIRONMENT !== 'local' && env.LOCAL_IDENTITY !== 'false') throw new Error('unsafe_identity_settings');
  if (env.ENVIRONMENT !== 'production' && (env.PROVIDER_MODE !== 'fixture' || env.DATAFORSEO_LOGIN || env.DATAFORSEO_PASSWORD || env.DATAFORSEO_APIKEY_BASE64)) throw new Error('unsafe_nonproduction_provider');
  if (env.ENVIRONMENT !== 'local' && (!env.ACCESS_ISSUER || !env.ACCESS_AUDIENCE)) throw new Error('missing_access_settings');
}
export function isLocalIdentity(request: Request, env: Env): boolean {
  return env.ENVIRONMENT === 'local' && env.LOCAL_IDENTITY === 'true'
    && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(request.url).hostname);
}
