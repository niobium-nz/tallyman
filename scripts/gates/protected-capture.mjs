// One fixed protected capture per controller job. No CLI or workflow dispatch.
// The future controller must supply the genuinely read/verified held prefix,
// current live version/witnessed interval and exact independently reviewed plan.
import {isDeepStrictEqual as same} from 'node:util';
import {collectScenario,capturedEvents,normalizeInvocations,validatePlan} from './collect.mjs';
import {SCENARIOS} from './contract.mjs';
import {sha256} from './evaluate.mjs';
import {gateError} from './private-files.mjs';
import {currentPhaseWriterBinding,phaseCaptureOutput} from './phase-evidence-writer.mjs';
import {readRetainedPhaseSlot,readRetainedQueueFacts} from './retained-phase-evidence.mjs';
import {isVerifiedPhasePrefix,proposeNextFixturePhase} from './phase-sequence.mjs';
import {deriveScheduledWorkload} from './workload.mjs';
import {deriveQueueWorkload,validateQueueLossFacts} from './queue-workload.mjs';
const fail=(v,code='protected_capture_unverified')=>{if(!v)gateError(code);};
const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n');
const proof=(b)=>({sha256:sha256(b),file:'proofs/'+sha256(b)+'.json'});
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const isCapture=id=>Object.hasOwn(SCENARIOS,id);
const needsWorkload=id=>SCENARIOS[id]==='scheduled'||id==='queue_over_limit';
function parse(bytes){let decoded;try{decoded=JSON.parse(bytes.toString('utf8'));}catch{gateError('protected_capture_bytes_invalid');}return decoded;}
function rawPartial(raw,rawBytes,now){
 fail(Buffer.isBuffer(rawBytes)&&rawBytes.length<=32*1024**2&&exact(raw,['source','capturedAt','scenario','pages'])&&pretty(raw).equals(rawBytes));
 const samples=normalizeInvocations(capturedEvents(raw,now),raw.scenario),id=raw.scenario.id;
 fail(new Set(samples.map(s=>s.id)).size===samples.length,'protected_capture_duplicate_invocations');
 return {id,handler:SCENARIOS[id],from:raw.scenario.from,to:raw.scenario.to,expectedInvocations:samples.length,
  complete:true,rawProofSha256:sha256(rawBytes),cpuPrecision:'floor-ms',samples};
}
function factsAnchor(prefix,b){
 const p=prefix.phases.find(p=>p.phase==='capture-queue-facts'),r=readRetainedQueueFacts(p);
 fail(r.targetDigest===b.targetDigest&&r.claimDigest===b.epochClaimDigest&&r.custodyResultDigest===b.custodyResultDigest&&same(r.original,b.original),'retained_queue_facts_required');
 return r;
}
function retainedResult(prefix,phase){
 const p=prefix.phases.find(p=>p.phase===phase);fail(p,'protected_capture_plan_unverified');
 const r=readRetainedPhaseSlot(p,'result');fail(r.kind==='json','protected_capture_plan_unverified');return parse(r.bytes);
}
/** Derive only currently specified exact witnessed windows from successful
 * retained native phase data. Remaining pilot/scheduled/fetch scenarios need
 * their own fixed observed-window/witness controllers before a query can run.
 * An arbitrary structurally valid plan, clock or caller assertion is not one.
 */
