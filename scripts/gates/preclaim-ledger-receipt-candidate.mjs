// Pure supplied preclaim ledger *candidate* link. No row acquisition,
// recovery preparation, SQL, storage, actual provenance, admission or effect.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {readUnclaimedBackgroundControlReceiptCandidates} from './held-background-coordinator.mjs';
import {verifyPreclaimQuiescenceCandidateLinks} from './preclaim-quiescence-candidate-links.mjs';
import {gateError} from './private-files.mjs';
const fail=v=>{if(!v)gateError('preclaim_ledger_receipt_candidate_unverified');};
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$(?![\s\S])/.test(v);
const nat=v=>Number.isSafeInteger(v)&&v>=0&&!Object.is(v,-0);
const hash=b=>createHash('sha256').update(b).digest('hex');
const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n');
const LIMIT=8*1024**2;
function parsed(bytes,sha,limit){
 fail(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=limit&&digest(sha)&&hash(bytes)===sha);
 const v=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes));
 fail(pretty(v).equals(bytes));return v;
}
function suppliedInventory(i,facts){
 // Existing recovery inventory's bounded five components, separately
 // supplied. Zero counts in the control receipt are NOT row arrays.
 fail(exact(i,['totals','policies','developmentCap','evidence','slots'])&&
  Array.isArray(i.totals)&&i.totals.length<=1000&&Array.isArray(i.policies)&&i.policies.length<=1000&&
  Array.isArray(i.evidence)&&i.evidence.length<=5000&&Array.isArray(i.slots)&&i.slots.length<=10000&&
  nat(i.developmentCap)&&i.developmentCap<=1000000);
 fail(i.totals.length===0&&i.evidence.length===0&&i.slots.length===0&&
  i.policies.every((v,index)=>exact(v,['month','cap_microusd','policy_revision'])&&
   typeof v.month==='string'&&/^\d{4}-(0[1-9]|1[0-2])$(?![\s\S])/.test(v.month)&&nat(v.cap_microusd)&&v.cap_microusd<=5000000&&
   typeof v.policy_revision==='string'&&v.policy_revision.length>0&&v.policy_revision.length<=128&&(index===0||i.policies[index-1].month<v.month))&&
  same(i.policies,facts.months)&&i.developmentCap===facts.controls.development_cap&&
  facts.phases.some(v=>same(v,{id:'development',cumulative_cap_microusd:i.developmentCap,enabled:1})));
 fail(exact(facts.counts,['scans','jobs','reservations','evidence','slots'])&&Object.values(facts.counts).every(v=>Object.is(v,0))&&
  Array.isArray(facts.rows)&&facts.rows.length===0);
}
export function verifyPreclaimLedgerReceiptCandidate({coordinator,quiescenceBytes,quiescenceSha256,snapshots,...extra}={}){
 try{
  fail(Object.keys(extra).length===0&&Array.isArray(snapshots)&&snapshots.length===3&&Object.keys(snapshots).length===3&&
   [0,1,2].every(i=>Object.hasOwn(snapshots,i)));
  const links=verifyPreclaimQuiescenceCandidateLinks({coordinator,quiescenceBytes,quiescenceSha256});
  fail(links.disposition==='six_candidate_links_only'&&links.effectAuthority===false&&links.quiescenceVerified===false);
  const q=parsed(quiescenceBytes,quiescenceSha256,65536),c=readUnclaimedBackgroundControlReceiptCandidates(coordinator),
   b=JSON.parse(c.beforeBytes),a=JSON.parse(c.afterBytes);
  fail(same(b.binding,a.binding)&&same(b.binding,q.binding));
  const observations=[['before',b.observation],['after',a.observation],['final',a.finalObservation]];
  const receipts=[0,1,2].map(index=>{
   const input=snapshots[index];fail(exact(input,['sha256','bytes']));
   const sha256=input.sha256,bytes=input.bytes,[phase,observed]=observations[index],v=parsed(bytes,sha256,LIMIT);
   fail(exact(v,['schemaVersion','role','binding','phase','readbackCompletedAtMs','inventory'])&&
    v.schemaVersion===1&&v.role==='preclaim_ledger_snapshot'&&v.phase===phase&&
    v.readbackCompletedAtMs===observed.completedAtMs&&same(v.binding,b.binding));
   suppliedInventory(v.inventory,observed.facts);
   return {sha256,snapshot:v};
  });
  fail(new Set(receipts.map(r=>r.sha256)).size===3&&receipts.every(r=>same(r.snapshot.inventory,receipts[0].snapshot.inventory)));
  const bytes=pretty({schemaVersion:1,role:'ledger',binding:b.binding,beforeReceiptDigest:c.beforeDigest,afterReceiptDigest:c.afterDigest,snapshots:receipts}),
   sha=hash(bytes);
  fail(bytes.length<=LIMIT&&q.ledgerDigest===sha&&sha!==c.beforeDigest&&sha!==c.afterDigest&&receipts.every(r=>r.sha256!==sha));
  // Matching supplied row shapes and digests do not prove independently
  // acquired original rows, actual completeness or absence of paid replay.
  return {disposition:'ledger_receipt_candidate_only',ledgerReceiptBytes:bytes,ledgerReceiptDigest:sha,quiescenceSha256,
   suppliedLedgerCandidateLinkMatches:true,suppliedSnapshotCount:3,unresolvedEvidence:['actualLedgerOrigin','actualIngestionFinality'],
   actualRoleAssociation:'not_evaluated',actualLedger:'not_evaluated',actualNoPaidReplay:'not_evaluated',actualIngestionFinality:'not_evaluated',
   physicalBacklog:'not_evaluated',continuousHold:'not_evaluated',ownerReviewVerified:false,headroomQualified:false,quiescenceVerified:false,effectAuthority:false};
 }catch{gateError('preclaim_ledger_receipt_candidate_unverified');}
}
