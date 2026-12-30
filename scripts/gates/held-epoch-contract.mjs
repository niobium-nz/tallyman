// Pure contract for a future separately reviewed held-epoch controller.
// No network, database adapter, CLI, workflow, evidence or hold mutation.
// All supplied source/receipt/target facts need independent verified provenance.
import { createHash } from 'node:crypto';
import {
  deriveEpochTargetDigest, evaluateOrdinaryEpochGuard,
  EPOCH_CLAIM_ID, EPOCH_CLOSED_ID, EPOCH_CLAIM_TYPE, EPOCH_CLOSED_TYPE,
  EPOCH_SUBJECT, EPOCH_ROWS_PARAMS,
} from './epoch-guard.mjs';
import { gateError } from './private-files.mjs';

const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const exact = (v, keys) => object(v) && Object.keys(v).length === keys.length && keys.every(k=>Object.hasOwn(v,k));
const valid = (v,re) => typeof v==='string' && re.test(v);
const sha = /^[a-f0-9]{40}$(?![\s\S])/;
const digest = /^[a-f0-9]{64}$(?![\s\S])/;
const numberText = /^[1-9][0-9]{0,29}$(?![\s\S])/;
const version = /^[A-Za-z0-9-]{8,128}$(?![\s\S])/;
const positive = v => Number.isSafeInteger(v) && v>0;
const hash = v => createHash('sha256').update(v).digest('hex');
const fail = (ok, code) => { if(!ok) gateError(code); };
const SOURCE_KEYS = ['commit','runId','runAttempt','artifactDigest','bytesDigest','versionId'];
const ROW_KEYS = ['id','event_type','subject_id','created_at','details_json'];
const CLAIM_KEYS = ['schemaVersion','state','targetDigest','sourceCommit','releaseRunId','releaseRunAttempt',
  'artifactDigest','bytesDigest','privateIntentDigest','createdAt'];
const CLOSE_RECEIPTS = ['privateClosureIntentDigest','restorationReceiptDigest','quiescenceReceiptDigest','ledgerReceiptDigest'];
const genuineClaimProposals = new WeakSet();

export function requireHeldEpoch(hold) {
  fail(hold==='held-v1','held_epoch_required');
}
function sourceFields(source) {
  fail(exact(source,SOURCE_KEYS)&&valid(source.commit,sha)&&valid(source.runId,numberText)&&
    valid(source.runAttempt,numberText)&&valid(source.artifactDigest,digest)&&valid(source.bytesDigest,digest)&&
    valid(source.versionId,version),'held_epoch_source_invalid');
  return {sourceCommit:source.commit,releaseRunId:source.runId,releaseRunAttempt:source.runAttempt,
    artifactDigest:source.artifactDigest,bytesDigest:source.bytesDigest};
}
function originalRecord(source, raw) {
  sourceFields(source);
  fail(typeof raw==='string'&&Buffer.byteLength(raw)<=65536,'held_epoch_release_invalid');
  let r;
  try { r=JSON.parse(raw); } catch { gateError('held_epoch_release_invalid'); }
  fail(object(r)&&JSON.stringify(r)===raw&&r.schemaVersion===1&&r.environment==='staging'&&
    r.state==='passed'&&r.scansPaused===true&&r.commit===source.commit&&r.runId===source.runId&&
    r.runAttempt===source.runAttempt&&r.artifactDigest===source.artifactDigest&&r.deployedVersion===source.versionId&&
    !Object.hasOwn(r,'restoration')&&(!Object.hasOwn(r,'bytesDigest')||r.bytesDigest===source.bytesDigest)&&
    ['empty','grid','selectors'].includes(r.smokeCoverage),'held_epoch_release_invalid');
  // Historical original Release rows may omit bytesDigest. A future caller
  // must independently verify it in the exact original sealed archive and
  // receipts; this contract does not upgrade a historical D1 omission.
  return `release-${source.runId}-${source.runAttempt}-staging`;
}
function row(id,type,createdAt,details) {
  return Object.freeze({id,event_type:type,subject_id:EPOCH_SUBJECT,created_at:createdAt,details_json:JSON.stringify(details)});
}
function claimDetails({targetDigest,source,privateIntentDigest,createdAt}) {
  fail(valid(privateIntentDigest,digest)&&positive(createdAt),'held_epoch_claim_invalid');
  return {schemaVersion:1,state:'claimed',targetDigest,...sourceFields(source),privateIntentDigest,createdAt};
}

// INSERT-only, fixed parameters. Exactly one successful row or a stopped
// ambiguous/precondition-refused outcome; never use an upsert, retry or reclaim.
// Non-database prerequisites (held metadata, Worker/Queue hard-off/identity,
// actual quiescence, quota, owner and private proof) cannot be proven by SQL.
export const EPOCH_CLAIM_INSERT_SQL = `INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
 SELECT ?,?,?,?,? WHERE
  EXISTS(SELECT 1 FROM operational_control WHERE id=1 AND scans_paused=1)
  AND EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0)
  AND EXISTS(SELECT 1 FROM spending_phases WHERE id='development' AND enabled=1
       AND typeof(cumulative_cap_microusd)='integer' AND cumulative_cap_microusd BETWEEN 0 AND 1000000)
  AND EXISTS(SELECT 1 FROM spending_phases WHERE id='production' AND enabled=0)
  AND NOT EXISTS(SELECT 1 FROM businesses WHERE enabled<>0)
  AND NOT EXISTS(SELECT 1 FROM schedules)
  AND NOT EXISTS(SELECT 1 FROM scans)
  AND NOT EXISTS(SELECT 1 FROM jobs)
  AND NOT EXISTS(SELECT 1 FROM recovery_reservations)
  AND NOT EXISTS(SELECT 1 FROM recovery_evidence)
  AND NOT EXISTS(SELECT 1 FROM recovery_slots)
  AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='release_record' AND subject_id='release' AND details_json=?)
  AND NOT EXISTS(SELECT 1 FROM audit_events WHERE id IN (?,?) OR event_type IN (?,?) OR subject_id=?)
 RETURNING id,event_type,subject_id,created_at,details_json`;

