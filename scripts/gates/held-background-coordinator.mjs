// Source-only candidate assembly; no default adapter, wait, storage or authority.
import {isDeepStrictEqual as same} from 'node:util';
import {createHash} from 'node:crypto';
import {isVerifiedRetainedCustody} from './original-custody-rehydrate.mjs';
import {heldPreclaimReadiness,isVerifiedHeldPreclaimReadiness,unclaimedPreclaimReadback,isVerifiedUnclaimedPreclaimReadback} from './held-preclaim-readiness.mjs';
import {readControllerReportedStart,requireControllerReportedStepStarted,sameVerifiedGateController,readPreclaimReportedStart,sameVerifiedPreclaimNative} from './controller-provenance.mjs';
import {acquireHeldBackgroundCandidate,proposeHeldBackgroundObservation,acquireUnclaimedBackgroundCandidate,proposeUnclaimedBackgroundObservation} from './held-background-observation.mjs';
import {gateError} from './private-files.mjs';

const fail=v=>{if(!v)gateError('held_background_coordinator_unverified');};
const M=60000;
const positive=v=>Number.isSafeInteger(v)&&v>0;
const captured=new WeakMap(),unclaimedCaptured=new WeakMap();
export const isUnclaimedBackgroundCoordinatorCandidate=v=>unclaimedCaptured.has(v);
export const isHeldBackgroundCoordinatorCandidate=v=>captured.has(v);
/** Exact read/wait/query/read sequence, only with explicitly supplied adapters.
 * Supplied clocks bracket completed reads and waits but cannot prove continuous
 * hold, physical emptiness, actual ingestion, or owner/headroom qualification. */
