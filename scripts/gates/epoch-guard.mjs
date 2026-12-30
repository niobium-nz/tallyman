// Pure read-only ordinary staging mutation admission contract. No gate epoch
// is created here. Admission does not imply live authorization or acceptance.
import { createHash } from 'node:crypto';
import { gateError } from './private-files.mjs';

export const EPOCH_CLAIM_ID = 'staging-gate-epoch-v1-claim';
export const EPOCH_CLOSED_ID = 'staging-gate-epoch-v1-closed';
export const EPOCH_CLAIM_TYPE = 'staging_gate_epoch_claim';
export const EPOCH_CLOSED_TYPE = 'staging_gate_epoch_closed';
export const EPOCH_SUBJECT = 'staging-gate-epoch-v1';
export const EPOCH_ROWS_SQL = `SELECT id,event_type,subject_id,created_at,details_json FROM audit_events
 WHERE id IN (?,?) OR event_type IN (?,?) OR subject_id=? ORDER BY id LIMIT 3`;
export const EPOCH_ROWS_PARAMS = Object.freeze([EPOCH_CLAIM_ID, EPOCH_CLOSED_ID, EPOCH_CLAIM_TYPE,
  EPOCH_CLOSED_TYPE, EPOCH_SUBJECT]);

const holdStates = new Set(['unclaimed-v1', 'held-v1', 'closed-v1']);
const hex32 = /^[a-f0-9]{32}$(?![\s\S])/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$(?![\s\S])/;
const tag = /^[A-Za-z0-9_-]{8,128}$(?![\s\S])/;
const commit = /^[a-f0-9]{40}$(?![\s\S])/;
const digest = /^[a-f0-9]{64}$(?![\s\S])/;
const natural = /^[1-9][0-9]{0,29}$(?![\s\S])/;
const targetKeys = ['environment','accountId','workerName','workerTag','ownershipMarker','databaseId','queueId'];
const rowKeys = ['id','event_type','subject_id','created_at','details_json'];
const claimKeys = ['schemaVersion','state','targetDigest','sourceCommit','releaseRunId','releaseRunAttempt',
  'artifactDigest','bytesDigest','privateIntentDigest','createdAt'];
