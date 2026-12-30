// Pure, supplied-clock historical background observation candidate. No native
// client, wait, storage, current quiescence or any permission to mutate.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {isVerifiedRetainedCustody} from './original-custody-rehydrate.mjs';
import {isVerifiedHeldPreclaimReadiness} from './held-preclaim-readiness.mjs';
import {readControllerReportedStart,requireControllerReportedStepStarted} from './controller-provenance.mjs';
import {telemetryIngestionEnvelopeConsistent,telemetryIngestionEventConsistent} from './telemetry-ingestion.mjs';
import {gateError} from './private-files.mjs';
const fail=v=>{if(!v)gateError('held_background_candidate_unverified');};
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const ms=v=>Number.isSafeInteger(v)&&v>0;
const nat=v=>Number.isSafeInteger(v)&&v>=0&&!Object.is(v,-0);
const text=v=>typeof v==='string'&&v.length>0&&v.length<=512&&v.trim()===v&&!/[\u0000-\u001f\u007f]/u.test(v);
const M=60000,hash=v=>createHash('sha256').update(v).digest('hex');
const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n');
const handlers=Object.freeze(['scheduled','cron','queue']);
// The documented matching-event total is events.count; response cursor,
// page and alternate count aliases have no established semantics in this
// fixed event view. Do not infer completeness from undocumented fields.
function strictPageMetadata(page,window,finalPage){
 const r=page.result,run=r.run,b=r.events,primary=[page,r,run,b],layers=[...primary];
 for(const v of primary)for(const k of ['statistics','result_info'])if(v[k]!==null&&Object.hasOwn(v,k))layers.push(v[k]);
 for(const v of layers){
  fail(v&&typeof v==='object'&&!Array.isArray(v)&&!Object.hasOwn(v,'error')&&
   (!Object.hasOwn(v,'success')||v.success===true)&&(!Object.hasOwn(v,'messages')||Array.isArray(v.messages)&&v.messages.length===0)&&
   (!Object.hasOwn(v,'has_more')||v.has_more===false&&finalPage)&&(!Object.hasOwn(v,'hasMore')||v.hasMore===false&&finalPage)&&
   !['cursor','next_cursor','nextCursor','next_page','nextPage','offset','offsetDirection','page','total_pages','totalPages','total_count','totalCount','event_count','eventCount','returned_count','returnedCount','per_page','perPage'].some(k=>Object.hasOwn(v,k))&&
   (v===b||!Object.hasOwn(v,'count')));
 }
 if(Object.hasOwn(run,'timeframe'))fail(same(run.timeframe,{from:window.from,to:window.to}));
 if(Object.hasOwn(b,'series'))for(const series of b.series){
  fail(!Object.hasOwn(series,'error'));
  for(const datum of series.data){
   const a=datum.aggregates,hasCount=Object.hasOwn(datum,'count'),hasOld=a&&Object.hasOwn(a,'_count');
   fail(!Object.hasOwn(datum,'error')&&(!a||!Object.hasOwn(a,'error'))&&
     (!hasCount||datum.count<=b.count)&&(!hasOld||a._count<=b.count)&&(!hasCount||!hasOld||datum.count===a._count));
  }
 }
}
function raw(bytes,window,version,cutoff,now){
 fail(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=32*1024**2);
 let v;try{v=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{gateError('held_background_candidate_unverified');}
 fail(pretty(v).equals(bytes)&&exact(v,['schemaVersion','source','window','queryStartedAt','capturedAt','pages'])&&v.schemaVersion===1&&v.source==='cloudflare_worker_background_logs_candidate'&&same(v.window,window)&&
  ms(v.queryStartedAt)&&ms(v.capturedAt)&&v.queryStartedAt>=window.to+2*M&&v.queryStartedAt<=window.to+10*M&&v.capturedAt>=v.queryStartedAt&&v.capturedAt-v.queryStartedAt<=3*M&&v.capturedAt<=now&&Array.isArray(v.pages)&&v.pages.length>=1&&v.pages.length<=5);
 const events=new Map(),invocations=new Map();let count;
 for(const [i,page] of v.pages.entries()){
  const b=page?.result?.events;
  fail(page?.success===true&&page.result?.run?.status==='COMPLETED'&&telemetryIngestionEnvelopeConsistent(page,{positiveOnly:true})&&nat(b?.count)&&b.count<=10000&&(count===undefined||count===b.count)&&Array.isArray(b.events)&&b.events.length<=2000);
  strictPageMetadata(page,window,i===v.pages.length-1);
  count=b.count;
  for(const e of b.events){
   const m=e?.$metadata,w=e?.$workers;
   fail(telemetryIngestionEventConsistent(e)&&text(m?.id)&&text(m.requestId)&&!events.has(m.id)&&['cf-worker-event','cf-worker-log'].includes(m.type)&&
    !Object.hasOwn(e,'error')&&!Object.hasOwn(m,'error')&&m.level!=='error'&&w&&
    !Object.hasOwn(w,'error')&&(!Object.hasOwn(e,'$cloudflare')||e.$cloudflare===null||!Object.hasOwn(e.$cloudflare,'error'))&&
    (!Object.hasOwn(w,'outcome')||w.outcome==='ok')&&w.scriptName===window.workerName&&w.scriptVersion?.id===version&&handlers.includes(w.eventType)&&
    (!Object.hasOwn(w,'requestId')||w.requestId===m.requestId)&&ms(e.timestamp)&&e.timestamp>=window.from&&e.timestamp<cutoff);
   events.set(m.id,e);
   if(m.type==='cf-worker-event'){
    fail(!invocations.has(m.requestId)&&w.outcome==='ok'&&nat(w.cpuTimeMs)&&Number.isFinite(w.wallTimeMs)&&w.wallTimeMs>=0&&w.wallTimeMs<=15*M&&e.timestamp+w.wallTimeMs<cutoff);
    invocations.set(m.requestId,e);
   }
  }
  fail(events.size<=count&&(i===v.pages.length-1||b.events.length>0&&events.size<count));
 }
 fail(events.size===count);
 for(const e of events.values())if(e.$metadata.type==='cf-worker-log'){
  const inv=invocations.get(e.$metadata.requestId);fail(inv&&inv.$workers.eventType===e.$workers.eventType);
 }
 return {v,events:[...events.entries()].sort(([a],[b])=>a.localeCompare(b)),invocationCount:invocations.size};
}
/** Two independently genuine closed held readbacks and supplied reference
 * clocks. The window deliberately includes all versions of this Worker; no
 * version filter is allowed in its proposed query selector. An unexpected
 * observed version refuses rather than silently excluding older activity. */
export function proposeHeldBackgroundObservation({custody,before,after,beforeAt,afterAt,firstRaw,secondRaw,now,...extra}={}){
 fail(Object.keys(extra).length===0&&isVerifiedRetainedCustody(custody)&&isVerifiedHeldPreclaimReadiness(before)&&isVerifiedHeldPreclaimReadiness(after)&&before!==after&&before.controller!==after.controller&&same(before,after)&&
  before.targetDigest===custody.targetDigest&&same(before.target,custody.target)&&before.recordDigest===custody.recordDigest&&same(before.custodyResultReceipt,custody.resultReceipt)&&same(before.source,{...custody.source,bytesDigest:custody.release.bytesDigest})&&
  ms(beforeAt)&&ms(afterAt)&&ms(now)&&afterAt-beforeAt>32*M&&afterAt-beforeAt<=60*M&&now>=afterAt&&now-beforeAt<=75*M);
 // First supplied reference is the completed initial controls readback.
 // 15m documented Cron propagation plus 15m background invocation wall
 // limit, then a strictly later quiet tail. No guaranteed Queue propagation.
 const cutoff=beforeAt+30*M,window={workerName:custody.target.workerName,handlers:[...handlers],allVersions:true,from:beforeAt,to:afterAt};
 const a=raw(firstRaw,window,before.source.versionId,cutoff,now),b=raw(secondRaw,window,before.source.versionId,cutoff,now);
 fail(b.v.queryStartedAt>=a.v.capturedAt+2*M&&now-b.v.capturedAt<=2*M&&same(a.events,b.events));
 const x=readControllerReportedStart(before.controller),y=readControllerReportedStart(after.controller);
 fail(same(x,y));
 if(x!==null){requireControllerReportedStepStarted({controller:before.controller,atMs:beforeAt});requireControllerReportedStepStarted({controller:after.controller,atMs:afterAt});}
 return Object.freeze({disposition:'background_candidate_only',targetDigest:custody.targetDigest,sourceCommit:before.source.commit,versionId:before.source.versionId,
  from:window.from,to:window.to,quietTailFrom:cutoff,firstCapturedAt:a.v.capturedAt,secondCapturedAt:b.v.capturedAt,
  firstRawDigest:hash(firstRaw),secondRawDigest:hash(secondRaw),observedBackgroundInvocations:b.invocationCount,
  invocationInterval:'not_evaluated',logCorrelation:'native_request_id_only',reportedStartTiming:x===null?'unavailable':'reported_lower_bound_matched_only',clockProvenance:'supplied_reference_only',actualIngestionFinality:'not_evaluated',physicalBacklog:'not_evaluated',quiescenceVerified:false,effectAuthority:false});
}
