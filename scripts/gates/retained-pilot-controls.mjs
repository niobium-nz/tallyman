// Retention-only bridge for the actual first five fixed pilot receipt phases.
// No observed Queue window, quiescence, raw telemetry, or admission.
import {isDeepStrictEqual as same} from 'node:util';
import {isVerifiedPhasePrefix} from './phase-sequence.mjs';
import {readRetainedPhaseSlot,requireRetainedReportedStepInterval} from './retained-phase-evidence.mjs';
import {prepareFixtureControl} from './activation.mjs';
import {validateHeadroom} from './start.mjs';
import {gateError} from './private-files.mjs';
const check=v=>{if(!v)gateError('retained_pilot_controls_unverified');};
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const seconds=v=>Number.isSafeInteger(v)&&v>0&&v<=Math.floor(Number.MAX_SAFE_INTEGER/1000);
const version=v=>typeof v==='string'&&/^[a-zA-Z0-9-]{8,128}$(?![\s\S])/.test(v);
const closed=(v,k,opt=[])=>v&&typeof v==='object'&&!Array.isArray(v)&&k.every(x=>Object.hasOwn(v,x))&&Object.keys(v).every(x=>k.includes(x)||opt.includes(x));
const freeze=v=>{if(v&&typeof v==='object'&&!Object.isFrozen(v)){Object.values(v).forEach(freeze);Object.freeze(v);}return v;};
const brands=new WeakSet();
export const isRetainedPilotControlReceiptAssociation=v=>brands.has(v);
const names=['pilot-prepare','pilot-resume','pilot-start','pilot-stop','pilot-queue-pause'];
function parse(phase,name){
 const r=readRetainedPhaseSlot(phase,name);check(r.kind==='json'&&r.bytes.length<=512*1024);
 let v;try{v=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(r.bytes));}catch{gateError('retained_pilot_controls_unverified');}
 check(Buffer.from(JSON.stringify(v,null,2)+'\n').equals(r.bytes));return v;
}
function ownInterval(phase,from,to){
 check(seconds(from)&&seconds(to)&&from<=to);
 requireRetainedReportedStepInterval({phase,from,to,unit:'seconds'});
}
function slotProjection(phase){
 return {phase:phase.phase,controller:phase.controller,native:phase.native,nativeTiming:phase.nativeTiming,
  predecessorReceiptDigest:phase.predecessorReceiptDigest,intentParent:phase.intentParent,intentReceipt:phase.intentReceipt,resultReceipt:phase.resultReceipt,
  slots:phase.outputs.map(o=>({name:o.name,sha256:o.sha256,receipt:o.receipt}))};
}
/** Accept only a genuine exact current-tip five-phase retained prefix.
 * Pilot resume currently has no actual producer/closed result schema: bind
 * its receipt identities only and state that missing semantic proof explicitly. */
