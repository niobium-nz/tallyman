import { afterEach, describe, expect, it } from 'vitest';
import { TallymanRepository } from '../../src/db/repository';
import { runOperations } from '../../src/worker/operations';
import { assessUsage, CPU_RECORD_ID, nextCpuSignal, parseCpuSignal, parseUsageObservation, USAGE_METRICS, USAGE_RECORD_ID } from '../../src/worker/usage';
import type { UsageMetricName, UsageObservation } from '../../src/worker/usage';
import { SqliteD1 } from '../db/sqlite-d1';
const NOW = Date.parse('2027-03-06T12:00:00Z') / 1000;
function observation(at = NOW): UsageObservation {
  return { version: 1, capturedAt: at, environment: 'staging', databaseId: 'synthetic-database', workerName: 'tallyman-staging', queueId: 'synthetic-queue',
    metrics: Object.fromEntries(Object.entries(USAGE_METRICS).map(([name, scope]) => [name, {
      quality: 'unknown', source: 'unavailable', scope, coverage: 'unknown', value: null, windowStart: null, windowEnd: null, observedAt: null, reason: 'not_collected',
    }])) as UsageObservation['metrics'] };
}
function known(value: UsageObservation, key: UsageMetricName, amount: number, at = value.capturedAt): UsageObservation {
  value.metrics[key] = { quality: 'measured', source: key === 'cpuLimitTerminations' ? 'cloudflare_workers_logs' : 'cloudflare_d1_database_insights',
    scope: USAGE_METRICS[key], coverage: 'complete', value: amount, observedAt: at, windowStart: Math.floor(at / 86400) * 86400, windowEnd: at, reason: null };
  return value;
}
const databases: SqliteD1[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.sqlite.close(); });
function fixture() { const db = new SqliteD1(); databases.push(db); db.sqlite.exec('UPDATE operational_control SET scans_paused=0'); return { db, repository: new TallymanRepository(db.asD1()) }; }

