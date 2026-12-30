// Source-only exact bookmark rehearsal proposition and readback contract.
// No HTTP, mutation, Queue push, owner approval, restore, retry or lock clearing.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {verifyHeldEpochClaim} from './held-epoch-contract.mjs';
import {buildFixtureBatch} from './fixture.mjs';
import {validateRequest} from './prepare-fixtures.mjs';
import {validateCheckpoint} from '../ops/control.mjs';
import {gateError} from './private-files.mjs';
const fail=(v,code='bookmark_recovery_unverified')=>{if(!v)gateError(code);};
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const hash=b=>createHash('sha256').update(b).digest('hex');
const blob=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$(?![\s\S])/.test(v);
const sha=v=>typeof v==='string'&&/^[a-f0-9]{40}$(?![\s\S])/.test(v);
const bookmark=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{8}-[a-f0-9]{8}-[a-f0-9]{32}$(?![\s\S])/.test(v);
const positive=v=>Number.isSafeInteger(v)&&v>0;
const integer=v=>Number.isSafeInteger(v)&&v>=0;
const run=v=>typeof v==='string'&&/^[1-9][0-9]{0,15}$(?![\s\S])/.test(v)&&positive(Number(v));
const MAX=8*1024**2, WEEK=7*86400;
const bytes=v=>Buffer.from(JSON.stringify(v,null,2)+'\n');
const scopeOf=d=>'cohort-'+d.slice(0,32);
const unique=(rows,key)=>new Set(rows.map(key)).size===rows.length;
const proposals=new WeakSet(), observations=new WeakSet();
function immutable(v){if(v&&typeof v==='object'){for(const item of Object.values(v))immutable(item);Object.freeze(v);}return v;}
const copy=structuredClone;
function privateReceipt(r,expected,scope,identity){
  fail(r&&r.repositoryId===identity.repositoryId&&r.ownerId===identity.ownerId&&r.size===expected.length&&r.sha256===hash(expected),'bookmark_checkpoint_receipt_invalid');
  if(expected.length<=512*1024){
    fail(r.path===`gate-evidence/v1/${scope}/recovery/checkpoint.json`&&r.branch==='main'&&sha(r.commit)&&r.blobSha===blob(expected),'bookmark_checkpoint_receipt_invalid');
  }else{
    fail(r.tag==='tallyman-evidence-v1-'+scope&&positive(r.releaseId)&&positive(r.assetId)&&sha(r.targetCommit)&&r.name==='evidence-record-'+hash(expected)+'.bin','bookmark_checkpoint_receipt_invalid');
  }
}
function inventory(i){
  fail(exact(i,['totals','policies','developmentCap','evidence','slots'])&&Array.isArray(i.totals)&&i.totals.length<=1000&&Array.isArray(i.policies)&&i.policies.length<=1000&&
    Array.isArray(i.evidence)&&i.evidence.length<=5000&&Array.isArray(i.slots)&&i.slots.length<=10000&&integer(i.developmentCap)&&i.developmentCap<=1000000);
  fail(i.totals.every(r=>exact(r,['kind','group_key','reserved_microusd'])&&integer(r.reserved_microusd)&&
    (r.kind==='month'?/^\d{4}-(0[1-9]|1[0-2])$/.test(r.group_key):r.kind==='phase'&&['development','production'].includes(r.group_key)))&&unique(i.totals,r=>r.kind+':'+r.group_key));
  fail(i.policies.every(r=>exact(r,['month','cap_microusd','policy_revision'])&&/^\d{4}-(0[1-9]|1[0-2])$/.test(r.month)&&integer(r.cap_microusd)&&r.cap_microusd<=5000000&&typeof r.policy_revision==='string')&&unique(i.policies,r=>r.month));
  fail(i.evidence.every(r=>exact(r,['id','scan_id','state','started_at','provider_task_id'])&&typeof r.id==='string'&&r.id.length>0&&r.id.length<=512&&typeof r.scan_id==='string'&&r.scan_id.length>0&&positive(r.started_at)&&['request_started','succeeded','failed','unknown'].includes(r.state)&&(r.provider_task_id===null||typeof r.provider_task_id==='string'&&r.provider_task_id.length<=200))&&unique(i.evidence,r=>r.id));
  fail(i.slots.every(r=>exact(r,['business_id','schedule_slot'])&&typeof r.business_id==='string'&&r.business_id.length>0&&typeof r.schedule_slot==='string'&&r.schedule_slot.length>0&&r.schedule_slot.length<=180)&&unique(i.slots,r=>JSON.stringify([r.business_id,r.schedule_slot])));
  const policyByMonth=new Map(i.policies.map(r=>[r.month,r.cap_microusd]));
  for(const r of i.totals){
    if(r.kind==='month')fail(policyByMonth.has(r.group_key)&&r.reserved_microusd<=policyByMonth.get(r.group_key),'bookmark_recovery_reservation_invalid');
    if(r.kind==='phase'&&r.group_key==='development')fail(r.reserved_microusd<=i.developmentCap,'bookmark_recovery_reservation_invalid');
  }
  return i;
}
function control(c,lock){
  // Supplied independently observed exact state, not proof of quiescence.
  fail(exact(c,['workerHardOff','databasePaused','queuePaused','cronCount','recoveryLock','recoveryActive','checkpointDigest'])&&
    c.workerHardOff===true&&c.databasePaused===true&&c.queuePaused===true&&c.cronCount===0&&c.recoveryLock===lock&&typeof c.recoveryActive==='boolean'&&
    (c.checkpointDigest===null||digest(c.checkpointDigest)),'bookmark_recovery_controls_unverified');
}
async function canonicalJob(prepared,source,job){
  fail(prepared?.operation==='prepare_staging_fixtures'&&prepared.state==='prepared'&&prepared.schemaVersion===1&&prepared.scansPaused===true&&prepared.workerHardOff===true);
  const req=validateRequest(prepared.request);
  fail(req.release.commit===source.commit&&req.release.runId===source.runId&&req.release.runAttempt===source.runAttempt&&req.release.artifactDigest===source.artifactDigest&&prepared.bytesDigest===source.bytesDigest);
  const batch=await buildFixtureBatch({runId:req.runId,stage:req.stage,scheduledAt:req.scheduledAt,sourceCommit:req.release.commit,now:prepared.createdAt});
  for(const k of ['expected','scanIds','configIds','businessIds','approvalId'])fail(same(prepared[k],batch[k]));
  const scan=batch.expected.scans.find(s=>s.scanId===job.scanId);
  fail(scan&&scan.businessId===job.businessId&&scan.configId===job.configId);
  const kw=batch.statements.find(s=>s.sql.startsWith('INSERT INTO keywords')&&s.params[0]===scan.configId);
  const pt=batch.statements.find(s=>s.sql.startsWith('INSERT INTO grid_points')&&s.params[0]===scan.configId);
  const keys=JSON.parse(kw.params[1]),points=JSON.parse(pt.params[1]);
  const ids=keys.flatMap(k=>points.map(p=>`${scan.scanId}:${k.id}:${p.pointIndex}`));
  const statement=batch.statements.find(s=>s.sql.startsWith('INSERT INTO scans')&&s.params[0]===scan.scanId);
  fail(ids.includes(job.id)&&job.scheduleSlot===statement.params[3],'bookmark_recovery_cohort_invalid');
}
function controller(c,source){
  fail(exact(c,['commit','runId','runAttempt','repositoryId'])&&c.commit===source.commit&&run(c.runId)&&c.runId!==source.runId&&c.runAttempt==='1'&&positive(c.repositoryId));
}
/** Pure proposition, never an executable restore descriptor or authorization.
 * The future fixed controller must independently verify custody, native
 * predecessor success, exact private checkpoint readback and owner reviews. */
