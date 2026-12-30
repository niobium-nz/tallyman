// Pure candidate serialization of the existing retained claim schemas.
// No storage, database/client, transport, actual owner admission or execution.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {isVerifiedRetainedCustody} from './original-custody-rehydrate.mjs';
import {isVerifiedHeldPreclaimReadiness} from './held-preclaim-readiness.mjs';
import {isVerifiedGateController,readControllerReportedStart,requireControllerReportedStepStarted} from './controller-provenance.mjs';
import {QUOTAS} from './contract.mjs';
import {validateHeadroom} from './start.mjs';
import {proposeHeldEpochClaim,verifyClaimWriteResult} from './held-epoch-contract.mjs';
import {deriveEpochTargetDigest} from './epoch-guard.mjs';
import {evidencePath,MAX_EVIDENCE_BYTES} from './evidence-store.mjs';
import {gateError} from './private-files.mjs';
const fail=v=>{if(!v)gateError('epoch_claim_envelope_unverified');};
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const hex=(v,n)=>typeof v==='string'&&v.length===n&&/^[a-f0-9]+$(?![\s\S])/.test(v);
const positive=v=>Number.isSafeInteger(v)&&v>0;
const hash=b=>createHash('sha256').update(b).digest('hex');
const blob=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
const encode=v=>Buffer.from(JSON.stringify(v)+'\n');
const names=['intent','headroom','quiescence','review','result'];
const intents=new WeakMap(),results=new WeakMap();
const identity=c=>({commit:c.commit,runId:c.runId,runAttempt:c.runAttempt,repositoryId:c.repositoryId});
const keys=['path','branch','size','sha256','blobSha','repositoryId','ownerId','commit'];
function path(c,n){return evidencePath('cohort-'+c.targetDigest.slice(0,32),n);}
function record(c,n,observed,parent,seen){
 fail(exact(observed,['receipt','parent','bytes'])&&observed.parent===parent&&Buffer.isBuffer(observed.bytes)&&observed.bytes.length>0&&observed.bytes.length<=MAX_EVIDENCE_BYTES);
 const bytes=Buffer.from(observed.bytes),r=observed.receipt;
 fail(exact(r,keys)&&r.path===path(c,n)&&r.branch==='main'&&r.size===bytes.length&&r.sha256===hash(bytes)&&r.blobSha===blob(bytes)&&hex(r.commit,40)&&!seen.has(r.commit)&&
  r.repositoryId===c.privateIdentity.repositoryId&&r.ownerId===c.privateIdentity.ownerId);
 let value;try{value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{gateError('epoch_claim_envelope_unverified');}
 fail(encode(value).equals(bytes));seen.add(r.commit);return {receipt:structuredClone(r),value,bytes};
}
// Candidate fixed preclaim five-record linkage: exact proposed byte schemas,
// not independently verified native owner/forecast/quiet or private history.
function ownerReferences(c,controller,ownerProofs,createdAt){
 fail(exact(ownerProofs,names));const rs={},seen=new Set([c.resultReceipt.commit]);let parent=c.resultReceipt.commit;
 for(const n of names){rs[n]=record(c,'preclaim/'+n+'.json',ownerProofs[n],parent,seen);parent=rs[n].receipt.commit;}
 const i=rs.intent.value,b=i.binding,prior=b?.controller;
 fail(exact(i,['schemaVersion','state','binding','createdAt'])&&i.schemaVersion===1&&i.state==='intent'&&positive(i.createdAt)&&
  exact(b,['target','targetDigest','source','custodyResultReceipt','hold','markerRowsDigest','controller'])&&same(b.target,c.target)&&b.targetDigest===c.targetDigest&&
  same(b.source,{...c.source,bytesDigest:c.release.bytesDigest,recordDigest:c.recordDigest})&&same(b.custodyResultReceipt,c.resultReceipt)&&b.hold==='unclaimed-v1'&&b.markerRowsDigest===hash(Buffer.from('[]'))&&
  exact(prior,['commit','runId','runAttempt','repositoryId'])&&prior.commit===controller.commit&&prior.repositoryId===controller.repositoryId&&prior.runAttempt==='1'&&typeof prior.runId==='string'&&positive(Number(prior.runId))&&String(Number(prior.runId))===prior.runId&&
  ![controller.runId,c.source.runId,c.controller.runId].includes(prior.runId));
 const h=rs.headroom.value,q=rs.quiescence.value,r=rs.review.value,end=rs.result.value;
 for(const x of [h,q,r,end])fail(x?.schemaVersion===1&&same(x.binding,b));
 fail(exact(h,['schemaVersion','state','binding','capturedAt','forecastReceiptDigest','plannedJobs','quotas'])&&h.state==='candidate_retained'&&positive(h.capturedAt)&&hex(h.forecastReceiptDigest,64)&&h.plannedJobs===245&&Array.isArray(h.quotas)&&h.quotas.length===12&&
  exact(q,['schemaVersion','state','binding','observedAt','capturedAt','markerRowsDigest','beforeReceiptDigest','afterReceiptDigest','firstRawDigest','secondRawDigest','ingestionWitnessDigest','ledgerDigest','queueConfigDigest','workerConfigDigest'])&&q.state==='candidate_retained'&&positive(q.observedAt)&&positive(q.capturedAt)&&q.observedAt<=q.capturedAt&&q.markerRowsDigest===b.markerRowsDigest&&
  ['beforeReceiptDigest','afterReceiptDigest','firstRawDigest','secondRawDigest','ingestionWitnessDigest','ledgerDigest','queueConfigDigest','workerConfigDigest'].every(k=>hex(q[k],64))&&
  exact(r,['schemaVersion','state','binding','reviewedAt','headroomReceiptDigest','quiescenceReceiptDigest','reviewAuthorityReceiptDigest'])&&r.state==='review_reference_retained'&&positive(r.reviewedAt)&&r.headroomReceiptDigest===rs.headroom.receipt.sha256&&r.quiescenceReceiptDigest===rs.quiescence.receipt.sha256&&hex(r.reviewAuthorityReceiptDigest,64)&&
  exact(end,['schemaVersion','state','binding','completedAt','intentReceipt','headroomReceipt','quiescenceReceipt','reviewReceipt','qualification'])&&end.state==='retained'&&end.qualification==='not_evaluated'&&positive(end.completedAt)&&
  same(end.intentReceipt,rs.intent.receipt)&&same(end.headroomReceipt,rs.headroom.receipt)&&same(end.quiescenceReceipt,rs.quiescence.receipt)&&same(end.reviewReceipt,rs.review.receipt)&&
  i.createdAt<=Math.min(h.capturedAt,q.observedAt)&&r.reviewedAt>=Math.max(h.capturedAt,q.capturedAt)&&end.completedAt>=r.reviewedAt&&end.completedAt<=createdAt*1000&&createdAt*1000-i.createdAt<=3600000);
 const quotaRows=h.quotas.map(v=>{
  fail(exact(v,['id','scope','source','quality','coverage','used','plannedAdditional','windowStart','windowEnd','observedAt','proofSha256'])&&Object.hasOwn(QUOTAS,v.id)&&
   v.quality==='measured'&&v.coverage==='complete'&&hex(v.proofSha256,64)&&
   (QUOTAS[v.id].daily?['native_metered_utc','dashboard_metered_utc'].includes(v.source):v.source===(v.id==='account_access_seats'?'zero_trust_overview_aggregate':'native_d1_inventory')));
  return {id:v.id,scope:v.scope,source:'cloudflare',observedAt:v.observedAt,windowStart:v.windowStart,windowEnd:v.windowEnd,used:v.used,plannedAdditional:v.plannedAdditional};
 });
 validateHeadroom({schemaVersion:1,environment:'staging',capturedAt:h.capturedAt,quotas:quotaRows},createdAt*1000,245);
 return {parent,seen,digests:{headroom:rs.headroom.receipt.sha256,quiescence:rs.quiescence.receipt.sha256,review:rs.review.receipt.sha256}};
}
/** Produces only a serialization proposal. Supplied owner receipt bytes are
 * bound, never interpreted as actual independent owner/quota/quiet authority. */
export function proposeEpochClaimIntentEnvelope({custody,readiness,controller,ownerProofs,createdAt,...extra}={}){
 fail(Object.keys(extra).length===0&&isVerifiedRetainedCustody(custody)&&isVerifiedHeldPreclaimReadiness(readiness)&&isVerifiedGateController(controller)&&
  controller!==readiness.controller&&same(controller,readiness.controller)&&controller.job==='epoch-claim'&&controller.phase===null&&controller.runAttempt==='1'&&
  controller.commit===custody.source.commit&&controller.repositoryId===custody.repositoryId&&![custody.controller.runId,custody.source.runId].includes(controller.runId)&&
  same(readiness.target,custody.target)&&readiness.targetDigest===custody.targetDigest&&deriveEpochTargetDigest(custody.target)===custody.targetDigest&&
  readiness.recordDigest===custody.recordDigest&&hash(readiness.originalReleaseRaw)===custody.recordDigest&&same(readiness.custodyResultReceipt,custody.resultReceipt)&&
  same(readiness.source,{...custody.source,bytesDigest:custody.release.bytesDigest})&&Array.isArray(readiness.rows)&&readiness.rows.length===0&&positive(createdAt)&&positive(createdAt*1000));
 const timing=readControllerReportedStart(controller);fail(same(timing,readControllerReportedStart(readiness.controller)));
 if(timing!==null)requireControllerReportedStepStarted({controller,atMs:createdAt*1000});
 const refs=ownerReferences(custody,controller,ownerProofs,createdAt),original={...readiness.source,recordDigest:custody.recordDigest};
 const bytes=encode({schemaVersion:1,state:'claim_intent',target:custody.target,targetDigest:custody.targetDigest,original,custodyResultReceipt:custody.resultReceipt,controller:identity(controller),ownerProofDigests:refs.digests,createdAt});
 const d1=proposeHeldEpochClaim({hold:'held-v1',target:custody.target,rows:readiness.rows,source:readiness.source,originalReleaseRaw:readiness.originalReleaseRaw,privateIntentDigest:hash(bytes),createdAt});
 const value=Object.freeze({disposition:'claim_intent_serialization_only',actualOwnerProofs:'not_evaluated',actualPrivateHistory:'not_evaluated',effectAuthority:false});
 intents.set(value,{custody,original,controller:identity(controller),bytes,d1,refs});return value;
}
export function readEpochClaimIntentEnvelope(value){
 const p=intents.get(value);fail(p);return {path:path(p.custody,'epoch/claim-intent.json'),bytes:Buffer.from(p.bytes),candidateRow:structuredClone(p.d1.claim)};
}
export function proposeEpochClaimResultEnvelope({intent,intentReadback,rows,readbackRows,...extra}={}){
 const p=intents.get(intent);fail(Object.keys(extra).length===0&&p);
 const seen=new Set(p.refs.seen),r=record(p.custody,'epoch/claim-intent.json',intentReadback,p.refs.parent,seen);
 fail(r.bytes.equals(p.bytes));const checked=verifyClaimWriteResult({proposal:p.d1,rows,readbackRows});
 const bytes=encode({schemaVersion:1,state:'claimed',controller:p.controller,targetDigest:p.custody.targetDigest,original:p.original,custodyResultDigest:p.custody.resultReceipt.sha256,intentDigest:r.receipt.sha256,intentReceipt:r.receipt,claimDigest:checked.claimDigest});
 const value=Object.freeze({disposition:'claim_result_serialization_only',actualD1Provenance:'not_evaluated',actualOwnerProofs:'not_evaluated',effectAuthority:false});
 results.set(value,{custody:p.custody,path:path(p.custody,'epoch/claim-result.json'),bytes,parent:r.receipt.commit,seen});return value;
}
export function readEpochClaimResultEnvelope(value){const p=results.get(value);fail(p);return {path:p.path,bytes:Buffer.from(p.bytes)};}
export function verifyEpochClaimResultEnvelopeReadback(value,observed){
 const p=results.get(value);fail(p);const r=record(p.custody,'epoch/claim-result.json',observed,p.parent,new Set(p.seen));fail(r.bytes.equals(p.bytes));
 return Object.freeze({disposition:'candidate_readback_only',resultDigest:r.receipt.sha256,actualPrivateHistory:'not_evaluated',effectAuthority:false});
}
export function executeEpochClaimEnvelope(){gateError('epoch_claim_actual_writer_unavailable');}