export async function verifyFixedCapturePlan({prefix,scenario,now=Date.now()}){
 fail(isVerifiedPhasePrefix(prefix),'phase_sequence_unverified');validatePlan({schemaVersion:1,scenarios:[scenario]},now);
 const {epoch}=prefix;const b={targetDigest:epoch.targetDigest,epochClaimDigest:epoch.claimDigest,custodyResultDigest:epoch.custodyResultDigest,original:epoch.original};
 if(scenario.id==='queue_over_limit'){
  const facts=factsAnchor(prefix,b),value=parse(facts.bytes);await validateQueueLossFacts(value,{now});
  fail(value.prepared.request.release.commit===b.original.commit&&value.prepared.artifactDigest===b.original.artifactDigest&&value.prepared.bytesDigest===b.original.bytesDigest,'protected_capture_plan_unverified');
  fail(same(scenario,{id:'queue_over_limit',workerName:value.target.workerName,versionId:value.activation.activatedVersion,from:value.close.from,to:value.close.to,expectedInvocations:'observed'}),'protected_capture_plan_unverified');
  return facts;
 }
 if(scenario.id==='scheduled_operations'){
  const run=retainedResult(prefix,'retention-operations-start'),stop=retainedResult(prefix,'retention-stop');
  fail(run.phase==='operations'&&run.state==='started'&&stop.phase==='operations'&&stop.state==='stopped'&&same(stop.parent,run)&&
   run.prepared?.target?.workerName==='tallyman-staging'&&run.prepared?.artifactDigest===b.original.artifactDigest&&run.prepared?.bytesDigest===b.original.bytesDigest&&
   run.expectedInvocations===100&&Number.isSafeInteger(run.captureFrom)&&Number.isSafeInteger(run.captureToExclusive)&&
   run.captureToExclusive-run.captureFrom===100*3600&&run.completedAt<run.captureFrom&&stop.completedAt>=run.captureToExclusive&&
   run.scansPaused===true&&run.workerHardOff===true&&run.queuePaused===true&&stop.scansPaused===true&&stop.workerHardOff===true&&stop.queuePaused===true,'protected_capture_plan_unverified');
  fail(same(scenario,{id:'scheduled_operations',workerName:'tallyman-staging',versionId:run.executionVersion,from:run.captureFrom*1000,to:run.captureToExclusive*1000-1,expectedInvocations:100}),'protected_capture_plan_unverified');
  return null;
 }
 gateError('protected_capture_witness_required');
}
// Pure exact raw re-derivation. No success-only filtering or clock substitution.
export async function deriveCaptureRecord({rawBytes,factsBytes,now=Date.now()}){
 fail(Buffer.isBuffer(rawBytes)&&rawBytes.length>0&&rawBytes.length<=32*1024**2&&(factsBytes===undefined||Buffer.isBuffer(factsBytes)&&factsBytes.length>0&&factsBytes.length<=4*1024**2),'protected_capture_size_invalid');
 const raw=parse(rawBytes),partial=rawPartial(raw,rawBytes,now),id=partial.id;
 fail(isCapture(id)&&((id==='queue_over_limit')===Buffer.isBuffer(factsBytes)));
 const references=[proof(rawBytes)];let workload=null,workloadCapture='not_requested';
 if(needsWorkload(id)){
  workload=id==='queue_over_limit'?await deriveQueueWorkload(raw,parse(factsBytes),{rawProofSha256:partial.rawProofSha256,factsProofSha256:sha256(factsBytes),now}):
   deriveScheduledWorkload(raw,{rawProofSha256:partial.rawProofSha256,now});
  partial.workloadProofSha256=sha256(pretty(workload));
  partial.workload=Object.fromEntries(['maximumInvocations','partialInvocations','idleInvocations'].map(k=>[k,workload.workload[k]]));
  if(id==='queue_over_limit')references.push(proof(factsBytes));references.push(proof(pretty(workload)));workloadCapture='verified';
 }
 const record={schemaVersion:1,scenarioId:id,rawPlan:raw.scenario,capturedAt:raw.capturedAt,partial,proofs:references,workloadCapture,validationGate:'not_evaluated'};
 return {record,workload};
}
function verifyWriter(prefix,phase,writer){
 fail(isVerifiedPhasePrefix(prefix),'phase_sequence_unverified');
 const b=currentPhaseWriterBinding(writer);
 fail(same(b,proposeNextFixturePhase({prefix,phase,controller:b.controller})),'protected_capture_writer_mismatch');return b;
}
/** Exactly one telemetry query window, one private phase and one normalized
 * result. Failure leaves diagnostic/raw evidence, but no successful native
 * phase result. The next capture or summary must be a DIFFERENT native run.
 * No fallback to supplied facts file, generated facts or legacy collection. */