export async function proposeExactBookmarkRehearsal({hold,target,rows,source,epochPrivateIntentDigest,originalRecordDigest,controller:current,
  predecessor,prepared,candidate,completed,checkpoint,checkpointReadback,checkpointReceipt,privateIdentity,observedInventory,controls,now}){
  const held=verifyHeldEpochClaim({hold,target,rows,source,privateIntentDigest:epochPrivateIntentDigest});
  fail(digest(originalRecordDigest)&&positive(now)&&exact(privateIdentity,['repositoryId','ownerId'])&&positive(privateIdentity.repositoryId)&&positive(privateIdentity.ownerId));
  controller(current,source);
  fail(exact(predecessor,['phase','controller','receiptDigest'])&&predecessor.phase==='retention-restore'&&digest(predecessor.receiptDigest));
  controller(predecessor.controller,source);fail(predecessor.controller.runId!==current.runId&&predecessor.controller.repositoryId===current.repositoryId);
  fail(exact(candidate,['bookmark','capturedAt','targetDigest','claimDigest','originalRecordDigest','job','receiptDigest'])&&bookmark(candidate.bookmark)&&positive(candidate.capturedAt)&&
    candidate.capturedAt>held.createdAt&&candidate.capturedAt>=now-WEEK&&candidate.capturedAt<now&&candidate.targetDigest===held.targetDigest&&candidate.claimDigest===held.claimDigest&&candidate.originalRecordDigest===originalRecordDigest&&digest(candidate.receiptDigest));
  const job=candidate.job;
  fail(exact(job,['id','scanId','configId','businessId','scheduleSlot','state','paidAttempts'])&&job.state==='pending'&&job.paidAttempts===0);
  await canonicalJob(prepared,source,job);
  fail(same(prepared.target,{environment:'staging',workerName:target.workerName,databaseId:target.databaseId,queueId:target.queueId}));
  fail(exact(completed,['id','scanId','state','paidAttempts','startedAt','finishedAt','providerTaskId','receiptDigest'])&&completed.id===job.id&&completed.scanId===job.scanId&&
    completed.state==='succeeded'&&completed.paidAttempts===1&&positive(completed.startedAt)&&completed.startedAt>candidate.capturedAt&&
    positive(completed.finishedAt)&&completed.finishedAt>=completed.startedAt&&completed.finishedAt<=now&&(completed.providerTaskId===null||typeof completed.providerTaskId==='string')&&digest(completed.receiptDigest));
  const checkpointBytes=bytes(checkpoint);
  fail(checkpointBytes.length<=MAX&&Buffer.isBuffer(checkpointReadback)&&checkpointReadback.equals(checkpointBytes),'bookmark_checkpoint_not_retained');
  privateReceipt(checkpointReceipt,checkpointBytes,scopeOf(held.targetDigest),privateIdentity);
  const p=validateCheckpoint(checkpoint,{environment:'staging',database:{id:target.databaseId},workerName:target.workerName});
  fail(exact(checkpoint,['version','payload','digest'])&&exact(p,['recoveryId','environment','databaseId','workerName','capturedAt','totals','policies','developmentCap','evidence','slots'])&&
    positive(p.capturedAt)&&p.capturedAt>=completed.finishedAt&&p.capturedAt<=now&&p.capturedAt>=candidate.capturedAt&&digest(checkpoint.digest));
  const expected=inventory(observedInventory),actual=inventory({totals:p.totals,policies:p.policies,developmentCap:p.developmentCap,evidence:p.evidence,slots:p.slots});
  fail(same(actual,expected),'bookmark_checkpoint_inventory_mismatch');
  fail(actual.totals.some(r=>r.kind==='phase'&&r.group_key==='development'&&r.reserved_microusd>=prepared.expected.reservedMicrousd)&&
    actual.totals.some(r=>r.kind==='month'&&r.group_key===prepared.expected.budgetMonth&&r.reserved_microusd>=prepared.expected.reservedMicrousd),'bookmark_checkpoint_reservation_missing');
  fail(actual.evidence.some(r=>same(r,{id:job.id,scan_id:job.scanId,state:'succeeded',started_at:completed.startedAt,provider_task_id:completed.providerTaskId}))&&
    actual.slots.some(r=>r.business_id===job.businessId&&r.schedule_slot===job.scheduleSlot),'bookmark_checkpoint_paid_slot_missing');
  const lock=p.recoveryId+':'+checkpoint.digest;
  control(controls,lock);fail(controls.recoveryActive===true&&controls.checkpointDigest===checkpoint.digest);
  const proposal=immutable(copy({schemaVersion:1,state:'proposal_only',target,source,targetDigest:held.targetDigest,claimDigest:held.claimDigest,epochPrivateIntentDigest,originalRecordDigest,
    controller:current,predecessor,candidate,completed,checkpointDigest:checkpoint.digest,checkpointReceipt,privateIdentity,checkpoint:actual,
    recoveryId:p.recoveryId,capturedAt:p.capturedAt,lock}));
  proposals.add(proposal);return proposal;
}
/** Actual native response proof is NOT target bookmark equality. The API
 * returns new current and previous-current bookmarks, both distinct from
 * the requested historical bookmark. Maintenance can advance current. */
