import type { TallymanRepository } from '../db/repository';
export interface UsageObservation {
  observedAt: number;
  d1RowsRead: number; d1RowsWritten: number; databaseBytes: number;
  dynamicRequests: number; logBytes: number; cpuLimitTerminations: number;
}
export interface OperationAlert { code: string; severity: 'warning' | 'stop' }
export interface OperationSummary {
  paused: boolean; recoveryActive: boolean; alerts: OperationAlert[];
  deletedJobs: number; deletedSummaries: number; deletedAuditEvents: number;
  unknownJobs: number; overdueScans: number; monthlyReservedMicrousd: number;
  developmentReservedMicrousd: number; queueOperations: number;
}
function cutoffMonths(now: number, months: number): number {
  const date = new Date(now * 1000);
  const cutoff = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - months, 1, date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()));
  cutoff.setUTCDate(Math.min(date.getUTCDate(), new Date(Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth() + 1, 0)).getUTCDate()));
  return Math.floor(cutoff.valueOf() / 1000);
}
const EPHEMERAL_AUDIT = "('queue_publication','queue_delivery','scan_admission','schedule_checked','missed_schedule','scan_deadline','operation_observation')";
/** Bounded retention and alert evaluation. No network, notifications, or provider submissions. */
export async function runOperations(repository: TallymanRepository, now: number, usage?: UsageObservation): Promise<OperationSummary> {
  if (!Number.isSafeInteger(now) || now <= 0) throw new TypeError('Invalid operations clock');
  const day = Math.floor(now / 86400) * 86400;
  const month = new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit' }).formatToParts(new Date(now * 1000));
  const monthParts = Object.fromEntries(month.map((part) => [part.type, part.value]));
  const budgetMonth = `${monthParts.year}-${monthParts.month}`;
  const row = await repository.db.prepare(`SELECT c.scans_paused,r.active,
    (SELECT created_at FROM audit_events WHERE subject_id='dispatcher' AND event_type='dispatcher_heartbeat' ORDER BY created_at DESC LIMIT 1) AS heartbeat,
    (SELECT COUNT(*) FROM (SELECT id FROM jobs WHERE state='unknown' UNION SELECT job_id FROM recovery_evidence WHERE review_state='unreviewed')) AS unknown_jobs,
    (SELECT COUNT(*) FROM scans WHERE state IN ('planned','running') AND scheduled_at<?) AS overdue,
    (SELECT COUNT(*) FROM scans WHERE state IN ('planned','running') AND deadline_at<?) AS expired,
    COALESCE((SELECT SUM(reserved_microusd) FROM scans WHERE budget_month=?),0)+COALESCE((SELECT SUM(amount_microusd) FROM recovery_reservations WHERE kind='month' AND group_key=?),0) AS monthly_reserved,
    COALESCE((SELECT SUM(reserved_microusd) FROM scans WHERE spend_phase='development'),0)+COALESCE((SELECT SUM(amount_microusd) FROM recovery_reservations WHERE kind='phase' AND group_key='development'),0) AS development_reserved,
    COALESCE((SELECT SUM(json_extract(details_json,'$.estimatedOps')) FROM audit_events WHERE event_type IN ('queue_publication','queue_delivery') AND created_at>=? AND created_at<?),0) AS queue_ops
    FROM operational_control c JOIN recovery_control r ON r.id=c.id WHERE c.id=1`).bind(now - 21600, now, budgetMonth, budgetMonth, day, day + 86400)
    .first<{ scans_paused: number; active: number; heartbeat: number | null; unknown_jobs: number; overdue: number; expired: number; monthly_reserved: number; development_reserved: number; queue_ops: number }>();
  if (!row) throw new Error('operations_control_missing');
  const alerts: OperationAlert[] = [];
  const alert = (condition: boolean, code: string, severity: 'warning' | 'stop' = 'warning'): void => { if (condition) alerts.push({ code, severity }); };
  alert(row.heartbeat === null || row.heartbeat < now - 3600, 'dispatcher_stale');
  alert(row.unknown_jobs > 0, 'unknown_paid_outcome'); alert(row.overdue > 0, 'scan_overdue'); alert(row.expired > 0, 'scan_deadline_passed');
  alert(row.monthly_reserved >= 4_000_000, 'monthly_budget_warning'); alert(row.development_reserved >= 800_000, 'development_budget_warning');
  alert(row.queue_ops >= 5000, 'queue_usage_warning'); alert(row.queue_ops >= 7500, 'queue_usage_stop', 'stop');
  if (usage) {
    const values = Object.values(usage);
    if (values.some((value) => !Number.isSafeInteger(value) || value < 0)) throw new TypeError('Invalid usage observation');
    if (usage.observedAt > now || usage.observedAt < now - 3600) alert(true, 'usage_observation_stale');
    else {
      alert(usage.d1RowsWritten >= 25_000 || usage.d1RowsRead >= 1_000_000, 'd1_usage_warning');
      alert(usage.d1RowsWritten >= 50_000 || usage.d1RowsRead >= 2_500_000, 'd1_usage_stop', 'stop');
      alert(usage.databaseBytes >= 250_000_000, 'storage_warning'); alert(usage.databaseBytes >= 350_000_000, 'storage_stop', 'stop');
      alert(usage.dynamicRequests >= 10_000, 'worker_traffic_warning'); alert(usage.logBytes >= 50_000_000, 'log_usage_warning');
      alert(usage.cpuLimitTerminations > 0, 'cpu_limit_termination', 'stop');
    }
  } else alert(true, 'usage_observation_missing');
  const summary: OperationSummary = { paused: row.scans_paused === 1, recoveryActive: row.active === 1, alerts,
    deletedJobs: 0, deletedSummaries: 0, deletedAuditEvents: 0, unknownJobs: row.unknown_jobs, overdueScans: row.overdue,
    monthlyReservedMicrousd: row.monthly_reserved, developmentReservedMicrousd: row.development_reserved, queueOperations: row.queue_ops };
  if (summary.recoveryActive) return summary; // Do not alter a database during incident checkpoint/restore work.
  const stop = alerts.find((item) => item.severity === 'stop');
  if (stop) { await repository.setPaused(true, stop.code, now); summary.paused = true; }
  // At most 100 terminal detail rows, 100 expired summaries and 100 known-ephemeral audit rows per run.
  const cutoff = cutoffMonths(now, 13);
  const results = await repository.db.batch([
    repository.db.prepare(`DELETE FROM jobs WHERE id IN(SELECT j.id FROM jobs j JOIN scans s ON s.id=j.scan_id
      WHERE s.scheduled_at<? AND s.state IN ('complete','partial','cancelled') AND j.state IN ('succeeded','failed','cancelled') AND (j.paid_attempts=0 OR j.started_at<?)
      ORDER BY s.scheduled_at,j.id LIMIT 100)`).bind(cutoff, day),
    repository.db.prepare(`DELETE FROM scan_summaries WHERE (scan_id,keyword_id) IN(SELECT z.scan_id,z.keyword_id FROM scan_summaries z
      JOIN scans s ON s.id=z.scan_id WHERE s.scheduled_at<? AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.scan_id=z.scan_id AND j.keyword_id=z.keyword_id)
      ORDER BY s.scheduled_at,z.scan_id,z.keyword_id LIMIT 100)`).bind(cutoff),
    repository.db.prepare(`DELETE FROM audit_events WHERE id IN(SELECT id FROM audit_events WHERE event_type IN ${EPHEMERAL_AUDIT}
      AND created_at<? AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.id=audit_events.subject_id AND j.state IN ('pending','claimed','request_started','unknown')) ORDER BY created_at,id LIMIT 100)`).bind(now - 30 * 86400),
    repository.db.prepare(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json) VALUES('operations-latest','operation_observation','operations',?,?)
      ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at,details_json=excluded.details_json`)
      .bind(now, JSON.stringify({ alerts, usageObservedAt: usage?.observedAt ?? null })),
  ]);
  summary.deletedJobs = results[0]?.meta.changes ?? 0; summary.deletedSummaries = results[1]?.meta.changes ?? 0; summary.deletedAuditEvents = results[2]?.meta.changes ?? 0;
  return summary;
}