export async function proposeRetainedPilotControlReceiptAssociation({prefix,...extra}={}){
 check(Object.keys(extra).length===0&&isVerifiedPhasePrefix(prefix)&&prefix.next==='capture-queue_results_100'&&prefix.phases.length===names.length&&
  same(prefix.phases.map(p=>p.phase),names)&&prefix.previous===prefix.phases.at(-1)&&prefix.previous.resultReceipt.commit===prefix.epoch.privateMain);
 let prior=prefix.epoch;
 for(const p of prefix.phases){
  check(p.intentParent===prior.resultReceipt.commit&&p.predecessorReceiptDigest===prior.resultReceipt.sha256&&p.nativeTiming!==null&&prior.nativeTiming!==null&&
   p.nativeTiming.stepStartedAtMs>=prior.nativeTiming.stepCompletedAtMs);
  prior=p;
 }
 const [prepPhase,,startPhase,stopPhase,pausePhase]=prefix.phases,t=prefix.custody.target,o=prefix.epoch.original;
 const target={environment:'staging',workerName:t.workerName,databaseId:t.databaseId,queueId:t.queueId},qTarget={accountId:t.accountId,environment:'staging',workerName:t.workerName,queueId:t.queueId};
 const prepared=parse(prepPhase,'result'),pi=parse(prepPhase,'intent'),activation=parse(startPhase,'result'),ai=parse(startPhase,'intent');
 const profile=parse(startPhase,'profile-result'),profileIntent=parse(startPhase,'profile-intent'),stop=parse(stopPhase,'result'),si=parse(stopPhase,'intent'),pause=parse(pausePhase,'result'),qi=parse(pausePhase,'intent');
 const at=activation.expected?.activatedAt,initialAt=ai.expected?.activatedAt,until=activation.until;
 ownInterval(prepPhase,prepared.createdAt,prepared.completedAt);
 check(exact(pi,['schemaVersion','operation','state','createdAt','request','target','artifactDigest','bytesDigest','expected','scanIds','configIds','businessIds','approvalId'])&&same(prepared,{...pi,state:'prepared',completedAt:prepared.completedAt,scansPaused:true,workerHardOff:true})&&pi.state==='intent'&&
 same(prepared.target,target)&&prepared.artifactDigest===o.artifactDigest&&prepared.bytesDigest===o.bytesDigest&&same(prepared.request?.release,{commit:o.commit,runId:o.runId,runAttempt:o.runAttempt,artifactDigest:o.artifactDigest,versionId:o.versionId}));
 check(seconds(initialAt)&&seconds(at)&&seconds(until)&&prepared.completedAt<=initialAt&&initialAt<=ai.createdAt);
 const initial=await prepareFixtureControl({prepared,now:initialAt,until,cpuSnapshot:null});
 const {batch,request}=await prepareFixtureControl({prepared,now:at,until,cpuSnapshot:null});
 check(request.scheduledAt<=initialAt&&same(initial.batch,batch)&&same(initial.request,request)&&
  same(ai.expected,{...initial.batch.expected,businessesEnabled:true,scansPaused:false,activatedAt:initialAt,until}));
 ownInterval(startPhase,initialAt,ai.createdAt);
 check(request.stage==='pilot'&&batch.expected.jobs===245&&batch.expected.scanCount===1&&batch.expected.fixtureScenario==='near_limit');
 ownInterval(startPhase,ai.createdAt,activation.completedAt);ownInterval(startPhase,profile.createdAt,profile.completedAt);
 check(exact(ai,['schemaVersion','operation','state','createdAt','runId','stage','sourceVersion','scanIds','businessIds','request','target','preparedApprovalId','approvalId','artifactDigest','bytesDigest','until','quiescenceVerified','headroomReviewed','headroom','expected','measurementGate'])&&ai.quiescenceVerified===true&&ai.headroomReviewed===true&&ai.measurementGate==='not_evaluated'&&ai.state==='intent'&&ai.operation==='activate_staging_fixtures'&&ai.schemaVersion===1&&ai.runId===request.runId&&ai.stage==='pilot'&&ai.sourceVersion===o.versionId&&
 same(ai.request,request)&&same(ai.target,target)&&ai.artifactDigest===o.artifactDigest&&ai.bytesDigest===o.bytesDigest&&ai.preparedApprovalId===prepared.approvalId&&ai.approvalId===batch.approvalId+'-activated'&&ai.until===until&&
 same(ai.scanIds,batch.scanIds)&&same(ai.businessIds,batch.businessIds)&&seconds(at)&&seconds(until)&&ai.createdAt<=profile.createdAt&&profile.completedAt<=at&&at<=activation.completedAt&&activation.completedAt<until&&
 same(activation,{...ai,state:'activated',completedAt:activation.completedAt,expected:{...batch.expected,businessesEnabled:true,scansPaused:false,activatedAt:at,until},profile,activatedVersion:activation.activatedVersion,scansPaused:false,workerHardOff:false}));
 // Recheck only the historical supplied quota proposal's shape and arithmetic, not its provenance.
 validateHeadroom(ai.headroom,ai.createdAt*1000,245);
 validateHeadroom(ai.headroom,at*1000,245);
 check(exact(profileIntent,['schemaVersion','operation','state','createdAt','environment','runId','stage','until','fixtureScenario','artifactDigest','bytesDigest','commit','releaseRunId','releaseRunAttempt','beforeVersion','journalId','target','scanIds','approvalId','quiescenceVerified'])&&profileIntent.environment==='staging'&&profileIntent.quiescenceVerified===true&&profileIntent.state==='intent'&&profile.state==='configured'&&profile.operation==='configure_staging_fixture_profile'&&profile.schemaVersion===1&&profile.stage==='pilot'&&profile.runId===request.runId&&profile.until===until&&profile.fixtureScenario==='near_limit'&&
 profile.artifactDigest===o.artifactDigest&&profile.bytesDigest===o.bytesDigest&&profile.commit===o.commit&&profile.releaseRunId===o.runId&&profile.releaseRunAttempt===o.runAttempt&&profile.beforeVersion===o.versionId&&profile.journalId==='staging-fixture-profile-'+request.runId+'-pilot'&&same(profile.target,target)&&same(profile.scanIds,batch.scanIds)&&profile.approvalId===prepared.approvalId&&
 same(profile,{...profileIntent,state:'configured',completedAt:profile.completedAt,afterVersion:profile.afterVersion,bindingsAfter:profile.bindingsAfter,scansPaused:true,workerHardOff:true})&&
 [o.versionId,profile.afterVersion,activation.activatedVersion].every(version)&&new Set([o.versionId,profile.afterVersion,activation.activatedVersion]).size===3);
 const text={SCANS_ENABLED:'false',LOCAL_IDENTITY:'false',ENVIRONMENT:'staging',APPLICATION_VERSION:o.commit,PROVIDER_MODE:'fixture',FIXTURE_SCENARIO:'near_limit',STAGING_BENCHMARK_UNTIL:String(until)};
 const b=profile.bindingsAfter;
 check(Array.isArray(b)&&new Set(b.map(x=>x?.name)).size===b.length&&[...Object.keys(text),'ACCESS_ISSUER','ACCESS_AUDIENCE','DB','JOBS'].every(k=>b.some(x=>x?.name===k))&&b.every(x=>{
  if(Object.hasOwn(text,x?.name))return same(x,{name:x.name,type:'plain_text',text:text[x.name]});
  if(x?.name==='ACCESS_ISSUER'||x?.name==='ACCESS_AUDIENCE')return exact(x,['name','type','text'])&&x.type==='plain_text'&&typeof x.text==='string'&&x.text.length>0&&x.text.length<=512&&
   (x.name!=='ACCESS_ISSUER'||/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$(?![\s\S])/.test(x.text));
  return same(x,{name:'DB',type:'d1',id:t.databaseId})||same(x,{name:'JOBS',type:'queue',queue_name:'tallyman-staging-jobs'})||same(x,{name:'ASSETS',type:'assets'});
 }));
 ownInterval(stopPhase,si.createdAt,stop.completedAt);
 check(exact(si,['schemaVersion','operation','state','createdAt','target','runId','stage','preparedApprovalId','sourceVersion','artifactDigest','bytesDigest','until','scanIds','businessIds','activationState','auditId','quiescenceVerified','ownerReviewRequired'])&&si.schemaVersion===1&&si.operation==='stop_staging_fixtures'&&si.state==='intent'&&si.stage==='pilot'&&si.runId===request.runId&&si.preparedApprovalId===prepared.approvalId&&si.sourceVersion===o.versionId&&si.artifactDigest===o.artifactDigest&&si.bytesDigest===o.bytesDigest&&si.until===until&&same(si.target,target)&&same(si.scanIds,batch.scanIds)&&same(si.businessIds,batch.businessIds)&&
 si.auditId===batch.approvalId+'-stopped'&&si.quiescenceVerified===false&&si.ownerReviewRequired===true&&si.activationState==='activated'&&seconds(stop.stoppedAt)&&si.createdAt<=stop.stoppedAt&&stop.stoppedAt<=stop.completedAt&&
 same(stop,{...si,state:'stopped',stoppedAt:stop.stoppedAt,scansPaused:true,workerHardOff:true,schedules:0,completedAt:stop.completedAt}));
 ownInterval(pausePhase,qi.createdAt,pause.completedAt);
 check(exact(qi,['schemaVersion','operation','state','createdAt','target','beforePaused','requestedPaused','changed','stableConfig','workerVersion','quiescenceVerified'])&&qi.schemaVersion===1&&qi.operation==='set_staging_fixture_queue_delivery'&&qi.state==='intent'&&qi.beforePaused===false&&qi.requestedPaused===true&&qi.changed===true&&qi.quiescenceVerified===false&&
 same(qi.target,qTarget)&&same(qi.stableConfig?.target,qTarget)&&version(qi.workerVersion)&&![o.versionId,profile.afterVersion,activation.activatedVersion].includes(qi.workerVersion)&&
 same(pause,{...qi,state:'configured',completedAt:pause.completedAt,currentPaused:true}));
 const q=qi.stableConfig,queue=q.queue,settings={batch_size:1,max_concurrency:2,max_retries:3,max_wait_time_ms:1000,retry_delay:60};
 check(exact(q,['schemaVersion','target','queue','consumers'])&&q.schemaVersion===1&&closed(queue,['queue_id','queue_name','settings','producers'],['id','jurisdiction','producers_total_count','consumers_total_count','consumers'])&&queue.queue_id===t.queueId&&queue.queue_name==='tallyman-staging-jobs'&&(!Object.hasOwn(queue,'id')||queue.id===t.queueId)&&(!Object.hasOwn(queue,'jurisdiction')||['eu','us','fedramp'].includes(queue.jurisdiction))&&
 ['producers_total_count','consumers_total_count'].every(k=>!Object.hasOwn(queue,k)||queue[k]===1)&&same(queue.settings,{delivery_delay:0,message_retention_period:86400})&&Array.isArray(queue.producers)&&queue.producers.length===1);
 const p=queue.producers[0];
 check(closed(p,['type','script'],['script_name','service'])&&p.type==='worker'&&p.script===t.workerName&&['script_name','service'].every(k=>!Object.hasOwn(p,k)||p[k]===t.workerName));
 const consumer=c=>closed(c,['type','consumer_id','settings'],['script','script_name','queue_id','queue_name','dead_letter_queue'])&&c.type==='worker'&&typeof c.consumer_id==='string'&&/^[a-f0-9]{32}$(?![\s\S])/.test(c.consumer_id)&&
   ['script','script_name'].some(k=>Object.hasOwn(c,k))&&['script','script_name'].every(k=>!Object.hasOwn(c,k)||c[k]===t.workerName)&&(!Object.hasOwn(c,'queue_id')||c.queue_id===t.queueId)&&(!Object.hasOwn(c,'queue_name')||c.queue_name===queue.queue_name)&&(!Object.hasOwn(c,'dead_letter_queue')||c.dead_letter_queue==='')&&same(c.settings,settings);
 check(Array.isArray(q.consumers)&&q.consumers.length===1&&consumer(q.consumers[0])&&(!Object.hasOwn(queue,'consumers')||Array.isArray(queue.consumers)&&queue.consumers.length===1&&consumer(queue.consumers[0])&&queue.consumers[0].consumer_id===q.consumers[0].consumer_id));
 // Receipt equality and native reported clocks only; never interpret old
 // quiescence/headroom booleans or arbitrary queue/profile facts as authority.
 const value=freeze({schemaVersion:1,disposition:'retained_pilot_control_receipts_only',targetDigest:prefix.epoch.targetDigest,claimDigest:prefix.epoch.claimDigest,custodyResultDigest:prefix.epoch.custodyResultDigest,
  original:o,privateMain:prefix.epoch.privateMain,phases:prefix.phases.map(slotProjection),
  activationInitialExpectedAt:initialAt,activationIntentAt:ai.createdAt,activationReportedAt:at,activationVersion:activation.activatedVersion,stopCompletedAt:stop.completedAt,pauseCompletedAt:pause.completedAt,pausedVersion:pause.workerVersion,
  pilotResumeSemantics:'unavailable',actualQuiescence:'not_evaluated',terminalJobs:'unavailable',rawQueueTelemetry:'unavailable',captureWindow:'unavailable',ownerReviewVerified:false,headroomQualified:false,effectAuthority:false});
 brands.add(value);return value;
}
