// Source-only deterministic pilot observation verifier. No query, workflow,
// effect, synthetic proof of quiescence or authorization to start a capture.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {capturedEvents,normalizeInvocations} from './collect.mjs';
import {prepareFixtureControl} from './activation.mjs';
import {gateError} from './private-files.mjs';
import {mentionsLogMarker} from './log-marker-text.mjs';
const fail=(v,code='pilot_window_unverified')=>{if(!v)gateError(code);};
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const hash=b=>createHash('sha256').update(b).digest('hex');
const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n');
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$(?![\s\S])/.test(v);
const seconds=v=>Number.isSafeInteger(v)&&v>0&&v<=Math.floor(Number.MAX_SAFE_INTEGER/1000);
const identity=v=>typeof v==='string'&&v.length>0&&v.length<=512;
function parsed(bytes,limit){
 fail(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=limit);
 let v;try{v=JSON.parse(bytes);}catch{gateError('pilot_window_unverified');}
 fail(pretty(v).equals(bytes));return v;
}
const jobKeys=['id','scan_id','config_id','keyword_id','point_index','state','paid_attempts','claim_token','started_at','finished_at','outcome','rank','provider_task_id','provider_cost_microusd','error_code'];
const payloadKeys=['event','schemaVersion','profile','applicationVersion','benchmarkUntil','at','kind','completed','batchSize',
 'jobId','scanId','publicationId','deliveryId','attemptId','armId','dropId','ackId','providerCalls','outcomeSaved','resultState','errorCode','reason'];
function payload(source){
 let v=source;if(typeof v==='string'){try{v=JSON.parse(v);}catch{fail(!mentionsLogMarker(source,'tallyman_queue_workload'));return null;}}
 if(v?.event!=='tallyman_queue_workload'){fail(!mentionsLogMarker(source,'tallyman_queue_workload')&&!JSON.stringify(v)?.includes('tallyman_queue_workload'));return null;}
 if(typeof source==='string')fail(JSON.stringify(v)===source);
 fail(exact(v,payloadKeys)&&v.schemaVersion===1&&v.profile==='near_limit'&&v.kind==='provider_result'&&v.completed===true&&
  v.batchSize===1&&v.providerCalls===1&&v.outcomeSaved===true&&v.resultState==='succeeded'&&v.errorCode===null&&v.reason===null&&
  v.armId===null&&v.dropId===null&&v.ackId===null&&seconds(v.at)&&[v.jobId,v.scanId,v.publicationId,v.deliveryId,v.attemptId].every(identity));
 return v;
}
/**
 * Caller supplies exact retained raw, canonical prepared/activation/stop/pause
 * receipts, complete fixed D1 job projection and externally independently
 * reviewed quiescence observation. Digests bind receipt bytes, not provenance.
 * The future controller must verify the genuine native phase/owner proofs
 * before calling this pure proposal; it cannot infer a witness from a Boolean.
 */
