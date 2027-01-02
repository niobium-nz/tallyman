// Pure, supplied-clock historical background observation candidate. No native
// default client, wait, storage, current quiescence or permission to mutate.
import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {isVerifiedRetainedCustody} from './original-custody-rehydrate.mjs';
import {isVerifiedHeldPreclaimReadiness,isVerifiedUnclaimedPreclaimReadback} from './held-preclaim-readiness.mjs';
import {readControllerReportedStart,requireControllerReportedStepStarted,sameVerifiedGateController,readPreclaimReportedStart,sameVerifiedPreclaimNative} from './controller-provenance.mjs';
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
const pageState=()=>({events:new Map(),invocations:new Map(),count:undefined});
function appendPage(state,page,window,version,cutoff,finalPage){
 const {events,invocations}=state;
  const b=page?.result?.events;
  fail(page?.success===true&&page.result?.run?.status==='COMPLETED'&&telemetryIngestionEnvelopeConsistent(page,{positiveOnly:true})&&nat(b?.count)&&b.count<=10000&&(state.count===undefined||state.count===b.count)&&Array.isArray(b.events)&&b.events.length<=2000);
  strictPageMetadata(page,window,finalPage);
  state.count=b.count;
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
 fail(events.size<=state.count&&(finalPage||b.events.length>0&&events.size<state.count));
}
function finishPages({events,invocations,count}){
 fail(events.size===count);
 for(const e of events.values())if(e.$metadata.type==='cf-worker-log'){
  const inv=invocations.get(e.$metadata.requestId);fail(inv&&inv.$workers.eventType===e.$workers.eventType);
 }
}
function raw(bytes,window,version,cutoff,now){
 fail(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=32*1024**2);
 let v;try{v=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{gateError('held_background_candidate_unverified');}
 fail(pretty(v).equals(bytes)&&exact(v,['schemaVersion','source','window','queryStartedAt','capturedAt','pages'])&&v.schemaVersion===1&&v.source==='cloudflare_worker_background_logs_candidate'&&same(v.window,window)&&
  ms(v.queryStartedAt)&&ms(v.capturedAt)&&v.queryStartedAt>=window.to+2*M&&v.queryStartedAt<=window.to+10*M&&v.capturedAt>=v.queryStartedAt&&v.capturedAt-v.queryStartedAt<=3*M&&v.capturedAt<=now&&Array.isArray(v.pages)&&v.pages.length>=1&&v.pages.length<=5);
 const state=pageState();
 for(const [i,page] of v.pages.entries())appendPage(state,page,window,version,cutoff,i===v.pages.length-1);
 finishPages(state);
 const {events,invocations}=state;
 return {v,events:[...events.entries()].sort(([a],[b])=>a.localeCompare(b)),invocationCount:invocations.size};
}
/** Two independently genuine closed held readbacks and supplied reference
 * clocks. The window deliberately includes all versions of this Worker; no
 * version filter is allowed in its proposed query selector. An unexpected
 * observed version refuses rather than silently excluding older activity. */
function exactWindow({custody,before,after,beforeAt,afterAt,now,...extra}={}){
 fail(Object.keys(extra).length===0&&isVerifiedRetainedCustody(custody)&&isVerifiedHeldPreclaimReadiness(before)&&isVerifiedHeldPreclaimReadiness(after)&&before!==after&&before.controller!==after.controller&&same(before,after)&&
  before.targetDigest===custody.targetDigest&&same(before.target,custody.target)&&before.recordDigest===custody.recordDigest&&same(before.custodyResultReceipt,custody.resultReceipt)&&same(before.source,{...custody.source,bytesDigest:custody.release.bytesDigest})&&
  ms(beforeAt)&&ms(afterAt)&&ms(now)&&afterAt-beforeAt>32*M&&afterAt-beforeAt<=60*M&&now>=afterAt&&now-beforeAt<=75*M);
 // First supplied reference is the completed initial controls readback.
 // 15m documented Cron propagation plus 15m background invocation wall
 // limit, then a strictly later quiet tail. No guaranteed Queue propagation.
 const cutoff=beforeAt+30*M,window={workerName:custody.target.workerName,handlers:[...handlers],allVersions:true,from:beforeAt,to:afterAt};
 const x=readControllerReportedStart(before.controller),y=readControllerReportedStart(after.controller);
 fail(x!==null&&same(x,y)&&sameVerifiedGateController(before.controller,after.controller));
 requireControllerReportedStepStarted({controller:before.controller,atMs:beforeAt});requireControllerReportedStepStarted({controller:after.controller,atMs:afterAt});
 return {window,cutoff,timing:x};
}
export function proposeHeldBackgroundObservation({custody,before,after,beforeAt,afterAt,firstRaw,secondRaw,now,...extra}={}){
 fail(Object.keys(extra).length===0);
 const {window,cutoff,timing:x}=exactWindow({custody,before,after,beforeAt,afterAt,now});
 return proposeWindow({custody,before,window,cutoff,timing:x,firstRaw,secondRaw,now});
}

function proposeWindow({custody,before,window,cutoff,timing:x,firstRaw,secondRaw,now}){
 const a=raw(firstRaw,window,before.source.versionId,cutoff,now),b=raw(secondRaw,window,before.source.versionId,cutoff,now);
 fail(b.v.queryStartedAt>=a.v.capturedAt+2*M&&now-b.v.capturedAt<=2*M&&same(a.events,b.events));
 return Object.freeze({disposition:'background_candidate_only',targetDigest:custody.targetDigest,sourceCommit:before.source.commit,versionId:before.source.versionId,
  from:window.from,to:window.to,quietTailFrom:cutoff,firstCapturedAt:a.v.capturedAt,secondCapturedAt:b.v.capturedAt,
  firstRawDigest:hash(firstRaw),secondRawDigest:hash(secondRaw),observedBackgroundInvocations:b.invocationCount,
  invocationInterval:'not_evaluated',logCorrelation:'native_request_id_only',reportedStartTiming:'reported_lower_bound_matched_only',clockProvenance:'supplied_reference_only',actualIngestionFinality:'not_evaluated',physicalBacklog:'not_evaluated',quiescenceVerified:false,effectAuthority:false});
}
// Separate prospective unclaimed brand guard; not a selector for the held
// entry point. The supplied clock bounds do not establish acquisition time.
function exactUnclaimedWindow({custody,before,after,beforeAt,afterAt,now,...extra}={}){
 fail(Object.keys(extra).length===0&&isVerifiedRetainedCustody(custody)&&isVerifiedUnclaimedPreclaimReadback(before)&&isVerifiedUnclaimedPreclaimReadback(after)&&
  before!==after&&same(before,after)&&sameVerifiedPreclaimNative(before.controller,after.controller)&&
  before.targetDigest===custody.targetDigest&&same(before.target,custody.target)&&before.recordDigest===custody.recordDigest&&same(before.custodyResultReceipt,custody.resultReceipt)&&
  same(before.source,{...custody.source,bytesDigest:custody.release.bytesDigest})&&ms(beforeAt)&&ms(afterAt)&&ms(now)&&
  afterAt-beforeAt>32*M&&afterAt-beforeAt<=60*M&&now>=afterAt&&now-beforeAt<=75*M);
 const timing=readPreclaimReportedStart(before.controller);
 fail(timing!==null&&same(timing,readPreclaimReportedStart(after.controller))&&beforeAt>=timing.stepStartedAtMs&&afterAt>=timing.stepStartedAtMs);
 return {window:{workerName:custody.target.workerName,handlers:[...handlers],allVersions:true,from:beforeAt,to:afterAt},cutoff:beforeAt+30*M,timing};
}
export function proposeUnclaimedBackgroundObservation({custody,before,after,beforeAt,afterAt,firstRaw,secondRaw,now,...extra}={}){
 fail(Object.keys(extra).length===0);
 const {window,cutoff,timing}=exactUnclaimedWindow({custody,before,after,beforeAt,afterAt,now});
 return Object.freeze({...proposeWindow({custody,before,window,cutoff,timing,firstRaw,secondRaw,now}),disposition:'unclaimed_background_candidate_only'});
}


const MAX_BODY=8*1024**2,MAX_CAPTURE=32*1024**2;
// Same <=16 bounded token scan as startup-sql-diagnostic.mjs. JSON duplicate
// keys are ambiguous. Scan the already syntax-validated bounded
// JSON token stream, distinguishing object keys from value strings.
function noDuplicateKeys(text) {
 const tokens=text.match(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]|[^\s{}\[\]:,"]+/gs)??[];
 let i=0;
 function value(depth){
  fail(depth<=16&&i<tokens.length);
  const token=tokens[i++];
  if(token==='{'){
   const seen=new Set();
   if(tokens[i]==='}'){i++;return;}
   for(;;){
    const key=JSON.parse(tokens[i++]);fail(typeof key==='string'&&!seen.has(key));seen.add(key);
    fail(tokens[i++]===':');value(depth+1);
    if(tokens[i]==='}'){i++;break;}
    fail(tokens[i++]===',');
   }
  }else if(token==='['){
   if(tokens[i]===']'){i++;return;}
   for(;;){value(depth+1);if(tokens[i]===']'){i++;break;}fail(tokens[i++]===',');}
  }
 }
 value(0);fail(i===tokens.length);
}

async function boundedPage(response,remaining,sample,abort){
 fail(response?.status===200&&response.redirected===false&&typeof response.body?.getReader==='function');
 const reader=response.body.getReader(),chunks=[];let size=0;
 try{
  while(true){
   const {done,value}=await reader.read();sample();
   if(done)break;
   fail(value instanceof Uint8Array);
   size+=value.byteLength;fail(size<=MAX_BODY&&size<=remaining);
   chunks.push(Buffer.from(value));
  }
 }catch{abort.abort();try{void reader.cancel().catch(()=>{});}catch{/* preserve categorical refusal */}gateError('held_background_candidate_unverified');}
 finally{reader.releaseLock();}
 let page;try{
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(Buffer.concat(chunks));
  page=JSON.parse(text);
  noDuplicateKeys(text); // inspect original wire tokens before normalized page use
 }catch{gateError('held_background_candidate_unverified');}
 return {page,size};
}
/** Source-only one-query acquisition helper. Dependencies are all explicit:
 * no implicit credential, external fetcher, wait, or current admission.
 * Clocks are supplied bracket references, not independent native timing. */
export async function acquireHeldBackgroundCandidate({custody,before,after,beforeAt,afterAt,token,fetcher,wallNow,monotonicNow,...extra}={}){
 fail(Object.keys(extra).length===0&&typeof token==='string'&&token.length>0&&token.length<=4096&&token.trim()===token&&!/[\u0000-\u001f\u007f]/.test(token)&&
  typeof fetcher==='function'&&typeof wallNow==='function'&&typeof monotonicNow==='function');
 return acquireWindow({custody,before,wallNow,monotonicNow,windowAt:now=>exactWindow({custody,before,after,beforeAt,afterAt,now}),
  queryPrefix:'tallyman-private-held-background-',request:(endpoint,init)=>fetcher(endpoint,{...init,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}})});
}
// Explicit separately supplied telemetry transport; no token or authorization
// header is accepted by this wrapper. The actual separately reviewed adapter
// integration is unavailable; an injected adapter must not hide credentials
// from a writer process to obtain native-only authority.
export async function acquireUnclaimedBackgroundCandidate({custody,before,after,beforeAt,afterAt,telemetryFetch,wallNow,monotonicNow,...extra}={}){
 fail(Object.keys(extra).length===0&&[telemetryFetch,wallNow,monotonicNow].every(v=>typeof v==='function'));
 const value=await acquireWindow({custody,before,wallNow,monotonicNow,windowAt:now=>exactUnclaimedWindow({custody,before,after,beforeAt,afterAt,now}),
  queryPrefix:'tallyman-private-unclaimed-background-',request:(endpoint,init)=>telemetryFetch(endpoint,{...init,headers:{'Content-Type':'application/json'}})});
 return Object.freeze({...value,disposition:'unclaimed_background_acquisition_candidate_only'});
}
async function acquireWindow({custody,before,wallNow,monotonicNow,windowAt,queryPrefix,request}){
 const clocks=()=>{try{return [wallNow(),monotonicNow()];}catch{gateError('held_background_candidate_unverified');}};
 const [startingWall,startingMono]=clocks();
 fail(ms(startingWall)&&Number.isFinite(startingMono)&&startingMono>=0);
 const {window,cutoff}=windowAt(startingWall);
 fail(startingWall>=window.to+2*M&&startingWall<=window.to+10*M);
 let lastWall=startingWall,lastMono=startingMono;
 const sample=()=>{
  const [wall,mono]=clocks();
  fail(ms(wall)&&Number.isFinite(mono)&&wall>=lastWall&&mono>=lastMono&&wall-startingWall<=3*M&&mono-startingMono<=3*M&&
   Math.abs((wall-startingWall)-(mono-startingMono))<=1000);
  lastWall=wall;lastMono=mono;return wall;
 };
 const accountId=custody.target.accountId;fail(/^[a-f0-9]{32}$(?![\s\S])/.test(accountId));
 const endpoint='https://api.cloudflare.com/client/v4/accounts/'+accountId+'/workers/observability/telemetry/query';
 const pages=[],state=pageState(),queryId=queryPrefix+randomUUID();let cursor,bytes=0;
 for(let i=0;i<5;i++){
  sample();
  const body={queryId,timeframe:{from:window.from,to:window.to},view:'events',dry:true,limit:2000,
   ...(cursor?{offset:cursor,offsetDirection:'next'}:{}),parameters:{filterCombination:'and',filters:[
    {key:'$workers.scriptName',operation:'eq',type:'string',value:window.workerName},
    {key:'$workers.eventType',operation:'in',type:'string',value:handlers.join(',')}
   ]}};
  const pageWall=lastWall,pageMono=lastMono,abort=new AbortController(),signal=AbortSignal.any([abort.signal,AbortSignal.timeout(30000)]);
  const pageSample=()=>{sample();fail(!signal.aborted&&lastWall-pageWall<=30000&&lastMono-pageMono<=30000);};
  try{
   const response=await request(endpoint,{method:'POST',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',
    signal,body:JSON.stringify(body)});
   pageSample();
   const decoded=await boundedPage(response,MAX_CAPTURE-bytes,pageSample,abort);bytes+=decoded.size;pageSample();
   const b=decoded.page?.result?.events;
   fail(nat(b?.count)&&Array.isArray(b.events)&&b.events.length<=2000&&b.count<=10000);
   const final=state.events.size+b.events.length===b.count;
   appendPage(state,decoded.page,window,before.source.versionId,cutoff,final);
   pages.push(decoded.page);
   if(final)break;
   fail(i<4&&b.events.length>0);
   cursor=b.events.at(-1).$metadata.id; // already validated exact unique ID; never use response cursor
  }catch{abort.abort();gateError('held_background_candidate_unverified');}
 }
 finishPages(state);
 const capturedAt=sample();
 const rawBytes=pretty({schemaVersion:1,source:'cloudflare_worker_background_logs_candidate',window,queryStartedAt:startingWall,capturedAt,pages});
 raw(rawBytes,window,before.source.versionId,cutoff,capturedAt); // exact unchanged pure verifier
 return Object.freeze({disposition:'background_acquisition_candidate_only',rawBytes,rawDigest:hash(rawBytes),queryStartedAt:startingWall,capturedAt,
  monotonicElapsedMs:lastMono-startingMono,clockProvenance:'supplied_bracket_only',actualIngestionFinality:'not_evaluated',physicalBacklog:'not_evaluated',quiescenceVerified:false,effectAuthority:false});
}
