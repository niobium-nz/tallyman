// Pure supplied request/native-page candidate correlation. No actual producer,
// capture, request, query, private storage, finality, admission or effect.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {readUnclaimedBackgroundControlReceiptCandidates} from './held-background-coordinator.mjs';
import {verifyPreclaimQuiescenceCandidateLinks} from './preclaim-quiescence-candidate-links.mjs';
import {telemetryIngestionEnvelopeConsistent,telemetryIngestionEventConsistent} from './telemetry-ingestion.mjs';
import {gateError} from './private-files.mjs';
const fail=v=>{if(!v)gateError('preclaim_ingestion_witness_candidate_unverified');};
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const exact=(v,k)=>object(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$(?![\s\S])/.test(v);
const hash=b=>createHash('sha256').update(b).digest('hex');
const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n');
const ms=v=>Number.isSafeInteger(v)&&v>0;
const nat=v=>Number.isSafeInteger(v)&&v>=0&&!Object.is(v,-0);
const identity=v=>typeof v==='string'&&v.length>0&&v.length<=512&&v.trim()===v&&!/[\u0000-\u001f\u007f]/u.test(v);
const utc=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
// The shared ingestion guard checks the event/metadata/worker envelopes,
// but not these separately recognized nested native metadata objects.
// Preserve its clean/unit-sampling semantics at those boundaries as well.
const cleanNested=v=>object(v)&&!Object.hasOwn(v,'error')&&
 (!Object.hasOwn(v,'errors')||Array.isArray(v.errors)&&v.errors.length===0)&&
 (!Object.hasOwn(v,'truncated')||v.truncated===false)&&(!Object.hasOwn(v,'sampleInterval')||v.sampleInterval===1);
const HEADER='x-tallyman-observation-id',URL='https://staging.tallyman.niobium.co.nz/api/v1/status';
const M=60000,REQUEST_LIMIT=65536,NATIVE_LIMIT=8*1024**2;
function parsed(bytes,sha,limit){
 fail(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=limit&&digest(sha)&&hash(bytes)===sha);
 const v=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes));
 fail(pretty(v).equals(bytes));return v;
}
function supplied(wrapper,limit){
 fail(exact(wrapper,['bytes','sha256']));return parsed(wrapper.bytes,wrapper.sha256,limit);
}
function statusReceipt(r,binding,window){
 fail(exact(r,['schemaVersion','role','binding','method','url','correlationId','requestStartedAtMs','requestCompletedAtMs','responseStatus','statusBody'])&&
  r.schemaVersion===1&&r.role==='preclaim_ingestion_request'&&same(r.binding,binding)&&r.method==='GET'&&r.url===URL&&
  typeof r.correlationId==='string'&&/^[a-f0-9]{32}$(?![\s\S])/.test(r.correlationId)&&r.correlationId!=='0'.repeat(32)&&
  ms(r.requestStartedAtMs)&&ms(r.requestCompletedAtMs)&&r.requestStartedAtMs>=window.fromMs&&r.requestCompletedAtMs<=window.toMs&&
  r.requestCompletedAtMs>r.requestStartedAtMs&&r.requestCompletedAtMs-r.requestStartedAtMs<=10000&&r.responseStatus===200&&
  typeof r.statusBody==='string'&&Buffer.byteLength(r.statusBody)<=16384);
 const status=JSON.parse(r.statusBody);
 fail(JSON.stringify(status)===r.statusBody&&exact(status,['service','scansEnabled','applicationVersion','schemaVersion','checkedAt','unknownJobs','unfinishedScans','staleBusinesses','lastDispatcherAt'])&&
  status.service==='paused'&&status.scansEnabled===false&&status.applicationVersion===binding.source.commit&&status.schemaVersion==='3'&&
  ['unknownJobs','unfinishedScans','staleBusinesses'].every(k=>Object.is(status[k],0))&&utc(status.checkedAt)&&
  Math.abs(Date.parse(status.checkedAt)-r.requestCompletedAtMs)<=300000&&(status.lastDispatcherAt===null||utc(status.lastDispatcherAt)));
}
// Existing strict event-view metadata restrictions, scoped to one complete
// supplied invocation page. No selector/client, clocks, retry or acquisition.
function onePage(page,window){
 fail(page?.success===true&&page.result?.run?.status==='COMPLETED'&&telemetryIngestionEnvelopeConsistent(page,{positiveOnly:true}));
 const r=page.result,run=r.run,b=r.events,primary=[page,r,run,b],layers=[...primary];
 fail(b.count===1&&Array.isArray(b.events)&&b.events.length===1);
 for(const v of primary)for(const k of ['statistics','result_info'])if(v[k]!==null&&Object.hasOwn(v,k))layers.push(v[k]);
 for(const v of layers)fail(object(v)&&!Object.hasOwn(v,'error')&&(!Object.hasOwn(v,'success')||v.success===true)&&
  (!Object.hasOwn(v,'messages')||Array.isArray(v.messages)&&v.messages.length===0)&&
  (!Object.hasOwn(v,'has_more')||v.has_more===false)&&(!Object.hasOwn(v,'hasMore')||v.hasMore===false)&&
  !['cursor','next_cursor','nextCursor','next_page','nextPage','offset','offsetDirection','page','total_pages','totalPages','total_count','totalCount','event_count','eventCount','returned_count','returnedCount','per_page','perPage'].some(k=>Object.hasOwn(v,k))&&
  (v===b||!Object.hasOwn(v,'count')));
 if(Object.hasOwn(run,'timeframe'))fail(same(run.timeframe,{from:window.fromMs,to:window.toMs}));
 if(Object.hasOwn(b,'series'))for(const series of b.series){
  fail(!Object.hasOwn(series,'error'));
  for(const datum of series.data){
   const a=datum.aggregates,hasCount=Object.hasOwn(datum,'count'),hasOld=a&&Object.hasOwn(a,'_count');
   fail(!Object.hasOwn(datum,'error')&&(!a||cleanNested(a))&&
    (!hasCount||datum.count<=b.count)&&(!hasOld||a._count<=b.count)&&(!hasCount||!hasOld||datum.count===a._count));
  }
 }
 return b.events[0];
}
function nativeReceipt(v,r,binding,window,finalAt){
 fail(exact(v,['schemaVersion','role','binding','window','queryStartedAtMs','capturedAtMs','page'])&&
  v.schemaVersion===1&&v.role==='preclaim_ingestion_native_capture'&&same(v.binding,binding)&&same(v.window,window)&&
  ms(v.queryStartedAtMs)&&ms(v.capturedAtMs)&&v.queryStartedAtMs>=window.toMs+2*M&&v.queryStartedAtMs<=window.toMs+10*M&&
  v.capturedAtMs>=v.queryStartedAtMs&&v.capturedAtMs-v.queryStartedAtMs<=3*M&&v.capturedAtMs<=finalAt);
 const e=onePage(v.page,window),m=e?.$metadata,w=e?.$workers;
 fail(telemetryIngestionEventConsistent(e)&&object(m)&&object(w)&&identity(m.id)&&identity(m.requestId)&&m.id!==m.requestId&&
  m.type==='cf-worker-event'&&m.level!=='error'&&!Object.hasOwn(e,'error')&&!Object.hasOwn(m,'error')&&!Object.hasOwn(w,'error')&&
  (!Object.hasOwn(e,'$cloudflare')||e.$cloudflare===null||!Object.hasOwn(e.$cloudflare,'error'))&&
  w.scriptName===window.workerName&&w.scriptVersion?.id===binding.source.versionId&&w.eventType==='fetch'&&w.outcome==='ok'&&
  (!Object.hasOwn(w,'requestId')||w.requestId===m.requestId)&&ms(e.timestamp)&&e.timestamp>=r.requestStartedAtMs&&e.timestamp<=r.requestCompletedAtMs);
 const native=w.event,req=native?.request,res=native?.response;
 fail([native,req,res].every(cleanNested)&&
  req.url===URL&&req.method==='GET'&&res.status===200&&res.status===r.responseStatus&&object(req.headers));
 // Only the proposed fictional lowercase scalar header shape. The actual
 // native shape, normalization and survival are not established. Do not
 // substitute Ray/trace/time/status, fold aliases, or export other headers.
 const keys=Object.keys(req.headers).filter(k=>k.toLowerCase()===HEADER);
 fail(keys.length===1&&keys[0]===HEADER&&req.headers[HEADER]===r.correlationId);
 return {requestId:m.requestId,eventId:m.id};
}
export function verifyPreclaimIngestionWitnessCandidate({coordinator,quiescenceBytes,quiescenceSha256,requestReceipt,nativeCapture,...extra}={}){
 try{
  fail(Object.keys(extra).length===0);
  const links=verifyPreclaimQuiescenceCandidateLinks({coordinator,quiescenceBytes,quiescenceSha256});
  fail(links.disposition==='six_candidate_links_only'&&links.effectAuthority===false&&links.quiescenceVerified===false);
  const q=parsed(quiescenceBytes,quiescenceSha256,65536),c=readUnclaimedBackgroundControlReceiptCandidates(coordinator),
   b=JSON.parse(c.beforeBytes),a=JSON.parse(c.afterBytes),binding=b.binding;
  fail(same(binding,a.binding)&&same(binding,q.binding));
  const observation=coordinator.observation,fromMs=observation.quietTailFrom,toMs=observation.to;
  fail(ms(fromMs)&&ms(toMs)&&fromMs>=c.observedAt&&fromMs<toMs&&toMs===a.observation.completedAtMs&&c.capturedAt===a.finalObservation.completedAtMs);
  const r=supplied(requestReceipt,REQUEST_LIMIT),n=supplied(nativeCapture,NATIVE_LIMIT);
  fail(requestReceipt.sha256!==nativeCapture.sha256);
  statusReceipt(r,binding,{fromMs,toMs});
  const window={workerName:binding.target.workerName,allVersions:true,handler:'fetch',eventType:'cf-worker-event',
   fromMs,toMs,headerName:HEADER,correlationId:r.correlationId};
  const native=nativeReceipt(n,r,binding,window,c.capturedAt);
  const bytes=pretty({schemaVersion:1,role:'ingestion_witness',binding,beforeReceiptDigest:c.beforeDigest,afterReceiptDigest:c.afterDigest,
   requestReceiptSha256:requestReceipt.sha256,nativeCaptureSha256:nativeCapture.sha256,correlationSha256:hash(r.correlationId),
   nativeRequestIdSha256:hash(native.requestId),nativeEventIdSha256:hash(native.eventId)}),sha=hash(bytes);
  fail(bytes.length<=REQUEST_LIMIT&&q.ingestionWitnessDigest===sha&&
   !['beforeReceiptDigest','afterReceiptDigest','firstRawDigest','secondRawDigest','ledgerDigest','queueConfigDigest','workerConfigDigest'].some(k=>q[k]===sha)&&
   ![requestReceipt.sha256,nativeCapture.sha256].includes(sha));
  return {disposition:'ingestion_witness_candidate_only',ingestionWitnessReceiptBytes:bytes,ingestionWitnessReceiptDigest:sha,quiescenceSha256,
   suppliedIngestionCandidateLinkMatches:true,suppliedPositiveInvocationCount:1,actualRoleAssociation:'not_evaluated',
   actualRequestOrigin:'not_evaluated',actualNativeCaptureOrigin:'not_evaluated',actualHeaderShape:'not_evaluated',
   actualIngestionFinality:'not_evaluated',actualLedger:'not_evaluated',physicalBacklog:'not_evaluated',continuousHold:'not_evaluated',
   currentness:'not_evaluated',ownerReviewVerified:false,headroomQualified:false,quiescenceVerified:false,effectAuthority:false};
 }catch{gateError('preclaim_ingestion_witness_candidate_unverified');}
}
