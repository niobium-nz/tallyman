import type { TallymanRepository } from '../db/repository';
import { addCompletedWork, completedCount, type ScheduledWorkloadCounts } from './scheduled-workload';

const RECOVERY_INACTIVE = 'EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0)';

export interface MaintenanceResult {
  unpaidClaimsRecovered: number; paidClaimsUnknown: number; deadlineJobsCancelled: number; deadlinePaidUnknown: number;
}
/** Recover bounded claims, expire at most one <=245-job scan, finalize one terminal scan. */
export async function maintainCollector(repository: TallymanRepository, now: number, beforeOperation: () => void = () => {},
  workload?: ScheduledWorkloadCounts): Promise<MaintenanceResult> {
  const result: MaintenanceResult = { unpaidClaimsRecovered: 0, paidClaimsUnknown: 0, deadlineJobsCancelled: 0, deadlinePaidUnknown: 0 };
  const record = (key: keyof MaintenanceResult, value: number): void => {
    result[key] = completedCount(value);
    if (workload) addCompletedWork(workload, key, value);
  };
  beforeOperation();
  const recovered = await repository.recoverExpiredClaims(now, 25);
  record('unpaidClaimsRecovered', recovered.unpaidRecovered);
  record('paidClaimsUnknown', recovered.paidUnknown);
  beforeOperation();
  const expired = await repository.db.prepare(`SELECT id FROM scans WHERE state IN ('planned','running')
    AND deadline_at<=? AND ${RECOVERY_INACTIVE} ORDER BY deadline_at,id LIMIT 1`).bind(now).first<{ id: string }>();
  if (expired) {
    beforeOperation();
    const expiredResults = await repository.db.batch([
      repository.db.prepare(`UPDATE jobs SET state='cancelled',finished_at=?,error_code='scan_deadline'
        WHERE scan_id=? AND state IN ('pending','claimed') AND paid_attempts=0 AND ${RECOVERY_INACTIVE}`).bind(now, expired.id),
      repository.db.prepare(`UPDATE jobs SET state='unknown',finished_at=?,error_code='scan_deadline'
        WHERE scan_id=? AND state='request_started' AND paid_attempts=1 AND ${RECOVERY_INACTIVE}`).bind(now, expired.id),
      repository.db.prepare(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
        SELECT ?,'scan_deadline',?,?,'{}' WHERE ${RECOVERY_INACTIVE}
        ON CONFLICT(id) DO NOTHING`).bind(`deadline:${expired.id}`, expired.id, now),
    ]);
    record('deadlineJobsCancelled', completedCount(expiredResults[0]?.meta.changes));
    record('deadlinePaidUnknown', completedCount(expiredResults[1]?.meta.changes));
  }
  beforeOperation();
  const terminal = await repository.db.prepare(`SELECT s.id FROM scans s WHERE s.state IN ('planned','running') AND ${RECOVERY_INACTIVE}
    AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.scan_id=s.id AND j.state IN ('pending','claimed','request_started'))
    ORDER BY s.scheduled_at,s.id LIMIT 1`).first<{ id: string }>();
  if (terminal) {
    beforeOperation();
    await repository.finalizeScan(terminal.id, now);
  }
  return result;
}
