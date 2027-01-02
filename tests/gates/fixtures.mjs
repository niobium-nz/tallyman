// SYNTHETIC TEST DATA ONLY. This fixture can never pass deployed provenance.
import { SCENARIOS, CHECKS, QUOTAS, CAPACITY_POLICY } from '../../scripts/gates/contract.mjs';
import { sha256 } from '../../scripts/gates/evaluate.mjs';
export const NOW = Date.UTC(2026, 11, 30, 12);
export function syntheticFixture() {
  const release = { schemaVersion: 1, commit: 'a'.repeat(40), runId: '100', runAttempt: '1', bytesDigest: 'b'.repeat(64) };
  release.artifactDigest = sha256(JSON.stringify(release));
  const proof = sha256('SYNTHETIC TEST PROOF - NEVER DEPLOYED EVIDENCE');
  const evidence = {
    schemaVersion: 2, capacityPolicy: CAPACITY_POLICY, origin: 'synthetic_test', environment: 'staging', capturedAt: NOW, freePlanConfirmed: true,
    artifact: { commit: release.commit, artifactDigest: release.artifactDigest, bytesDigest: release.bytesDigest },
    deployments: [{ versionId: 'synthetic-version', artifactDigest: release.artifactDigest, bytesDigest: release.bytesDigest, readbackProofSha256: proof }],
    telemetry: { source: 'cloudflare_workers_logs', samplingRate: 1, invocationLogs: true },
    scenarios: Object.entries(SCENARIOS).map(([id, handler], index) => ({
      id, handler, from: NOW - 60000, to: NOW - 1000, expectedInvocations: id === 'queue_over_limit' ? 101 : 100, complete: true,
      rawProofSha256: proof, workloadProofSha256: proof, cpuPrecision: 'floor-ms',
      workload: { maximumInvocations: 100, partialInvocations: id === 'queue_over_limit' ? 1 : 0, idleInvocations: 0 },
      cold: { reproducible: true, observedInvocations: 1, proofSha256: proof },
      operations: { source: 'cloudflare_d1_meta_and_queue_usage', d1RowsRead: 100, d1RowsWritten: 10, queueOperations: 3, proofSha256: proof },
      samples: Array.from({ length: id === 'queue_over_limit' ? 101 : 100 }, (_, n) => ({ id: sha256(`SYNTHETIC-${index}-${n}`), versionId: 'synthetic-version', at: NOW - 2000, cpuMs: n % 10, wallMs: 20, outcome: 'ok' })),
    })),
    syntheticRun: { source: 'fixture', proofSha256: proof, planned: 245, completed: 245, failed: 0, unknown: 0,
      duplicateAttempts: 0, externalProviderCalls: 0, quotaLimitFailures: 0, maxDispatchBatch: 25, maxQueueBatch: 1, maxQueueConcurrency: 2 },
    checks: CHECKS.map(id => ({ id, result: 'passed', observedAt: NOW, proofSha256: proof })),
    quotas: Object.entries(QUOTAS).map(([id, quota]) => ({ id, scope: quota.scope, source: quota.daily ? 'native_metered_utc' : id === 'account_access_seats' ? 'zero_trust_overview_aggregate' : 'native_d1_inventory',
      quality: 'measured', coverage: 'complete', reason: null, observedAt: NOW,
      windowStart: quota.daily ? Math.floor(NOW / 86400000) * 86400000 : NOW, windowEnd: NOW,
      used: 0, plannedAdditional: id.endsWith('queue_operations') ? 7350 : 1, proofSha256: proof })),
    forecast: { queueRetryRepairMultiplier: 10, plannedJobs: 245, proofSha256: proof },
    proofs: [{ sha256: proof, file: `proofs/${proof}.json` }],
  };
  return { release, evidence, options: { now: NOW, verifiedProofs: new Set([proof]), verifiedTelemetry: new Set([proof]),
    verifiedWorkloads: new Set([proof]), verifiedQueueWorkloads: new Map([[proof, proof]]) } };
}