export async function captureProtectedScenario({prefix,scenario,writer,outputDir,env=process.env,fetcher=fetch,now=Date.now}){
 const clock=now();scenario=Object.freeze(structuredClone(scenario));validatePlan({schemaVersion:1,scenarios:[scenario]},clock);
 const phase='capture-'+scenario.id,b=verifyWriter(prefix,phase,writer);
 const accountId=prefix.custody.target.accountId,token=env.CLOUDFLARE_API_TOKEN;
 fail(env.CLOUDFLARE_ACCOUNT_ID===accountId&&scenario.workerName===prefix.custody.target.workerName,'protected_capture_target_mismatch');
 const output=phaseCaptureOutput({writer,phase,outputDir});
 const facts=await verifyFixedCapturePlan({prefix,scenario,now:clock});
 if(facts)fail(prefix.previous.phase==='capture-queue-facts'&&facts.resultReceipt.sha256===b.predecessorReceiptDigest,'retained_queue_facts_required');
 const captured=await collectScenario(scenario,{accountId,token,fetcher,now:clock,
  recordDiagnostic:value=>output('diagnostic',value)});
 const rawBytes=Buffer.from(captured.rawBytes);await output('raw',rawBytes);
 let derived;
 try{derived=await deriveCaptureRecord({rawBytes,factsBytes:facts?.bytes,now:now()});}
 catch{gateError('protected_capture_workload_or_raw_unavailable');}
 if(derived.workload)await output('workload',derived.workload);
 await writer.writeJSON('scenario-result',derived.record);
 return Object.freeze({scenario:scenario.id,captureRecorded:true,acceptance:'not_evaluated'});
}
/** Independently reconstruct the final partial telemetry from all nine fixed
 * native-successful scenario phases. No re-query or local convenience files;
 * each retained result, raw plan, samples and derived workload must agree.
 * The actual 7-day freshness policy remains unchanged. Missing workloads,
 * duplicate IDs across any windows or ambiguous evidence are a hard refusal.
 * Even success supplies neither fetch/ordinary-Queue workload proof, owner
 * checks, deployment map, measured operations/quotas nor gate acceptance. */
export async function summarizeRetainedCaptures({prefix,now=Date.now()}){
 fail(isVerifiedPhasePrefix(prefix)&&prefix.next==='capture-summary','phase_sequence_unverified');
 const {epoch}=prefix,identity={targetDigest:epoch.targetDigest,epochClaimDigest:epoch.claimDigest,custodyResultDigest:epoch.custodyResultDigest,original:epoch.original};
 const facts=factsAnchor(prefix,identity),scenarios=[],workloadCapture=[],proofs=[],seen=new Set(),digests=new Set();
 const add=r=>{fail(!digests.has(r.sha256),'protected_capture_duplicate_proof');digests.add(r.sha256);proofs.push(r);};
 for(const id of Object.keys(SCENARIOS)){
  const p=prefix.phases.find(p=>p.phase==='capture-'+id);fail(p&&p.outputs.every(o=>o.name!=='diagnostic'));
  const raw=readRetainedPhaseSlot(p,'raw'),result=readRetainedPhaseSlot(p,'scenario-result');
  fail(raw.kind==='telemetry'&&result.kind==='json');
  const derived=await deriveCaptureRecord({rawBytes:raw.bytes,factsBytes:id==='queue_over_limit'?facts.bytes:undefined,now});
  const {record,workload}=derived;fail(record.scenarioId===id&&pretty(record).equals(result.bytes));
  await verifyFixedCapturePlan({prefix,scenario:record.rawPlan,now});
  if(workload){const retained=readRetainedPhaseSlot(p,'workload');fail(retained.kind==='json'&&pretty(workload).equals(retained.bytes));workloadCapture.push({scenarioId:id,status:'verified'});}
  else fail(!p.outputs.some(o=>o.name==='workload'));
  for(const sample of record.partial.samples){fail(!seen.has(sample.id),'protected_capture_duplicate_invocations');seen.add(sample.id);}
  for(const r of record.proofs)add(r);scenarios.push(record.partial);
 }
 return {schemaVersion:1,origin:'deployed_cloudflare',capturedAt:now,scenarios,proofs,workloadCapture};
}
export async function recordProtectedCaptureSummary({prefix,writer,outputDir,now=Date.now()}){
 verifyWriter(prefix,'capture-summary',writer);const value=await summarizeRetainedCaptures({prefix,now:now()});
 await phaseCaptureOutput({writer,phase:'capture-summary',outputDir})('summary',value);
 return Object.freeze({scenarios:value.scenarios.length,captureRecorded:true,acceptance:'not_evaluated'});
}
