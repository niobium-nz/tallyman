/** Execute in one D1 batch. No job changes can occur between audit selection and the matching unpaid reset. */
export function expiredClaimRecoveryStatements(now: number, limit = 25): Array<{ sql: string; params: number[] }> {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid timestamp');
  if (!Number.isInteger(limit) || limit < 1 || limit > 25) throw new Error('invalid_recovery_limit');
  const inactive = 'EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0)';
  const unpaid = `SELECT id FROM jobs WHERE ${inactive} AND state='claimed' AND paid_attempts=0
    AND lease_until<=? ORDER BY lease_until,id LIMIT ?`;
  return [
    { sql: `INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
      SELECT 'claim-recovered:'||id||':'||claim_token,'claim_recovered',id,?,
        json_object('schemaVersion',1,'claimToken',claim_token,'leaseUntil',lease_until,'recoveredAt',CAST(? AS INTEGER))
      FROM jobs WHERE id IN (${unpaid})`, params: [now, now, now, limit] },
    { sql: `UPDATE jobs SET state='pending',claim_token=NULL,lease_until=NULL WHERE id IN (${unpaid})`, params: [now, limit] },
    { sql: `UPDATE jobs SET state='unknown',finished_at=?,error_code='stale_paid_intent' WHERE ${inactive} AND id IN
      (SELECT id FROM jobs WHERE state='request_started' AND lease_until<=? ORDER BY lease_until,id LIMIT ?)`, params: [now, now, limit] },
  ];
}
