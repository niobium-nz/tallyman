// Pure association of actual producer receipt schemas retained in a genuine
// phase prefix. No restoration, cleaned-state proof, query or admission.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {isVerifiedPhasePrefix} from './phase-sequence.mjs';
import {readRetainedPhaseSlot,requireRetainedReportedStepInterval} from './retained-phase-evidence.mjs';
import {validateRetentionPrepared,validateRetainedRetentionTerminalSnapshot} from './retention-state.mjs';
import {retentionFixtureTiming} from './retention-fixture.mjs';
import {firstOperationsTick} from './retention-window.mjs';
import {validateHeadroom} from './start.mjs';
import {gateError} from './private-files.mjs';
const fail=v=>{if(!v)gateError('retained_retention_predecessor_unverified');};
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const closed=(v,k,opt=[])=>v&&typeof v==='object'&&!Array.isArray(v)&&k.every(x=>Object.hasOwn(v,x))&&Object.keys(v).every(x=>k.includes(x)||opt.includes(x));
const time=v=>Number.isSafeInteger(v)&&v>0&&v<=Math.floor(Number.MAX_SAFE_INTEGER/1000);
const nat=v=>Number.isSafeInteger(v)&&v>=0&&!Object.is(v,-0);
const version=v=>typeof v==='string'&&/^[a-zA-Z0-9-]{8,128}$(?![\s\S])/.test(v);
const hash64=v=>typeof v==='string'&&/^[a-f0-9]{64}$(?![\s\S])/.test(v);
const slug=v=>typeof v==='string'&&/^[a-z0-9][a-z0-9-]{0,31}$(?![\s\S])/.test(v);
const digest=v=>createHash('sha256').update(v).digest('hex');
const freeze=v=>{if(v&&typeof v==='object'&&!Object.isFrozen(v)){Object.values(v).forEach(freeze);Object.freeze(v);}return v;};
const brands=new WeakSet();
export const isRetainedRetentionPredecessor=v=>brands.has(v);
const names=['oversized-stop','oversized-restore','retention-prepare','retention-maintenance-start','retention-maintenance-finish','retention-operations-start','retention-stop','capture-scheduled_operations'];
function read(phase,name){
 const r=readRetainedPhaseSlot(phase,name);fail(r.kind==='json'&&r.bytes.length>0&&r.bytes.length<=1024**2);
 const v=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(r.bytes));
 fail(Buffer.from(JSON.stringify(v,null,2)+'\n').equals(r.bytes));return v;
}
function interval(phase,from,to){
 fail(time(from)&&time(to)&&from<=to);requireRetainedReportedStepInterval({phase,from,to,unit:'seconds'});
}
function receipt(p){return {phase:p.phase,controller:p.controller,nativeTiming:p.nativeTiming,resultReceipt:p.resultReceipt,intentReceipt:p.intentReceipt};}
function queue(snapshot,t){
 const q=snapshot?.stableConfig,meta=q?.queue,settings={batch_size:1,max_concurrency:2,max_retries:3,max_wait_time_ms:1000,retry_delay:60};
 fail(exact(snapshot,['stableConfig','currentPaused'])&&snapshot.currentPaused===true&&exact(q,['schemaVersion','target','queue','consumers'])&&q.schemaVersion===1&&
  same(q.target,{environment:'staging',accountId:t.accountId,workerName:t.workerName,queueId:t.queueId})&&
  closed(meta,['queue_id','queue_name','settings','producers'],['id','jurisdiction','producers_total_count','consumers_total_count','consumers'])&&
  meta.queue_id===t.queueId&&meta.queue_name==='tallyman-staging-jobs'&&(!Object.hasOwn(meta,'id')||meta.id===t.queueId)&&
  (!Object.hasOwn(meta,'jurisdiction')||['eu','us','fedramp'].includes(meta.jurisdiction))&&
  ['producers_total_count','consumers_total_count'].every(k=>!Object.hasOwn(meta,k)||meta[k]===1)&&
  same(meta.settings,{delivery_delay:0,message_retention_period:86400})&&Array.isArray(meta.producers)&&meta.producers.length===1);
 const p=meta.producers[0];
 fail(closed(p,['type','script'],['script_name','service'])&&p.type==='worker'&&p.script===t.workerName&&['script_name','service'].every(k=>!Object.hasOwn(p,k)||p[k]===t.workerName));
 const consumer=c=>closed(c,['type','consumer_id','settings'],['script','script_name','queue_id','queue_name','dead_letter_queue'])&&c.type==='worker'&&
  typeof c.consumer_id==='string'&&/^[a-f0-9]{32}$(?![\s\S])/.test(c.consumer_id)&&['script','script_name'].some(k=>Object.hasOwn(c,k))&&
  ['script','script_name'].every(k=>!Object.hasOwn(c,k)||c[k]===t.workerName)&&(!Object.hasOwn(c,'queue_id')||c.queue_id===t.queueId)&&
  (!Object.hasOwn(c,'queue_name')||c.queue_name===meta.queue_name)&&(!Object.hasOwn(c,'dead_letter_queue')||c.dead_letter_queue==='')&&same(c.settings,settings);
 fail(Array.isArray(q.consumers)&&q.consumers.length===1&&consumer(q.consumers[0])&&(!Object.hasOwn(meta,'consumers')||
  Array.isArray(meta.consumers)&&meta.consumers.length===1&&consumer(meta.consumers[0])&&meta.consumers[0].consumer_id===q.consumers[0].consumer_id));
}
function bindings(b,t,o,until){
 const text={SCANS_ENABLED:'false',LOCAL_IDENTITY:'false',ENVIRONMENT:'staging',APPLICATION_VERSION:o.commit,PROVIDER_MODE:'fixture',STAGING_BENCHMARK_UNTIL:String(until)};
 fail(Array.isArray(b)&&new Set(b.map(x=>x?.name)).size===b.length&&[...Object.keys(text),'ACCESS_ISSUER','ACCESS_AUDIENCE','DB','JOBS'].every(k=>b.some(x=>x?.name===k))&&b.every(x=>{
  if(Object.hasOwn(text,x?.name))return same(x,{name:x.name,type:'plain_text',text:text[x.name]});
  if(['ACCESS_ISSUER','ACCESS_AUDIENCE'].includes(x?.name))return exact(x,['name','type','text'])&&x.type==='plain_text'&&typeof x.text==='string'&&x.text.length>0&&x.text.length<=512&&
   (x.name!=='ACCESS_ISSUER'||/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$(?![\s\S])/.test(x.text));
  return same(x,{name:'DB',type:'d1',id:t.databaseId})||same(x,{name:'JOBS',type:'queue',queue_name:'tallyman-staging-jobs'})||same(x,{name:'ASSETS',type:'assets'});
 }));
}
function historicalSource(stopPhase,phase,o,t){
 // Existing oversized restoration producer only; no validation of actual
 // deployment effects, snapshot equality, intermediate state or custody.
 const si=read(stopPhase,'intent'),sr=read(stopPhase,'result');
 const i=read(phase,'intent'),r=read(phase,'result'),d=read(phase,'deployment-passed');
 interval(stopPhase,si.createdAt,sr.completedAt);
 fail(exact(si,['schemaVersion','operation','state','createdAt','target','runId','stage','preparedApprovalId','sourceVersion','artifactDigest','bytesDigest','until','scanIds','businessIds','activationState','auditId','quiescenceVerified','ownerReviewRequired'])&&
  si.schemaVersion===1&&si.operation==='stop_staging_fixtures'&&si.state==='intent'&&si.stage==='oversized'&&slug(si.runId)&&si.preparedApprovalId==='staging-fixture-'+si.runId+'-oversized'&&
  si.auditId===si.preparedApprovalId+'-stopped'&&si.activationState==='activated'&&si.quiescenceVerified===false&&si.ownerReviewRequired===true&&same(si.target,t)&&
  si.artifactDigest===o.artifactDigest&&si.bytesDigest===o.bytesDigest&&si.sourceVersion===i.release?.versionId&&si.preparedApprovalId===i.stoppedCohort&&
  time(si.until)&&same(si.scanIds,['g','t'].map(k=>'sf-'+si.runId+'-'+k+'-scan'))&&same(si.businessIds,['g','t'].map(k=>'sf-'+Buffer.from(si.runId).toString('hex')+'-'+k))&&
  time(sr.stoppedAt)&&si.createdAt<=sr.stoppedAt&&sr.stoppedAt<=sr.completedAt&&sr.completedAt<=i.createdAt&&
  same(sr,{...si,state:'stopped',stoppedAt:sr.stoppedAt,scansPaused:true,workerHardOff:true,schedules:0,completedAt:sr.completedAt}));
 interval(phase,i.createdAt,r.completedAt);
 fail(exact(i,['schemaVersion','operation','state','createdAt','restorationId','recordId','target','sourceReleaseId','artifactDigest','bytesDigest','release','stoppedCohort','previousVersion','databaseBefore','headroom','quiescenceVerified','headroomReviewed'])&&
  i.schemaVersion===1&&i.operation==='restore_staging_artifact'&&i.state==='intent'&&slug(i.restorationId)&&i.quiescenceVerified===true&&i.headroomReviewed===true&&
  same(i.target,t)&&i.artifactDigest===o.artifactDigest&&i.bytesDigest===o.bytesDigest&&version(i.previousVersion)&&
  exact(i.databaseBefore,['schemaDigest','records'])&&hash64(i.databaseBefore.schemaDigest)&&i.databaseBefore.records&&typeof i.databaseBefore.records==='object'&&!Array.isArray(i.databaseBefore.records)&&
  Object.keys(i.databaseBefore.records).length>0&&Object.keys(i.databaseBefore.records).length<=100&&Object.entries(i.databaseBefore.records).every(([k,v])=>/^[a-z_]+$/.test(k)&&k!=='operational_control'&&exact(v,['rows','digest'])&&nat(v.rows)&&v.rows<=10000&&hash64(v.digest))&&
  i.sourceReleaseId==='release-'+o.runId+'-'+o.runAttempt+'-staging'&&i.recordId===i.sourceReleaseId+'-restore-'+i.restorationId&&
  same(i.release,{commit:o.commit,runId:o.runId,runAttempt:o.runAttempt,artifactDigest:o.artifactDigest,versionId:i.release?.versionId})&&version(i.release.versionId)&&
  version(r.deployedVersion)&&r.deployedVersion!==o.versionId&&same(r,{...i,state:'restored',completedAt:r.completedAt,deployedVersion:r.deployedVersion,
   release:{...i.release,versionId:r.deployedVersion},scansPaused:true,workerHardOff:true,measurementGate:'not_evaluated'}));
 fail(exact(d,['schemaVersion','environment','commit','artifactDigest','runId','runAttempt','previousVersion','bookmark','outstanding','deployedVersion','lastAttemptedPhase','state','scansPaused','rollback','bytesDigest','restoration','smokeCoverage'])&&
  d.schemaVersion===1&&d.environment==='staging'&&d.state==='passed'&&d.scansPaused===true&&d.commit===o.commit&&d.artifactDigest===o.artifactDigest&&d.bytesDigest===o.bytesDigest&&
  d.runId===o.runId&&d.runAttempt===o.runAttempt&&d.previousVersion===i.previousVersion&&d.deployedVersion===r.deployedVersion&&d.bookmark===null&&d.outstanding===null&&d.lastAttemptedPhase==='upload'&&
  d.rollback==='manual schema-compatible Worker rollback only; never automatic D1 restore'&&['empty','grid','selectors'].includes(d.smokeCoverage)&&
  exact(d.restoration,['id','originalReleaseId','originalReleaseRecord'])&&d.restoration.id===i.restorationId&&d.restoration.originalReleaseId===i.sourceReleaseId&&
  typeof d.restoration.originalReleaseRecord==='string'&&Buffer.byteLength(d.restoration.originalReleaseRecord)<=65536&&digest(d.restoration.originalReleaseRecord)===o.recordDigest);
 validateHeadroom(i.headroom,i.createdAt*1000,0);
 const originalRaw=d.restoration.originalReleaseRecord,orig=JSON.parse(originalRaw);
 fail(JSON.stringify(orig)===originalRaw&&orig.schemaVersion===1&&orig.environment==='staging'&&orig.state==='passed'&&orig.scansPaused===true&&orig.commit===o.commit&&
  orig.runId===o.runId&&orig.runAttempt===o.runAttempt&&orig.artifactDigest===o.artifactDigest&&orig.deployedVersion===o.versionId&&!Object.hasOwn(orig,'restoration')&&(!Object.hasOwn(orig,'bytesDigest')||orig.bytesDigest===o.bytesDigest)&&['empty','grid','selectors'].includes(orig.smokeCoverage));
 return {release:r.release,source:{recordId:i.recordId,recordRaw:JSON.stringify(d),originalId:i.sourceReleaseId,originalRaw},completedAt:r.completedAt};
}
const baseRun=['schemaVersion','operation','phase','state','createdAt','prepared','profile','source','until','cron','journalId','measurementGate'];
const journal=(p,phase,state)=>'staging-retention-window-'+p.request.runId+'-'+phase+'-'+state;
function run(v,prepared,source,phase,state,profile,until,extras){
 fail(exact(v,[...baseRun,...extras])&&v.schemaVersion===1&&v.operation==='staging_retention_window'&&v.phase===phase&&v.state===state&&
  same(v.prepared,prepared)&&same(v.profile,profile)&&same(v.source,source)&&v.until===until&&
  v.cron===(phase==='maintenance'?'*/15 * * * *':'45 * * * *')&&v.journalId===journal(prepared,phase,state)&&v.measurementGate==='not_evaluated');
}
export async function associateRetainedRetentionPredecessor({prefix,...extra}={}){
 try{
  fail(Object.keys(extra).length===0&&isVerifiedPhasePrefix(prefix)&&prefix.next==='retention-restore'&&prefix.previous===prefix.phases.at(-1)&&prefix.previous.phase==='capture-scheduled_operations');
  const phases=names.map(n=>prefix.phases.find(p=>p.phase===n));fail(phases.every(Boolean));
  for(let i=0;i<phases.length;i++){
   fail(phases[i].nativeTiming!==null);
   if(i)fail(phases[i].nativeTiming.stepStartedAtMs>=phases[i-1].nativeTiming.stepCompletedAtMs&&phases[i].predecessorReceiptDigest===phases[i-1].resultReceipt.sha256);
  }
  const [oversizedStop,restore,prep,maintenance,finish,operations,stop,capture]=phases,t=prefix.custody.target,o=prefix.epoch.original;
  const target={environment:'staging',workerName:t.workerName,databaseId:t.databaseId,queueId:t.queueId};
  const prior=historicalSource(oversizedStop,restore,o,target),pi=read(prep,'intent'),prepared=read(prep,'result');
  interval(prep,prepared.createdAt,prepared.completedAt);fail(prior.completedAt<=prepared.createdAt&&same(prepared.target,target)&&same(prepared.request?.release,prior.release)&&
   prepared.artifactDigest===o.artifactDigest&&prepared.bytesDigest===o.bytesDigest&&exact(pi,[...Object.keys(prepared),'quiescenceVerified','headroomReviewed','headroom','budget','queueSnapshot']));
  const batch=await validateRetentionPrepared(prepared,{now:prepared.completedAt});
  fail(retentionFixtureTiming(prepared.completedAt).budgetMonth===batch.expected.budgetMonth);
  const {quiescenceVerified,headroomReviewed,headroom,budget,queueSnapshot,...preparedIntent}=pi;
  fail(quiescenceVerified===true&&headroomReviewed===true&&same(preparedIntent,{...prepared,state:'intent',completedAt:prepared.createdAt}));
  validateHeadroom(headroom,prepared.createdAt*1000,0);queue(queueSnapshot,t);
  fail(exact(budget,['month','policy','monthHeld','developmentCap','developmentHeld','invalidMonths','invalidPhases'])&&budget.month===batch.expected.budgetMonth&&
   nat(budget.monthHeld)&&nat(budget.developmentHeld)&&nat(budget.developmentCap)&&budget.developmentCap<=1000000&&budget.invalidMonths===0&&budget.invalidPhases===0&&
   (budget.policy===null?budget.monthHeld===0:exact(budget.policy,['cap','revision'])&&nat(budget.policy.cap)&&budget.policy.cap<=5000000&&typeof budget.policy.revision==='string')&&
   budget.monthHeld+batch.expected.reservedMicrousd<=(budget.policy?.cap??5000000)&&budget.developmentHeld+batch.expected.reservedMicrousd<=budget.developmentCap);
  const mi=read(maintenance,'intent'),mr=read(maintenance,'result'),pli=read(maintenance,'profile-intent'),pl=read(maintenance,'profile-result'),until=mi.until;
  interval(maintenance,mi.createdAt,mr.completedAt);interval(maintenance,pli.createdAt,pl.completedAt);
  fail(time(until)&&prepared.completedAt<=mi.createdAt&&mi.createdAt<=pli.createdAt&&pli.createdAt<=pl.completedAt&&pl.completedAt<=mr.completedAt&&mr.completedAt<until&&until<=prepared.createdAt+7*86400);
  run(mi,prepared,prior.source,'maintenance','intent',null,until,['headroom','quiescenceVerified','headroomReviewed']);
  fail(mi.quiescenceVerified===true&&mi.headroomReviewed===true);validateHeadroom(mi.headroom,mi.createdAt*1000,0);
  fail(exact(pli,['schemaVersion','operation','state','createdAt','environment','runId','until','artifactDigest','bytesDigest','commit','releaseRunId','releaseRunAttempt','beforeVersion','journalId','target','scanIds','preparedApprovalId','quiescenceVerified','queueSnapshot'])&&
   same(pli,{schemaVersion:1,operation:'configure_staging_retention_profile',state:'intent',createdAt:pli.createdAt,environment:'staging',runId:prepared.request.runId,until,
    artifactDigest:o.artifactDigest,bytesDigest:o.bytesDigest,commit:o.commit,releaseRunId:o.runId,releaseRunAttempt:o.runAttempt,beforeVersion:prior.release.versionId,
    journalId:'staging-retention-profile-'+prepared.request.runId,target,scanIds:batch.scanIds,preparedApprovalId:batch.approvalId,quiescenceVerified:true,queueSnapshot}));
  fail(typeof pl.afterVersion==='string'&&/^[a-f0-9-]{36}$/i.test(pl.afterVersion)&&same(pl,{...pli,state:'configured',completedAt:pl.completedAt,afterVersion:pl.afterVersion,bindingsAfter:pl.bindingsAfter,scansPaused:true,workerHardOff:true}));
  bindings(pl.bindingsAfter,t,o,until);
  fail(same(mr,{...mi,profile:pl,state:'started',journalId:journal(prepared,'maintenance','started'),completedAt:mr.completedAt,executionVersion:pl.afterVersion,scansPaused:true,workerHardOff:true,queuePaused:true}));
  const fi=read(finish,'intent'),fr=read(finish,'result');interval(finish,fi.createdAt,fr.completedAt);
  run(fi,prepared,prior.source,'maintenance','finish_intent',pl,until,['parent','terminalSnapshot','quiescenceVerified','ownerReviewRequired']);
  fail(same(fi.parent,mr)&&fi.quiescenceVerified===false&&fi.ownerReviewRequired===true&&mr.completedAt<=fi.createdAt&&
   same(fr,{...fi,state:'finished',journalId:journal(prepared,'maintenance','finished'),completedAt:fr.completedAt,executionVersion:pl.afterVersion,scansPaused:true,workerHardOff:true,queuePaused:true}));
  fail(exact(fi.terminalSnapshot,['journal','businesses','configs','keywords','points','scans','jobs','summaries','cohortAudits','control','recovery','phases','months','holds','ledger','triggers','cpuRaw','schedules','enabledBusinesses','unrelatedJobs','unrelatedScans','recoveredJobs','recoveredSlots']));
  await validateRetainedRetentionTerminalSnapshot(prepared,batch,fi.terminalSnapshot,fi.createdAt);
  const oi=read(operations,'intent'),op=read(operations,'result');interval(operations,oi.createdAt,op.completedAt);
  run(oi,prepared,prior.source,'operations','intent',pl,until,['parent','headroom','quiescenceVerified','headroomReviewed','captureFrom','captureToExclusive','expectedInvocations']);
  // The producer samples firstOperationsTick before constructing intent.
  // Only a compatible integer-second interval can be checked from retained
  // native step start and intent time; the actual sampled second is absent.
  fail(time(oi.captureFrom)&&oi.captureFrom%3600===45*60);
  const candidateSampleFrom=Math.max(Math.floor(operations.nativeTiming.stepStartedAtMs/1000),oi.captureFrom-3600),
   candidateSampleTo=Math.min(oi.createdAt,oi.captureFrom-1);
  fail(time(candidateSampleFrom)&&time(candidateSampleTo)&&candidateSampleFrom<=candidateSampleTo&&firstOperationsTick(candidateSampleFrom)===oi.captureFrom);
  fail(same(oi.parent,fr)&&oi.quiescenceVerified===true&&oi.headroomReviewed===true&&fr.completedAt<=oi.createdAt&&time(oi.captureFrom)&&time(oi.captureToExclusive)&&
   oi.createdAt<oi.captureFrom&&oi.captureToExclusive-oi.captureFrom===100*3600&&oi.expectedInvocations===100&&op.completedAt<oi.captureFrom&&oi.captureToExclusive<=until&&
   same(op,{...oi,state:'started',journalId:journal(prepared,'operations','started'),completedAt:op.completedAt,executionVersion:pl.afterVersion,scansPaused:true,workerHardOff:true,queuePaused:true}));
  validateHeadroom(oi.headroom,oi.createdAt*1000,0);
  const si=read(stop,'intent'),sr=read(stop,'result');interval(stop,si.createdAt,sr.completedAt);
  fail(si.createdAt>=op.completedAt&&sr.completedAt>=oi.captureToExclusive&&version(sr.executionVersion)&&
   same(si,{...op,state:'stop_intent',createdAt:si.createdAt,journalId:journal(prepared,'operations','stop_intent'),parent:op})&&
   same(sr,{...si,profile:pl,state:'stopped',journalId:journal(prepared,'operations','stopped'),completedAt:sr.completedAt,executionVersion:sr.executionVersion,
    scansPaused:true,workerHardOff:true,queuePaused:true,quiescenceVerified:false,ownerReviewRequired:true}));
  const value=freeze({disposition:'retained_retention_predecessor_receipts_only',targetDigest:prefix.epoch.targetDigest,claimDigest:prefix.epoch.claimDigest,
   custodyResultDigest:prefix.epoch.custodyResultDigest,original:o,privateMain:prefix.epoch.privateMain,phases:phases.map(receipt),
   preparedApprovalId:prepared.approvalId,operationsVersion:op.executionVersion,stopVersion:sr.executionVersion,captureFrom:oi.captureFrom,captureToExclusive:oi.captureToExclusive,
   captureBoundarySample:'not_retained',captureBoundaryCompatibility:'reported_interval_only',terminalSnapshot:'retained_shape_checked_only',scheduledCapture:'receipt_associated_only',preservation:'unavailable',cleanedState:'unavailable',retentionRestore:'unavailable',
   actualQuiescence:'not_evaluated',headroomQualified:false,ownerReviewVerified:false,effectAuthority:false});
  brands.add(value);return value;
 }catch{gateError('retained_retention_predecessor_unverified');}
}
