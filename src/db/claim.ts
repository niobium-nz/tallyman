/** The same unpaid claim transition is used by the consumer and bounded staging repair setup. */
export function claimJobStatement({ id, token, now }: { id: string; token: string; now: number }): {
  sql: string; params: Array<string | number>;
} {
  if (!/^[A-Za-z0-9:_-]{1,160}$/u.test(token)) throw new Error('Invalid claim token');
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid timestamp');
  return {
    sql: `UPDATE jobs SET state='claimed',claim_token=?,lease_until=? WHERE id=? AND state='pending' AND paid_attempts=0
      AND EXISTS(SELECT 1 FROM scans WHERE scans.id=jobs.scan_id AND deadline_at>?)
      AND EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0) RETURNING *`,
    params: [token, now + 60, id, now],
  };
}