const closedKeys = ['schemaVersion','state','targetDigest','sourceCommit','releaseRunId','releaseRunAttempt',
  'artifactDigest','bytesDigest','claimDigest','privateClosureIntentDigest','restorationReceiptDigest',
  'quiescenceReceiptDigest','ledgerReceiptDigest','createdAt'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = (condition, code) => { if (!condition) gateError(code); };

/** Derive identity from independently verified owned resources only.
 * No source revision, run, clock, caller-supplied epoch or configuration hash.
 * The caller must actually prove service tag and manifest/peer isolation.
 */
export function deriveEpochTargetDigest(target) {
  fail(exact(target, targetKeys) && target.environment === 'staging' &&
    target.workerName === 'tallyman-staging' && target.ownershipMarker === 'tallyman:v1:staging' &&
    matches(target.accountId, hex32) && matches(target.workerTag, tag) &&
    matches(target.databaseId, uuid) && matches(target.queueId, hex32), 'epoch_target_invalid');
  return hash(JSON.stringify(['tallyman-staging-gate-target-v1', target.environment, target.accountId,
    target.workerName, target.workerTag, target.ownershipMarker, target.databaseId, target.queueId]));
}
export function requireOrdinaryEpochHold(hold) {
  fail(typeof hold === 'string' && holdStates.has(hold), 'epoch_hold_unverified');
  // Independently authoritative even if Time Travel removed all D1 rows.
  fail(hold !== 'held-v1', 'epoch_held');
}
function parseRow(row, id, eventType, keys, state, targetDigest) {
  fail(exact(row, rowKeys) && row.id === id && row.event_type === eventType &&
    row.subject_id === EPOCH_SUBJECT && positive(row.created_at) &&
    typeof row.details_json === 'string' && Buffer.byteLength(row.details_json) <= 8192, 'epoch_record_invalid');
  let value;
  try { value = JSON.parse(row.details_json); } catch { gateError('epoch_record_invalid'); }
  // Compact exact JSON bytes only: duplicate keys, aliases or whitespace
  // cannot be hidden by a permissive parser. The private closure binds hash
  // of these original bytes, not a normalized rewrite.
  fail(exact(value, keys) && JSON.stringify(value) === row.details_json &&
    value.schemaVersion === 1 && value.state === state && value.targetDigest === targetDigest &&
    matches(value.sourceCommit, commit) && matches(value.releaseRunId, natural) &&
    matches(value.releaseRunAttempt, natural) && value.createdAt === row.created_at &&
    matches(value.artifactDigest, digest) && matches(value.bytesDigest, digest), 'epoch_record_invalid');
  return value;
}

/** Pure predicate, for fixtures and future trusted adapters. External hold
 * is always checked first. The supplied rows must be exactly the complete
 * bounded result of EPOCH_ROWS_SQL; missing data is never an empty set.
 */
export function evaluateOrdinaryEpochGuard({ hold, target, rows }) {
  requireOrdinaryEpochHold(hold);
  const targetDigest = deriveEpochTargetDigest(target);
  fail(Array.isArray(rows) && rows.length <= 2, 'epoch_rows_invalid');
  if (hold === 'unclaimed-v1') {
    fail(rows.length === 0, 'epoch_unclaimed_conflict');
    return Object.freeze({ state: 'unclaimed', ordinaryAdmission: true });
  }
  // Closed external state is not sufficient if D1 was rewound. Require both
  // exact immutable rows, including all matching original artifact fields.
  fail(rows.length === 2, 'epoch_closed_pair_missing');
  const claims = rows.filter(row => row?.id === EPOCH_CLAIM_ID);
  const closures = rows.filter(row => row?.id === EPOCH_CLOSED_ID);
  fail(claims.length === 1 && closures.length === 1, 'epoch_closed_pair_invalid');
  const claim = parseRow(claims[0], EPOCH_CLAIM_ID, EPOCH_CLAIM_TYPE, claimKeys, 'claimed', targetDigest);
  const closed = parseRow(closures[0], EPOCH_CLOSED_ID, EPOCH_CLOSED_TYPE, closedKeys, 'closed', targetDigest);
  fail(matches(claim.privateIntentDigest, digest) && matches(closed.claimDigest, digest) &&
    matches(closed.privateClosureIntentDigest, digest) && matches(closed.restorationReceiptDigest, digest) &&
    matches(closed.quiescenceReceiptDigest, digest) && matches(closed.ledgerReceiptDigest, digest), 'epoch_receipt_invalid');
  fail(closed.claimDigest === hash(claims[0].details_json) && closed.createdAt >= claim.createdAt &&
    ['targetDigest','sourceCommit','releaseRunId','releaseRunAttempt','artifactDigest','bytesDigest']
      .every(key => closed[key] === claim[key]), 'epoch_closed_pair_mismatch');
  // A contained closure is not an acceptance decision or proof of the raw
  // private receipts, which the protected explicit closure must verify.
  return Object.freeze({ state: 'closed', ordinaryAdmission: true });
}

/** Read-only future integration. One fixed parameterized SELECT after the
 * external hold and target validation; query failure is not zero rows.
 * Never log or return any resource or artifact digest. No effect is executed.
 */
export async function verifyOrdinaryEpochGuard({ hold, target, query }) {
  requireOrdinaryEpochHold(hold);
  deriveEpochTargetDigest(target);
  const pinnedTarget = Object.freeze({ ...target });
  fail(typeof query === 'function', 'epoch_rows_unavailable');
  let rows;
  try { rows = await query(EPOCH_ROWS_SQL, [...EPOCH_ROWS_PARAMS]); }
  catch { gateError('epoch_rows_unavailable'); }
  return evaluateOrdinaryEpochGuard({ hold, target: pinnedTarget, rows });
}
