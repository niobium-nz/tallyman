import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {buildFixtureBatch} from '../../scripts/gates/fixture.mjs';
import {deriveEpochTargetDigest,EPOCH_CLAIM_ID,EPOCH_CLAIM_TYPE,EPOCH_SUBJECT} from '../../scripts/gates/epoch-guard.mjs';
import {proposeExactBookmarkRehearsal,verifyExactBookmarkReadback,verifyBookmarkRecoveryBarrier} from '../../scripts/gates/bookmark-recovery-contract.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex'),blob=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
const time=1800000000,source={commit:'a'.repeat(40),runId:'100',runAttempt:'1',artifactDigest:'b'.repeat(64),bytesDigest:'c'.repeat(64),versionId:'fictional-original-version'};
const target={environment:'staging',accountId:'1'.repeat(32),workerName:'tallyman-staging',workerTag:'fictional_worker-tag',ownershipMarker:'tallyman:v1:staging',databaseId:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',queueId:'2'.repeat(32)};
const targetDigest=deriveEpochTargetDigest(target),epochPrivateIntentDigest='d'.repeat(64),originalRecordDigest='e'.repeat(64);
const mark=n=>n.toString(16).padStart(8,'0')+'-00000002-00004e2f-'+'0'.repeat(32);
async function fixture(){
 const scheduledAt=Math.ceil((time+100)/900)*900,request={schemaVersion:1,environment:'staging',runId:'fictional',stage:'pilot',scheduledAt,
  release:{commit:source.commit,runId:source.runId,runAttempt:source.runAttempt,artifactDigest:source.artifactDigest,versionId:source.versionId}};
 const batch=await buildFixtureBatch({runId:request.runId,stage:request.stage,scheduledAt,sourceCommit:source.commit,now:time});
 const prepared={schemaVersion:1,operation:'prepare_staging_fixtures',state:'prepared',createdAt:time,completedAt:time+1,request,
  target:{environment:'staging',workerName:target.workerName,databaseId:target.databaseId,queueId:target.queueId},artifactDigest:source.artifactDigest,bytesDigest:source.bytesDigest,
  ...Object.fromEntries(['expected','scanIds','configIds','businessIds','approvalId'].map(k=>[k,batch[k]])),scansPaused:true,workerHardOff:true};
 const scan=batch.expected.scans[0],kw=JSON.parse(batch.statements.find(s=>s.sql.startsWith('INSERT INTO keywords')&&s.params[0]===scan.configId).params[1])[0],
  pt=JSON.parse(batch.statements.find(s=>s.sql.startsWith('INSERT INTO grid_points')&&s.params[0]===scan.configId).params[1])[0];
 const job={id:scan.scanId+':'+kw.id+':'+pt.pointIndex,scanId:scan.scanId,configId:scan.configId,businessId:scan.businessId,
  scheduleSlot:batch.statements.find(s=>s.sql.startsWith('INSERT INTO scans')&&s.params[0]===scan.scanId).params[3],state:'pending',paidAttempts:0};
 const claim={schemaVersion:1,state:'claimed',targetDigest,sourceCommit:source.commit,releaseRunId:source.runId,releaseRunAttempt:source.runAttempt,artifactDigest:source.artifactDigest,bytesDigest:source.bytesDigest,privateIntentDigest:epochPrivateIntentDigest,createdAt:time-10};
 const details_json=JSON.stringify(claim),rows=[{id:EPOCH_CLAIM_ID,event_type:EPOCH_CLAIM_TYPE,subject_id:EPOCH_SUBJECT,created_at:time-10,details_json}];
 const candidate={bookmark:mark(1),capturedAt:scheduledAt+10,targetDigest,claimDigest:hash(details_json),originalRecordDigest,job,receiptDigest:'1'.repeat(64)};
 const completed={id:job.id,scanId:job.scanId,state:'succeeded',paidAttempts:1,startedAt:scheduledAt+20,finishedAt:scheduledAt+30,providerTaskId:'fixture-task',receiptDigest:'2'.repeat(64)};
 const observedInventory={totals:[{kind:'phase',group_key:'development',reserved_microusd:987500},{kind:'month',group_key:batch.expected.budgetMonth,reserved_microusd:987500}],policies:[{month:batch.expected.budgetMonth,cap_microusd:5000000,policy_revision:'fictional'}],developmentCap:1000000,
  evidence:[{id:job.id,scan_id:job.scanId,state:completed.state,started_at:completed.startedAt,provider_task_id:completed.providerTaskId}],slots:[{business_id:job.businessId,schedule_slot:job.scheduleSlot}]};
 const payload={recoveryId:'fictional-recovery',environment:'staging',databaseId:target.databaseId,workerName:target.workerName,capturedAt:scheduledAt+100,...observedInventory};
 const checkpoint={version:1,payload,digest:hash(JSON.stringify(payload))},checkpointReadback=Buffer.from(JSON.stringify(checkpoint,null,2)+'\n');
 const privateIdentity={repositoryId:55,ownerId:66};
 const checkpointReceipt={...privateIdentity,path:'gate-evidence/v1/cohort-'+targetDigest.slice(0,32)+'/recovery/checkpoint.json',branch:'main',commit:'f'.repeat(40),blobSha:blob(checkpointReadback),sha256:hash(checkpointReadback),size:checkpointReadback.length};
 const controls={workerHardOff:true,databasePaused:true,queuePaused:true,cronCount:0,recoveryLock:payload.recoveryId+':'+checkpoint.digest,recoveryActive:true,checkpointDigest:checkpoint.digest};
 const controller={commit:source.commit,runId:'300',runAttempt:'1',repositoryId:70},predecessor={phase:'retention-restore',controller:{...controller,runId:'200'},receiptDigest:'3'.repeat(64)};
 const input={hold:'held-v1',target,source,rows,epochPrivateIntentDigest,originalRecordDigest,controller,predecessor,prepared,candidate,completed,checkpoint,checkpointReadback,checkpointReceipt,privateIdentity,observedInventory,controls,now:scheduledAt+200};
 const readback={hold:'held-v1',rows,response:{success:true,errors:[],result:{previous_bookmark:mark(2),bookmark:mark(3)}},observedBookmark:mark(4),restoredJob:job,originalRecordDigest,controls:{...controls,recoveryActive:false,checkpointDigest:null}};
 const barrier={hold:'held-v1',rows,inventory:observedInventory,controls,blockedBefore:payload.capturedAt,oldDispatchable:0,integrity:'ok',foreignKeys:0,
  recoveryEvidenceRows:[{recovery_id:payload.recoveryId,job_id:job.id,scan_id:job.scanId,prior_state:'succeeded',started_at:completed.startedAt,provider_task_id:completed.providerTaskId,review_state:'unreviewed'}],
  recoverySlotRows:[{business_id:job.businessId,schedule_slot:job.scheduleSlot,recovery_id:payload.recoveryId}]};
 return {input,readback,barrier};
}
test('exact bookmark, retained checkpoint, held claim and canonical synthetic paid slot propose only; native new bookmark and barrier independently verified',async()=>{
 const f=await fixture(),proposal=await proposeExactBookmarkRehearsal(f.input);
 assert.equal(proposal.state,'proposal_only');assert.ok(Object.isFrozen(proposal));
 const observation=verifyExactBookmarkReadback({...f.readback,proposal});assert.equal(observation.targetBookmark,mark(1));assert.equal(observation.newBookmark,mark(3));
 const result=verifyBookmarkRecoveryBarrier({...f.barrier,proposal,observation});assert.equal(result.acceptance,'not_evaluated');assert.equal(result.lock,'retained');assert.equal(result.queueReplay,'not_evaluated');
});
for(const change of [
 x=>x.hold='unclaimed-v1',x=>x.rows=[],x=>x.candidate.capturedAt=x.rows[0].created_at,x=>x.now=x.candidate.capturedAt+7*86400+1,
 x=>x.candidate.bookmark='timestamp',x=>x.candidate.job.id='foreign-job',x=>x.completed.startedAt=x.candidate.capturedAt,
 x=>x.predecessor.phase='pilot-stop',x=>x.checkpointReadback=Buffer.from('different'),x=>x.checkpointReceipt.path='other',
 x=>x.observedInventory={...x.observedInventory,evidence:[]},x=>x.controls.queuePaused=false,x=>x.controls.recoveryLock='clear'
]){
 test('malformed or mismatched source/bookmark/checkpoint/held control refuses proposal',async()=>{const f=await fixture();change(f.input);await assert.rejects(proposeExactBookmarkRehearsal(f.input));});
}
test('wrong restored job, lost claim, fake proposal, ambiguous native response or lock drift refuses readback',async()=>{
 const f=await fixture(),proposal=await proposeExactBookmarkRehearsal(f.input);
 for(const patch of [{proposal:{...proposal}},{rows:[]},{restoredJob:{...f.readback.restoredJob,paidAttempts:1}},
  {response:{success:false}},{response:{success:true,errors:[],result:{bookmark:mark(1),previous_bookmark:mark(2)}}},
  {controls:{...f.readback.controls,recoveryLock:'clear'}}])assert.throws(()=>verifyExactBookmarkReadback({...f.readback,proposal,...patch}));
});
test('lost paid tuples/slot/cap/reservation or forged observation stops barrier',async()=>{
 const f=await fixture(),proposal=await proposeExactBookmarkRehearsal(f.input),observation=verifyExactBookmarkReadback({...f.readback,proposal});
 for(const patch of [{observation:{...observation}},{oldDispatchable:1},{integrity:'bad'},{recoveryEvidenceRows:[]},{recoverySlotRows:[]},
  {inventory:{...f.barrier.inventory,developmentCap:1000001}},{inventory:{...f.barrier.inventory,totals:[]}}])assert.throws(()=>verifyBookmarkRecoveryBarrier({...f.barrier,proposal,observation,...patch}));
});
