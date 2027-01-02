import type { TallymanRepository } from '../db/repository';
import { assessUsage, CPU_RECORD_ID, nextCpuSignal, parseCpuSignal, parseUsageObservation, sameUsageTarget, USAGE_MAX_BYTES, USAGE_RECORD_ID } from './usage';
import type { CpuSignal, UsageObservation } from './usage';
import { QUEUE_ACCOUNTING_EVENTS } from './dispatcher';
import { completedCount } from './scheduled-workload';
import { budgetMonthAt } from './auckland-time';
import { retentionCutoffs, RETENTION_DELETE_JOBS, RETENTION_DELETE_SUMMARIES, RETENTION_DELETE_AUDIT } from './retention';
export type { UsageObservation } from './usage';
export interface OperationAlert { code: string; severity: 'warning' | 'stop' }
export interface OperationSummary {
  paused: boolean; recoveryActive: boolean; alerts: OperationAlert[];
  deletedJobs: number; deletedSummaries: number; deletedAuditEvents: number;
  unknownJobs: number; overdueScans: number; monthlyReservedMicrousd: number;
  developmentReservedMicrousd: number; queueOperations: number;
}
const RECOVERY_INACTIVE = 'EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0)';
/** Bounded retention and alert evaluation. No network, notifications, or provider submissions. */
export async function runOperations(repository: TallymanRepository, now: number, usage?: UsageObservation,
  beforeOperation: () => void = () => {}): Promise<OperationSummary> {
  if (!Number.isSafeInteger(now) || now <= 0) throw new TypeError('Invalid operations clock');
  const day = Math.floor(now / 86400) * 86400;
  const budgetMonth = budgetMonthAt(now * 1000);
  beforeOperation();
  const row = await repository.db.prepare(`SELECT c.scans_paused,r.active,
    (SELECT created_at FROM audit_events WHERE subject_id='dispatcher' AND event_type='dispatcher_heartbeat' ORDER BY created_at DESC LIMIT 1) AS heartbeat,
    (SELECT COUNT(*) FROM (SELECT id FROM jobs WHERE state='unknown' UNION SELECT job_id FROM recovery_evidence WHERE review_state='unreviewed')) AS unknown_jobs,
    (SELECT COUNT(*) FROM scans WHERE state IN ('planned','running') AND scheduled_at<?) AS overdue,
    (SELECT COUNT(*) FROM scans WHERE state IN ('planned','running') AND deadline_at<?) AS expired,
    COALESCE((SELECT SUM(reserved_microusd) FROM scans WHERE budget_month=?),0)+COALESCE((SELECT SUM(amount_microusd) FROM recovery_reservations WHERE kind='month' AND group_key=?),0) AS monthly_reserved,
    COALESCE((SELECT SUM(reserved_microusd) FROM scans WHERE spend_phase='development'),0)+COALESCE((SELECT SUM(amount_microusd) FROM recovery_reservations WHERE kind='phase' AND group_key='development'),0) AS development_reserved,
    COALESCE((SELECT SUM(json_extract(details_json,'$.estimatedOps')) FROM audit_events WHERE event_type IN ${QUEUE_ACCOUNTING_EVENTS} AND created_at>=? AND created_at<?),0) AS queue_ops
    FROM operational_control c JOIN recovery_control r ON r.id=c.id WHERE c.id=1`).bind(now - 21600, now, budgetMonth, budgetMonth, day, day + 86400)
    .first<{ scans_paused: number; active: number; heartbeat: number | null; unknown_jobs: number; overdue: number; expired: number; monthly_reserved: number; development_reserved: number; queue_ops: number }>();
  if (!row) throw new Error('operations_control_missing');
  const alerts: OperationAlert[] = [];
  const alert = (condition: boolean, code: string, severity: 'warning' | 'stop' = 'warning'): void => { if (condition) alerts.push({ code, severity }); };
  alert(row.heartbeat === null || row.heartbeat < now - 3600, 'dispatcher_stale');
  alert(row.unknown_jobs > 0, 'unknown_paid_outcome'); alert(row.overdue > 0, 'scan_overdue'); alert(row.expired > 0, 'scan_deadline_passed');
  alert(row.monthly_reserved >= 4_000_000, 'monthly_budget_warning'); alert(row.development_reserved >= 800_000, 'development_budget_warning');
  alert(row.queue_ops >= 5000, 'queue_usage_warning'); alert(row.queue_ops >= 7500, 'queue_usage_stop', 'stop');
  beforeOperation();
  const records = await repository.db.prepare('SELECT id,details_json FROM audit_events WHERE id IN (?,?)').bind(USAGE_RECORD_ID, CPU_RECORD_ID)
    .all<{ id: string; details_json: string }>();
  const stored = records.results.find(record => record.id === USAGE_RECORD_ID)?.details_json;
  const storedCpu = records.results.find(record => record.id === CPU_RECORD_ID)?.details_json;
  let signal: CpuSignal | undefined;
  try {
    if (storedCpu && storedCpu.length <= USAGE_MAX_BYTES) signal = parseCpuSignal(JSON.parse(storedCpu), now);
    else if (storedCpu) throw new TypeError('Oversized CPU signal');
  } catch { alert(true, 'usage_cpu_signal_invalid', 'stop'); }
  try {
    if (usage !== undefined) usage = parseUsageObservation(usage, now);
    else if (stored && stored.length <= USAGE_MAX_BYTES) usage = parseUsageObservation(JSON.parse(stored), now);
    else if (stored) throw new TypeError('Oversized usage observation');
    if (usage && signal && !sameUsageTarget(usage, signal)) throw new TypeError('Usage target mismatch');
  } catch { usage = undefined; alert(true, 'usage_observation_invalid'); }
  signal = nextCpuSignal(usage, signal, now);
  for (const item of assessUsage(usage, signal, now)) if (!alerts.some(existing => existing.code === item.code)) alerts.push(item);
  const summary: OperationSummary = { paused: row.scans_paused === 1, recoveryActive: row.active === 1, alerts,
    deletedJobs: 0, deletedSummaries: 0, deletedAuditEvents: 0, unknownJobs: row.unknown_jobs, overdueScans: row.overdue,
    monthlyReservedMicrousd: row.monthly_reserved, developmentReservedMicrousd: row.development_reserved, queueOperations: row.queue_ops };
  if (summary.recoveryActive) return summary; // Do not alter a database during incident checkpoint/restore work.
  beforeOperation();
  // Recovery may start after the reads above. Every write checks the current
  // barrier, and one atomic batch prevents recovery from interleaving writes.
  const statements = [];
  if (signal && JSON.stringify(signal) !== storedCpu) {
    // Compare-and-swap avoids overwriting a concurrent explicit CPU review.
    statements.push(repository.db.prepare(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
      SELECT ?,'usage_cpu_signal','usage',?,? WHERE ${RECOVERY_INACTIVE}
      ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at,details_json=excluded.details_json
      WHERE audit_events.details_json=? AND ${RECOVERY_INACTIVE}`).bind(CPU_RECORD_ID, now, JSON.stringify(signal), storedCpu ?? ''));
  }
  const stop = alerts.find((item) => item.severity === 'stop');
  if (stop) statements.push(
    repository.db.prepare(`UPDATE operational_control SET scans_paused=1,reason=?,updated_at=? WHERE id=1 AND ${RECOVERY_INACTIVE}`)
      .bind(stop.code, now),
    repository.db.prepare(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
      SELECT ?,'collection_paused','control',?,? WHERE ${RECOVERY_INACTIVE}
      AND EXISTS(SELECT 1 FROM operational_control WHERE id=1 AND scans_paused=1)`)
      .bind(crypto.randomUUID(), now, JSON.stringify({ reason: stop.code })),
  );
  // At most 25 terminal detail rows, 25 expired summaries and 100 known-ephemeral audit rows per run.
  const { detail: cutoff, audit: auditCutoff } = retentionCutoffs(now);
  const retentionIndex = statements.length;
  statements.push(
    repository.db.prepare(RETENTION_DELETE_JOBS).bind(cutoff, day, cutoff),
    repository.db.prepare(RETENTION_DELETE_SUMMARIES).bind(cutoff),
    repository.db.prepare(RETENTION_DELETE_AUDIT).bind(auditCutoff),
    repository.db.prepare(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
      SELECT 'operations-latest','operation_observation','operations',?,? WHERE ${RECOVERY_INACTIVE}
      ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at,details_json=excluded.details_json WHERE ${RECOVERY_INACTIVE}`)
      .bind(now, JSON.stringify({ alerts, usageObservedAt: usage?.capturedAt ?? null })),
    repository.db.prepare('SELECT c.scans_paused,r.active FROM operational_control c JOIN recovery_control r ON r.id=c.id WHERE c.id=1'),
  );
  beforeOperation();
  const results = await repository.db.batch(statements);
  const current = results.at(-1)?.results[0] as { scans_paused: number; active: number } | undefined;
  if (!current) throw new Error('operations_control_missing');
  summary.paused = current.scans_paused === 1; summary.recoveryActive = current.active === 1;
  summary.deletedJobs = completedCount(results[retentionIndex]?.meta.changes);
  summary.deletedSummaries = completedCount(results[retentionIndex + 1]?.meta.changes);
  summary.deletedAuditEvents = completedCount(results[retentionIndex + 2]?.meta.changes);
  return summary;
}