export async function coordinateHeldBackgroundCandidate({custody,env,api,ghFetch,load,fetcher,wait,wallNow,monotonicNow,...extra}={}){
 fail(Object.keys(extra).length===0&&isVerifiedRetainedCustody(custody)&&env&&
  typeof env.CLOUDFLARE_API_TOKEN==='string'&&env.CLOUDFLARE_API_TOKEN.length>0&&env.CLOUDFLARE_API_TOKEN.length<=4096&&env.CLOUDFLARE_API_TOKEN.trim()===env.CLOUDFLARE_API_TOKEN&&!/[\u0000-\u001f\u007f]/.test(env.CLOUDFLARE_API_TOKEN)&&env.CLOUDFLARE_ACCOUNT_ID===custody.target.accountId&&
  env.TARGET_ENVIRONMENT==='staging'&&env.TALLYMAN_STAGING_GATE_HOLD==='held-v1'&&env.GITHUB_JOB==='epoch-claim'&&
  api&&typeof api.get==='function'&&typeof api.list==='function'&&typeof api.request==='function'&&
  [ghFetch,load,fetcher,wait,wallNow,monotonicNow].every(v=>typeof v==='function'));
 const originalEnv=env;env=Object.freeze({...env});
 const fixedApi=Object.freeze({get:api.get.bind(api),list:api.list.bind(api),request:api.request.bind(api)});
 const unchanged=()=>fail(same({...originalEnv},env));
 return coordinateWindow({unchanged,wait,wallNow,monotonicNow,readFacts:()=>heldPreclaimReadiness({custody,env,api:fixedApi,ghFetch,load}),
  verifyRead:(value,at)=>{
   fail(isVerifiedHeldPreclaimReadiness(value));const timing=readControllerReportedStart(value.controller);
   fail(timing!==null);requireControllerReportedStepStarted({controller:value.controller,atMs:at.wall});return timing;
  },sameNative:sameVerifiedGateController,
  acquire:args=>acquireHeldBackgroundCandidate({custody,token:env.CLOUDFLARE_API_TOKEN,fetcher,...args}),
  propose:args=>proposeHeldBackgroundObservation({custody,...args}),
  disposition:'held_background_coordinator_candidate_only',store:captured});
}
// Only the two fixed wrappers construct these private closures. A caller
// cannot select a mode, verifier, timing policy, query or result brand.
async function coordinateWindow({unchanged,wait,wallNow,monotonicNow,readFacts,verifyRead,sameNative,acquire:acquireRaw,propose,disposition,store}){
 const clocks=()=>{try{return {wall:wallNow(),mono:monotonicNow()};}catch{gateError('held_background_coordinator_unverified');}};
 const start=clocks();fail(positive(start.wall)&&Number.isFinite(start.mono)&&start.mono>=0);
 let last=start;
 const sample=()=>{
  unchanged();const current=clocks();
  fail(positive(current.wall)&&Number.isFinite(current.mono)&&current.wall>=last.wall&&current.mono>=last.mono&&
   current.wall-start.wall<=75*M&&current.mono-start.mono<=75*M&&
   Math.abs((current.wall-start.wall)-(current.mono-start.mono))<=1000);
  last=current;return current;
 };
 // No injected readiness function may manufacture a brand. The exact source
 // implementation internally re-verifies native identity and repeated controls.
 const read=async()=>{
  const from=sample();
  let value;try{value=await readFacts();}catch{gateError('held_background_coordinator_unverified');}
  const at=sample();
  fail(at.wall-from.wall<=2*M&&at.mono-from.mono<=2*M);
  const timing=verifyRead(value,at);
  return {value,at,timing};
 };
 const identical=(a,b)=>{
  fail(a.value!==b.value&&a.value.controller!==b.value.controller&&same(a.value,b.value)&&same(a.timing,b.timing)&&sameNative(a.value.controller,b.value.controller));
 };
 const delay=async(duration)=>{
  const from=sample(),signal=AbortSignal.timeout(duration+M);
  try{await wait(duration,signal);}catch{gateError('held_background_coordinator_unverified');}
  const to=sample();
  fail(!signal.aborted&&to.wall-from.wall>=duration&&to.mono-from.mono>=duration&&
   to.wall-from.wall<=duration+M&&to.mono-from.mono<=duration+M);
 };
 const before=await read();
 await delay(33*M);
 const after=await read();identical(before,after);
 fail(after.at.wall-before.at.wall>32*M&&after.at.wall-before.at.wall<=60*M&&
  after.at.mono-before.at.mono>32*M&&after.at.mono-before.at.mono<=60*M);
 // Acquisition reads the wall and monotonic clocks as a pair. Share the same
 // global bracket so a rollback between reads, waits and query pages refuses.
 let paired;
 const acquisitionClock={
  wallNow:()=>{fail(paired===undefined);paired=sample();return paired.wall;},
  monotonicNow:()=>{fail(paired!==undefined);const mono=paired.mono;paired=undefined;return mono;}
 };
 const acquire=async()=>{
  let v;try{v=await acquireRaw({before:before.value,after:after.value,beforeAt:before.at.wall,afterAt:after.at.wall,...acquisitionClock});}catch{gateError('held_background_coordinator_unverified');}
  fail(paired===undefined&&Buffer.isBuffer(v.rawBytes)&&v.rawBytes.length>0&&v.rawBytes.length<=32*1024**2&&v.quiescenceVerified===false&&v.effectAuthority===false);
  sample();return v;
 };
 await delay(2*M);
 const first=await acquire();
 await delay(2*M);
 const second=await acquire();
 const derive=now=>propose({before:before.value,after:after.value,
  beforeAt:before.at.wall,afterAt:after.at.wall,firstRaw:first.rawBytes,secondRaw:second.rawBytes,now});
 let observation;try{observation=derive(sample().wall);}catch{gateError('held_background_coordinator_unverified');}
 const final=await read();identical(before,final);identical(after,final);
 fail(final.at.wall-second.capturedAt<=2*M&&final.at.wall>=second.capturedAt);
 let checked;try{checked=derive(final.at.wall);}catch{gateError('held_background_coordinator_unverified');}
 fail(same(observation,checked)&&checked.firstRawDigest===first.rawDigest&&checked.secondRawDigest===second.rawDigest&&checked.quiescenceVerified===false&&checked.effectAuthority===false);
 const value=Object.freeze({disposition,observation:checked,
  beforeCompletedAt:before.at.wall,afterCompletedAt:after.at.wall,finalCompletedAt:final.at.wall,
  beforeMonotonicElapsedMs:before.at.mono-start.mono,afterMonotonicElapsedMs:after.at.mono-start.mono,monotonicElapsedMs:final.at.mono-start.mono,
  firstAcquisitionElapsedMs:first.monotonicElapsedMs,secondAcquisitionElapsedMs:second.monotonicElapsedMs,
  clockProvenance:'supplied_read_wait_query_brackets_only',finalReadback:'same_candidate_controls_and_native_identity',
  continuousHold:'not_evaluated',physicalBacklog:'not_evaluated',actualIngestionFinality:'not_evaluated',ownerReviewVerified:false,headroomQualified:false,quiescenceVerified:false,effectAuthority:false});
 const retained={firstRaw:Buffer.from(first.rawBytes),secondRaw:Buffer.from(second.rawBytes)};
 // Only the distinct unclaimed fixture/source candidate keeps the three
 // already genuine frozen readbacks. No extra read, wait, query or brand.
 if(store===unclaimedCaptured)retained.controls={before,after,final,start};
 store.set(value,retained);return value;
}
/** Private raw copies for future independent retention review; never a store. */
export function readHeldBackgroundCoordinatorCaptures(value){
 const v=captured.get(value);fail(v);
 return {firstRaw:Buffer.from(v.firstRaw),secondRaw:Buffer.from(v.secondRaw)};
}

