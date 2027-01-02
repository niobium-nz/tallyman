// Supplied D1 inventory candidate linkage only, using the existing original
// local source validation and partial/forecast readers. No native acquisition,
// additional source-root reader, retained association, gate or authority.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {isVerifiedRetainedCustody} from './original-custody-rehydrate.mjs';
import {readUnclaimedBackgroundControlReceiptCandidates} from './held-background-coordinator.mjs';
import {derivePartialFreeHeadroom} from './partial-free-headroom.mjs';
import {derivePreclaimForecastReceiptCandidate} from './preclaim-forecast-receipt-candidate.mjs';
import {QUOTAS} from './contract.mjs';
import {gateError} from './private-files.mjs';
const fail=v=>{if(!v)gateError('preclaim_d1_quota_receipt_candidates_unverified');};
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const exact=(v,k)=>object(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$(?![\s\S])/.test(v);
const hash=b=>createHash('sha256').update(b).digest('hex');
const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n');
const nat=v=>Number.isSafeInteger(v)&&v>=0&&!Object.is(v,-0);
const positive=v=>nat(v)&&v>0;
const D1_ROLES=Object.freeze(['account_d1_databases','account_d1_bytes','database_bytes']);
const UNKNOWN_ROLES=Object.freeze(Object.keys(QUOTAS).filter(k=>!D1_ROLES.includes(k)));
function supplied(bytes,sha,limit){
 fail(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=limit&&digest(sha));
 // Snapshot the supplied bounded bytes before any asynchronous local source
 // check so a caller cannot change receipt coordinates during that check.
 const snapshot=Buffer.from(bytes);fail(hash(snapshot)===sha);
 const value=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(snapshot));
 fail(pretty(value).equals(snapshot));return {bytes:snapshot,value};
}
export async function verifyPreclaimD1QuotaReceiptCandidates({coordinator,custody,sourceRoot,observationBytes,observationSha256,forecastBytes,forecastSha256,
 headroomBytes,headroomSha256,referenceMs,...extra}={}){
 try{
  fail(Object.keys(extra).length===0&&isVerifiedRetainedCustody(custody)&&typeof sourceRoot==='string'&&sourceRoot.length>0&&positive(referenceMs));
  const c=readUnclaimedBackgroundControlReceiptCandidates(coordinator),b=JSON.parse(c.beforeBytes),a=JSON.parse(c.afterBytes),binding=b.binding;
  fail(c.effectAuthority===false&&c.quiescenceVerified===false&&same(binding,a.binding)&&
   same(binding.target,custody.target)&&binding.targetDigest===custody.targetDigest&&
   same(binding.source,{...custody.source,bytesDigest:custody.release.bytesDigest,recordDigest:custody.recordDigest})&&
   same(binding.custodyResultReceipt,custody.resultReceipt));
  const o=supplied(observationBytes,observationSha256,1048576),f=supplied(forecastBytes,forecastSha256,65536),h=supplied(headroomBytes,headroomSha256,65536);
  fail(exact(o.value,['schemaVersion','source','accountId','targetDigest','sourceCommit','d1','access'])&&o.value.schemaVersion===1&&
   o.value.source==='cloudflare_inventory_candidate'&&o.value.accountId===custody.target.accountId&&o.value.targetDigest===binding.targetDigest&&
   o.value.sourceCommit===binding.source.commit&&o.value.access===null&&exact(o.value.d1,['observedAt','envelope'])&&positive(o.value.d1.observedAt));
  // A singular error field (even null), or explicit non-true success,
  // contradicts a plausible native D1 row. Refuse before the unchanged partial
  // helper; don't close the row to unrelated documented inventory fields.
  fail(Array.isArray(o.value.d1.envelope?.result)&&o.value.d1.envelope.result.every(v=>object(v)&&!Object.hasOwn(v,'error')&&
   (!Object.hasOwn(v,'success')||v.success===true)));
  // Legacy point-role candidates remain bound to the exact v1 contract.
  fail(f.value.schemaVersion===1&&h.value.schemaVersion===1);
  const fr=derivePreclaimForecastReceiptCandidate({coordinator,forecastBytes:f.bytes,forecastSha256,headroomBytes:h.bytes,headroomSha256,referenceMs});
  fail(fr.disposition==='forecast_receipt_candidate_only'&&fr.headroomQualified===false&&fr.effectAuthority===false&&
   fr.inputMeasurement==='not_evaluated'&&fr.forecastSha256===forecastSha256&&fr.headroomSha256===headroomSha256&&
   fr.forecastReceiptDigest===hash(fr.forecastReceiptBytes)&&same(h.value.binding,binding));
  const inputDigests=[observationSha256,forecastSha256,headroomSha256,fr.forecastReceiptDigest,f.value.forecastProofSha256];
  fail(inputDigests.every(digest)&&new Set(inputDigests).size===inputDigests.length);
  // Reuse the existing independently checked, no-fetch original source
  // manifests and partial inventory source, never a supplied projection.
  const partial=await derivePartialFreeHeadroom({custody,sourceRoot,observationBytes:o.bytes,observationSha256,
   forecastBytes:f.bytes,forecastSha256,now:referenceMs});
  fail(partial.disposition==='partial_only'&&partial.activationReady===false&&partial.knownQuotaCount===0&&
   partial.targetDigest===binding.targetDigest&&partial.sourceCommit===binding.source.commit&&
   partial.observationSha256===observationSha256&&partial.forecastSha256===forecastSha256&&
   Array.isArray(partial.quotas)&&partial.quotas.length===Object.keys(QUOTAS).length&&
   new Set(partial.quotas.map(q=>q.id)).size===Object.keys(QUOTAS).length&&
   partial.quotas.every(q=>Object.hasOwn(QUOTAS,q.id)&&q.scope===QUOTAS[q.id].scope&&
    (D1_ROLES.includes(q.id)?q.status==='candidate':q.status==='unknown')));
  const receipts=D1_ROLES.map(quotaId=>{
   const q=partial.quotas.find(v=>v.id===quotaId),row=h.value.quotas.find(v=>v.id===quotaId),policy=QUOTAS[quotaId];
   fail(q&&row&&q.source==='point_in_time_inventory_candidate'&&q.scope===policy.scope&&row.scope===q.scope&&
    row.source==='native_d1_inventory'&&row.quality==='measured'&&row.coverage==='complete'&&
    nat(q.used)&&positive(q.plannedAdditional)&&Number.isSafeInteger(q.used+q.plannedAdditional)&&
    q.remainingAfterForecast===policy.limit-q.used-q.plannedAdditional&&q.remainingAfterForecast>0&&
    row.used===q.used&&row.plannedAdditional===q.plannedAdditional&&
    positive(q.observedAt)&&q.observedAt===o.value.d1.observedAt&&row.observedAt===q.observedAt&&
    row.windowStart===q.observedAt&&row.windowEnd===q.observedAt);
   const bytes=pretty({schemaVersion:1,role:'preclaim_d1_inventory_quota',binding,quotaId,scope:q.scope,
    source:'point_in_time_inventory_candidate',observationSha256,forecastSha256,forecastReceiptDigest:fr.forecastReceiptDigest,
    observedAt:q.observedAt,windowStart:q.observedAt,windowEnd:q.observedAt,used:q.used,plannedAdditional:q.plannedAdditional});
   const sha256=hash(bytes);
   // Role-specific digest links only, not a measured assertion or
   // qualification of any of the other nine proof slots.
   fail(bytes.length<=65536&&row.proofSha256===sha256&&!inputDigests.includes(sha256)&&
    h.value.quotas.filter(v=>v.proofSha256===sha256).length===1);
   return {quotaId,sha256,bytes};
  });
  fail(new Set(receipts.map(v=>v.sha256)).size===D1_ROLES.length);
  return {disposition:'d1_quota_receipt_candidates_only',candidateQuotaRoles:[...D1_ROLES],unqualifiedQuotaRoles:[...UNKNOWN_ROLES],
   candidateQuotaLinkCount:receipts.length,receipts,observationSha256,forecastSha256,headroomSha256,
   actualRoleAssociation:'not_evaluated',actualNativeOrigin:'not_evaluated',actualCoverage:'not_evaluated',
   actualMeasurement:'not_evaluated',currentness:'not_evaluated',knownQuotaCount:0,activationReady:false,
   ownerReviewVerified:false,headroomQualified:false,quiescenceVerified:false,effectAuthority:false};
 }catch{gateError('preclaim_d1_quota_receipt_candidates_unverified');}
}
