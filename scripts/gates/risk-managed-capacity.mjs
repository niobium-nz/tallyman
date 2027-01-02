// Pure owner-reviewed risk-managed Free capacity shape/forecast validation.
// An accepted review is not authenticated usage, complete account headroom,
// a Free-plan readback, admission, proof of entitlement or effect authority.
import { CAPACITY_POLICY, CAPACITY_UNKNOWN_REASONS, QUOTAS, capacitySourceMatches } from './contract.mjs';
import { gateError } from './private-files.mjs';
const hour = 3600000, day = 24 * hour;
const positive = value => Number.isSafeInteger(value) && value > 0;
const nonnegative = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER && !Object.is(value, -0);
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$(?![\s\S])/.test(value);
const check = (value, code = 'risk_managed_capacity_invalid') => { if (!value) gateError(code); };
const rowKeys = ['id', 'scope', 'source', 'quality', 'coverage', 'reason', 'observedAt', 'windowStart', 'windowEnd', 'used', 'plannedAdditional'];

export function validateRiskManagedCapacity(value, { now, environment = 'staging', jobs, queueMultiplier = 10, requireProof = false } = {}) {
  // This approved criterion is staging-only. Paid production calibration's
  // separate strict v1 capacity contract is deliberately not an adapter here.
  check(environment === 'staging' && positive(now) && Number.isSafeInteger(jobs) && jobs >= 0 && !Object.is(jobs, -0) &&
    Number.isSafeInteger(queueMultiplier) && queueMultiplier >= 10 && typeof requireProof === 'boolean');
  const minimumQueue = jobs * 3 * queueMultiplier;
  check(Number.isSafeInteger(minimumQueue));
  check(exact(value, ['schemaVersion', 'environment', 'capacityPolicy', 'capturedAt', 'quotas']) && value.schemaVersion === 2 &&
    value.capacityPolicy === CAPACITY_POLICY && value.environment === environment && positive(value.capturedAt) &&
    value.capturedAt <= now && now - value.capturedAt <= hour && Array.isArray(value.quotas) && value.quotas.length === Object.keys(QUOTAS).length);
  const seen = new Set(), midnight = Math.floor(now / day) * day;
  const counts = { knownComplete: 0, partialOrEstimated: 0, unknown: 0, stale: 0, knownPressureChecks: 0 };
  const keys = requireProof ? [...rowKeys, 'proofSha256'] : rowKeys;
  for (const quota of value.quotas) {
    check(exact(quota, keys) && typeof quota.id === 'string' && Object.hasOwn(QUOTAS, quota.id) && !seen.has(quota.id));
    seen.add(quota.id);
    const policy = QUOTAS[quota.id];
    check(quota.scope === policy.scope && capacitySourceMatches(quota.id, quota.source, quota.quality, quota.coverage));
    check(positive(quota.plannedAdditional) && quota.plannedAdditional < policy.limit &&
      (!quota.id.endsWith('queue_operations') || quota.plannedAdditional >= minimumQueue), 'risk_managed_capacity_forecast_invalid');
    if (quota.quality === 'unknown') {
      check(quota.used === null && quota.observedAt === null && quota.windowStart === null && quota.windowEnd === null &&
        CAPACITY_UNKNOWN_REASONS.includes(quota.reason) && (!requireProof || quota.proofSha256 === null));
      counts.unknown++;
      if (quota.reason === 'stale') counts.stale++;
      continue;
    }
    check(quota.reason === null && nonnegative(quota.used) && (quota.quality !== 'measured' || Number.isSafeInteger(quota.used)) &&
      (!requireProof || digest(quota.proofSha256)) && [quota.observedAt, quota.windowStart, quota.windowEnd].every(positive) &&
      quota.windowStart <= quota.windowEnd && quota.windowEnd <= quota.observedAt && quota.observedAt <= value.capturedAt &&
      (policy.daily ? quota.windowStart === midnight : quota.windowStart === quota.windowEnd && quota.windowEnd === quota.observedAt));
    const projected = Math.ceil(quota.used) + quota.plannedAdditional;
    // Compare every known value, even stale or partial. Unknown has no
    // numerical remaining amount; the forecast alone is checked above.
    check(Number.isSafeInteger(projected) && projected < policy.limit, 'risk_managed_capacity_known_pressure');
    counts.knownPressureChecks++;
    if (quota.quality === 'measured' && quota.coverage === 'complete') counts.knownComplete++;
    else counts.partialOrEstimated++;
    if (now - quota.observedAt > hour || now - quota.windowEnd > hour) counts.stale++;
  }
  return { review: value, counts };
}
