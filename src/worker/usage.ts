/** Trusted Cloudflare capture contract. No network adapters, credentials or raw logs. */
export const USAGE_RECORD_ID = 'cloudflare-usage-latest';
export const CPU_RECORD_ID = 'cloudflare-usage-cpu-signal';
export const USAGE_MAX_BYTES = 16000;
export const USAGE_METRICS = {
  d1RowsRead: 'database', d1RowsWritten: 'database', databaseBytes: 'database',
  dynamicRequests: 'worker', logBytes: 'worker', cpuLimitTerminations: 'worker', queueOperations: 'queue',
  accountD1RowsRead: 'account', accountD1RowsWritten: 'account', accountDatabaseBytes: 'account',
  accountDynamicRequests: 'account', accountLogBytes: 'account', accountQueueOperations: 'account',
} as const;
export type UsageMetricName = keyof typeof USAGE_METRICS;
export type UsageSource = 'cloudflare_d1_database_insights' | 'cloudflare_d1_database_inventory' |
  'cloudflare_graphql_d1' | 'cloudflare_graphql_workers' | 'cloudflare_graphql_queues' |
  'cloudflare_observability_usage' | 'cloudflare_workers_logs' | 'unavailable';
export interface UsageTarget { environment: 'staging' | 'production'; databaseId: string; workerName: string; queueId: string }
export interface UsageMetric {
  quality: 'measured' | 'estimated' | 'unknown'; source: UsageSource;
  scope: 'account' | 'database' | 'worker' | 'queue'; coverage: 'complete' | 'partial' | 'unknown';
  value: number | null; windowStart: number | null; windowEnd: number | null; observedAt: number | null;
  reason: 'not_collected' | 'permission_denied' | 'unavailable' | 'incomplete' | null;
}
export interface UsageObservation extends UsageTarget {
  version: 1; capturedAt: number; metrics: Record<UsageMetricName, UsageMetric>;
}
export interface CpuSignal extends UsageTarget {
  version: 1; metric: UsageMetric; reviewedAt: number | null; approvalId: string | null;
}
export interface UsageAlert { code: string; severity: 'warning' | 'stop' }
const DAY = 86400;
const KEYS = ['quality', 'source', 'scope', 'coverage', 'value', 'windowStart', 'windowEnd', 'observedAt', 'reason'];
const TARGET_KEYS = ['environment', 'databaseId', 'workerName', 'queueId'];
const sources: Record<UsageMetricName, readonly UsageSource[]> = {
  d1RowsRead: ['cloudflare_d1_database_insights', 'cloudflare_graphql_d1'],
  d1RowsWritten: ['cloudflare_d1_database_insights', 'cloudflare_graphql_d1'],
  databaseBytes: ['cloudflare_d1_database_inventory'], dynamicRequests: ['cloudflare_graphql_workers'],
  logBytes: ['cloudflare_observability_usage'], cpuLimitTerminations: ['cloudflare_workers_logs'], queueOperations: ['cloudflare_graphql_queues'],
  accountD1RowsRead: ['cloudflare_d1_database_insights', 'cloudflare_graphql_d1'],
  accountD1RowsWritten: ['cloudflare_d1_database_insights', 'cloudflare_graphql_d1'],
  accountDatabaseBytes: ['cloudflare_d1_database_inventory'], accountDynamicRequests: ['cloudflare_graphql_workers'],
  accountLogBytes: ['cloudflare_observability_usage'], accountQueueOperations: ['cloudflare_graphql_queues'],
};
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => record(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const number = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9-]{8,128}$/.test(value);
function validTarget(value: Record<string, unknown>): boolean {
  return ['staging', 'production'].includes(String(value.environment)) && identifier(value.databaseId) && identifier(value.queueId) &&
    value.workerName === `tallyman-${String(value.environment)}`;
}
export function sameUsageTarget(a: UsageTarget, b: UsageTarget): boolean {
  return TARGET_KEYS.every(key => a[key as keyof UsageTarget] === b[key as keyof UsageTarget]);
}
function validMetric(value: unknown, key: UsageMetricName, capturedAt: number): value is UsageMetric {
  if (!exact(value, KEYS) || value.scope !== USAGE_METRICS[key] || !['measured', 'estimated', 'unknown'].includes(String(value.quality)) ||
    !['complete', 'partial', 'unknown'].includes(String(value.coverage))) return false;
  if (value.quality === 'unknown') return value.value === null && value.coverage === 'unknown' &&
    value.windowStart === null && value.windowEnd === null && value.observedAt === null &&
    ['not_collected', 'permission_denied', 'unavailable', 'incomplete'].includes(String(value.reason)) &&
    (value.source === 'unavailable' || sources[key].includes(value.source as UsageSource));
  if (!sources[key].includes(value.source as UsageSource) || value.reason !== null || value.coverage === 'unknown' || !number(value.value) ||
    !integer(value.windowStart) || !integer(value.windowEnd) || !integer(value.observedAt) ||
    value.windowStart > value.windowEnd || value.windowEnd > value.observedAt || value.observedAt > capturedAt) return false;
  if ((String(value.source).startsWith('cloudflare_graphql_') || value.source === 'cloudflare_observability_usage') && value.quality !== 'estimated') return false;
  if (value.quality === 'measured' && !Number.isSafeInteger(value.value)) return false;
  if (key === 'databaseBytes' || key === 'accountDatabaseBytes') return value.windowStart === value.windowEnd;
  return value.windowStart % DAY === 0 && value.windowEnd <= value.windowStart + DAY;
}
export function parseUsageObservation(value: unknown, now: number): UsageObservation {
  if (!integer(now) || !exact(value, ['version', ...TARGET_KEYS, 'capturedAt', 'metrics']) || value.version !== 1 || !validTarget(value) ||
    !integer(value.capturedAt) || value.capturedAt > now || !exact(value.metrics, Object.keys(USAGE_METRICS)) ||
    !Object.entries(value.metrics).every(([key, metric]) => validMetric(metric, key as UsageMetricName, value.capturedAt as number)) ||
    JSON.stringify(value).length > USAGE_MAX_BYTES) throw new TypeError('Invalid Cloudflare usage observation');
  return value as unknown as UsageObservation;
}
export function parseCpuSignal(value: unknown, now: number): CpuSignal {
  if (!exact(value, ['version', ...TARGET_KEYS, 'metric', 'reviewedAt', 'approvalId']) || value.version !== 1 || !validTarget(value) ||
    !validMetric(value.metric, 'cpuLimitTerminations', now) || value.metric.quality === 'unknown' || !(Number(value.metric.value) > 0) ||
    !((value.reviewedAt === null && value.approvalId === null) ||
      (integer(value.reviewedAt) && value.reviewedAt <= now && value.reviewedAt >= Number(value.metric.observedAt) &&
        typeof value.approvalId === 'string' && /^[A-Za-z0-9:_-]{1,160}$/.test(value.approvalId)))) throw new TypeError('Invalid CPU signal');
  return value as unknown as CpuSignal;
}
export function usageMetricFresh(metric: UsageMetric, name: UsageMetricName, now: number): boolean {
  if (metric.quality === 'unknown' || metric.observedAt === null || metric.windowEnd === null || metric.windowStart === null) return false;
  return metric.observedAt <= now && metric.observedAt >= now - 3600 && metric.windowEnd >= now - 3600 &&
    (name === 'databaseBytes' || name === 'accountDatabaseBytes' || name === 'cpuLimitTerminations' || metric.windowStart === Math.floor(now / DAY) * DAY);
}
/** A reviewed daily count is a watermark, not permission to ignore new failures. */
export function nextCpuSignal(observation: UsageObservation | undefined, previous: CpuSignal | undefined, now: number): CpuSignal | undefined {
  const metric = observation?.metrics.cpuLimitTerminations;
  if (!observation || !metric || !usageMetricFresh(metric, 'cpuLimitTerminations', now) || !(Number(metric.value) > 0)) return previous;
  if (previous && !sameUsageTarget(observation, previous)) throw new TypeError('Usage target mismatch');
  if (previous && previous.reviewedAt !== null && metric.windowStart === previous.metric.windowStart &&
    Number(metric.value) <= Number(previous.metric.value) &&
    (Number(metric.windowEnd) <= Number(previous.metric.windowEnd) || (metric.coverage === 'complete' && previous.metric.coverage === 'complete'))) return previous;
  if (previous?.reviewedAt === null && Number(metric.observedAt) < Number(previous.metric.observedAt)) return previous;
  return { version: 1, environment: observation.environment, databaseId: observation.databaseId, workerName: observation.workerName,
    queueId: observation.queueId, metric, reviewedAt: null, approvalId: null };
}
export function assessUsage(observation: UsageObservation | undefined, signal: CpuSignal | undefined, now: number): UsageAlert[] {
  const alerts: UsageAlert[] = [];
  const add = (condition: boolean, code: string, severity: 'warning' | 'stop' = 'warning'): void => {
    if (condition && !alerts.some(alert => alert.code === code)) alerts.push({ code, severity });
  };
  if (!observation) add(true, 'usage_observation_missing');
  else {
    const metrics = observation.metrics;
    add(Object.values(metrics).some(metric => metric.quality === 'unknown'), 'usage_observation_unknown');
    add(Object.entries(metrics).some(([name, metric]) => metric.quality !== 'unknown' && !usageMetricFresh(metric, name as UsageMetricName, now)), 'usage_observation_stale');
    add(Object.values(metrics).some(metric => metric.quality !== 'unknown' && metric.coverage === 'partial'), 'usage_observation_incomplete');
    const atLeast = (name: UsageMetricName, limit: number): boolean => usageMetricFresh(metrics[name], name, now) && Number(metrics[name].value) >= limit;
    add(atLeast('d1RowsWritten', 25000) || atLeast('d1RowsRead', 1000000), 'd1_usage_warning');
    add(atLeast('d1RowsWritten', 50000) || atLeast('d1RowsRead', 2500000), 'd1_usage_stop', 'stop');
    add(atLeast('databaseBytes', 250000000), 'storage_warning'); add(atLeast('databaseBytes', 350000000), 'storage_stop', 'stop');
    add(atLeast('dynamicRequests', 10000), 'worker_traffic_warning'); add(atLeast('logBytes', 50000000), 'log_usage_warning');
    add(atLeast('queueOperations', 5000), 'queue_usage_warning'); add(atLeast('queueOperations', 7500), 'queue_usage_stop', 'stop');
    // A known current-UTC-day account total reaching its Free limit is
    // actionable even if partial/estimated or delayed. A stale prior-day
    // daily value is not current pressure; an unknown amount is never zero.
    // Point-in-time storage keeps the existing fresh-read requirement.
    const currentAccountDailyAtLeast = (name: UsageMetricName, limit: number): boolean => {
      const metric = metrics[name];
      return metric.quality !== 'unknown' && metric.value !== null && metric.observedAt !== null && metric.windowEnd !== null &&
        metric.windowStart === Math.floor(now / DAY) * DAY && metric.windowEnd <= metric.observedAt && metric.observedAt <= now &&
        Math.ceil(metric.value) >= limit;
    };
    add(currentAccountDailyAtLeast('accountD1RowsWritten', 100000) || currentAccountDailyAtLeast('accountD1RowsRead', 5000000), 'account_d1_usage_stop', 'stop');
    add(currentAccountDailyAtLeast('accountDynamicRequests', 100000), 'account_request_usage_stop', 'stop');
    add(currentAccountDailyAtLeast('accountLogBytes', 500000000), 'account_log_usage_stop', 'stop');
    add(currentAccountDailyAtLeast('accountQueueOperations', 10000), 'account_queue_usage_stop', 'stop');
    add(atLeast('accountDatabaseBytes', 5 * 1024 ** 3), 'account_storage_stop', 'stop');
  }
  add(signal !== undefined && signal.reviewedAt === null, 'cpu_limit_termination', 'stop');
  return alerts;
}
