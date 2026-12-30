import { TallymanRepository } from '../db/repository';
import { dispatchPending } from './dispatcher';
import type { QueueApiObservation } from './queue-api-observation';
import { observesFetch } from './fetch-workload';
import { recoveryLocked, stagingBenchmarkExpired, validateEnvironment, type Env } from './env';
import { maintainCollector } from './maintenance';
import { runOperations } from './operations';
import { addCompletedWork, emptyWorkloadCounts, scheduledWorkload, type ScheduledWorkloadCounts, type ScheduledWorkloadEvent } from './scheduled-workload';

export const OPERATIONS_CRON = '45 * * * *';
const RECOVERY_INACTIVE = 'EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0)';
class BenchmarkExpired extends Error {}
// Helpers call this before each new remote operation. Already-issued work cannot be cancelled.
const benchmarkGuard = (env: Env): (() => void) => () => {
  if (stagingBenchmarkExpired(env)) throw new BenchmarkExpired('benchmark_expired');
};
/** Retention runs separately from dispatch so one invocation cannot combine both workloads. */
export async function runCron(cron: string, env: Env, options: ScheduledOptions = {}): Promise<ScheduledWorkloadEvent> {
  validateEnvironment(env);
  const branch = cron === OPERATIONS_CRON ? 'operations' : 'collector', counts = emptyWorkloadCounts();
  if (recoveryLocked(env)) return scheduledWorkload(branch, counts, 'recovery_locked');
  if (stagingBenchmarkExpired(env)) return scheduledWorkload(branch, counts, 'benchmark_expired');
  if (cron === OPERATIONS_CRON) {
    try {
      const operations = await runOperations(options.repository ?? new TallymanRepository(env.DB), options.now ?? Math.floor(Date.now() / 1000), undefined, benchmarkGuard(env));
      addCompletedWork(counts, 'deletedJobs', operations.deletedJobs);
      addCompletedWork(counts, 'deletedSummaries', operations.deletedSummaries);
      addCompletedWork(counts, 'deletedAuditEvents', operations.deletedAuditEvents);
      return scheduledWorkload(branch, counts, operations.recoveryActive ? 'recovery_locked' : undefined);
    } catch (error) {
      if (!(error instanceof BenchmarkExpired)) throw error;
      return scheduledWorkload(branch, counts, 'benchmark_expired');
    }
  } else {
    const result = await runScheduled(env, { ...options, workload: counts });
    return scheduledWorkload(branch, counts,
      result.admission === 'recovery_locked' || result.admission === 'benchmark_expired' ? result.admission : undefined);
  }
}

const auckland = new Intl.DateTimeFormat('en-NZ', {
  timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
function localParts(epoch: number): Record<string, number> {
  return Object.fromEntries(auckland.formatToParts(new Date(epoch * 1000))
    .filter(({ type }) => type !== 'literal').map(({ type, value }) => [type, Number(value)]));
}
function localNoonToEpoch(date: Date): number {
  const wall = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 12) / 1000;
  let candidate = wall;
  // Noon on Wednesday is unambiguous across Auckland's Sunday DST transition.
  for (let attempt = 0; attempt < 3; attempt++) {
    const p = localParts(candidate);
    const rendered = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) / 1000;
    const difference = wall - rendered;
    candidate += difference;
    if (difference === 0) return candidate;
  }
  throw new Error('schedule_timezone_unavailable');
}

export function nextWeeklySlot(after: number): { slot: string; dueAt: number } {
  if (!Number.isSafeInteger(after) || after < 0) throw new TypeError('Invalid schedule clock');
  const parts = localParts(after);
  const date = new Date(Date.UTC(parts.year!, parts.month! - 1, parts.day!));
  date.setUTCDate(date.getUTCDate() + (3 - date.getUTCDay() + 7) % 7);
  let dueAt = localNoonToEpoch(date);
  if (dueAt <= after) {
    date.setUTCDate(date.getUTCDate() + 7);
    dueAt = localNoonToEpoch(date);
  }
  return { slot: date.toISOString().slice(0, 10), dueAt };
}

export interface ScheduledOptions { now?: number; repository?: TallymanRepository; workload?: ScheduledWorkloadCounts; queueObservation?: QueueApiObservation }
export interface ScheduledResult { admission: string; published: number }

