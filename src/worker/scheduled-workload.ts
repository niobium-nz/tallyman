/** Completed, covered job/retention operations only, not a complete database operation count.
 * Idle means these eight counts are zero; admission, finalization, heartbeat and alert writes may still occur.
 * Neither status identifies an entire invocation's maximum or idle CPU workload.
 */
export interface ScheduledWorkloadCounts {
  unpaidClaimsRecovered: number;
  paidClaimsUnknown: number;
  deadlineJobsCancelled: number;
  deadlinePaidUnknown: number;
  publishedJobs: number;
  deletedJobs: number;
  deletedSummaries: number;
  deletedAuditEvents: number;
}
export interface ScheduledWorkloadEvent {
  event: 'tallyman_scheduled_workload';
  schemaVersion: 1;
  branch: 'collector' | 'operations';
  status: 'worked' | 'idle' | 'benchmark_expired' | 'recovery_locked';
  completed: boolean;
  counts: ScheduledWorkloadCounts;
}
export const emptyWorkloadCounts = (): ScheduledWorkloadCounts => ({
  unpaidClaimsRecovered: 0, paidClaimsUnknown: 0, deadlineJobsCancelled: 0, deadlinePaidUnknown: 0,
  publishedJobs: 0, deletedJobs: 0, deletedSummaries: 0, deletedAuditEvents: 0,
});
export function completedCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('scheduled_workload_count_unavailable');
  return value;
}
export function addCompletedWork(counts: ScheduledWorkloadCounts, key: keyof ScheduledWorkloadCounts, value: number): void {
  counts[key] = completedCount(completedCount(counts[key]) + completedCount(value));
}
/** Fixed fields only. Platform invocation/version metadata must be correlated separately. */
export function scheduledWorkload(branch: ScheduledWorkloadEvent['branch'], counts: ScheduledWorkloadCounts,
  stopped?: 'benchmark_expired' | 'recovery_locked'): ScheduledWorkloadEvent {
  const safeCounts = emptyWorkloadCounts();
  for (const key of Object.keys(safeCounts) as (keyof ScheduledWorkloadCounts)[]) safeCounts[key] = completedCount(counts[key]);
  return { event: 'tallyman_scheduled_workload', schemaVersion: 1, branch,
    status: stopped ?? (Object.values(safeCounts).some(count => count > 0) ? 'worked' : 'idle'),
    completed: stopped === undefined, counts: safeCounts };
}
