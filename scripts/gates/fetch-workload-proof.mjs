// Pure private capture projection only. No acquisition, gate, or actual cold proof.
import {isDeepStrictEqual as same} from 'node:util';
import {capturedEvents,normalizeInvocations} from './collect.mjs';
import {sha256} from './evaluate.mjs';
import {gateError} from './private-files.mjs';
import {mentionsLogMarker} from './log-marker-text.mjs';

const EVENT='tallyman_fetch_workload';
const scenarios=new Set(['fetch_cold_auth','fetch_protected_assets','fetch_max_grid']);
const routes=['status','businesses','keywords','history','grid','api_other','asset'];
const jwks=['response_200_observed','attempted_without_200','not_observed','ambiguous_concurrent','not_instrumented'];
const outcomes=['ok','canceled','exception','unknown','killSwitch','daemonDown','exceededCpu','exceededMemory','loadShed','responseStreamDisconnected','scriptNotFound','internalError','exceededWallTime','aborted'];
const nativeNullOmissions=['gridSize','gridPoints','gridMeasured','historyRows'];
const nativeOmissionRoutes=new Set(['businesses','api_other','status','asset']);
const customTypes=new Set(['cf-worker-log','cf-worker']);
const fields=['event','schemaVersion','firstHandledEvent','remoteJwks','route','responseStatus','assetBindingCompleted','assetCache','gridSize','gridPoints','gridMeasured','historyRows','d1Statements','d1RowsRead','d1RowsWritten'];
const obj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const exact=(v,k)=>obj(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const check=(v,c='fetch_workload_invalid')=>{if(!v)gateError(c);};
const nat=v=>Number.isSafeInteger(v)&&v>=0&&!Object.is(v,-0);
const status=v=>Number.isInteger(v)&&v>=100&&v<=599;
const identity=v=>typeof v==='string'&&v.length>0&&v.length<=256&&v.trim()===v&&!/[\u0000-\u001f\u007f]/.test(v);
const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n');
function rawCapture(bytes,hash){
 check(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=32*1024**2&&typeof hash==='string'&&/^[a-f0-9]{64}$(?![\s\S])/.test(hash)&&sha256(bytes)===hash,'fetch_workload_raw_mismatch');
 let raw;
 try{raw=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes));}catch{gateError('fetch_workload_raw_mismatch');}
 check(exact(raw,['source','capturedAt','scenario','pages'])&&pretty(raw).equals(bytes),'fetch_workload_raw_mismatch');
 return raw;
}
function sourceRecord(source,type){
 // The actual staged REST capture exposes structured custom events as
 // cf-worker. Never treat that classifier as a native invocation.
 if(type==='cf-worker')check(obj(source),'fetch_workload_invalid_record');
 let v=source;
 if(typeof source==='string'){
  try{v=JSON.parse(source);}catch{check(!mentionsLogMarker(source,EVENT),'fetch_workload_invalid_record');return null;}
  if(obj(v)&&v.event===EVENT)check(JSON.stringify(v)===source,'fetch_workload_invalid_record');
 }else check(obj(source),'fetch_workload_invalid_record');
 if(!obj(v)||v.event!==EVENT){
  check(!mentionsLogMarker(source,EVENT)&&!JSON.stringify(v)?.includes(EVENT),'fetch_workload_unsupported_record');return null;
 }
 // The observed structured wire shape removes all four null route-inapplicable
 // fields together. Restore ONLY those producer-proven nulls on the four
 // observed routes. Grid/history values, D1 counters, partial omission,
 // unknown routes and legacy text wrappers are never inferred.
 if(type==='cf-worker'&&nativeOmissionRoutes.has(v.route)&&exact(v,fields.filter(k=>!nativeNullOmissions.includes(k)))){
  v={...v,...Object.fromEntries(nativeNullOmissions.map(k=>[k,null]))};
 }
 check(exact(v,fields)&&v.schemaVersion===1&&typeof v.firstHandledEvent==='boolean'&&jwks.includes(v.remoteJwks)&&routes.includes(v.route)&&status(v.responseStatus)&&
  typeof v.assetBindingCompleted==='boolean'&&['hit','miss','other','unknown'].includes(v.assetCache)&&nat(v.d1Statements)&&v.d1Statements<=3&&
  ((v.d1RowsRead===null&&v.d1RowsWritten===null&&v.d1Statements>0)||(nat(v.d1RowsRead)&&nat(v.d1RowsWritten)))&&
  (v.d1Statements!==0||v.d1RowsRead===0&&v.d1RowsWritten===0),'fetch_workload_invalid_record');
 const grid=[v.gridSize,v.gridPoints,v.gridMeasured];
 check(grid.every(x=>x===null)||v.route==='grid'&&[3,5,7,9].includes(v.gridSize)&&nat(v.gridPoints)&&v.gridPoints>0&&v.gridPoints<=v.gridSize**2&&nat(v.gridMeasured)&&v.gridMeasured<=v.gridPoints,'fetch_workload_invalid_record');
 check(v.historyRows===null||v.route==='history'&&nat(v.historyRows)&&v.historyRows<=50,'fetch_workload_invalid_record');
 const statementLimit={status:1,businesses:1,keywords:3,history:2,grid:3,api_other:0,asset:0};
 check(v.d1Statements<=statementLimit[v.route]&&
  (v.route==='asset'?!v.assetBindingCompleted?v.assetCache==='unknown':true:!v.assetBindingCompleted&&v.assetCache==='unknown'),'fetch_workload_invalid_record');
 return Object.fromEntries(fields.slice(2).map(k=>[k,v[k]]));
}
function inspectEvent(event,scenario){
 const m=event?.$metadata,w=event?.$workers;
 check(obj(m)&&obj(w)&&(m.type==='cf-worker-event'||customTypes.has(m.type))&&identity(m.id)&&identity(m.requestId)&&w.scriptName===scenario.workerName&&
  w.scriptVersion?.id===scenario.versionId&&w.eventType==='fetch'&&Number.isSafeInteger(event.timestamp)&&event.timestamp>=scenario.from&&event.timestamp<=scenario.to&&
  (!Object.hasOwn(w,'requestId')||w.requestId===m.requestId),'fetch_workload_identity_mismatch');
 // Error strings are never projected; presence alone records a failure.
 return Object.hasOwn(m,'error')||Object.hasOwn(w,'error')||Object.hasOwn(event,'error')||m.level==='error'||Object.hasOwn(w,'outcome')&&w.outcome!=='ok';
}
function nativeStatus(event){
 const e=event.$workers.event;
 if(e===undefined||e===null)return null;
 check(obj(e),'fetch_workload_native_status_invalid');
 if(!Object.hasOwn(e,'response')||e.response===null)return null;
 check(obj(e.response),'fetch_workload_native_status_invalid');
 if(!Object.hasOwn(e.response,'status'))return null;
 check(status(e.response.status),'fetch_workload_native_status_invalid');return e.response.status;
}
// Keep the two max-grid scenario route observations separate; a history-only
// capture cannot stand in for the 9x9 workload (nor vice versa).
function representative(id,w){
 if(id==='fetch_cold_auth')return w.responseStatus===200&&w.d1Statements===1&&w.remoteJwks==='response_200_observed'&&w.firstHandledEvent&&w.route==='status'?'module_first_jwks_response':null;
 if(id==='fetch_protected_assets')return [200,304].includes(w.responseStatus)&&w.route==='asset'&&w.assetBindingCompleted?'asset_binding':null;
 if(w.responseStatus!==200)return null;
 if(w.route==='history'&&w.d1Statements===2&&w.historyRows!==null)return 'bounded_history';
 if(w.route==='grid'&&w.d1Statements===3&&w.gridSize===9&&w.gridPoints===81&&w.gridMeasured!==null)return 'grid_9x9';
 return null;
}
/** Exact canonical private raw bytes + digest, never a caller-provided parsed
 * object or summary. Correlate only documented metadata.requestId. */