export async function derivePilotQueueWindows({rawBytes,preparedBytes,activationBytes,stopBytes,pauseBytes,jobsBytes,quiescenceBytes,receiptDigests,now=Date.now()}){
 fail(exact(receiptDigests,['raw','prepared','activation','stop','pause','jobs','quiescence'])&&Object.values(receiptDigests).every(digest));
 const streams={raw:rawBytes,prepared:preparedBytes,activation:activationBytes,stop:stopBytes,pause:pauseBytes,jobs:jobsBytes,quiescence:quiescenceBytes};
 const limits={raw:32*1024**2,prepared:65536,activation:262144,stop:65536,pause:65536,jobs:4*1024**2,quiescence:65536};
 for(const [name,bytes] of Object.entries(streams))fail(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=limits[name]&&hash(bytes)===receiptDigests[name],'pilot_window_receipt_mismatch');
 const raw=parsed(rawBytes,32*1024**2),prepared=parsed(preparedBytes,65536),activation=parsed(activationBytes,262144),
  stop=parsed(stopBytes,65536),pause=parsed(pauseBytes,65536),jobs=parsed(jobsBytes,4*1024**2),q=parsed(quiescenceBytes,65536);
 const at=activation.expected?.activatedAt,until=activation.until;
 fail(seconds(at)&&seconds(until)&&seconds(activation.completedAt)&&at<=activation.completedAt&&activation.completedAt<until);
 const c=await prepareFixtureControl({prepared,now:at,until,cpuSnapshot:null}),{batch,request}=c;
 fail(request.stage==='pilot'&&batch.expected.jobs===245&&batch.expected.scanCount===1&&batch.expected.fixtureScenario==='near_limit');
 const versionId=activation.activatedVersion;
 fail(typeof versionId==='string'&&/^[A-Za-z0-9-]{8,128}$(?![\s\S])/.test(versionId)&&activation.schemaVersion===1&&
  activation.operation==='activate_staging_fixtures'&&activation.state==='activated'&&activation.stage==='pilot'&&
  activation.scansPaused===false&&activation.workerHardOff===false&&activation.sourceVersion===request.release.versionId&&
  activation.artifactDigest===prepared.artifactDigest&&activation.bytesDigest===prepared.bytesDigest&&activation.preparedApprovalId===prepared.approvalId&&
  same(activation.request,request)&&same(activation.target,prepared.target)&&same(activation.scanIds,batch.scanIds)&&same(activation.businessIds,batch.businessIds)&&
  same(activation.expected,{...batch.expected,businessesEnabled:true,scansPaused:false,activatedAt:at,until}));
 fail(stop.schemaVersion===1&&stop.operation==='stop_staging_fixtures'&&stop.state==='stopped'&&stop.stage==='pilot'&&
  stop.runId===request.runId&&stop.preparedApprovalId===prepared.approvalId&&stop.sourceVersion===request.release.versionId&&
  stop.artifactDigest===prepared.artifactDigest&&stop.bytesDigest===prepared.bytesDigest&&stop.until===until&&
  same(stop.target,prepared.target)&&same(stop.scanIds,batch.scanIds)&&same(stop.businessIds,batch.businessIds)&&
  stop.scansPaused===true&&stop.workerHardOff===true&&stop.schedules===0&&seconds(stop.completedAt)&&stop.completedAt>=activation.completedAt);
 fail(pause.schemaVersion===1&&pause.operation==='set_staging_fixture_queue_delivery'&&pause.state==='configured'&&pause.beforePaused===false&&
  pause.requestedPaused===true&&pause.currentPaused===true&&pause.changed===true&&seconds(pause.completedAt)&&pause.completedAt>=stop.completedAt&&
  pause.target?.environment==='staging'&&pause.target.workerName===prepared.target.workerName&&pause.target.queueId===prepared.target.queueId&&
  same(pause.target,pause.stableConfig?.target)&&identity(pause.workerVersion));
 // This is a proposed receipt shape for the future owner observation adapter;
 // it binds the actual bounded interval to the precise retained controls and
 // the underlying evidence digest. A digest is not external authority.
 fail(exact(q,['schemaVersion','operation','versionId','pausedWorkerVersion','observedAt','activationDigest','stopDigest','pauseDigest','observationDigest'])&&
  q.schemaVersion===1&&q.operation==='pilot_queue_quiescence'&&q.versionId===versionId&&q.pausedWorkerVersion===pause.workerVersion&&
  seconds(q.observedAt)&&q.observedAt>=pause.completedAt&&q.observedAt*1000<=now&&q.activationDigest===receiptDigests.activation&&
  q.stopDigest===receiptDigests.stop&&q.pauseDigest===receiptDigests.pause&&digest(q.observationDigest));
 const scenario={id:'queue_near_limit',workerName:'tallyman-staging',versionId,from:at*1000,to:q.observedAt*1000,expectedInvocations:'observed'};
 fail(exact(raw,['source','capturedAt','scenario','pages'])&&same(raw.scenario,scenario)&&raw.capturedAt>=scenario.to);
 const events=capturedEvents(raw,now),samples=normalizeInvocations(events,scenario);
 fail(samples.length===245&&new Set(samples.map(s=>s.id)).size===245,'pilot_window_invocation_count');
 const scan=batch.expected.scans[0],kw=batch.statements.find(x=>x.sql.startsWith('INSERT INTO keywords')&&x.params[0]===scan.configId),
  points=batch.statements.find(x=>x.sql.startsWith('INSERT INTO grid_points')&&x.params[0]===scan.configId);
 const expected=new Map(JSON.parse(kw.params[1]).flatMap(k=>JSON.parse(points.params[1]).map(p=>{
  const id=scan.scanId+':'+k.id+':'+p.pointIndex;return [id,{scan_id:scan.scanId,config_id:scan.configId,keyword_id:k.id,point_index:p.pointIndex}];
 })));
 fail(Array.isArray(jobs)&&jobs.length===245&&expected.size===245);
 const byJob=new Map(),tokens=new Set();
 for(const j of jobs){
  const w=expected.get(j?.id);
  fail(exact(j,jobKeys)&&w&&Object.entries(w).every(([k,v])=>j[k]===v)&&!byJob.has(j.id)&&identity(j.claim_token)&&!tokens.has(j.claim_token)&&
   j.state==='succeeded'&&j.paid_attempts===1&&j.outcome==='ranked'&&j.rank===7&&j.error_code===null&&j.provider_cost_microusd===2000&&
   j.provider_task_id===`fixture-${j.id.slice(0,40)}-${j.claim_token.slice(0,40)}`.replaceAll(':','_')&&seconds(j.started_at)&&seconds(j.finished_at)&&
   j.started_at>=at&&j.finished_at>=j.started_at&&j.finished_at<until&&j.finished_at<=stop.completedAt);
  byJob.set(j.id,j);tokens.add(j.claim_token);
 }
 const invocations=new Map(),logs=new Map(),usedJobs=new Set(),deliveries=new Set(),publications=new Set();
 for(const e of events){
  const m=e?.$metadata,w=e?.$workers;fail(identity(m?.id)&&identity(m.requestId)&&['cf-worker-event','cf-worker-log'].includes(m.type)&&
   w?.scriptName===scenario.workerName&&w.scriptVersion?.id===versionId&&w.eventType==='queue'&&
   (!Object.hasOwn(w,'truncated')||w.truncated===false)&&(!Object.hasOwn(w,'requestId')||w.requestId===m.requestId)&&
   Number.isSafeInteger(e.timestamp)&&e.timestamp>=scenario.from&&e.timestamp<=scenario.to);
  if(m.type==='cf-worker-event'){fail(!invocations.has(m.requestId));invocations.set(m.requestId,e);}
  else{const v=payload(e.source);if(v){fail(!logs.has(m.requestId));logs.set(m.requestId,{value:v,event:e});}}
 }
 fail(invocations.size===245&&logs.size===245);
 for(const [rid,e] of invocations){
  const l=logs.get(rid),v=l?.value,j=byJob.get(v?.jobId);
  fail(j&&v.scanId===j.scan_id&&v.attemptId===j.claim_token&&!usedJobs.has(j.id)&&!deliveries.has(v.deliveryId)&&!publications.has(v.publicationId)&&
   v.applicationVersion===request.release.commit&&v.benchmarkUntil===until&&v.at>=j.finished_at&&v.at<until&&v.at*1000>=scenario.from&&v.at*1000<=scenario.to);
  usedJobs.add(j.id);deliveries.add(v.deliveryId);publications.add(v.publicationId);
 }
 // Preserve all platform outcomes/CPU. Reject ambiguous timestamps at either
 // split; no favorable selection or cropping around a failure.
 const sorted=[...samples].sort((a,b)=>a.at-b.at||a.id.localeCompare(b.id));
 fail(sorted[99].at<sorted[100].at&&sorted[199].at<sorted[200].at,'pilot_window_split_tie');
 // Include workload logs in the same window: if a correlated completion log
 // crosses an invocation split, no bounded standalone scenario can be claimed.
 const firstTo=sorted[100].at-1,secondTo=sorted[200].at-1;
 const groups=[{from:scenario.from,to:firstTo,count:100},{from:firstTo+1,to:secondTo,count:100},{from:secondTo+1,to:scenario.to,count:45}];
 for(const [rid,inv] of invocations){
  const g=groups.find(g=>inv.timestamp>=g.from&&inv.timestamp<=g.to),log=logs.get(rid);
  fail(g&&log.event.timestamp>=g.from&&log.event.timestamp<=g.to&&log.value.at*1000>=g.from&&log.value.at*1000<=g.to,'pilot_window_cross_split_log');
 }
 for(const e of events){const inv=invocations.get(e.$metadata.requestId);fail(inv,'pilot_window_unmatched_log');
  const g=groups.find(g=>inv.timestamp>=g.from&&inv.timestamp<=g.to);
  fail(g&&e.timestamp>=g.from&&e.timestamp<=g.to,'pilot_window_cross_split_log');
 }
 const plans=groups.slice(0,2).map((g,i)=>({id:i?'queue_near_limit':'queue_results_100',workerName:scenario.workerName,versionId,
  from:g.from,to:g.to,expectedInvocations:100}));
 return {schemaVersion:1,disposition:'proposal_only',rawProofSha256:receiptDigests.raw,receiptDigests:{...receiptDigests},
  plans,remaining:{from:groups[2].from,to:groups[2].to,invocations:45},
  sampleIds:groups.map(g=>sorted.filter(s=>s.at>=g.from&&s.at<=g.to).map(s=>s.id)),samples:sorted};
}
