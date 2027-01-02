/** Shared bounded candidates for maintenance and its read-only owner preview. */
const EPHEMERAL_AUDIT = "('queue_publication','queue_delivery','queue_unreserved_delivery','claim_recovered','scan_admission','schedule_checked','missed_schedule','scan_deadline','operation_observation')";
const RECOVERY_INACTIVE = 'EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0)';
const jobSource = `FROM jobs j JOIN scans s ON s.id=j.scan_id
      WHERE s.scheduled_at<? AND s.state IN ('complete','partial','cancelled') AND j.state IN ('succeeded','failed','cancelled') AND (j.paid_attempts=0 OR j.started_at<?)`;
// In a young database SQLite can otherwise enumerate every terminal job even
// though no scan is old enough. The indexed existence check makes the limit
// zero only when the candidate set is necessarily empty. If a scan qualifies,
// leave join planning and the original 25-row order alone.
const jobOrder = 'ORDER BY s.scheduled_at,j.id LIMIT (25 * EXISTS(SELECT 1 FROM scans WHERE scheduled_at<?))';
const summarySource = `FROM scan_summaries z JOIN scans s ON s.id=z.scan_id WHERE s.scheduled_at<?`;
const summaryJobs = 'SELECT 1 FROM jobs j WHERE j.scan_id=z.scan_id AND j.keyword_id=z.keyword_id';
const summaryOrder = 'ORDER BY s.scheduled_at,z.scan_id,z.keyword_id LIMIT 25';
const auditSource = `FROM audit_events WHERE event_type IN ${EPHEMERAL_AUDIT}
      AND created_at<? AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.id=audit_events.subject_id AND j.state IN ('pending','claimed','request_started','unknown'))`;
const auditOrder = 'ORDER BY created_at,id LIMIT 100';

export const RETENTION_DELETE_JOBS = `DELETE FROM jobs WHERE ${RECOVERY_INACTIVE} AND id IN(SELECT j.id ${jobSource} ${jobOrder})`;
export const RETENTION_DELETE_SUMMARIES = `DELETE FROM scan_summaries WHERE ${RECOVERY_INACTIVE} AND (scan_id,keyword_id) IN(SELECT z.scan_id,z.keyword_id ${summarySource} AND NOT EXISTS(${summaryJobs}) ${summaryOrder})`;
export const RETENTION_DELETE_AUDIT = `DELETE FROM audit_events WHERE ${RECOVERY_INACTIVE} AND id IN(SELECT id ${auditSource} ${auditOrder})`;

export function retentionCutoffs(now: number) {
  if (!Number.isSafeInteger(now) || now <= 0) throw new TypeError('Invalid retention clock');
  const date = new Date(now * 1000);
  const cutoff = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 13, 1, date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()));
  cutoff.setUTCDate(Math.min(date.getUTCDate(), new Date(Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth() + 1, 0)).getUTCDate()));
  const detail = Math.floor(cutoff.valueOf() / 1000);
  if (!Number.isSafeInteger(detail)) throw new TypeError('Invalid retention clock');
  return { detail, paidDay: Math.floor(now / 86400) * 86400, audit: now - 90 * 86400 };
}

/** Predict one maintenance batch in a single read snapshot. Summary eligibility
 * accounts for job rows selected for deletion in that same batch. */
export function retentionPreviewQuery(now: number) {
  const { detail, paidDay, audit } = retentionCutoffs(now);
  const sql = `WITH selected_jobs AS (
    SELECT j.id,s.scheduled_at AS at ${jobSource} AND ${RECOVERY_INACTIVE} ${jobOrder}),
    selected_summaries AS (
    SELECT s.scheduled_at AS at ${summarySource} AND ${RECOVERY_INACTIVE}
    AND NOT EXISTS(${summaryJobs} AND j.id NOT IN(SELECT id FROM selected_jobs)) ${summaryOrder}),
    selected_audit AS (
    SELECT created_at AS at ${auditSource} AND ${RECOVERY_INACTIVE} ${auditOrder})
    SELECT active AS recovery_active,
      (SELECT COUNT(*) FROM selected_jobs) AS jobs_count, (SELECT MIN(at) FROM selected_jobs) AS jobs_from, (SELECT MAX(at) FROM selected_jobs) AS jobs_to,
      (SELECT COUNT(*) FROM selected_summaries) AS summaries_count, (SELECT MIN(at) FROM selected_summaries) AS summaries_from, (SELECT MAX(at) FROM selected_summaries) AS summaries_to,
      (SELECT COUNT(*) FROM selected_audit) AS audit_count, (SELECT MIN(at) FROM selected_audit) AS audit_from, (SELECT MAX(at) FROM selected_audit) AS audit_to
      FROM recovery_control WHERE id=1`;
  return { sql, params: [detail, paidDay, detail, detail, audit], cutoffs: { detail, audit } };
}
