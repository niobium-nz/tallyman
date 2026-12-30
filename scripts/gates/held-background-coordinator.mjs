// Source-only candidate assembly; no default adapter, wait, storage or authority.
import {isDeepStrictEqual as same} from 'node:util';
import {isVerifiedRetainedCustody} from './original-custody-rehydrate.mjs';
import {heldPreclaimReadiness,isVerifiedHeldPreclaimReadiness} from './held-preclaim-readiness.mjs';
import {readControllerReportedStart,requireControllerReportedStepStarted} from './controller-provenance.mjs';
import {acquireHeldBackgroundCandidate,proposeHeldBackgroundObservation} from './held-background-observation.mjs';
import {gateError} from './private-files.mjs';

const fail=v=>{if(!v)gateError('held_background_coordinator_unverified');};
const M=60000;
const positive=v=>Number.isSafeInteger(v)&&v>0;
const captured=new WeakMap();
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
  let value;try{value=await heldPreclaimReadiness({custody,env,api:fixedApi,ghFetch,load});}catch{gateError('held_background_coordinator_unverified');}
  const at=sample();
  fail(isVerifiedHeldPreclaimReadiness(value)&&at.wall-from.wall<=2*M&&at.mono-from.mono<=2*M);
  const timing=readControllerReportedStart(value.controller);
  if(timing!==null)requireControllerReportedStepStarted({controller:value.controller,atMs:at.wall});
  return {value,at,timing};
 };
 const identical=(a,b)=>{
  fail(a.value!==b.value&&a.value.controller!==b.value.controller&&same(a.value,b.value)&&same(a.timing,b.timing));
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
  let v;try{v=await acquireHeldBackgroundCandidate({custody,before:before.value,after:after.value,beforeAt:before.at.wall,afterAt:after.at.wall,
   token:env.CLOUDFLARE_API_TOKEN,fetcher,...acquisitionClock});}catch{gateError('held_background_coordinator_unverified');}
  fail(paired===undefined&&Buffer.isBuffer(v.rawBytes)&&v.rawBytes.length>0&&v.rawBytes.length<=32*1024**2&&v.quiescenceVerified===false&&v.effectAuthority===false);
  sample();return v;
 };
 await delay(2*M);
 const first=await acquire();
 await delay(2*M);
 const second=await acquire();
 const derive=now=>proposeHeldBackgroundObservation({custody,before:before.value,after:after.value,
  beforeAt:before.at.wall,afterAt:after.at.wall,firstRaw:first.rawBytes,secondRaw:second.rawBytes,now});
 let observation;try{observation=derive(sample().wall);}catch{gateError('held_background_coordinator_unverified');}
 const final=await read();identical(before,final);identical(after,final);
 fail(final.at.wall-second.capturedAt<=2*M&&final.at.wall>=second.capturedAt);
 let checked;try{checked=derive(final.at.wall);}catch{gateError('held_background_coordinator_unverified');}
 fail(same(observation,checked)&&checked.firstRawDigest===first.rawDigest&&checked.secondRawDigest===second.rawDigest&&checked.quiescenceVerified===false&&checked.effectAuthority===false);
 const value=Object.freeze({disposition:'held_background_coordinator_candidate_only',observation:checked,
  beforeCompletedAt:before.at.wall,afterCompletedAt:after.at.wall,finalCompletedAt:final.at.wall,
  beforeMonotonicElapsedMs:before.at.mono-start.mono,afterMonotonicElapsedMs:after.at.mono-start.mono,monotonicElapsedMs:final.at.mono-start.mono,
  firstAcquisitionElapsedMs:first.monotonicElapsedMs,secondAcquisitionElapsedMs:second.monotonicElapsedMs,
  clockProvenance:'supplied_read_wait_query_brackets_only',finalReadback:'same_candidate_controls_and_native_identity',
  continuousHold:'not_evaluated',physicalBacklog:'not_evaluated',actualIngestionFinality:'not_evaluated',ownerReviewVerified:false,headroomQualified:false,quiescenceVerified:false,effectAuthority:false});
 captured.set(value,{firstRaw:Buffer.from(first.rawBytes),secondRaw:Buffer.from(second.rawBytes)});return value;
}
/** Private raw copies for future independent retention review; never a store. */
export function readHeldBackgroundCoordinatorCaptures(value){
 const v=captured.get(value);fail(v);
 return {firstRaw:Buffer.from(v.firstRaw),secondRaw:Buffer.from(v.secondRaw)};
}