// Prospective native-only preclaim context and separately authorized read
// adapters. No real credential, default transport or wait is created here.
export async function coordinateUnclaimedBackgroundCandidate({custody,nativeEnv,api,ghFetch,load,ownerClient,telemetryFetch,wait,wallNow,monotonicNow,...extra}={}){
 try{
  fail(Object.keys(extra).length===0&&isVerifiedRetainedCustody(custody)&&nativeEnv&&typeof nativeEnv==='object'&&!Array.isArray(nativeEnv)&&
   nativeEnv.TARGET_ENVIRONMENT==='staging'&&nativeEnv.TALLYMAN_STAGING_GATE_HOLD==='unclaimed-v1'&&nativeEnv.GITHUB_JOB==='preclaim'&&
   api&&['get','list','request'].every(k=>typeof api[k]==='function')&&ownerClient&&typeof ownerClient==='object'&&!Array.isArray(ownerClient)&&
   [ghFetch,load,telemetryFetch,wait,wallNow,monotonicNow].every(v=>typeof v==='function'));
  const snapshot=Object.freeze({...nativeEnv}),identity=Object.freeze({...ownerClient}),methods={get:api.get,list:api.list,request:api.request};
  const fixedApi=Object.freeze({get:methods.get.bind(api),list:methods.list.bind(api),request:methods.request.bind(api)});
  const unchanged=()=>fail(same({...nativeEnv},snapshot)&&same({...ownerClient},identity)&&Object.entries(methods).every(([k,v])=>api[k]===v));
  return await coordinateWindow({unchanged,wait,wallNow,monotonicNow,
   readFacts:()=>unclaimedPreclaimReadback({custody,nativeEnv:snapshot,api:fixedApi,ghFetch,load,ownerClient:identity}),
   verifyRead:(value,at)=>{
    fail(isVerifiedUnclaimedPreclaimReadback(value));const timing=readPreclaimReportedStart(value.controller);
    fail(timing!==null&&at.wall>=timing.stepStartedAtMs);return timing;
   },sameNative:sameVerifiedPreclaimNative,
   acquire:args=>acquireUnclaimedBackgroundCandidate({custody,telemetryFetch,...args}),
   propose:args=>proposeUnclaimedBackgroundObservation({custody,...args}),
   disposition:'unclaimed_background_coordinator_candidate_only',store:unclaimedCaptured});
 }catch{gateError('unclaimed_background_coordinator_unverified');}
}
export function readUnclaimedBackgroundCoordinatorCaptures(value){
 const v=unclaimedCaptured.get(value);fail(v);
 return {firstRaw:Buffer.from(v.firstRaw),secondRaw:Buffer.from(v.secondRaw)};
}

