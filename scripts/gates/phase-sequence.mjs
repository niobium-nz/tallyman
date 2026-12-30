// Fixed one-way private evidence prefix for the staged fixture/telemetry slice.
// No workflow dispatch, cloud effect, owner admission, closure or gate acceptance.
import {isDeepStrictEqual as same} from 'node:util';
import {isVerifiedRetainedCustody} from './original-custody-rehydrate.mjs';
import {isVerifiedRetainedEpochEvidence,isVerifiedRetainedPhase,rehydratePhaseEvidence} from './retained-phase-evidence.mjs';
import {PHASE_EVIDENCE_LAYOUTS} from './phase-evidence-writer.mjs';
import {gateError} from './private-files.mjs';
import {deriveEpochTargetDigest} from './epoch-guard.mjs';

// One native success per slot. Observation/ingestion windows and fresh owner,
// ledger, quiescence, quota, Worker/Queue identity and actual runtime facts are
// separate preconditions of the future protected controller, never this list.
export const FIXTURE_PHASE_SEQUENCE=Object.freeze([
 'pilot-prepare','pilot-resume','pilot-start','pilot-stop','pilot-queue-pause',
 'capture-queue_results_100','capture-queue_near_limit','capture-scheduled_dispatch_25','pilot-restore',
 'oversized-prepare','oversized-claims','oversized-start','oversized-loss-probe','oversized-resume',
 'oversized-close-begin','oversized-close-finish','capture-queue-facts','capture-queue_over_limit',
 'capture-scheduled_repair_25','oversized-stop','oversized-restore',
 'retention-prepare','retention-maintenance-start','retention-maintenance-finish','retention-operations-start',
 'retention-stop','capture-scheduled_operations','retention-restore',
 'capture-fetch_cold_auth','capture-fetch_protected_assets','capture-fetch_max_grid','capture-summary',
]);
const fail=(v,code='phase_sequence_unverified')=>{if(!v)gateError(code);};
fail(new Set(FIXTURE_PHASE_SEQUENCE).size===FIXTURE_PHASE_SEQUENCE.length&&
 FIXTURE_PHASE_SEQUENCE.every(p=>Object.hasOwn(PHASE_EVIDENCE_LAYOUTS,p))&&
 Object.keys(PHASE_EVIDENCE_LAYOUTS).length===FIXTURE_PHASE_SEQUENCE.length);
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(key=>Object.hasOwn(v,key));
const id=v=>typeof v==='string'&&/^[1-9][0-9]{0,15}$(?![\s\S])/.test(v)&&Number.isSafeInteger(Number(v))&&String(Number(v))===v;
const hex=(v,n)=>typeof v==='string'&&v.length===n&&/^[a-f0-9]+$(?![\s\S])/.test(v);
const brands=new WeakSet();
export const isVerifiedPhasePrefix=value=>brands.has(value);
function anchor({custody,epoch}){
 fail(isVerifiedRetainedCustody(custody)&&isVerifiedRetainedEpochEvidence(epoch));
 const original={...custody.source,bytesDigest:custody.release.bytesDigest,recordDigest:custody.recordDigest};
 fail(same(epoch.original,original)&&epoch.targetDigest===custody.targetDigest&&deriveEpochTargetDigest(custody.target)===custody.targetDigest&&
  same(epoch.privateIdentity,custody.privateIdentity)&&epoch.custodyResultDigest===custody.resultReceipt.sha256&&hex(epoch.privateMain,40));
 const used=new Set([original.runId,custody.controller.runId,epoch.controller.runId]);
 fail(used.size===3&&[...used].every(id));return {original,used};
}
/** Recheck the complete consecutive private/native history. An apparent phase
 * name or supplied digest is not sufficient. A prefix can be empty but the
 * exact genuine original custody and epoch roots are always required. */
