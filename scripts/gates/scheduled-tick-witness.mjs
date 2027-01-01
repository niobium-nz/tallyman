// Candidate intended quarter-hour tick association from supplied raw bytes.
// Does not authorize capture, derive an actual observed window, or qualify CPU.
import { capturedEvents } from './collect.mjs';
import { deriveScheduledWorkload } from './workload.mjs';
import { sha256 } from './evaluate.mjs';
import { gateError } from './private-files.mjs';

const EVENT = 'tallyman_scheduled_tick', INTERVAL = 900_000, COUNT = 100;
const fail = value => { if (!value) gateError('scheduled_tick_witness_unverified'); };
const tick = value => Number.isSafeInteger(value) && value > 0 && value % INTERVAL === 0;
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));

// Inspect marker-like string tokens even if the surrounding JSON is
// malformed or another property shadows a decoded event identity.
function mentionsMarker(source) {
  // Also recognize a full escaped identity in an unterminated token.
  // ASCII marker characters encoded as JSON unicode escapes suffice;
  // this conservative scan never establishes a valid marker.
  return source.includes(EVENT)
    || source.replace(/\\u([0-9a-fA-F]{4})/gu, (_, digits) => String.fromCharCode(Number.parseInt(digits, 16))).includes(EVENT)
    || (source.match(/"(?:[^"\\]|\\.)*"/gu) ?? []).some(text => {
    try { return JSON.parse(text).includes(EVENT); } catch { return false; }
  });
}

function readMarker(source) {
  let value = source;
  if (typeof source === 'string') {
    try { value = JSON.parse(source); }
    catch { fail(!mentionsMarker(source)); return null; }
  }
  if (value?.event !== EVENT) {
    // A marker member can be shadowed by another member before JSON.parse.
    // Check both the parsed representation and the original JSON strings,
    // including escaped spellings, instead of ignoring a disguised marker.
    fail(!(typeof source === 'string' && mentionsMarker(source)) && !JSON.stringify(value)?.includes(EVENT));
    return null;
  }
  fail(exact(value, ['event', 'schemaVersion', 'cron', 'scheduledTimeMs'])
    && value.schemaVersion === 1 && value.cron === 'quarter_hour' && tick(value.scheduledTimeMs));
  // The string is the exact compact emitter representation. Comparing the
  // original text before accepting the parsed object rejects duplicate
  // members, alternate encodings, and other ambiguous marker strings.
  if (typeof source === 'string') fail(source === JSON.stringify({
    event: EVENT, schemaVersion: 1, cron: 'quarter_hour', scheduledTimeMs: value.scheduledTimeMs,
  }));
  return value;
}

/** Reconcile the exact 100 intended ticks in an already supplied candidate
 * capture with an independent caller-declared first intended tick. Native
 * request correlation and all old workload validation are retained. This
 * proves only matching candidate marker data, never provenance of the first
 * tick, actual invocation start/closure, or a gate pass. */
export function deriveScheduledTickWitness({ rawBytes, rawProofSha256, firstScheduledTimeMs, now = Date.now() } = {}) {
  fail(Buffer.isBuffer(rawBytes) && rawBytes.length > 0 && rawBytes.length <= 32 * 1024 ** 2
    && typeof rawProofSha256 === 'string' && sha256(rawBytes) === rawProofSha256
    && tick(firstScheduledTimeMs) && Number.isSafeInteger(firstScheduledTimeMs + (COUNT - 1) * INTERVAL));
  let raw;
  try { raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBytes)); }
  catch { gateError('scheduled_tick_witness_unverified'); }
  fail(Buffer.from(JSON.stringify(raw, null, 2) + '\n').equals(rawBytes)
    && ['scheduled_dispatch_25', 'scheduled_repair_25'].includes(raw?.scenario?.id)
    && raw.scenario.expectedInvocations === COUNT);
  const workload = deriveScheduledWorkload(raw, { rawProofSha256, now });
  const invocations = new Set(workload.invocations.map(row => row.id));
  fail(invocations.size === COUNT);
  const matched = new Map(), ticks = new Set();
  for (const event of capturedEvents(raw, now)) {
    if (event.$metadata.type !== 'cf-worker-log') continue;
    const marker = readMarker(event.source);
    if (!marker) continue;
    const id = sha256(event.$metadata.requestId), scheduledTimeMs = marker.scheduledTimeMs;
    fail(invocations.has(id) && !matched.has(id) && !ticks.has(scheduledTimeMs));
    matched.set(id, { id, scheduledTimeMs, markerEventSha256: sha256(event.$metadata.id) });
    ticks.add(scheduledTimeMs);
  }
  const observations = [...matched.values()].sort((a, b) => a.scheduledTimeMs - b.scheduledTimeMs);
  fail(observations.length === COUNT && observations.every((r, i) => r.scheduledTimeMs === firstScheduledTimeMs + i * INTERVAL));
  return {
    schemaVersion: 1, operation: 'candidate_scheduled_tick_association', rawProofSha256, scenarioId: raw.scenario.id,
    firstScheduledTimeMs, lastScheduledTimeMs: firstScheduledTimeMs + (COUNT - 1) * INTERVAL, observations,
    provenance: 'not_evaluated', actualWindow: 'not_evaluated', gateAcceptance: 'not_evaluated', effectAuthority: false,
  };
}
