// Pure staging setup only. The caller must verify hard-off, no Cron, controlled Queue delivery and quiescence.
import { randomUUID } from 'node:crypto';
import { claimJobStatement } from '../../src/db/claim.ts';
import { CPU_RECORD_ID } from '../../src/worker/usage.ts';
import { prepareFixtureControl, fixtureClaimJobIds, fixtureControlStatement, fixtureJobGuard } from './activation.mjs';

/** Execute once as one atomic RemoteOperations.batch; never retry an ambiguous result. */
export async function buildFixtureClaims(input) {
  const context = await prepareFixtureControl(input);
  const { batch, request, now, until, cpuSnapshot } = context;
  const jobIds = fixtureClaimJobIds(batch), leaseUntil = now + 60;
  const claimReceipt = { schemaVersion: 1, runId: request.runId, stage: 'oversized', preparedApprovalId: batch.approvalId,
    claimApprovalId: `${batch.approvalId}-claims`, claimedAt: now, leaseUntil, until,
    claims: jobIds.map(jobId => ({ jobId, token: randomUUID(), leaseUntil })) };
  const { statement, approvalId, details } = fixtureControlStatement(context, { kind: 'claims', claimReceipt });
  const jobs = fixtureJobGuard(batch, claimReceipt);
  const statements = [statement,
    ...claimReceipt.claims.map(({ jobId: id, token }) => claimJobStatement({ id, token, now })),
    { sql: `SELECT CASE WHEN
        EXISTS(SELECT 1 FROM operational_control WHERE id=1 AND scans_paused=1)
        AND EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0)
        AND (SELECT details_json FROM audit_events WHERE id=?) IS ?
        AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='staging_fixture_claims_prepared'
          AND subject_id=? AND created_at=? AND details_json=?)
        AND NOT EXISTS(SELECT 1 FROM businesses WHERE enabled<>0)
        AND (SELECT COUNT(*) FROM jobs WHERE scan_id IN(SELECT value FROM json_each(?)))=?
        AND ${jobs.sql}
        THEN 25 ELSE json_extract('fixture_claims_final_assertion_failed','$') END AS claimedJobs,
        75 AS pendingJobs,1 AS scansPaused`,
      params: [CPU_RECORD_ID, cpuSnapshot, approvalId, batch.approvalId, now, details,
        JSON.stringify(batch.scanIds), batch.expected.jobs, ...jobs.params] },
  ];
  return { statements, approvalId, claimReceipt, expected: { ...batch.expected, jobState: 'pending_or_claimed',
    claimedJobs: 25, pendingJobs: 75, scansPaused: true, claimedAt: now, leaseUntil, until } };
}
