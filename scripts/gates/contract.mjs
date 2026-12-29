// Private evidence contract. Never serialize evidence or validation paths to public logs.
export const SCENARIOS = Object.freeze({
  fetch_cold_auth: 'fetch', fetch_protected_assets: 'fetch', fetch_max_grid: 'fetch',
  scheduled_dispatch_25: 'scheduled', scheduled_repair_25: 'scheduled', scheduled_operations: 'scheduled',
  queue_results_100: 'queue', queue_near_limit: 'queue', queue_over_limit: 'queue',
});
export const CHECKS = Object.freeze([
  'owner_frontend_api', 'machine_read_only', 'anonymous_denied', 'expired_wrong_issuer_audience_denied',
  'header_only_identity_denied', 'jwks_failure_denied', 'static_assets_protected',
  'workers_dev_and_previews_denied', 'exact_access_policies', 'environment_isolation',
  'hard_switch_and_d1_pause', 'recovery_lock_survives_restore', 'restored_jobs_no_paid_replay',
  'restored_daily_and_budget_caps', 'rollback_preserves_recovery_lock',
]);
// Account storage uses binary units; the application's approved 350 MB stop is decimal.
// Daily totals share the whole account.
export const QUOTAS = Object.freeze({
  account_requests: { limit: 100000, scope: 'account', daily: true },
  account_queue_operations: { limit: 10000, scope: 'account', daily: true },
  account_d1_rows_read: { limit: 5000000, scope: 'account', daily: true },
  account_d1_rows_written: { limit: 100000, scope: 'account', daily: true },
  account_log_bytes: { limit: 500000000, scope: 'account', daily: true },
  account_d1_bytes: { limit: 5 * 1024 ** 3, scope: 'account', daily: false },
  account_d1_databases: { limit: 10, scope: 'account', daily: false },
  account_access_seats: { limit: 50, scope: 'account', daily: false },
  application_queue_operations: { limit: 7500, scope: 'application', daily: true },
  application_d1_rows_read: { limit: 2500000, scope: 'application', daily: true },
  application_d1_rows_written: { limit: 50000, scope: 'application', daily: true },
  database_bytes: { limit: 350_000_000, scope: 'database', daily: false },
});
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const text = { type: 'string', minLength: 1, maxLength: 128 };
const hash = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const integer = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const number = { type: 'number', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const bool = { type: 'boolean' };
const enumeration = values => ({ type: 'string', enum: values });
const array = (items, maxItems = 1000) => ({ type: 'array', items, minItems: 1, maxItems });
export const evidenceSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'Private deployed Cloudflare Free validation evidence',
  ...object({
    schemaVersion: { const: 1 }, origin: enumeration(['deployed_cloudflare', 'synthetic_test']), capturedAt: integer,
    environment: enumeration(['staging']), freePlanConfirmed: bool,
    artifact: object({ commit: { type: 'string', pattern: '^[a-f0-9]{40}$' }, artifactDigest: hash, bytesDigest: hash }),
    deployments: array(object({ versionId: text, artifactDigest: hash, bytesDigest: hash, readbackProofSha256: hash }), 20),
    telemetry: object({ source: enumeration(['cloudflare_workers_logs']), samplingRate: number, invocationLogs: bool }),
    scenarios: array(object({
      id: enumeration(Object.keys(SCENARIOS)), handler: enumeration(['fetch', 'scheduled', 'queue']),
      from: integer, to: integer, expectedInvocations: integer, complete: bool, rawProofSha256: hash,
      workloadProofSha256: hash, cpuPrecision: enumeration(['floor-ms']),
      workload: object({ maximumInvocations: integer, partialInvocations: integer, idleInvocations: integer }),
      cold: object({ reproducible: bool, observedInvocations: integer, proofSha256: hash }),
      operations: object({ source: enumeration(['cloudflare_d1_meta_and_queue_usage']), d1RowsRead: integer, d1RowsWritten: integer, queueOperations: integer, proofSha256: hash }),
      samples: array(object({ id: hash, versionId: text, at: integer, cpuMs: number, wallMs: number, outcome: text }), 2000),
    }), Object.keys(SCENARIOS).length),
    syntheticRun: object({ source: enumeration(['fixture']), proofSha256: hash, planned: integer, completed: integer,
      failed: integer, unknown: integer, duplicateAttempts: integer, externalProviderCalls: integer,
      maxDispatchBatch: integer, maxQueueBatch: integer, maxQueueConcurrency: integer }),
    checks: array(object({ id: enumeration(CHECKS), result: enumeration(['passed', 'failed', 'unknown']), observedAt: integer, proofSha256: hash }), CHECKS.length),
    quotas: array(object({ id: enumeration(Object.keys(QUOTAS)), scope: enumeration(['account', 'application', 'database']),
      source: enumeration(['cloudflare']), observedAt: integer, windowStart: integer, windowEnd: integer,
      used: integer, plannedAdditional: integer, proofSha256: hash }), Object.keys(QUOTAS).length),
    forecast: object({ queueRetryRepairMultiplier: integer, plannedJobs: integer, proofSha256: hash }),
    proofs: array(object({ sha256: hash, file: { type: 'string', pattern: '^proofs/[a-f0-9]{64}\\.json$' } }), 100),
  }),
};

// This deliberately small validator implements exactly the vocabulary above.
// Unknown properties and non-finite metrics fail rather than being ignored.
export function matchesSchema(value, schema = evidenceSchema) {
  if (Object.hasOwn(schema, 'const') && value !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    if (schema.required.some(key => !Object.hasOwn(value, key))) return false;
    if (Object.keys(value).some(key => !Object.hasOwn(schema.properties, key))) return false;
    return Object.entries(schema.properties).every(([key, child]) => matchesSchema(value[key], child));
  }
  if (schema.type === 'array') return Array.isArray(value) && value.length >= schema.minItems && value.length <= schema.maxItems && value.every(item => matchesSchema(item, schema.items));
  if (schema.type === 'string') return typeof value === 'string' && (!schema.pattern || new RegExp(schema.pattern).test(value)) &&
    (schema.minLength === undefined || value.length >= schema.minLength) && (schema.maxLength === undefined || value.length <= schema.maxLength);
  if (schema.type === 'boolean') return typeof value === 'boolean';
  if (schema.type === 'number' || schema.type === 'integer') return typeof value === 'number' && Number.isFinite(value) &&
    (schema.type !== 'integer' || Number.isSafeInteger(value)) && value >= schema.minimum && value <= schema.maximum;
  return Object.hasOwn(schema, 'const');
}
