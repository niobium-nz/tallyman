// Pure prospective envelope/link candidate, not a measured forecast or retained
// role association. No producer, transport, credentials, storage or effects.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {QUOTAS,CAPACITY_POLICY} from './contract.mjs';
import {validateRiskManagedCapacity} from './risk-managed-capacity.mjs';
import {validateHeadroom} from './start.mjs';
import {readUnclaimedBackgroundControlReceiptCandidates} from './held-background-coordinator.mjs';
import {gateError} from './private-files.mjs';
const fail=v=>{if(!v)gateError('preclaim_forecast_receipt_candidate_unverified');};
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const positive=v=>Number.isSafeInteger(v)&&v>0;
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$(?![\s\S])/.test(v);
const hash=b=>createHash('sha256').update(b).digest('hex');
const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n');
function parsed(bytes,sha,limit){
 fail(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=limit&&digest(sha)&&hash(bytes)===sha);
 const value=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes));
 fail(pretty(value).equals(bytes));return value;
}
/** Only exact supplied candidate bytes referenced by a genuine completed
 * unclaimed coordinator. The supplied reference is not actual acquisition or
 * owner review. No retained five-record producer/reader calls this projection. */
export function derivePreclaimForecastReceiptCandidate({coordinator,forecastBytes,forecastSha256,headroomBytes,headroomSha256,referenceMs,...extra}={}){
 try{
  fail(Object.keys(extra).length===0&&positive(referenceMs));
  const controls=readUnclaimedBackgroundControlReceiptCandidates(coordinator);
  const binding=JSON.parse(controls.beforeBytes).binding;
  fail(controls.effectAuthority===false&&referenceMs>=controls.capturedAt&&referenceMs-controls.observedAt<=3600000);
  const f=parsed(forecastBytes,forecastSha256,65536),h=parsed(headroomBytes,headroomSha256,65536);
  const risk=f?.schemaVersion===2;
  fail(exact(f,['schemaVersion','source','targetDigest','sourceCommit','observedAt','forecastProofSha256','quotas',...(risk?['capacityPolicy']:[])])&&
   (risk?f.capacityPolicy===CAPACITY_POLICY&&f.source==='owner_reviewed_risk_managed_forecast':f.schemaVersion===1&&f.source==='owner_reviewed_measured_forecast')&&f.targetDigest===binding.targetDigest&&f.sourceCommit===binding.source.commit&&
   positive(f.observedAt)&&f.observedAt<=referenceMs&&referenceMs-f.observedAt<=3600000&&digest(f.forecastProofSha256)&&f.forecastProofSha256!==forecastSha256&&
   Array.isArray(f.quotas)&&f.quotas.length===Object.keys(QUOTAS).length);
  const forecast=new Map();
  for(const q of f.quotas){
   fail(exact(q,['id','scope','plannedAdditional'])&&Object.hasOwn(QUOTAS,q.id)&&q.scope===QUOTAS[q.id].scope&&
    !forecast.has(q.id)&&positive(q.plannedAdditional)&&(!q.id.endsWith('queue_operations')||q.plannedAdditional>=7350));
   forecast.set(q.id,q.plannedAdditional);
  }
  const bytes=pretty({schemaVersion:f.schemaVersion,role:'forecast',binding,forecastSha256,forecast:f}),sha=hash(bytes);
  fail(bytes.length<=8*1024**2&&exact(h,['schemaVersion','state','binding','capturedAt','forecastReceiptDigest','plannedJobs','quotas',...(risk?['capacityPolicy']:[])])&&
   h.schemaVersion===f.schemaVersion&&(!risk||h.capacityPolicy===CAPACITY_POLICY)&&h.state==='candidate_retained'&&same(h.binding,binding)&&positive(h.capturedAt)&&f.observedAt<=h.capturedAt&&
   h.forecastReceiptDigest===sha&&sha!==f.forecastProofSha256&&h.plannedJobs===245&&Array.isArray(h.quotas)&&h.quotas.length===forecast.size);
  if(risk){
   validateRiskManagedCapacity({schemaVersion:2,environment:'staging',capacityPolicy:h.capacityPolicy,capturedAt:h.capturedAt,quotas:h.quotas},
    {now:referenceMs,jobs:245,requireProof:true});
   fail(h.quotas.every(q=>forecast.get(q.id)===q.plannedAdditional));
  }else{
   const quotas=h.quotas.map(q=>{
    fail(exact(q,['id','scope','source','quality','coverage','used','plannedAdditional','windowStart','windowEnd','observedAt','proofSha256'])&&
     Object.hasOwn(QUOTAS,q.id)&&q.quality==='measured'&&q.coverage==='complete'&&digest(q.proofSha256)&&
     (QUOTAS[q.id].daily?['native_metered_utc','dashboard_metered_utc'].includes(q.source):q.source===(q.id==='account_access_seats'?'zero_trust_overview_aggregate':'native_d1_inventory'))&&
     forecast.get(q.id)===q.plannedAdditional);
    return {id:q.id,scope:q.scope,source:'cloudflare',observedAt:q.observedAt,windowStart:q.windowStart,windowEnd:q.windowEnd,used:q.used,plannedAdditional:q.plannedAdditional};
   });
   validateHeadroom({schemaVersion:1,environment:'staging',capturedAt:h.capturedAt,quotas},referenceMs,245);
  }
  return {disposition:'forecast_receipt_candidate_only',forecastReceiptBytes:bytes,forecastReceiptDigest:sha,forecastSha256,headroomSha256,
   inputMeasurement:'not_evaluated',ownerReviewVerified:false,headroomQualified:false,quiescenceVerified:false,effectAuthority:false};
 }catch{gateError('preclaim_forecast_receipt_candidate_unverified');}
}