export function deriveFetchWorkload(rawBytes,{rawProofSha256,now=Date.now()}={}){
 const raw=rawCapture(rawBytes,rawProofSha256),events=capturedEvents(raw,now),scenario=raw.scenario;
 check(scenarios.has(scenario.id),'fetch_workload_scenario_required');
 normalizeInvocations(events,scenario); // count all native invocations, no success filter
 const invocations=new Map();
 for(const e of events){
  const error=inspectEvent(e,scenario);
  if(e.$metadata.type!=='cf-worker-event')continue;
  const id=e.$metadata.requestId;check(!invocations.has(id),'fetch_workload_duplicate_invocation');
  const w=e.$workers;
  check(nat(w.cpuTimeMs)&&typeof w.wallTimeMs==='number'&&Number.isFinite(w.wallTimeMs)&&w.wallTimeMs>=0&&!Object.is(w.wallTimeMs,-0),'fetch_workload_invalid_metrics');
  invocations.set(id,{invocation:e,nativeError:error,logErrorCount:0,log:null,value:null});
 }
 for(const e of events){
  if(!customTypes.has(e.$metadata.type))continue;
  const entry=invocations.get(e.$metadata.requestId);check(entry,'fetch_workload_unmatched_log');
  if(inspectEvent(e,scenario))entry.logErrorCount++;
  const value=sourceRecord(e.source,e.$metadata.type);
  if(!value){
   check(!mentionsLogMarker(e.$metadata.message,EVENT)&&!JSON.stringify(e.$metadata.message)?.includes(EVENT),'fetch_workload_unsupported_record');continue;
  }
  check(entry.log===null,'fetch_workload_duplicate_record');
  entry.log=e;entry.value=value;
 }
 const seriesErrorReported=raw.pages.some(p=>p.result.events.series?.some(s=>s.data.some(b=>(b.errors??0)>0))===true);
 const rows=[];
 for(const [requestId,{invocation,nativeError,logErrorCount,log,value}] of invocations){
  const w=invocation.$workers,http=nativeStatus(invocation);
  check(!value||http===null||value.responseStatus===http,'fetch_workload_status_mismatch');
  const outcome=outcomes.includes(w.outcome)?w.outcome:'other';
  const failed=nativeError||logErrorCount>0||http!==null&&http>=400||value!==null&&value.responseStatus>=400||value!==null&&value.d1RowsWritten!==null&&value.d1RowsWritten>0;
  const complete=value!==null&&http!==null&&!failed&&value.remoteJwks!=='not_instrumented'&&value.d1RowsRead!==null;
  // Incomplete representative facts never become a candidate merely because
  // counters or a successful HTTP response happened to be present.
  const kind=complete&&!seriesErrorReported?representative(scenario.id,value):null;
  rows.push({id:sha256(requestId),invocationEventSha256:sha256(invocation.$metadata.id),workloadEventSha256:log?sha256(log.$metadata.id):null,
   at:invocation.timestamp,workloadAt:log?log.timestamp:null,cpuMs:w.cpuTimeMs,wallMs:w.wallTimeMs,outcome,nativeStatus:http,nativeError,logErrorCount,
   observation:value,correlation:complete?'complete_observation':'incomplete_observation',
   representativeCandidate:kind!==null,representativeKind:kind,platformCold:'not_evaluated'});
 }
 rows.sort((a,b)=>a.id.localeCompare(b.id));
 const summary={invocations:rows.length,completeObservations:rows.filter(r=>r.correlation==='complete_observation').length,
  missingWorkload:rows.filter(r=>r.observation===null).length,failedInvocations:rows.filter(r=>r.nativeError||r.logErrorCount>0||r.nativeStatus!==null&&r.nativeStatus>=400||r.observation!==null&&(r.observation.responseStatus>=400||(r.observation.d1RowsWritten??0)>0)).length,
  reportedModuleFirstEvents:rows.filter(r=>r.observation?.firstHandledEvent===true).length,reportedJwks200Observations:rows.filter(r=>r.observation?.remoteJwks==='response_200_observed').length,
  correlatedJwks200Observations:seriesErrorReported?0:rows.filter(r=>r.correlation==='complete_observation'&&r.observation?.remoteJwks==='response_200_observed').length,
  moduleFirstJwksCandidates:rows.filter(r=>r.representativeKind==='module_first_jwks_response').length,assetBindingCandidates:rows.filter(r=>r.representativeKind==='asset_binding').length,
  grid9x9Candidates:rows.filter(r=>r.representativeKind==='grid_9x9').length,boundedHistoryCandidates:rows.filter(r=>r.representativeKind==='bounded_history').length,
  representativeCandidates:rows.filter(r=>r.representativeCandidate).length,seriesErrorReported};
 return {schemaVersion:1,operation:'verify_fetch_workload',scope:'private_capture_observation_only',rawProofSha256,scenarioId:scenario.id,
  workerName:scenario.workerName,versionId:scenario.versionId,from:scenario.from,to:scenario.to,expectedInvocations:scenario.expectedInvocations,
  coverage:summary.completeObservations===rows.length&&!seriesErrorReported?'complete_observation':'incomplete_observation',
  summary,invocations:rows,platformCold:'not_evaluated',physicalNetwork:'not_evaluated',actualProvenance:'not_evaluated',gateAcceptance:'not_evaluated',effectAuthority:false};
}
/** Re-derive exact bytes and every row; this is receipt equality, not admission. */
export function verifyFetchWorkload(rawBytes,receipt,options){
 check(same(deriveFetchWorkload(rawBytes,options),receipt),'fetch_workload_receipt_mismatch');return true;
}
