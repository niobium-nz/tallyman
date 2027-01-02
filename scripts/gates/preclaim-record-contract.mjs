// Shared pure five-record shape/link checks only. Neither candidate receipt
// maps nor recorded timestamps establish actual quota, owner or native truth.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {QUOTAS,CAPACITY_POLICY} from './contract.mjs';
import {validateRiskManagedCapacity} from './risk-managed-capacity.mjs';
import {validateHeadroom} from './start.mjs';
import {gateError} from './private-files.mjs';
const fail=v=>{if(!v)gateError('epoch_claim_envelope_unverified');};
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const hex=(v,n)=>typeof v==='string'&&v.length===n&&/^[a-f0-9]+$(?![\s\S])/.test(v);
const positive=v=>Number.isSafeInteger(v)&&v>0;
const hash=b=>createHash('sha256').update(b).digest('hex');
export function validatePreclaimLinks(c,rs,referenceMs,controller=null){
 fail(positive(referenceMs));
 const i=rs.intent.value,b=i.binding,prior=b?.controller;
 fail(exact(i,['schemaVersion','state','binding','createdAt'])&&i.schemaVersion===1&&i.state==='intent'&&positive(i.createdAt)&&
  exact(b,['target','targetDigest','source','custodyResultReceipt','hold','markerRowsDigest','controller'])&&same(b.target,c.target)&&b.targetDigest===c.targetDigest&&
  same(b.source,{...c.source,bytesDigest:c.release.bytesDigest,recordDigest:c.recordDigest})&&same(b.custodyResultReceipt,c.resultReceipt)&&b.hold==='unclaimed-v1'&&b.markerRowsDigest===hash(Buffer.from('[]'))&&
  exact(prior,['commit','runId','runAttempt','repositoryId'])&&prior.commit===(controller?.commit??c.source.commit)&&prior.repositoryId===(controller?.repositoryId??c.repositoryId)&&prior.runAttempt==='1'&&typeof prior.runId==='string'&&positive(Number(prior.runId))&&String(Number(prior.runId))===prior.runId&&
  ![controller?.runId,c.source.runId,c.controller.runId].includes(prior.runId));
 const h=rs.headroom.value,q=rs.quiescence.value,r=rs.review.value,end=rs.result.value;
 const risk=h?.schemaVersion===2;
 fail((h?.schemaVersion===1||risk)&&same(h.binding,b));
 for(const x of [q,r,end])fail(x?.schemaVersion===1&&same(x.binding,b));
 fail(exact(h,['schemaVersion','state','binding','capturedAt','forecastReceiptDigest','plannedJobs','quotas',...(risk?['capacityPolicy']:[])])&&(!risk||h.capacityPolicy===CAPACITY_POLICY)&&h.state==='candidate_retained'&&positive(h.capturedAt)&&hex(h.forecastReceiptDigest,64)&&h.plannedJobs===245&&Array.isArray(h.quotas)&&h.quotas.length===12&&
  exact(q,['schemaVersion','state','binding','observedAt','capturedAt','markerRowsDigest','beforeReceiptDigest','afterReceiptDigest','firstRawDigest','secondRawDigest','ingestionWitnessDigest','ledgerDigest','queueConfigDigest','workerConfigDigest'])&&q.state==='candidate_retained'&&positive(q.observedAt)&&positive(q.capturedAt)&&q.observedAt<=q.capturedAt&&q.markerRowsDigest===b.markerRowsDigest&&
  ['beforeReceiptDigest','afterReceiptDigest','firstRawDigest','secondRawDigest','ingestionWitnessDigest','ledgerDigest','queueConfigDigest','workerConfigDigest'].every(k=>hex(q[k],64))&&
  exact(r,['schemaVersion','state','binding','reviewedAt','headroomReceiptDigest','quiescenceReceiptDigest','reviewAuthorityReceiptDigest'])&&r.state==='review_reference_retained'&&positive(r.reviewedAt)&&r.headroomReceiptDigest===rs.headroom.receipt.sha256&&r.quiescenceReceiptDigest===rs.quiescence.receipt.sha256&&hex(r.reviewAuthorityReceiptDigest,64)&&
  exact(end,['schemaVersion','state','binding','completedAt','intentReceipt','headroomReceipt','quiescenceReceipt','reviewReceipt','qualification'])&&end.state==='retained'&&end.qualification==='not_evaluated'&&positive(end.completedAt)&&
  same(end.intentReceipt,rs.intent.receipt)&&same(end.headroomReceipt,rs.headroom.receipt)&&same(end.quiescenceReceipt,rs.quiescence.receipt)&&same(end.reviewReceipt,rs.review.receipt)&&
  i.createdAt<=Math.min(h.capturedAt,q.observedAt)&&r.reviewedAt>=Math.max(h.capturedAt,q.capturedAt)&&end.completedAt>=r.reviewedAt&&end.completedAt<=referenceMs&&referenceMs-i.createdAt<=3600000);
 if(risk){
  validateRiskManagedCapacity({schemaVersion:2,environment:'staging',capacityPolicy:h.capacityPolicy,capturedAt:h.capturedAt,quotas:h.quotas},
   {now:referenceMs,jobs:245,requireProof:true});
 }else{
  const quotaRows=h.quotas.map(v=>{
   fail(exact(v,['id','scope','source','quality','coverage','used','plannedAdditional','windowStart','windowEnd','observedAt','proofSha256'])&&Object.hasOwn(QUOTAS,v.id)&&
    v.quality==='measured'&&v.coverage==='complete'&&hex(v.proofSha256,64)&&
    (QUOTAS[v.id].daily?['native_metered_utc','dashboard_metered_utc'].includes(v.source):v.source===(v.id==='account_access_seats'?'zero_trust_overview_aggregate':'native_d1_inventory')));
   return {id:v.id,scope:v.scope,source:'cloudflare',observedAt:v.observedAt,windowStart:v.windowStart,windowEnd:v.windowEnd,used:v.used,plannedAdditional:v.plannedAdditional};
  });
  validateHeadroom({schemaVersion:1,environment:'staging',capturedAt:h.capturedAt,quotas:quotaRows},referenceMs,245);
 }
 return {headroom:rs.headroom.receipt.sha256,quiescence:rs.quiescence.receipt.sha256,review:rs.review.receipt.sha256};
}
