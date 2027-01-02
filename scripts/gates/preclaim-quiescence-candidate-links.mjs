// Pure consistency of six already defined *candidate* links in the existing
// quiescence record shape. No actual evidence association, ledger/finality,
// native acquisition, stored proof, admission or effect.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {readUnclaimedBackgroundControlReceiptCandidates,readUnclaimedBackgroundCoordinatorCaptures} from './held-background-coordinator.mjs';
import {derivePreclaimQueueConfigReceiptCandidate} from './preclaim-queue-config-receipt-candidate.mjs';
import {derivePreclaimWorkerConfigReceiptCandidate} from './preclaim-worker-config-receipt-candidate.mjs';
import {gateError} from './private-files.mjs';
const fail=v=>{if(!v)gateError('preclaim_quiescence_candidate_links_unverified');};
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$(?![\s\S])/.test(v);
const hash=b=>createHash('sha256').update(b).digest('hex');
const knownRoles=Object.freeze(['beforeReceiptDigest','afterReceiptDigest','firstRawDigest','secondRawDigest','queueConfigDigest','workerConfigDigest']);
const unresolvedRoles=Object.freeze(['ingestionWitnessDigest','ledgerDigest']);
function parsed(bytes,sha){
 fail(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=65536&&digest(sha)&&hash(bytes)===sha);
 const v=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes));
 fail(Buffer.from(JSON.stringify(v,null,2)+'\n').equals(bytes));return v;
}
export function verifyPreclaimQuiescenceCandidateLinks({coordinator,quiescenceBytes,quiescenceSha256,...extra}={}){
 try{
  fail(Object.keys(extra).length===0);
  const q=parsed(quiescenceBytes,quiescenceSha256),
   c=readUnclaimedBackgroundControlReceiptCandidates(coordinator),raw=readUnclaimedBackgroundCoordinatorCaptures(coordinator),
   queue=derivePreclaimQueueConfigReceiptCandidate({coordinator}),worker=derivePreclaimWorkerConfigReceiptCandidate({coordinator});
  const b=JSON.parse(c.beforeBytes),a=JSON.parse(c.afterBytes);
  fail([c,queue,worker].every(v=>v.effectAuthority===false&&v.quiescenceVerified===false)&&
   b.role==='before_readback'&&a.role==='after_readback'&&same(b.binding,a.binding)&&
   [queue,worker].every(v=>v.beforeReceiptDigest===c.beforeDigest&&v.afterReceiptDigest===c.afterDigest));
  const links={beforeReceiptDigest:hash(c.beforeBytes),afterReceiptDigest:hash(c.afterBytes),
   firstRawDigest:hash(raw.firstRaw),secondRawDigest:hash(raw.secondRaw),
   queueConfigDigest:hash(queue.queueConfigReceiptBytes),workerConfigDigest:hash(worker.workerConfigReceiptBytes)};
  fail(links.beforeReceiptDigest===c.beforeDigest&&links.afterReceiptDigest===c.afterDigest&&
   links.firstRawDigest===coordinator.observation.firstRawDigest&&links.secondRawDigest===coordinator.observation.secondRawDigest&&
   links.queueConfigDigest===queue.queueConfigReceiptDigest&&links.workerConfigDigest===worker.workerConfigReceiptDigest&&
   new Set(Object.values(links)).size===knownRoles.length);
  fail(exact(q,['schemaVersion','state','binding','observedAt','capturedAt','markerRowsDigest',...knownRoles,...unresolvedRoles])&&
   q.schemaVersion===1&&q.state==='candidate_retained'&&same(q.binding,b.binding)&&
   q.markerRowsDigest===b.binding.markerRowsDigest&&q.observedAt===c.observedAt&&q.capturedAt===c.capturedAt&&
   knownRoles.every(k=>q[k]===links[k])&&unresolvedRoles.every(k=>digest(q[k])));
  // Unknown slots remain syntactic digest references only. Neither their
  // byte origin, meaning, identity nor relationship to other roles is known.
  return {disposition:'six_candidate_links_only',quiescenceSha256,candidateLinkCount:knownRoles.length,
   candidateRoles:[...knownRoles],unresolvedRoles:[...unresolvedRoles],actualRoleAssociation:'not_evaluated',
   actualIngestionFinality:'not_evaluated',actualLedger:'not_evaluated',continuousHold:'not_evaluated',physicalBacklog:'not_evaluated',
   ownerReviewVerified:false,headroomQualified:false,quiescenceVerified:false,effectAuthority:false};
 }catch{gateError('preclaim_quiescence_candidate_links_unverified');}
}
