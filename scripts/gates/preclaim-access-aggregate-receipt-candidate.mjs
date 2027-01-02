// Supplied Zero Trust organization aggregate candidate only. No dashboard
// acquisition, per-user inventory, actual plan/seat proof or authority.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {isVerifiedRetainedCustody} from './original-custody-rehydrate.mjs';
import {readUnclaimedBackgroundControlReceiptCandidates} from './held-background-coordinator.mjs';
import {derivePreclaimForecastReceiptCandidate} from './preclaim-forecast-receipt-candidate.mjs';
import {QUOTAS} from './contract.mjs';
import {gateError} from './private-files.mjs';
const fail=v=>{if(!v)gateError('preclaim_access_aggregate_receipt_candidate_unverified');};
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const exact=(v,k)=>object(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$(?![\s\S])/.test(v);
const hash=b=>createHash('sha256').update(b).digest('hex');
const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n');
const nat=v=>Number.isSafeInteger(v)&&v>=0&&!Object.is(v,-0);
const positive=v=>nat(v)&&v>0;
const LIMIT=65536,HOUR=3600000,ROLE='account_access_seats';
function supplied(bytes,sha){
 fail(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=LIMIT&&digest(sha));
 const snapshot=Buffer.from(bytes);fail(hash(snapshot)===sha);
 const value=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(snapshot));
 fail(pretty(value).equals(snapshot));return {bytes:snapshot,value};
}
export function verifyPreclaimAccessAggregateReceiptCandidate({coordinator,custody,overviewBytes,overviewSha256,
 forecastBytes,forecastSha256,headroomBytes,headroomSha256,referenceMs,...extra}={}){
 try{
  fail(Object.keys(extra).length===0&&isVerifiedRetainedCustody(custody)&&positive(referenceMs));
  const c=readUnclaimedBackgroundControlReceiptCandidates(coordinator),b=JSON.parse(c.beforeBytes),a=JSON.parse(c.afterBytes),binding=b.binding;
  fail(c.effectAuthority===false&&c.quiescenceVerified===false&&same(binding,a.binding)&&
   same(binding.target,custody.target)&&binding.targetDigest===custody.targetDigest&&
   same(binding.source,{...custody.source,bytesDigest:custody.release.bytesDigest,recordDigest:custody.recordDigest})&&
   same(binding.custodyResultReceipt,custody.resultReceipt));
  const o=supplied(overviewBytes,overviewSha256).value,f=supplied(forecastBytes,forecastSha256),h=supplied(headroomBytes,headroomSha256);
  const policy=QUOTAS[ROLE];
  fail(exact(o,['schemaVersion','role','binding','source','accountId','observedAt','totalSeats','usedSeats','unusedSeats'])&&
   o.schemaVersion===1&&o.role==='preclaim_access_overview_aggregate'&&same(binding,o.binding)&&
   o.source==='cloudflare_one_overview_global_status'&&o.accountId===binding.target.accountId&&
   positive(o.observedAt)&&o.observedAt<=referenceMs&&referenceMs-o.observedAt<=HOUR&&
   nat(o.totalSeats)&&nat(o.usedSeats)&&nat(o.unusedSeats)&&o.totalSeats===policy.limit&&
   Number.isSafeInteger(o.usedSeats+o.unusedSeats)&&o.usedSeats+o.unusedSeats===o.totalSeats);
  // All values are independently supplied canonical aggregate candidates.
  // Matching the fixed Free policy does not attest the actual plan.
  // Legacy point-role candidates remain bound to the exact v1 contract.
  fail(f.value.schemaVersion===1&&h.value.schemaVersion===1);
  const fr=derivePreclaimForecastReceiptCandidate({coordinator,forecastBytes:f.bytes,forecastSha256,headroomBytes:h.bytes,headroomSha256,referenceMs});
  fail(fr.disposition==='forecast_receipt_candidate_only'&&fr.inputMeasurement==='not_evaluated'&&fr.ownerReviewVerified===false&&
   fr.headroomQualified===false&&fr.quiescenceVerified===false&&fr.effectAuthority===false&&fr.forecastSha256===forecastSha256&&
   fr.headroomSha256===headroomSha256&&fr.forecastReceiptDigest===hash(fr.forecastReceiptBytes)&&same(h.value.binding,binding));
  const inputDigests=[overviewSha256,forecastSha256,headroomSha256,fr.forecastReceiptDigest,f.value.forecastProofSha256,c.beforeDigest,c.afterDigest];
  fail(inputDigests.every(digest)&&new Set(inputDigests).size===inputDigests.length);
  const q=h.value.quotas.find(v=>v.id===ROLE);
  fail(q&&q.scope===policy.scope&&q.scope==='account'&&q.source==='zero_trust_overview_aggregate'&&q.quality==='measured'&&q.coverage==='complete'&&
   q.used===o.usedSeats&&q.observedAt===o.observedAt&&q.windowStart===o.observedAt&&q.windowEnd===o.observedAt&&
   positive(q.plannedAdditional)&&Number.isSafeInteger(o.usedSeats+q.plannedAdditional)&&o.unusedSeats-q.plannedAdditional>0);
  const bytes=pretty({schemaVersion:1,role:'preclaim_access_aggregate_quota',binding,quotaId:ROLE,scope:q.scope,
   source:'overview_aggregate_candidate',overviewSha256,forecastSha256,forecastReceiptDigest:fr.forecastReceiptDigest,
   observedAt:o.observedAt,windowStart:o.observedAt,windowEnd:o.observedAt,totalSeats:o.totalSeats,usedSeats:o.usedSeats,
   unusedSeats:o.unusedSeats,plannedAdditional:q.plannedAdditional}),sha=hash(bytes);
  fail(bytes.length<=LIMIT&&q.proofSha256===sha&&!inputDigests.includes(sha)&&h.value.quotas.filter(v=>v.proofSha256===sha).length===1);
  return {disposition:'access_aggregate_receipt_candidate_only',candidateQuotaRole:ROLE,candidateQuotaLinkCount:1,
   unqualifiedQuotaRoles:Object.keys(QUOTAS).filter(k=>k!==ROLE),accessAggregateReceiptBytes:bytes,accessAggregateReceiptDigest:sha,
   overviewSha256,forecastSha256,headroomSha256,actualRoleAssociation:'not_evaluated',actualNativeOrigin:'not_evaluated',
   actualPlan:'not_evaluated',actualCoverage:'not_evaluated',actualMeasurement:'not_evaluated',currentness:'not_evaluated',
   knownQuotaCount:0,activationReady:false,ownerReviewVerified:false,headroomQualified:false,quiescenceVerified:false,effectAuthority:false};
 }catch{gateError('preclaim_access_aggregate_receipt_candidate_unverified');}
}
