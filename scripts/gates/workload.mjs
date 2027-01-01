import { isDeepStrictEqual } from 'node:util';
import { capturedEvents, handlerMatches, normalizeInvocations, verifyCapturedScenario } from './collect.mjs';
import { sha256 } from './evaluate.mjs';
import { gateError } from './private-files.mjs';
import { mentionsLogMarker } from './log-marker-text.mjs';

const EVENT = 'tallyman_scheduled_workload';
const SCHEDULED = new Set(['scheduled_dispatch_25', 'scheduled_repair_25', 'scheduled_operations']);
const LIMITS = Object.freeze({ unpaidClaimsRecovered: 25, paidClaimsUnknown: 25, deadlineJobsCancelled: 245,
  deadlinePaidUnknown: 245, publishedJobs: 25, deletedJobs: 25, deletedSummaries: 25, deletedAuditEvents: 100 });
const COLLECTOR = ['unpaidClaimsRecovered', 'paidClaimsUnknown', 'deadlineJobsCancelled', 'deadlinePaidUnknown', 'publishedJobs'];
const OPERATIONS = ['deletedJobs', 'deletedSummaries', 'deletedAuditEvents'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const identity = value => typeof value === 'string' && value.length > 0 && value.trim() === value;

function validateEvent(event, scenario) {
  const metadata = event?.$metadata, worker = event?.$workers;
  if (!object(metadata) || !['cf-worker-event', 'cf-worker-log'].includes(metadata.type) || !identity(metadata.id) ||
    !identity(metadata.requestId) || worker?.scriptName !== scenario.workerName || worker?.scriptVersion?.id !== scenario.versionId ||
    !handlerMatches(worker?.eventType, scenario.id) || !Number.isSafeInteger(event.timestamp) ||
    event.timestamp < scenario.from || event.timestamp > scenario.to ||
    (Object.hasOwn(worker, 'requestId') && worker.requestId !== metadata.requestId)) gateError('workload_event_identity_mismatch');
  // REST query events expose these directly. Do not infer UI $cloudflare wrappers,
  // Tail logs[].message arrays, trace IDs, or event IDs as invocation identities.
  if ((Object.hasOwn(worker, 'truncated') && worker.truncated !== false) || Object.hasOwn(metadata, 'error') ||
    metadata.level === 'error' || (Object.hasOwn(worker, 'outcome') && worker.outcome !== 'ok')) gateError('workload_capture_error');
}

function parseWorkload(source) {
  // Official API: source is the raw payload, either a structured object or text.
  // JSON.parse is deliberately applied at most once. No metadata.message fallback.
  let value = source;
  if (typeof source === 'string') {
    try { value = JSON.parse(source); }
    catch { if (mentionsLogMarker(source, EVENT)) gateError('invalid_scheduled_workload'); return null; }
  } else if (!object(source)) gateError('invalid_workload_log_source');
  if (!object(value) || value.event !== EVENT) {
    // A wrapper or double-encoded candidate cannot be ignored beside a valid log.
    if (mentionsLogMarker(source, EVENT) || JSON.stringify(value)?.includes(EVENT)) gateError('unsupported_workload_log_shape');
    return null;
  }
  if (typeof source === 'string' && JSON.stringify(value) !== source) gateError('invalid_scheduled_workload');
  if (!exactKeys(value, ['event', 'schemaVersion', 'branch', 'status', 'completed', 'counts']) || value.schemaVersion !== 1 ||
    !['collector', 'operations'].includes(value.branch) || value.completed !== true || !['worked', 'idle'].includes(value.status) ||
    !exactKeys(value.counts, Object.keys(LIMITS))) gateError('invalid_scheduled_workload');
  for (const [key, limit] of Object.entries(LIMITS)) {
    if (!Number.isSafeInteger(value.counts[key]) || value.counts[key] < 0 || value.counts[key] > limit) gateError('invalid_scheduled_workload_counts');
  }
  if (value.counts.deadlineJobsCancelled + value.counts.deadlinePaidUnknown > 245 ||
    (value.branch === 'collector' ? OPERATIONS : COLLECTOR).some(key => value.counts[key] !== 0)) gateError('invalid_scheduled_workload_counts');
  const worked = Object.values(value.counts).some(count => count > 0);
  if (value.status !== (worked ? 'worked' : 'idle')) gateError('inconsistent_scheduled_workload_status');
  return value;
}

function classification(scenarioId, counts) {
  const maximum = scenarioId === 'scheduled_dispatch_25' ? counts.publishedJobs === 25 :
    scenarioId === 'scheduled_repair_25' ? counts.unpaidClaimsRecovered === 25 : counts.deletedJobs === 25 && counts.deletedSummaries === 25;
  return maximum ? 'maximum' : Object.values(counts).some(count => count > 0) ? 'partial' : 'idle';
}

/** Re-derive covered batch work only from a complete private REST telemetry capture.
 * The caller must separately verify rawProofSha256 against the exact saved raw bytes.
 * These eight completed-operation counters are not exhaustive D1/Queue accounting.
 * An idle counter state can still include admissions, finalization, heartbeat and alert
 * writes; maximum describes only the scenario's named batch, not the whole invocation.
 * This receipt alone does not establish deployed provenance or a passing CPU gate.
 */
export function deriveScheduledWorkload(raw, { rawProofSha256, now = Date.now() } = {}) {
  if (!/^[a-f0-9]{64}$/.test(rawProofSha256 ?? '')) gateError('invalid_workload_raw_hash');
  const events = capturedEvents(raw, now), scenario = raw.scenario;
  if (!SCHEDULED.has(scenario.id)) gateError('scheduled_workload_scenario_required');
  // Preserve the complete invocation population and the existing metric validation.
  // No success-only filter can discard exceptions or slow/failed invocations.
  normalizeInvocations(events, scenario);
  const invocations = new Map(), logs = new Map();
  for (const event of events) {
    validateEvent(event, scenario);
    if (event.$metadata.type === 'cf-worker-event') {
      const requestId = event.$metadata.requestId;
      if (invocations.has(requestId)) gateError('ambiguous_workload_invocation');
      invocations.set(requestId, event);
    }
  }
  for (const event of events) {
    if (event.$metadata.type !== 'cf-worker-log') continue;
    const requestId = event.$metadata.requestId;
    if (!invocations.has(requestId)) gateError('unmatched_workload_log');
    const value = parseWorkload(event.source);
    if (!value) continue;
    if (logs.has(requestId)) gateError('ambiguous_scheduled_workload');
    if (value.branch !== (scenario.id === 'scheduled_operations' ? 'operations' : 'collector')) gateError('workload_branch_mismatch');
    logs.set(requestId, { event, value });
  }
  const rows = [];
  for (const [requestId, invocation] of invocations) {
    const log = logs.get(requestId);
    if (!log) gateError('missing_scheduled_workload');
    const counts = Object.fromEntries(Object.keys(LIMITS).map(key => [key, log.value.counts[key]]));
    rows.push({ id: sha256(requestId), invocationEventSha256: sha256(invocation.$metadata.id),
      workloadEventSha256: sha256(log.event.$metadata.id), at: invocation.timestamp, workloadAt: log.event.timestamp,
      branch: log.value.branch, status: log.value.status, counts, classification: classification(scenario.id, counts) });
  }
  rows.sort((a, b) => a.id.localeCompare(b.id));
  const workload = { maximumInvocations: 0, partialInvocations: 0, idleInvocations: 0 };
  for (const row of rows) workload[`${row.classification}Invocations`]++;
  return { schemaVersion: 1, operation: 'verify_scheduled_workload', source: 'cloudflare_workers_logs', scope: 'tracked_batch_work_only',
    rawProofSha256, scenarioId: scenario.id, workerName: scenario.workerName, versionId: scenario.versionId,
    from: scenario.from, to: scenario.to, expectedInvocations: scenario.expectedInvocations, workload, invocations: rows };
}

/** Exact re-derivation prevents a receipt or aggregate count edit from supplying proof. */
export function verifyScheduledWorkload(raw, receipt, scenario, { rawProofSha256, now = Date.now() } = {}) {
  const derived = deriveScheduledWorkload(raw, { rawProofSha256, now });
  if (!isDeepStrictEqual(receipt, derived)) gateError('scheduled_workload_receipt_mismatch');
  if (scenario?.handler !== 'scheduled' || scenario.rawProofSha256 !== rawProofSha256 ||
    !isDeepStrictEqual(scenario.workload, derived.workload)) gateError('scheduled_workload_scenario_mismatch');
  verifyCapturedScenario(raw, scenario, now);
  return true;
}