/** A scheduled event never backfills old weeks or performs provider network calls. */
export async function runScheduled(env: Env, options: ScheduledOptions = {}): Promise<ScheduledResult> {
  validateEnvironment(env);
  if (recoveryLocked(env)) return { admission: 'recovery_locked', published: 0 };
  if (stagingBenchmarkExpired(env)) return { admission: 'benchmark_expired', published: 0 };
  try {
    return await runScheduledActive(env, options, benchmarkGuard(env));
  } catch (error) {
    if (error instanceof BenchmarkExpired) return { admission: 'benchmark_expired', published: 0 };
    throw error;
  }
}

async function runScheduledActive(env: Env, options: ScheduledOptions, beforeOperation: () => void): Promise<ScheduledResult> {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const repository = options.repository ?? new TallymanRepository(env.DB);
  beforeOperation();
  await repository.db.prepare(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
    VALUES ('dispatcher-heartbeat','dispatcher_heartbeat','dispatcher',?,'{}')
    ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at`).bind(now).run();
  await maintainCollector(repository, now, beforeOperation, options.workload);
  beforeOperation();
  const due = await repository.db.prepare(`SELECT q.business_id,q.active_config_id,q.next_slot,q.next_due_at
    FROM schedules q JOIN businesses b ON b.id=q.business_id WHERE q.next_due_at<=? AND b.enabled=1 AND ${RECOVERY_INACTIVE}
    ORDER BY COALESCE((SELECT a.created_at FROM audit_events a WHERE a.id='schedule-check:'||q.business_id),0),
      q.next_due_at,q.business_id LIMIT 1`).bind(now)
    .first<{ business_id: string; active_config_id: string; next_slot: string; next_due_at: number }>();
  let admission = 'none_due';
  if (due) {
    const next = nextWeeklySlot(now);
    beforeOperation();
    await repository.db.prepare(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
      SELECT ?,'schedule_checked',?,?,'{}' WHERE ${RECOVERY_INACTIVE}
      ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at WHERE ${RECOVERY_INACTIVE}`)
      .bind(`schedule-check:${due.business_id}`, due.business_id, now).run();
    if (now >= due.next_due_at + 86400) {
      beforeOperation();
      await repository.db.batch([
        repository.db.prepare(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
          SELECT ?,'missed_schedule',?,?,'{}' WHERE ${RECOVERY_INACTIVE} ON CONFLICT(id) DO NOTHING`)
          .bind(`missed:${due.business_id}:${due.next_slot}`, due.business_id, now),
        repository.db.prepare(`UPDATE schedules SET next_slot=?,next_due_at=? WHERE business_id=? AND next_slot=? AND next_due_at=? AND ${RECOVERY_INACTIVE}`)
          .bind(next.slot, next.dueAt, due.business_id, due.next_slot, due.next_due_at),
      ]);
      admission = 'missed_schedule';
    } else {
      const result = await repository.admitScan({
        id: crypto.randomUUID(), businessId: due.business_id, configId: due.active_config_id,
        phase: env.ENVIRONMENT === 'production' ? 'production' : 'development', now,
        scheduledAt: due.next_due_at, scheduleSlot: due.next_slot, hardEnabled: env.SCANS_ENABLED === 'true',
        mode: { kind: 'scheduled', nextSlot: next.slot, nextDueAt: next.dueAt },
      }, beforeOperation);
      admission = result.admitted ? 'admitted' : result.reason;
      if (!result.admitted && result.reason === 'duplicate') {
        beforeOperation();
        await repository.db.prepare(`UPDATE schedules SET next_slot=?,next_due_at=?
          WHERE business_id=? AND next_slot=? AND next_due_at=? AND ${RECOVERY_INACTIVE}`)
          .bind(next.slot, next.dueAt, due.business_id, due.next_slot, due.next_due_at).run();
      }
      beforeOperation();
      await repository.db.prepare(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
        SELECT ?,'scan_admission',?,?,? WHERE ${RECOVERY_INACTIVE}
        ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at,details_json=excluded.details_json WHERE ${RECOVERY_INACTIVE}`)
        .bind(`admission:${due.business_id}:${due.next_slot}`, due.business_id, now, JSON.stringify({ result: admission })).run();
    }
  }
  beforeOperation();
  const recovery = await repository.db.prepare('SELECT active FROM recovery_control WHERE id=1').first<{ active: number }>();
  if (recovery?.active !== 0) return { admission: 'recovery_locked', published: 0 };
  return { admission, published: await dispatchPending(repository, env, now, beforeOperation, count => {
    if (options.workload) addCompletedWork(options.workload, 'publishedJobs', count);
  }, observesFetch(env) ? options.queueObservation : undefined) };
}