describe('strict Cloudflare usage bridge', () => {
  it('preserves explicit unknown rather than coercing unavailable values into zero', () => {
    const value = parseUsageObservation(observation(), NOW);
    expect(assessUsage(value, undefined, NOW)).toEqual([{ code: 'usage_observation_unknown', severity: 'warning' }]);
    expect(value.metrics.cpuLimitTerminations.value).toBeNull();
  });
  it('rejects wrong source/scope, missing fields, invalid UTC windows and fabricated exact adaptive measurements', () => {
    for (const alter of [
      (v: UsageObservation) => { delete (v.metrics as Partial<UsageObservation['metrics']>).accountLogBytes; },
      (v: UsageObservation) => { v.metrics.d1RowsRead.scope = 'account'; },
      (v: UsageObservation) => { v.metrics.d1RowsRead.source = 'cloudflare_workers_logs'; },
      (v: UsageObservation) => { v.metrics.d1RowsRead.windowStart = NOW - 10; },
      (v: UsageObservation) => { v.metrics.d1RowsRead.value = NaN; },
      (v: UsageObservation) => { v.metrics.d1RowsRead.value = null; },
      (v: UsageObservation) => { v.metrics.d1RowsRead.source = 'cloudflare_graphql_d1'; },
      (v: UsageObservation) => { v.metrics.d1RowsRead.observedAt = NOW + 1; },
    ]) { const value = known(observation(), 'd1RowsRead', 100); alter(value); expect(() => parseUsageObservation(value, NOW)).toThrow(); }
  });
  it('uses fresh estimates conservatively while stale totals only warn', () => {
    const value = known(observation(), 'd1RowsWritten', 50000.5); value.metrics.d1RowsWritten.quality = 'estimated'; value.metrics.d1RowsWritten.source = 'cloudflare_graphql_d1';
    expect(assessUsage(parseUsageObservation(value, NOW), undefined, NOW).some(a => a.code === 'd1_usage_stop')).toBe(true);
    const stale = known(observation(NOW - 3601), 'd1RowsWritten', 999999);
    expect(assessUsage(stale, undefined, NOW).some(a => a.severity === 'stop')).toBe(false);
    expect(assessUsage(stale, undefined, NOW).some(a => a.code === 'usage_observation_stale')).toBe(true);
  });
  it('stops on available known current account limits, including delayed partial estimates but not old daily/unknown values', async () => {
    const cases = [
      ['accountD1RowsRead', 'cloudflare_d1_database_insights', 'measured', 5000000, 'account_d1_usage_stop'],
      ['accountD1RowsWritten', 'cloudflare_graphql_d1', 'estimated', 100000, 'account_d1_usage_stop'],
      ['accountDynamicRequests', 'cloudflare_graphql_workers', 'estimated', 100000, 'account_request_usage_stop'],
      ['accountLogBytes', 'cloudflare_observability_usage', 'estimated', 500000000, 'account_log_usage_stop'],
      ['accountQueueOperations', 'cloudflare_graphql_queues', 'estimated', 10000, 'account_queue_usage_stop'],
      ['accountDatabaseBytes', 'cloudflare_d1_database_inventory', 'measured', 5 * 1024 ** 3, 'account_storage_stop'],
    ] as const;
    for (const [key, source, quality, limit, code] of cases) {
      const v = observation(), point = key === 'accountDatabaseBytes';
      const observedAt = point ? NOW : NOW - 3601;
      v.metrics[key] = { quality, source, coverage: point ? 'complete' : 'partial', scope: 'account',
        value: quality === 'estimated' ? limit - .25 : limit, observedAt,
        windowStart: point ? observedAt : Math.floor(NOW / 86400) * 86400, windowEnd: observedAt, reason: null };
      expect(assessUsage(parseUsageObservation(v, NOW), undefined, NOW)).toContainEqual({ code, severity:'stop' });
      const { repository } = fixture();
      expect((await runOperations(repository,NOW,v)).paused).toBe(true);
      const below=structuredClone(v);below.metrics[key].value=limit-1;
      expect(assessUsage(parseUsageObservation(below,NOW),undefined,NOW).some(a=>a.code===code)).toBe(false);
      if (!point) {
        const old=structuredClone(v);old.metrics[key].windowStart!-=86400;old.metrics[key].windowEnd!-=86400;old.metrics[key].observedAt!-=86400;
        expect(assessUsage(parseUsageObservation(old,NOW),undefined,NOW).some(a=>a.code===code)).toBe(false);
      }
    }
    expect(assessUsage(observation(),undefined,NOW).some(a=>a.severity==='stop')).toBe(false);
  });
  it('retains CPU signals across missing/zero data and re-arms only beyond an explicit reviewed watermark', () => {
    const value = known(observation(), 'cpuLimitTerminations', 1), signal = nextCpuSignal(value, undefined, NOW)!;
    expect(nextCpuSignal(undefined, signal, NOW + 86400)).toEqual(signal);
    expect(nextCpuSignal(known(observation(), 'cpuLimitTerminations', 0), signal, NOW)).toEqual(signal);
    const reviewed = parseCpuSignal({ ...signal, reviewedAt: NOW, approvalId: 'review-1' }, NOW);
    expect(nextCpuSignal(value, reviewed, NOW)).toEqual(reviewed);
    expect(nextCpuSignal(known(observation(), 'cpuLimitTerminations', 2), reviewed, NOW)?.reviewedAt).toBeNull();
    expect(assessUsage(undefined, signal, NOW + 86400).some(a => a.code === 'cpu_limit_termination')).toBe(true);
  });
  it('loads latest D1 evidence and preserves CPU stop through a later unknown or zero import', async () => {
    const { db, repository } = fixture(), value = known(observation(), 'cpuLimitTerminations', 1);
    db.sqlite.prepare("INSERT INTO audit_events VALUES(?,'usage_observation','usage',?,?)").run(USAGE_RECORD_ID, NOW, JSON.stringify(value));
    expect((await runOperations(repository, NOW)).paused).toBe(true);
    expect(db.sqlite.prepare('SELECT id FROM audit_events WHERE id=?').get(CPU_RECORD_ID)?.id).toBe(CPU_RECORD_ID);
    for (const next of [observation(), known(observation(), 'cpuLimitTerminations', 0)]) {
      db.sqlite.prepare('UPDATE audit_events SET details_json=? WHERE id=?').run(JSON.stringify(next), USAGE_RECORD_ID);
      expect((await runOperations(repository, NOW + 1)).alerts.some(a => a.code === 'cpu_limit_termination')).toBe(true);
    }
  });
  it('cannot erase a CPU failure by replacing its stored signal with malformed data', async () => {
    const { db, repository } = fixture();
    db.sqlite.prepare("INSERT INTO audit_events VALUES(?,'usage_cpu_signal','usage',?,'{}')").run(CPU_RECORD_ID, NOW);
    const result = await runOperations(repository, NOW);
    expect(result.paused).toBe(true);
    expect(result.alerts).toContainEqual({ code: 'usage_cpu_signal_invalid', severity: 'stop' });
  });
});