export function verifyExactBookmarkReadback({proposal,hold,rows,response,observedBookmark,restoredJob,originalRecordDigest,controls}){
  fail(proposals.has(proposal),'bookmark_recovery_proposal_invalid');
  const held=verifyHeldEpochClaim({hold,target:proposal.target,rows,source:proposal.source,privateIntentDigest:proposal.epochPrivateIntentDigest});
  fail(held.claimDigest===proposal.claimDigest&&originalRecordDigest===proposal.originalRecordDigest,'bookmark_recovery_claim_changed');
  fail(response?.success===true&&Array.isArray(response.errors)&&response.errors.length===0&&bookmark(response.result?.bookmark)&&bookmark(response.result?.previous_bookmark)&&
    response.result.previous_bookmark>proposal.candidate.bookmark&&response.result.bookmark>response.result.previous_bookmark&&bookmark(observedBookmark)&&observedBookmark>=response.result.bookmark,'bookmark_recovery_response_unverified');
  fail(same(restoredJob,proposal.candidate.job),'bookmark_recovery_target_state_mismatch');
  control(controls,proposal.lock);
  const observation=immutable({state:'restored_state_observed',claimDigest:held.claimDigest,targetDigest:held.targetDigest,checkpointDigest:proposal.checkpointDigest,
    targetBookmark:proposal.candidate.bookmark,newBookmark:response.result.bookmark,previousBookmark:response.result.previous_bookmark});
  observations.add(observation);return observation;
}
/** Verify exact barrier evidence, held caps, and no old dispatchable work.
 * No lock clear, queue operation, result acceptance or restoration replay. */