// Pure candidate-only private projection. No new acquisition, retention,
// serialized brand, historical role association or effect authority.
// The sole input must be the genuine completed unclaimed coordinator object.
const readbackFactFields=Object.freeze(['controls','counts','phases','months','rows','originalReleaseRaw','stableQueue','bindings','logging']);
const receiptHash=bytes=>createHash('sha256').update(bytes).digest('hex');
const receiptBytes=value=>{
 const bytes=Buffer.from(JSON.stringify(value,null,2)+'\n');
 fail(bytes.length>0&&bytes.length<=8*1024**2);return bytes;
};
function controlObservation(read,start){
 const v=read.value;
 fail(isVerifiedUnclaimedPreclaimReadback(v)&&
  positive(read.at.wall)&&Number.isFinite(read.at.mono)&&read.at.mono>=start.mono&&
  readPreclaimReportedStart(v.controller)!==null&&same(read.timing,readPreclaimReportedStart(v.controller))&&
  positive(read.timing.stepStartedAtMs)&&read.at.wall>=read.timing.stepStartedAtMs&&
  readbackFactFields.every(k=>Object.hasOwn(v,k))&&Array.isArray(v.rows)&&v.rows.length===0);
 return {completedAtMs:read.at.wall,monotonicElapsedMs:read.at.mono-start.mono,
  reportedStepStartedAtMs:read.timing.stepStartedAtMs,
  facts:Object.fromEntries(readbackFactFields.map(k=>[k,structuredClone(v[k])]))};
}
export function readUnclaimedBackgroundControlReceiptCandidates(value){
 const record=unclaimedCaptured.get(value);fail(record?.controls&&value.effectAuthority===false&&value.quiescenceVerified===false);
 const {before,after,final,start}=record.controls,v=before.value;
 fail([before,after,final].every(x=>isVerifiedUnclaimedPreclaimReadback(x.value))&&
  new Set([before.value,after.value,final.value]).size===3&&
  same(v,after.value)&&same(v,final.value)&&
  sameVerifiedPreclaimNative(v.controller,after.value.controller)&&sameVerifiedPreclaimNative(v.controller,final.value.controller)&&
  sameVerifiedPreclaimNative(after.value.controller,final.value.controller));
 const b=controlObservation(before,start),a=controlObservation(after,start),f=controlObservation(final,start);
 fail(same(b.facts,a.facts)&&same(b.facts,f.facts)&&
  b.completedAtMs===value.beforeCompletedAt&&a.completedAtMs===value.afterCompletedAt&&f.completedAtMs===value.finalCompletedAt&&
  b.monotonicElapsedMs===value.beforeMonotonicElapsedMs&&a.monotonicElapsedMs===value.afterMonotonicElapsedMs&&f.monotonicElapsedMs===value.monotonicElapsedMs&&
  b.completedAtMs===value.observation.from&&a.completedAtMs===value.observation.to&&
  b.reportedStepStartedAtMs===a.reportedStepStartedAtMs&&a.reportedStepStartedAtMs===f.reportedStepStartedAtMs);
 const c=v.controller;
 const binding={target:structuredClone(v.target),targetDigest:v.targetDigest,
  source:{...structuredClone(v.source),recordDigest:v.recordDigest},custodyResultReceipt:structuredClone(v.custodyResultReceipt),
  hold:'unclaimed-v1',markerRowsDigest:receiptHash(Buffer.from('[]')),
  controller:{commit:c.commit,runId:c.runId,runAttempt:c.runAttempt,repositoryId:c.repositoryId}};
 const beforeBytes=receiptBytes({schemaVersion:1,role:'before_readback',binding,observation:b});
 const afterBytes=receiptBytes({schemaVersion:1,role:'after_readback',binding,observation:a,finalObservation:f});
 const beforeDigest=receiptHash(beforeBytes),afterDigest=receiptHash(afterBytes);fail(beforeDigest!==afterDigest);
 // Both are fresh defensive copies of exact proposed candidate bytes.
 // No retained five-record field is populated; no slot is associated.
 return {disposition:'control_receipt_candidates_only',beforeBytes,afterBytes,beforeDigest,afterDigest,
  observedAt:b.completedAtMs,capturedAt:f.completedAtMs,clockProvenance:'supplied_read_wait_query_brackets_only',
  continuousHold:'not_evaluated',physicalBacklog:'not_evaluated',actualIngestionFinality:'not_evaluated',
  ownerReviewVerified:false,headroomQualified:false,quiescenceVerified:false,effectAuthority:false};
}
