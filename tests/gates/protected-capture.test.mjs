import {test} from 'node:test';
import assert from 'node:assert/strict';
import {deriveCaptureRecord,summarizeRetainedCaptures} from '../../scripts/gates/protected-capture.mjs';
import {sha256} from '../../scripts/gates/evaluate.mjs';
import {queueWorkloadFixture} from './queue-workload-fixture.mjs';
const NOW=Date.parse('2026-12-30T00:00:00Z'),bytes=v=>Buffer.from(JSON.stringify(v,null,2)+'\n');
const counts=()=>({unpaidClaimsRecovered:0,paidClaimsUnknown:0,deadlineJobsCancelled:0,deadlinePaidUnknown:0,publishedJobs:0,deletedJobs:0,deletedSummaries:0,deletedAuditEvents:0});
function capture(id='queue_near_limit'){
 const scheduled=id.startsWith('scheduled'),handler=scheduled?'cron':'queue';
 const scenario={id,workerName:'tallyman-staging',versionId:'fictional-version',from:NOW-60000,to:NOW-1000,expectedInvocations:100};
 const events=[];for(let i=0;i<100;i++){
  const w={scriptName:scenario.workerName,scriptVersion:{id:scenario.versionId},eventType:handler};
  events.push({dataset:'cloudflare-workers',timestamp:NOW-5000+i,$metadata:{id:'fiction-event-'+i,requestId:'fictional-request-'+i,type:'cf-worker-event'},$workers:{...w,cpuTimeMs:i%10,wallTimeMs:20,outcome:'ok'}});
  if(scheduled){const c=counts();if(i===0)c.publishedJobs=25;const value={event:'tallyman_scheduled_workload',schemaVersion:1,branch:'collector',status:i===0?'worked':'idle',completed:true,counts:c};
    events.push({dataset:'cloudflare-workers',timestamp:NOW-5000+i,$metadata:{id:'fiction-log-'+i,requestId:'fictional-request-'+i,type:'cf-worker-log',level:'log'},$workers:w,source:value});}
 }
 return {source:'cloudflare_workers_logs',capturedAt:NOW,scenario,pages:[{success:true,result:{run:{status:'COMPLETED'},events:{count:events.length,events}}}]};
}
test('one exact original raw plan produces a partial receipt; literal observed count and failed CPU samples are preserved',async()=>{
 const raw=capture();raw.scenario.expectedInvocations='observed';raw.pages[0].result.events.events[3].$workers.cpuTimeMs=10;raw.pages[0].result.events.events[4].$workers.outcome='exceededCpu';
 const r=await deriveCaptureRecord({rawBytes:bytes(raw),now:NOW});
 assert.deepEqual(r.record.rawPlan,raw.scenario);assert.equal(r.record.partial.expectedInvocations,100);assert.equal(r.record.partial.samples[3].cpuMs,10);assert.equal(r.record.partial.samples[4].outcome,'exceededCpu');
 assert.equal(r.record.workloadCapture,'not_requested');assert.equal(r.record.validationGate,'not_evaluated');assert.equal(r.workload,null);
 assert.equal(r.record.proofs[0].sha256,sha256(bytes(raw)));assert.ok(!Object.hasOwn(r.record.partial,'workload'));
});
test('scheduled receipt normalizes exact tracked workload but never claims gate completeness',async()=>{
 const raw=capture('scheduled_dispatch_25'),r=await deriveCaptureRecord({rawBytes:bytes(raw),now:NOW});
 assert.equal(r.record.workloadCapture,'verified');assert.deepEqual(r.record.partial.workload,{maximumInvocations:1,partialInvocations:0,idleInvocations:99});
 assert.equal(r.record.partial.workloadProofSha256,sha256(bytes(r.workload)));assert.equal(r.record.proofs.length,2);
});
test('missing scheduled workload, stale capture, duplicate request IDs, altered raw serialization and unknown metrics fail',async()=>{
 for(const mutate of [r=>{r.pages[0].result.events.events[1].source='no workload';},r=>{r.pages[0].result.events.events[2].$metadata.requestId=r.pages[0].result.events.events[0].$metadata.requestId;},r=>{r.pages[0].result.events.events[0].$workers.cpuTimeMs=null;},r=>{r.extra='unknown';}]){
  const raw=capture('scheduled_dispatch_25');mutate(raw);await assert.rejects(deriveCaptureRecord({rawBytes:bytes(raw),now:NOW}));
 }
 const raw=capture();await assert.rejects(deriveCaptureRecord({rawBytes:bytes(raw),now:NOW+7*86400000}));
 await assert.rejects(deriveCaptureRecord({rawBytes:Buffer.from(JSON.stringify(raw)),now:NOW}));
 await assert.rejects(deriveCaptureRecord({rawBytes:bytes(raw),factsBytes:Buffer.from('{}'),now:NOW}));
});
test('mixed oversized queue uses exact supplied bytes in pure derivation; missing or changed facts cannot qualify',async t=>{
 const f=await queueWorkloadFixture(t),r=await deriveCaptureRecord({rawBytes:bytes(f.raw),factsBytes:bytes(f.facts),now:f.now});
 assert.equal(r.record.workloadCapture,'verified');assert.deepEqual(r.record.partial.workload,{maximumInvocations:100,partialInvocations:3,idleInvocations:0});
 assert.equal(r.record.proofs.length,3);assert.equal(r.record.proofs[1].sha256,sha256(bytes(f.facts)));
 await assert.rejects(deriveCaptureRecord({rawBytes:bytes(f.raw),now:f.now}));
 const bad=structuredClone(f.facts);bad.rows.jobs.pop();await assert.rejects(deriveCaptureRecord({rawBytes:bytes(f.raw),factsBytes:bytes(bad),now:f.now}));
});
test('final summary does not accept arbitrary asserted prior phases or a supplied convenience file',async()=>{
 await assert.rejects(summarizeRetainedCaptures({prefix:{next:'capture-summary',phases:[]},now:NOW}));
});
