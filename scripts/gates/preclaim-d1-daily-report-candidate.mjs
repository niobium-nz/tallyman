// Supplied prospective D1 daily partial report only. No native acquisition,
// actual HTTP bytes, measured-complete quota proof, storage or gate authority.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {isVerifiedRetainedCustody} from './original-custody-rehydrate.mjs';
import {readUnclaimedBackgroundControlReceiptCandidates} from './held-background-coordinator.mjs';
import {readOriginalD1IdentityProjection} from './original-d1-identity-projection.mjs';
import {D1_DAILY_REPORT_LIMIT,projectReportedD1DailyUsage} from '../ops/d1-daily-usage-projection.mjs';
import {gateError} from './private-files.mjs';
const fail=v=>{if(!v)gateError('preclaim_d1_daily_report_candidate_unverified');};
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const exact=(v,k)=>object(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const positive=v=>Number.isSafeInteger(v)&&v>0;
const nat=v=>Number.isSafeInteger(v)&&v>=0&&!Object.is(v,-0);
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$(?![\s\S])/.test(v);
const hash=b=>createHash('sha256').update(b).digest('hex');
const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n');
const HOUR=3600000,DAY=86400,REQUEST_LIMIT=65536,REPORT_LIMIT=1048576;
const METRICS=['d1RowsRead','d1RowsWritten','accountD1RowsRead','accountD1RowsWritten'];
function supplied(wrapper,limit){
 fail(exact(wrapper,['bytes','sha256']));const {bytes,sha256}=wrapper;
 fail(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=limit&&digest(sha256));
 // Snapshot before any asynchronous original source check. Canonical
 // prospective representation only, never the actual native wire bytes.
 const snapshot=Buffer.from(bytes);fail(hash(snapshot)===sha256);
 const value=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(snapshot));
 fail(pretty(value).equals(snapshot));return {value,sha256};
}
function iso(second){
 fail(nat(second)&&Number.isSafeInteger(second*1000));
 const date=new Date(second*1000).toISOString();
 fail(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/.test(date));return date;
}
function utcSpelling(value,canonical){
 return [canonical,canonical.replace('.000Z','.00Z'),canonical.replace('.000Z','.0Z'),canonical.replace('.000Z','Z')].includes(value);
}
function windowOf(r,binding,referenceMs,reportSha){
 fail(exact(r,['schemaVersion','role','binding','method','path','query','requestedAt','observedAt','responseStatus','reportSha256'])&&
  r.schemaVersion===1&&r.role==='preclaim_d1_daily_report_request'&&same(r.binding,binding)&&r.method==='GET'&&
  r.path==='/accounts/'+binding.target.accountId+'/d1/insights/databases'&&r.responseStatus===200&&r.reportSha256===reportSha&&
  exact(r.query,['since','until','order_by','limit'])&&r.query.order_by==='rows_read'&&r.query.limit===D1_DAILY_REPORT_LIMIT&&
  positive(r.requestedAt)&&positive(r.observedAt)&&r.observedAt>=r.requestedAt);
 const end=r.requestedAt,start=Math.floor(end/DAY)*DAY,referenceSecond=Math.floor(referenceMs/1000);
 const since=iso(start),until=iso(end);iso(r.observedAt);iso(referenceSecond);
 fail(start<end&&Math.floor(referenceSecond/DAY)*DAY===start&&Math.floor(r.observedAt/DAY)*DAY===start&&
  r.observedAt<=referenceSecond&&referenceMs-end*1000<=HOUR&&r.query.since===since&&r.query.until===until);
 return {start,end,since,until,observedAt:r.observedAt};
}
function reportEnvelope(v,w){
 fail(exact(v,['success','errors','messages','result','result_info'])&&v.success===true&&
  Array.isArray(v.errors)&&v.errors.length===0&&Array.isArray(v.messages)&&v.messages.length===0&&
  Array.isArray(v.result)&&v.result.length>0&&v.result.length<D1_DAILY_REPORT_LIMIT&&
  exact(v.result_info,['count','order_by','query_window'])&&exact(v.result_info.query_window,['from','to'])&&
  utcSpelling(v.result_info.query_window.from,w.since)&&utcSpelling(v.result_info.query_window.to,w.until)&&
  v.result.every(row=>exact(row,['database_id','database_name','queries','rows_read','rows_written'])&&typeof row.database_id==='string'));
}
export async function verifyPreclaimD1DailyReportCandidate({coordinator,custody,sourceRoot,referenceMs,requestReceipt,reportResponse,...extra}={}){
 try{
  fail(Object.keys(extra).length===0&&isVerifiedRetainedCustody(custody)&&typeof sourceRoot==='string'&&sourceRoot.length>0&&positive(referenceMs));
  const c=readUnclaimedBackgroundControlReceiptCandidates(coordinator),b=JSON.parse(c.beforeBytes),a=JSON.parse(c.afterBytes),binding=b.binding;
  fail(c.effectAuthority===false&&c.quiescenceVerified===false&&same(binding,a.binding)&&
   same(binding.target,custody.target)&&binding.targetDigest===custody.targetDigest&&
   same(binding.source,{...custody.source,bytesDigest:custody.release.bytesDigest,recordDigest:custody.recordDigest})&&
   same(binding.custodyResultReceipt,custody.resultReceipt)&&referenceMs>=c.capturedAt&&referenceMs-c.observedAt<=HOUR);
  const r=supplied(requestReceipt,REQUEST_LIMIT),n=supplied(reportResponse,REPORT_LIMIT);
  const inputDigests=[r.sha256,n.sha256,c.beforeDigest,c.afterDigest];
  fail(inputDigests.every(digest)&&new Set(inputDigests).size===inputDigests.length);
  const w=windowOf(r.value,binding,referenceMs,n.sha256);reportEnvelope(n.value,w);
  const identities=await readOriginalD1IdentityProjection({custody,sourceRoot});
  fail(identities.disposition==='original_d1_identity_projection_only'&&identities.targetDigest===binding.targetDigest&&identities.sourceCommit===binding.source.commit);
  const {stagingDatabase,peerDatabase}=identities;
  // A case alias of an original owned identity must not become a different
  // database (or hide a changed name). Preserve all unrelated valid rows.
  for(const row of n.value.result)for(const db of [stagingDatabase,peerDatabase]){
   if(row.database_id.toLowerCase()===db.id)fail(row.database_id===db.id&&row.database_name===db.name);
  }
  const projected=projectReportedD1DailyUsage({envelope:n.value,selectedDatabase:stagingDatabase,peerDatabase,start:w.start,end:w.end});
  const {values}=projected;
  fail(projected.disposition==='reported_partial_values'&&exact(values,METRICS)&&METRICS.every(k=>values[k]===null||nat(values[k]))&&
   METRICS.some(k=>values[k]!==null));
  const bytes=pretty({schemaVersion:1,role:'preclaim_d1_daily_partial_report',binding,beforeReceiptDigest:c.beforeDigest,afterReceiptDigest:c.afterDigest,
   requestReceiptSha256:r.sha256,reportResponseSha256:n.sha256,requestedAt:w.end,windowStart:w.start,windowEnd:w.end,observedAt:w.observedAt,
   values}),sha=hash(bytes);
  fail(bytes.length<=REQUEST_LIMIT&&!inputDigests.includes(sha));
  // No measured-complete quota slot is linked. Partial reported values
  // are neither actual meter coverage nor safe upper bounds.
  return {disposition:'d1_daily_partial_report_candidate_only',dailyReportReceiptBytes:bytes,dailyReportReceiptDigest:sha,
   values,actualRoleAssociation:'not_evaluated',actualRequestOrigin:'not_evaluated',actualNativeOrigin:'not_evaluated',
   actualCoverage:'not_evaluated',actualMeasurement:'not_evaluated',currentness:'not_evaluated',knownQuotaCount:0,
   ownerReviewVerified:false,headroomQualified:false,quiescenceVerified:false,activationReady:false,effectAuthority:false};
 }catch{gateError('preclaim_d1_daily_report_candidate_unverified');}
}