export function verifyBookmarkRecoveryBarrier({proposal,observation,hold,rows,inventory:after,recoveryEvidenceRows,recoverySlotRows,controls,blockedBefore,oldDispatchable,integrity,foreignKeys}){
  fail(proposals.has(proposal)&&observations.has(observation)&&observation.claimDigest===proposal.claimDigest&&observation.targetDigest===proposal.targetDigest&&observation.checkpointDigest===proposal.checkpointDigest);
  const held=verifyHeldEpochClaim({hold,target:proposal.target,rows,source:proposal.source,privateIntentDigest:proposal.epochPrivateIntentDigest});
  fail(held.claimDigest===proposal.claimDigest);
  control(controls,proposal.lock);fail(controls.recoveryActive===true&&controls.checkpointDigest===proposal.checkpointDigest&&integer(blockedBefore)&&blockedBefore>=proposal.capturedAt&&oldDispatchable===0&&integrity==='ok'&&foreignKeys===0);
  const old=proposal.checkpoint,current=inventory(after);
  fail(current.totals.length===old.totals.length,'bookmark_recovery_reservation_lost');
  for(const total of old.totals){const row=current.totals.find(r=>r.kind===total.kind&&r.group_key===total.group_key);fail(row&&row.reserved_microusd===total.reserved_microusd,'bookmark_recovery_reservation_lost');}
  for(const cap of old.policies){const row=current.policies.find(r=>r.month===cap.month);fail(row&&row.cap_microusd<=cap.cap_microusd,'bookmark_recovery_cap_changed');}
  fail(current.developmentCap<=old.developmentCap,'bookmark_recovery_cap_changed');
  fail(Array.isArray(recoveryEvidenceRows)&&recoveryEvidenceRows.length===old.evidence.length&&unique(recoveryEvidenceRows,r=>r.job_id),'bookmark_recovery_paid_evidence_lost');
  for(const r of old.evidence){
    fail(current.evidence.some(x=>same(x,r)),'bookmark_recovery_paid_evidence_lost');
    fail(recoveryEvidenceRows.some(x=>same(x,{recovery_id:proposal.recoveryId,job_id:r.id,scan_id:r.scan_id,prior_state:r.state,
      started_at:r.started_at,provider_task_id:r.provider_task_id,review_state:'unreviewed'})),'bookmark_recovery_paid_evidence_lost');
  }
  fail(Array.isArray(recoverySlotRows)&&recoverySlotRows.length<=10000&&unique(recoverySlotRows,r=>JSON.stringify([r.business_id,r.schedule_slot]))&&
    recoverySlotRows.every(r=>exact(r,['business_id','schedule_slot','recovery_id'])&&typeof r.recovery_id==='string'&&r.recovery_id.length>0),'bookmark_recovery_slot_lost');
  for(const r of old.slots)fail(current.slots.some(x=>same(x,r))&&recoverySlotRows.some(x=>x.business_id===r.business_id&&x.schedule_slot===r.schedule_slot),'bookmark_recovery_slot_lost');
  return Object.freeze({state:'barrier_observed',claimDigest:held.claimDigest,reservations:'preserved',paidEvidence:'preserved',slots:'preserved',lock:'retained',queueReplay:'not_evaluated',acceptance:'not_evaluated'});
}
