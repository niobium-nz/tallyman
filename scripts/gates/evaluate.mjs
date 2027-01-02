import { createHash } from 'node:crypto';
import { SCENARIOS, CHECKS, matchesSchema } from './contract.mjs';
import { validateRiskManagedCapacity } from './risk-managed-capacity.mjs';
export const sha256 = value => createHash('sha256').update(value).digest('hex');
const hour = 3600000, day = 24 * hour;
const recent = (at, now, age = 7 * day) => at <= now && at >= now - age;
const sameSet = (items, expected) => items.length === expected.length && new Set(items).size === expected.length && expected.every(id => items.includes(id));
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * p) - 1)];
const statuses = () => Object.fromEntries(['schema', 'provenance', 'artifact', 'telemetry', 'cpu', 'completion', 'controls', 'capacity_review', 'proofs'].map(key => [key, 'failed']));

export function assessScenario(scenario, deploymentIds, now, verifiedQueueLoss = false) {
  const samples = scenario.samples;
  const complete = scenario.handler === SCENARIOS[scenario.id] && scenario.complete === true &&
    scenario.expectedInvocations >= 100 && scenario.expectedInvocations === samples.length &&
    scenario.to > scenario.from && scenario.to - scenario.from <= 7 * day && recent(scenario.from, now) && scenario.to <= now &&
    samples.every(sample => deploymentIds.has(sample.versionId) && sample.at >= scenario.from && sample.at <= scenario.to);
  const cold = scenario.cold.observedInvocations <= samples.length &&
    (!scenario.cold.reproducible || scenario.cold.observedInvocations > 0) &&
    (scenario.id !== 'fetch_cold_auth' || scenario.cold.observedInvocations > 0);
  const load = scenario.workload;
  const mixture = scenario.id === 'queue_over_limit'
    ? verifiedQueueLoss && load.maximumInvocations === 100 && load.partialInvocations >= 1 && load.idleInvocations === 0
    : scenario.handler === 'scheduled' || load.maximumInvocations === samples.length;
  const workload = load.maximumInvocations + load.partialInvocations + load.idleInvocations === samples.length &&
    load.maximumInvocations > 0 && mixture;
  // Logs floor CPU to whole ms: 9 proves <10; 10 does not prove <=10.
  // This is precision handling, not a voluntary p95/p99 CPU budget.
  const cpu = samples.every(sample => Number.isInteger(sample.cpuMs) && sample.cpuMs < 10 && sample.outcome === 'ok');
  return { complete: complete && cold && workload, cpu, invocationCount: samples.length, workload: load,
    cpuMaxReportedMs: Math.max(...samples.map(sample => sample.cpuMs)),
    cpuP95ReportedMs: percentile(samples.map(sample => sample.cpuMs), .95),
    wallP95ReportedMs: percentile(samples.map(sample => sample.wallMs), .95),
    cpuLimitFailures: samples.filter(sample => sample.outcome === 'exceededCpu').length,
    operations: scenario.operations };
}

