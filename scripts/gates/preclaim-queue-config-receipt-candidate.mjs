// Pure prospective Queue configuration projection only, not an independently
// acquired record, actual Queue pause, physical backlog or retained association.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {readUnclaimedBackgroundControlReceiptCandidates} from './held-background-coordinator.mjs';
import {gateError} from './private-files.mjs';
const fail=v=>{if(!v)gateError('preclaim_queue_config_receipt_candidate_unverified');};
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const hash=b=>createHash('sha256').update(b).digest('hex');
export function derivePreclaimQueueConfigReceiptCandidate({coordinator,...extra}={}){
 try{
  fail(Object.keys(extra).length===0);
  const c=readUnclaimedBackgroundControlReceiptCandidates(coordinator),
   b=JSON.parse(c.beforeBytes),a=JSON.parse(c.afterBytes),q=b.observation.facts.stableQueue;
  fail(c.effectAuthority===false&&b.schemaVersion===1&&a.schemaVersion===1&&b.role==='before_readback'&&a.role==='after_readback'&&
   same(b.binding,a.binding)&&hash(c.beforeBytes)===c.beforeDigest&&hash(c.afterBytes)===c.afterDigest&&c.beforeDigest!==c.afterDigest&&
   same(q,a.observation.facts.stableQueue)&&same(q,a.finalObservation.facts.stableQueue));
  const t=b.binding.target;
  fail(exact(q,['schemaVersion','target','queue','consumers'])&&q.schemaVersion===1&&
   same(q.target,{accountId:t.accountId,environment:'staging',workerName:t.workerName,queueId:t.queueId})&&
   exact(q.queue,['queue_id','queue_name','settings','producers',...(Object.hasOwn(q.queue,'jurisdiction')?['jurisdiction']:[])])&&
   q.queue.queue_id===t.queueId&&exact(q.queue.settings,['delivery_delay','message_retention_period'])&&
   Array.isArray(q.queue.producers)&&q.queue.producers.length===1&&same(q.queue.producers[0],{type:'worker',script:t.workerName})&&
   Array.isArray(q.consumers)&&q.consumers.length===1&&exact(q.consumers[0],['type','consumer_id','script','settings'])&&
   q.consumers[0].type==='worker'&&q.consumers[0].script===t.workerName&&
   exact(q.consumers[0].settings,['batch_size','max_concurrency','max_retries','max_wait_time_ms','retry_delay']));
  // Copy only the already validated normalized projection; the original
  // readback's pause check is separate and no pause field is reconstructed.
  const bytes=Buffer.from(JSON.stringify({schemaVersion:1,role:'queue_config',binding:b.binding,
   beforeReceiptDigest:c.beforeDigest,afterReceiptDigest:c.afterDigest,stableQueue:q},null,2)+'\n');
  const sha=hash(bytes);
  fail(bytes.length<=8*1024**2&&sha!==c.beforeDigest&&sha!==c.afterDigest);
  return {disposition:'queue_config_receipt_candidate_only',queueConfigReceiptBytes:bytes,queueConfigReceiptDigest:sha,
   beforeReceiptDigest:c.beforeDigest,afterReceiptDigest:c.afterDigest,physicalBacklog:'not_evaluated',
   continuousHold:'not_evaluated',actualPause:'not_evaluated',actualIngestionFinality:'not_evaluated',
   ownerReviewVerified:false,headroomQualified:false,quiescenceVerified:false,effectAuthority:false};
 }catch{gateError('preclaim_queue_config_receipt_candidate_unverified');}
}
