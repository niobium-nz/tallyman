// Pure prospective pilot-resume binding; no queue mutation, writer or runner.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {isVerifiedPhasePrefix,proposeNextFixturePhase} from './phase-sequence.mjs';
import {readRetainedPhaseSlot,requireRetainedReportedStepInterval} from './retained-phase-evidence.mjs';
import {isVerifiedGateController,readControllerReportedStart,requireControllerReportedStepStarted} from './controller-provenance.mjs';
import {verifyHeldEpochClaim} from './held-epoch-contract.mjs';
import {buildPilotQueueResumeAdmission,verifyPilotQueueResumeAdmission} from './activation.mjs';
import {USAGE_MAX_BYTES} from '../../src/worker/usage.ts';
import {gateError} from './private-files.mjs';
const fail=x=>{if(!x)gateError('pilot_resume_candidate_unverified');};
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const sec=v=>Number.isSafeInteger(v)&&v>0&&v<=Math.floor(Number.MAX_SAFE_INTEGER/1000);
const hash=b=>createHash('sha256').update(b).digest('hex');
const bytes=v=>Buffer.from(JSON.stringify(v,null,2)+'\n');
const freeze=v=>{if(v&&typeof v==='object'&&!Object.isFrozen(v)){for(const x of Object.values(v))freeze(x);Object.freeze(v);}return v;};
const candidates=new WeakMap(),matches=new WeakMap();
export const isPilotResumeCandidate=v=>candidates.has(v);
export const isPilotResumeSuppliedSelectorMatch=v=>matches.has(v);
function retained(phase,name){
 const raw=readRetainedPhaseSlot(phase,name);
 fail(raw.kind==='json'&&raw.bytes.length>0&&raw.bytes.length<=65536&&hash(raw.bytes)===raw.sha256);
 const value=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(raw.bytes));
 fail(bytes(value).equals(raw.bytes));return {raw:Buffer.from(raw.bytes),value,digest:raw.sha256};
}
export async function proposePilotResumeCandidate({prefix,controller,epochRows,originalReleaseRaw,cpuSnapshot,now,until,...extra}={}){
 try{
  fail(Object.keys(extra).length===0&&Array.isArray(epochRows)&&epochRows.length===1&&isVerifiedPhasePrefix(prefix)&&prefix.next==='pilot-resume'&&prefix.phases.length===1&&prefix.previous===prefix.phases[0]&&
   isVerifiedGateController(controller)&&controller.job==='gate-phase'&&controller.phase==='pilot-resume'&&sec(now)&&sec(until)&&
   (cpuSnapshot===null||typeof cpuSnapshot==='string'&&Buffer.byteLength(cpuSnapshot)<=USAGE_MAX_BYTES));
  const {custody,epoch,previous}=prefix,o=epoch.original,t=custody.target;
  fail(previous.phase==='pilot-prepare'&&previous.resultReceipt.commit===epoch.privateMain&&previous.intentParent===epoch.resultReceipt.commit&&previous.predecessorReceiptDigest===epoch.resultReceipt.sha256&&
   previous.nativeTiming!==null&&epoch.nativeTiming!==null&&epoch.nativeTiming.stepCompletedAtMs<=previous.nativeTiming.stepStartedAtMs);
  const timing=readControllerReportedStart(controller);
  fail(timing!==null&&previous.nativeTiming.jobCompletedAtMs<=timing.stepStartedAtMs);
  requireControllerReportedStepStarted({controller,atMs:now*1000});
  const fixedController={commit:controller.commit,runId:controller.runId,runAttempt:controller.runAttempt,repositoryId:controller.repositoryId};
  const binding=proposeNextFixturePhase({prefix,phase:'pilot-resume',controller:fixedController});
  const intent=retained(previous,'intent'),result=retained(previous,'result'),i=intent.value,p=result.value;
  fail(exact(i,['schemaVersion','operation','state','createdAt','request','target','artifactDigest','bytesDigest','expected','scanIds','configIds','businessIds','approvalId'])&&
   i.schemaVersion===1&&i.operation==='prepare_staging_fixtures'&&i.state==='intent'&&sec(i.createdAt)&&sec(p.completedAt)&&i.createdAt<=p.completedAt&&p.completedAt<=now&&
   same(p,{...i,state:'prepared',completedAt:p.completedAt,scansPaused:true,workerHardOff:true})&&
   same(p.target,{environment:'staging',workerName:t.workerName,databaseId:t.databaseId,queueId:t.queueId})&&p.artifactDigest===o.artifactDigest&&p.bytesDigest===o.bytesDigest&&
   same(p.request?.release,{commit:o.commit,runId:o.runId,runAttempt:o.runAttempt,artifactDigest:o.artifactDigest,versionId:o.versionId})&&p.request.stage==='pilot');
  requireRetainedReportedStepInterval({phase:previous,from:i.createdAt,to:p.completedAt,unit:'seconds'});
  const source={...custody.source,bytesDigest:custody.release.bytesDigest};
  const claim=verifyHeldEpochClaim({hold:'held-v1',target:t,rows:epochRows,source,privateIntentDigest:epoch.intentReceipt.sha256});
  fail(claim.claimDigest===epoch.claimDigest&&claim.targetDigest===epoch.targetDigest&&claim.createdAt<=i.createdAt);
  requireRetainedReportedStepInterval({phase:epoch,from:claim.createdAt,to:claim.createdAt,unit:'seconds'});
  const selector=await buildPilotQueueResumeAdmission({prepared:p,now,until,cpuSnapshot,originalReleaseRaw,recordDigest:custody.recordDigest});
  const record=freeze({schemaVersion:1,state:'candidate_intent_only',binding,preparePhaseResultReceipt:structuredClone(previous.resultReceipt),
   prepareIntentDigest:intent.digest,prepareResultDigest:result.digest,selectorDigest:hash(bytes(selector)),candidateClaimDigest:claim.claimDigest,
   suppliedNow:now,suppliedUntil:until,actualOwnedFacts:'not_evaluated',nativeAdmission:'not_evaluated',ownerReview:'not_evaluated',headroom:'not_qualified',
   quiescence:'not_evaluated',physicalBacklog:'not_evaluated',queueMutation:'not_evaluated',effectAuthority:false});
  candidates.set(record,{intentBytes:intent.raw,resultBytes:result.raw,selector:structuredClone(selector)});
  return record;
 }catch{gateError('pilot_resume_candidate_unverified');}
}
export function readPilotResumeCandidate(candidate){
 const p=candidates.get(candidate);fail(p);
 return {prepareIntentBytes:Buffer.from(p.intentBytes),prepareResultBytes:Buffer.from(p.resultBytes),readOnlySelector:structuredClone(p.selector)};
}
/** Only the exact supplied row shape may match. It never proves the SELECT ran. */
export function associatePilotResumeSuppliedSelector({candidate,rows,...extra}={}){
 try{
  fail(Object.keys(extra).length===0&&isPilotResumeCandidate(candidate));
  verifyPilotQueueResumeAdmission(rows);
  const value=freeze({schemaVersion:1,state:'supplied_selector_shape_matched_only',candidateIntentDigest:hash(bytes(candidate)),selectorDigest:candidate.selectorDigest,
   nativeAdmission:'not_evaluated',ownerReview:'not_evaluated',headroom:'not_qualified',quiescence:'not_evaluated',queueMutation:'not_evaluated',effectAuthority:false});
  matches.set(value,{rows:structuredClone(rows)});return value;
 }catch{gateError('pilot_resume_candidate_unverified');}
}
export function readPilotResumeSuppliedSelector(value){const p=matches.get(value);fail(p);return structuredClone(p.rows);}