export function evaluate(evidence, release, { now = Date.now(), verifiedProofs = new Set(), verifiedTelemetry = new Set(),
  verifiedWorkloads = new Set(), verifiedQueueWorkloads = new Map() } = {}) {
  const checks = statuses(), advisories = [], detail = { scenarios: {}, failures: [] };
  const finish = () => ({ public: { gate: 'deployed_cloudflare_free', status: Object.values(checks).every(status => status === 'passed') ? 'passed' : 'failed', checks, advisories }, private: detail });
  if (!matchesSchema(evidence)) { detail.failures.push('invalid_evidence_schema'); return finish(); }
  checks.schema = 'passed';
  checks.provenance = evidence.origin === 'deployed_cloudflare' && evidence.freePlanConfirmed && recent(evidence.capturedAt, now) ? 'passed' : 'failed';
  const { artifactDigest, ...unsigned } = release ?? {};
  checks.artifact = release?.schemaVersion === 1 && artifactDigest === sha256(JSON.stringify(unsigned)) &&
    ['commit', 'artifactDigest', 'bytesDigest'].every(key => release[key] === evidence.artifact[key]) &&
    evidence.deployments.every(deployment => deployment.artifactDigest === artifactDigest && deployment.bytesDigest === release.bytesDigest) &&
    new Set(evidence.deployments.map(deployment => deployment.versionId)).size === evidence.deployments.length ? 'passed' : 'failed';
  const ids = new Set(evidence.deployments.map(deployment => deployment.versionId));
  const samples = evidence.scenarios.flatMap(scenario => scenario.samples);
  for (const scenario of evidence.scenarios) {
    const result = assessScenario(scenario, ids, now, verifiedQueueWorkloads.has(scenario.workloadProofSha256)); detail.scenarios[scenario.id] = result;
    if (scenario.id === 'fetch_max_grid' && result.wallP95ReportedMs > 5000) advisories.push('http_api_p95_over_5_seconds');
  }
  checks.telemetry = evidence.telemetry.invocationLogs && evidence.telemetry.samplingRate === 1 &&
    sameSet(evidence.scenarios.map(s => s.id), Object.keys(SCENARIOS)) &&
    evidence.scenarios.every(scenario => verifiedTelemetry.has(scenario.rawProofSha256)) &&
    evidence.scenarios.every(scenario => scenario.handler !== 'scheduled' || verifiedWorkloads.has(scenario.workloadProofSha256)) &&
    new Set(samples.map(sample => sample.id)).size === samples.length &&
    Object.values(detail.scenarios).every(result => result.complete) ? 'passed' : 'failed';
  checks.cpu = Object.values(detail.scenarios).every(result => result.cpu) ? 'passed' : 'failed';
  const run = evidence.syntheticRun;
  checks.completion = run.planned === 245 && run.completed === 245 && run.failed === 0 && run.unknown === 0 &&
    run.duplicateAttempts === 0 && run.externalProviderCalls === 0 && run.quotaLimitFailures === 0 && run.maxDispatchBatch === 25 &&
    run.maxQueueBatch === 1 && run.maxQueueConcurrency >= 1 && run.maxQueueConcurrency <= 2 ? 'passed' : 'failed';
  checks.controls = sameSet(evidence.checks.map(check => check.id), CHECKS) && evidence.checks.every(check => check.result === 'passed' && recent(check.observedAt, now)) ? 'passed' : 'failed';
  try {
    const { counts } = validateRiskManagedCapacity({ schemaVersion: evidence.schemaVersion, environment: evidence.environment,
      capacityPolicy: evidence.capacityPolicy, capturedAt: evidence.capturedAt, quotas: evidence.quotas },
      { now, jobs: 245, queueMultiplier: evidence.forecast.queueRetryRepairMultiplier, requireProof: true });
    if (evidence.forecast.plannedJobs === 245) checks.capacity_review = 'passed';
    detail.capacityReview = counts;
    if (counts.partialOrEstimated) advisories.push('capacity_partial_or_estimated');
    if (counts.unknown) advisories.push('capacity_unknown');
    if (counts.stale) advisories.push('capacity_stale');
  } catch (error) {
    if (!['risk_managed_capacity_invalid', 'risk_managed_capacity_forecast_invalid', 'risk_managed_capacity_known_pressure'].includes(error.code)) throw error;
    detail.failures.push(error.code);
  }
  // Schema-validated unknown quota rows have explicit null proof; never
  // skip a missing hash for any known quota or other mandatory proof role.
  const references = evidence.quotas.filter(quota => quota.quality !== 'unknown').map(quota => quota.proofSha256);
  function refs(value) { if (!value || typeof value !== 'object') return; for (const [key, item] of Object.entries(value)) { if (key.endsWith('ProofSha256') || key === 'proofSha256') references.push(item); else if (key !== 'proofs') refs(item); } }
  const { quotas, ...nonQuotaEvidence } = evidence;
  refs(nonQuotaEvidence);
  for (const scenario of evidence.scenarios) if (scenario.id === 'queue_over_limit' && verifiedQueueWorkloads.has(scenario.workloadProofSha256)) {
    references.push(verifiedQueueWorkloads.get(scenario.workloadProofSha256));
  }
  checks.proofs = sameSet(evidence.proofs.map(proof => proof.sha256), [...new Set(references)]) &&
    evidence.proofs.every(proof => proof.file === `proofs/${proof.sha256}.json` && verifiedProofs.has(proof.sha256)) ? 'passed' : 'failed';
  for (const [key, status] of Object.entries(checks)) if (status !== 'passed') detail.failures.push(`${key}_not_established`);
  return finish();
}