/** Construct a strictly bounded *proposal*, not authorization to execute.
 * rows must come from the complete fixed epoch marker SELECT; never synthesize
 * empty rows when readback is missing. Source/intent require real custody and
 * durable proof before any future effect. No query is executed by this module.
 */
export function proposeHeldEpochClaim({hold,target,rows,source,originalReleaseRaw,privateIntentDigest,createdAt}) {
  requireHeldEpoch(hold);
  const targetDigest=deriveEpochTargetDigest(target);
  fail(Array.isArray(rows)&&rows.length===0,'held_epoch_prior_rows');
  const sourceId=originalRecord(source,originalReleaseRaw);
  const claim=row(EPOCH_CLAIM_ID,EPOCH_CLAIM_TYPE,createdAt,claimDetails({targetDigest,source,privateIntentDigest,createdAt}));
  const proposal=Object.freeze({claim,statement:Object.freeze({sql:EPOCH_CLAIM_INSERT_SQL,
    params:Object.freeze([claim.id,claim.event_type,claim.subject_id,claim.created_at,claim.details_json,
      sourceId,originalReleaseRaw,...EPOCH_ROWS_PARAMS])}),disposition:'proposal_only'});
  genuineClaimProposals.add(proposal);
  return proposal;
}

/** Exact held claim admission to a future phase. Any closed/duplicate/missing
 * row, altered immutable source/intent, or compact byte mismatch is a stop.
 * This validates only D1 facts, not their independent private receipt provenance.
 * The existing global D1 schema deliberately excludes the deployed version ID;
 * the future trusted phase controller must compare the full exact original
 * source/version and private intent/custody receipt bytes outside this row.
 */
export function verifyHeldEpochClaim({hold,target,rows,source,privateIntentDigest}) {
  requireHeldEpoch(hold);
  const targetDigest=deriveEpochTargetDigest(target);
  fail(Array.isArray(rows)&&rows.length===1,'held_epoch_claim_missing_or_conflicting');
  const actual=rows[0];
  fail(exact(actual,ROW_KEYS)&&positive(actual.created_at)&&typeof actual.details_json==='string'&&
    Buffer.byteLength(actual.details_json)<=8192,'held_epoch_claim_invalid');
  let details;
  try { details=JSON.parse(actual.details_json); } catch { gateError('held_epoch_claim_invalid'); }
  const expected=claimDetails({targetDigest,source,privateIntentDigest,createdAt:actual.created_at});
  fail(exact(details,CLAIM_KEYS)&&JSON.stringify(details)===actual.details_json&&
    CLAIM_KEYS.every(k=>details[k]===expected[k])&&
    actual.id===EPOCH_CLAIM_ID&&actual.event_type===EPOCH_CLAIM_TYPE&&actual.subject_id===EPOCH_SUBJECT,
    'held_epoch_claim_invalid');
  return Object.freeze({claimDigest:hash(actual.details_json),createdAt:actual.created_at,targetDigest});
}

/** Read-after-effect validation must match the exact proposal bytes. The
 * returned row alone is not durable evidence or permission to continue. */
export function verifyClaimWriteResult({proposal,rows,readbackRows}) {
  fail(genuineClaimProposals.has(proposal),'held_epoch_claim_proposal_unverified');
  const expected=proposal.claim;
  const matches=items=>Array.isArray(items)&&items.length===1&&exact(items[0],ROW_KEYS)&&
    ROW_KEYS.every(k=>items[0][k]===expected[k]);
  // Require both the returned INSERT row and the complete fixed marker SELECT
  // result. A singleton forged/reduced result is not a proof of completeness.
  fail(matches(rows)&&matches(readbackRows),'held_epoch_claim_write_unconfirmed');
  return Object.freeze({claimDigest:hash(expected.details_json),state:'readback_matched'});
}

/** Pure closure proposal; no INSERT or external closed-state transition.
 * The future controller must independently verify exact private closure,
 * restoration, actual quiescence and ledger receipts and all live controls.
 */
export function proposeHeldEpochClosure({hold,target,rows,source,privateIntentDigest,receipts,createdAt}) {
  const admitted=verifyHeldEpochClaim({hold,target,rows,source,privateIntentDigest});
  fail(exact(receipts,CLOSE_RECEIPTS)&&CLOSE_RECEIPTS.every(k=>valid(receipts[k],digest))&&
    positive(createdAt)&&createdAt>=admitted.createdAt,'held_epoch_closure_invalid');
  const details={schemaVersion:1,state:'closed',targetDigest:admitted.targetDigest,...sourceFields(source),
    claimDigest:admitted.claimDigest,...Object.fromEntries(CLOSE_RECEIPTS.map(k=>[k,receipts[k]])),createdAt};
  const closure=row(EPOCH_CLOSED_ID,EPOCH_CLOSED_TYPE,createdAt,details);
  // Compatibility with the existing pure closed-pair ordinary admission
  // predicate; this never changes the actual external hold.
  evaluateOrdinaryEpochGuard({hold:'closed-v1',target,rows:[rows[0],closure]});
  return Object.freeze({closure,disposition:'proposal_only'});
}
