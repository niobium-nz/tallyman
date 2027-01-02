// Pure candidate serialization of the existing retained claim schemas.
// No storage, database/client, transport, actual owner admission or execution.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {isVerifiedRetainedCustody} from './original-custody-rehydrate.mjs';
import {isVerifiedHeldPreclaimReadiness} from './held-preclaim-readiness.mjs';
import {isVerifiedGateController,sameVerifiedGateController,readControllerReportedStart,requireControllerReportedStepStarted} from './controller-provenance.mjs';
import {validatePreclaimLinks} from './preclaim-record-contract.mjs';
import {proposeHeldEpochClaim,verifyClaimWriteResult} from './held-epoch-contract.mjs';
import {deriveEpochTargetDigest} from './epoch-guard.mjs';
import {evidencePath,MAX_EVIDENCE_BYTES} from './evidence-store.mjs';
import {gateError} from './private-files.mjs';
const fail=v=>{if(!v)gateError('epoch_claim_envelope_unverified');};
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const hex=(v,n)=>typeof v==='string'&&v.length===n&&/^[a-f0-9]+$(?![\s\S])/.test(v);
const positive=v=>Number.isSafeInteger(v)&&v>0;
const hash=b=>createHash('sha256').update(b).digest('hex');
const blob=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
const encode=v=>Buffer.from(JSON.stringify(v)+'\n');
const names=['intent','headroom','quiescence','review','result'];
const intents=new WeakMap(),results=new WeakMap();
const identity=c=>({commit:c.commit,runId:c.runId,runAttempt:c.runAttempt,repositoryId:c.repositoryId});
const keys=['path','branch','size','sha256','blobSha','repositoryId','ownerId','commit'];
function path(c,n){return evidencePath('cohort-'+c.targetDigest.slice(0,32),n);}
function record(c,n,observed,parent,seen){
 fail(exact(observed,['receipt','parent','bytes'])&&observed.parent===parent&&Buffer.isBuffer(observed.bytes)&&observed.bytes.length>0&&observed.bytes.length<=MAX_EVIDENCE_BYTES);
 const bytes=Buffer.from(observed.bytes),r=observed.receipt;
 fail(exact(r,keys)&&r.path===path(c,n)&&r.branch==='main'&&r.size===bytes.length&&r.sha256===hash(bytes)&&r.blobSha===blob(bytes)&&hex(r.commit,40)&&!seen.has(r.commit)&&
  r.repositoryId===c.privateIdentity.repositoryId&&r.ownerId===c.privateIdentity.ownerId);
 let value;try{value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{gateError('epoch_claim_envelope_unverified');}
 fail(encode(value).equals(bytes));seen.add(r.commit);return {receipt:structuredClone(r),value,bytes};
}
// Candidate fixed preclaim five-record linkage: exact proposed byte schemas,
// not independently verified native owner/forecast/quiet or private history.
function ownerReferences(c,controller,ownerProofs,createdAt){
 fail(exact(ownerProofs,names));const rs={},seen=new Set([c.resultReceipt.commit]);let parent=c.resultReceipt.commit;
 for(const n of names){rs[n]=record(c,'preclaim/'+n+'.json',ownerProofs[n],parent,seen);parent=rs[n].receipt.commit;}
 const digests=validatePreclaimLinks(c,rs,createdAt*1000,controller);
 return {parent,seen,digests};
}
/** Produces only a serialization proposal. Supplied owner receipt bytes are
 * bound, never interpreted as actual independent owner/quota/quiet authority. */
export function proposeEpochClaimIntentEnvelope({custody,readiness,controller,ownerProofs,createdAt,...extra}={}){
 fail(Object.keys(extra).length===0&&isVerifiedRetainedCustody(custody)&&isVerifiedHeldPreclaimReadiness(readiness)&&isVerifiedGateController(controller)&&
  sameVerifiedGateController(controller,readiness.controller)&&controller.job==='epoch-claim'&&controller.phase===null&&controller.runAttempt==='1'&&
  controller.commit===custody.source.commit&&controller.repositoryId===custody.repositoryId&&![custody.controller.runId,custody.source.runId].includes(controller.runId)&&
  same(readiness.target,custody.target)&&readiness.targetDigest===custody.targetDigest&&deriveEpochTargetDigest(custody.target)===custody.targetDigest&&
  readiness.recordDigest===custody.recordDigest&&hash(readiness.originalReleaseRaw)===custody.recordDigest&&same(readiness.custodyResultReceipt,custody.resultReceipt)&&
  same(readiness.source,{...custody.source,bytesDigest:custody.release.bytesDigest})&&Array.isArray(readiness.rows)&&readiness.rows.length===0&&positive(createdAt)&&positive(createdAt*1000));
 const timing=readControllerReportedStart(controller);fail(timing!==null&&same(timing,readControllerReportedStart(readiness.controller)));
 requireControllerReportedStepStarted({controller,atMs:createdAt*1000});
 const refs=ownerReferences(custody,controller,ownerProofs,createdAt),original={...readiness.source,recordDigest:custody.recordDigest};
 const bytes=encode({schemaVersion:1,state:'claim_intent',target:custody.target,targetDigest:custody.targetDigest,original,custodyResultReceipt:custody.resultReceipt,controller:identity(controller),ownerProofDigests:refs.digests,createdAt});
 const d1=proposeHeldEpochClaim({hold:'held-v1',target:custody.target,rows:readiness.rows,source:readiness.source,originalReleaseRaw:readiness.originalReleaseRaw,privateIntentDigest:hash(bytes),createdAt});
 const value=Object.freeze({disposition:'claim_intent_serialization_only',actualOwnerProofs:'not_evaluated',actualPrivateHistory:'not_evaluated',effectAuthority:false});
 intents.set(value,{custody,original,controller:identity(controller),bytes,d1,refs});return value;
}
export function readEpochClaimIntentEnvelope(value){
 const p=intents.get(value);fail(p);return {path:path(p.custody,'epoch/claim-intent.json'),bytes:Buffer.from(p.bytes),candidateRow:structuredClone(p.d1.claim)};
}
export function proposeEpochClaimResultEnvelope({intent,intentReadback,rows,readbackRows,...extra}={}){
 const p=intents.get(intent);fail(Object.keys(extra).length===0&&p);
 const seen=new Set(p.refs.seen),r=record(p.custody,'epoch/claim-intent.json',intentReadback,p.refs.parent,seen);
 fail(r.bytes.equals(p.bytes));const checked=verifyClaimWriteResult({proposal:p.d1,rows,readbackRows});
 const bytes=encode({schemaVersion:1,state:'claimed',controller:p.controller,targetDigest:p.custody.targetDigest,original:p.original,custodyResultDigest:p.custody.resultReceipt.sha256,intentDigest:r.receipt.sha256,intentReceipt:r.receipt,claimDigest:checked.claimDigest});
 const value=Object.freeze({disposition:'claim_result_serialization_only',actualD1Provenance:'not_evaluated',actualOwnerProofs:'not_evaluated',effectAuthority:false});
 results.set(value,{custody:p.custody,path:path(p.custody,'epoch/claim-result.json'),bytes,parent:r.receipt.commit,seen});return value;
}
export function readEpochClaimResultEnvelope(value){const p=results.get(value);fail(p);return {path:p.path,bytes:Buffer.from(p.bytes)};}
export function verifyEpochClaimResultEnvelopeReadback(value,observed){
 const p=results.get(value);fail(p);const r=record(p.custody,'epoch/claim-result.json',observed,p.parent,new Set(p.seen));fail(r.bytes.equals(p.bytes));
 return Object.freeze({disposition:'candidate_readback_only',resultDigest:r.receipt.sha256,actualPrivateHistory:'not_evaluated',effectAuthority:false});
}
export function executeEpochClaimEnvelope(){gateError('epoch_claim_actual_writer_unavailable');}
