import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {buildFixtureBatch} from '../../scripts/gates/fixture.mjs';
import {derivePilotQueueWindows} from '../../scripts/gates/pilot-queue-windows.mjs';
import {malformedMarkerCandidates,duplicatedMarkerVersion} from './log-marker-fixtures.mjs';
const at=1800000000,until=at+26*3600,now=(at+400)*1000,commit='a'.repeat(40),artifactDigest='b'.repeat(64),bytesDigest='c'.repeat(64);
const target={environment:'staging',workerName:'tallyman-staging',databaseId:'fictional-db',queueId:'fictional-queue'};
const release={commit,runId:'10',runAttempt:'1',artifactDigest,versionId:'original-version'};
const versionId='pilot-execution-version';
const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n');
const hash=b=>createHash('sha256').update(b).digest('hex');
async function fixture(){
 const batch=await buildFixtureBatch({runId:'pilot',stage:'pilot',scheduledAt:at,sourceCommit:commit,now:at});
 const request={schemaVersion:1,environment:'staging',runId:'pilot',stage:'pilot',scheduledAt:at,release};
 const prepared={schemaVersion:1,operation:'prepare_staging_fixtures',state:'prepared',createdAt:at,request,target,artifactDigest,bytesDigest,
  expected:batch.expected,scanIds:batch.scanIds,configIds:batch.configIds,businessIds:batch.businessIds,approvalId:batch.approvalId,completedAt:at,scansPaused:true,workerHardOff:true};
 const activation={schemaVersion:1,operation:'activate_staging_fixtures',state:'activated',stage:'pilot',runId:'pilot',until,completedAt:at+1,sourceVersion:release.versionId,
  artifactDigest,bytesDigest,preparedApprovalId:batch.approvalId,request,target,scanIds:batch.scanIds,businessIds:batch.businessIds,
  expected:{...batch.expected,businessesEnabled:true,scansPaused:false,activatedAt:at,until},activatedVersion:versionId,scansPaused:false,workerHardOff:false};
 const stop={schemaVersion:1,operation:'stop_staging_fixtures',state:'stopped',stage:'pilot',runId:'pilot',preparedApprovalId:batch.approvalId,
  sourceVersion:release.versionId,artifactDigest,bytesDigest,until,target,scanIds:batch.scanIds,businessIds:batch.businessIds,
  scansPaused:true,workerHardOff:true,schedules:0,completedAt:at+300};
 const qt={environment:'staging',workerName:'tallyman-staging',queueId:target.queueId};
 const pause={schemaVersion:1,operation:'set_staging_fixture_queue_delivery',state:'configured',beforePaused:false,requestedPaused:true,currentPaused:true,changed:true,
  completedAt:at+301,target:qt,stableConfig:{target:qt},workerVersion:'paused-version'};
 const q={schemaVersion:1,operation:'pilot_queue_quiescence',versionId,pausedWorkerVersion:pause.workerVersion,observedAt:at+302,
  activationDigest:hash(pretty(activation)),stopDigest:hash(pretty(stop)),pauseDigest:hash(pretty(pause)),observationDigest:'d'.repeat(64)};
 const scan=batch.expected.scans[0],kw=batch.statements.find(x=>x.sql.startsWith('INSERT INTO keywords')),pts=batch.statements.find(x=>x.sql.startsWith('INSERT INTO grid_points'));
 const jobs=JSON.parse(kw.params[1]).flatMap(k=>JSON.parse(pts.params[1]).map(p=>({id:scan.scanId+':'+k.id+':'+p.pointIndex,scan_id:scan.scanId,config_id:scan.configId,keyword_id:k.id,point_index:p.pointIndex})));
 const events=[];
 for(let i=0;i<jobs.length;i++){
  const j=jobs[i],time=at+10+i,requestId='request-'+i;
  Object.assign(j,{state:'succeeded',paid_attempts:1,claim_token:'token-'+i,started_at:time,finished_at:time,outcome:'ranked',rank:7,provider_task_id:`fixture-${j.id.slice(0,40)}-token-${i}`.replaceAll(':','_'),provider_cost_microusd:2000,error_code:null});
  const worker={scriptName:target.workerName,scriptVersion:{id:versionId},eventType:'queue'};
  events.push({timestamp:time*1000,$metadata:{id:'invocation-'+i,requestId,type:'cf-worker-event'},$workers:{...worker,cpuTimeMs:i===20?11:0,wallTimeMs:10,outcome:i===20?'exceededCpu':'ok'}},
   {timestamp:time*1000+100,$metadata:{id:'log-'+i,requestId,type:'cf-worker-log'},$workers:worker,source:{event:'tallyman_queue_workload',schemaVersion:1,profile:'near_limit',applicationVersion:commit,benchmarkUntil:until,at:time,
    kind:'provider_result',completed:true,batchSize:1,jobId:j.id,scanId:j.scan_id,publicationId:'publication-'+i,deliveryId:'delivery-'+i,attemptId:j.claim_token,
    armId:null,dropId:null,ackId:null,providerCalls:1,outcomeSaved:true,resultState:'succeeded',errorCode:null,reason:null}});
 }
 const scenario={id:'queue_near_limit',workerName:target.workerName,versionId,from:at*1000,to:q.observedAt*1000,expectedInvocations:'observed'};
 const raw={source:'cloudflare_workers_logs',capturedAt:now,scenario,pages:[{success:true,result:{run:{status:'COMPLETED'},events:{count:events.length,events}}}]};
 const f={raw,prepared,activation,stop,pause,jobs,quiescence:q,events};
 f.verify=overrides=>{const streams=Object.fromEntries(['raw','prepared','activation','stop','pause','jobs','quiescence'].map(k=>[k,pretty(f[k])]));
  return derivePilotQueueWindows({...Object.fromEntries(Object.entries(streams).map(([k,v])=>[k+'Bytes',v])),receiptDigests:Object.fromEntries(Object.entries(streams).map(([k,v])=>[k,hash(v)])),now,...overrides});};
 return f;
}
test('exact 245 full pilot invocations yield distinct first and second 100 and remaining45, preserving CPU failure',async()=>{
 const f=await fixture(),p=await f.verify();assert.equal(p.disposition,'proposal_only');assert.deepEqual(p.sampleIds.map(x=>x.length),[100,100,45]);assert.equal(new Set(p.sampleIds.flat()).size,245);
 assert.deepEqual(p.plans.map(x=>x.id),['queue_results_100','queue_near_limit']);assert.equal(p.plans[0].to+1,p.plans[1].from);
 assert.equal(p.samples[20].outcome,'exceededCpu');assert.equal(p.samples[20].cpuMs,11);assert.equal(p.remaining.invocations,45);
});
for(const [name,alter] of [
 ['first split timestamp tie',f=>{f.events[200].timestamp=f.events[198].timestamp;}],
 ['second split timestamp tie',f=>{f.events[400].timestamp=f.events[398].timestamp;}],
 ['incomplete pages',f=>f.events.pop()],
 ['sampled query',f=>f.raw.pages[0].result.statistics={abr_level:2}],
 ['duplicate invocation request',f=>{f.events[2].$metadata.requestId=f.events[0].$metadata.requestId;}],
 ['truncated telemetry',f=>f.events[0].$workers.truncated=true],
 ['wrong version',f=>f.events[0].$workers.scriptVersion.id='other-version'],
 ['cropped interval',f=>f.raw.scenario.from+=1],
 ['wrong observed mode',f=>f.raw.scenario.expectedInvocations=245],
 ['duplicate result job',f=>f.events[3].source.jobId=f.events[1].source.jobId],
 ['missing result log',f=>f.events[1].source={event:'other'}],
 ['result not saved',f=>f.events[1].source.outcomeSaved=false],
 ['wrong D1 result',f=>f.jobs[0].rank=6],
 ['wrong fixture result task identity',f=>f.jobs[0].provider_task_id='fixture-other'],
 ['missing D1 result',f=>f.jobs.pop()],
 ['wrong quiescence provenance',f=>f.quiescence.pauseDigest='0'.repeat(64)],
 ['wrong pause state',f=>f.pause.currentPaused=false],
 ['completion crosses split',f=>f.events[199].timestamp=f.events[200].timestamp],
 ['non-workload log crosses split',f=>{f.events.push({...f.events[199],timestamp:f.events[200].timestamp,$metadata:{...f.events[199].$metadata,id:'extra-log'},source:{event:'other'}});f.raw.pages[0].result.events.count++;}],
]) test(name+' refuses without favorable selection',async()=>{const f=await fixture();alter(f);await assert.rejects(f.verify());});


test('pilot observation refuses ambiguous extra or replacement Queue workload strings',async()=>{
 for(const source of malformedMarkerCandidates('tallyman_queue_workload')){
  const f=await fixture(),extra=structuredClone(f.events[1]);extra.$metadata.id='ambiguous-extra';extra.source=source;
  f.events.push(extra);f.raw.pages[0].result.events.count++;await assert.rejects(f.verify());
 }
 const f=await fixture();f.events[1].source=duplicatedMarkerVersion(f.events[1].source);await assert.rejects(f.verify());
 const valid=await fixture();valid.events[1].source=JSON.stringify(valid.events[1].source);assert.equal((await valid.verify()).samples.length,245);
});