export function verifyPhasePrefix({custody,epoch,phases}){
 const {original,used}=anchor({custody,epoch});
 fail(Array.isArray(phases)&&phases.length<=FIXTURE_PHASE_SEQUENCE.length);
 let previous=epoch;
 const receipts=new Set([custody.resultReceipt.sha256,epoch.resultReceipt.sha256]);
 const commits=new Set([custody.resultReceipt.commit,epoch.resultReceipt.commit]);
 fail(receipts.size===2&&commits.size===2);
 for(const [i,phase] of phases.entries()){
  fail(isVerifiedRetainedPhase(phase)&&phase.phase===FIXTURE_PHASE_SEQUENCE[i]&&
   phase.targetDigest===epoch.targetDigest&&phase.claimDigest===epoch.claimDigest&&same(phase.original,original)&&
   phase.custodyResultDigest===epoch.custodyResultDigest&&phase.privateMain===epoch.privateMain&&phase.predecessorReceiptDigest===previous.resultReceipt.sha256&&
   phase.controller.commit===original.commit&&phase.controller.repositoryId===custody.repositoryId&&
   phase.controller.runAttempt==='1'&&id(phase.controller.runId)&&!used.has(phase.controller.runId)&&
   hex(phase.resultReceipt.sha256,64)&&!receipts.has(phase.resultReceipt.sha256)&&hex(phase.resultReceipt.commit,40)&&!commits.has(phase.resultReceipt.commit));
  used.add(phase.controller.runId);receipts.add(phase.resultReceipt.sha256);commits.add(phase.resultReceipt.commit);previous=phase;
 }
 const verified=Object.freeze({custody,epoch,phases:Object.freeze([...phases]),previous,usedRunIds:Object.freeze([...used]),
  next:FIXTURE_PHASE_SEQUENCE[phases.length]??null,disposition:'retained_prefix_only'});
 brands.add(verified);return verified;
}
/** Rehydrate the exact *known* prefix from independently retained bytes and
 * terminal native receipts. Missing or failed prior phase refuses; never scan
 * for another successful run/path or infer that a missing receipt is empty. */
export async function rehydratePhasePrefix({custody,epoch,next,ghToken,evidenceToken,ghFetch=fetch,evidenceFetch=fetch}){
 anchor({custody,epoch});
 const length=next===null?FIXTURE_PHASE_SEQUENCE.length:FIXTURE_PHASE_SEQUENCE.indexOf(next);
 fail(length>=0);
 const phases=[];
 for(const phase of FIXTURE_PHASE_SEQUENCE.slice(0,length)){
  const prefix=verifyPhasePrefix({custody,epoch,phases});
  phases.push(await rehydratePhaseEvidence({custody,epoch,predecessor:prefix.previous,phase,ghToken,evidenceToken,ghFetch,evidenceFetch}));
 }
 const result=verifyPhasePrefix({custody,epoch,phases});fail(result.next===next);return result;
}
/** Construct the exact next writer binding only. It does not authorize any
 * operation. Live current first-attempt workflow identity and fresh held
 * controls must be independently verified before and around every effect. */
export function proposeNextFixturePhase({prefix,phase,controller}){
 fail(isVerifiedPhasePrefix(prefix)&&prefix.next!==null&&prefix.next===phase,'phase_sequence_wrong_next');
 const {custody,epoch,previous,usedRunIds}=prefix;
 fail(exact(controller,['commit','runId','runAttempt','repositoryId'])&&controller.commit===epoch.original.commit&&
  controller.repositoryId===custody.repositoryId&&controller.runAttempt==='1'&&id(controller.runId)&&!usedRunIds.includes(controller.runId),'phase_sequence_controller_invalid');
 return Object.freeze({targetDigest:epoch.targetDigest,epochClaimDigest:epoch.claimDigest,custodyResultDigest:epoch.custodyResultDigest,
  original:epoch.original,controller:Object.freeze({...controller}),predecessorReceiptDigest:previous.resultReceipt.sha256,
  phase,repositoryId:epoch.privateIdentity.repositoryId,ownerId:epoch.privateIdentity.ownerId});
}
