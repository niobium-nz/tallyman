// Source-only readback of exact retained epoch/phase evidence. No workflow,
// cloud mutation, credential creation, activation, or owner authority.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {createEvidenceStore,evidencePath,MAX_EVIDENCE_BYTES} from './evidence-store.mjs';
import {createLargeEvidenceStore} from './evidence-assets.mjs';
import {isVerifiedRetainedCustody} from './original-custody-rehydrate.mjs';
import {deriveEpochTargetDigest} from './epoch-guard.mjs';
import {verifyHeldEpochClaim} from './held-epoch-contract.mjs';
import {PHASE_EVIDENCE_LAYOUTS} from './phase-evidence-writer.mjs';
import {gateError} from './private-files.mjs';
import {projectNativeStepTiming,checkReportedStepInterval} from './retained-native-timing.mjs';
const PUBLIC='https://api.github.com/repos/niobium-nz/tallyman', PRIVATE=PUBLIC+'.evidence';
const check=(v,code='retained_phase_unverified')=>{if(!v)gateError(code);};
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const hex=(v,n)=>typeof v==='string'&&v.length===n&&/^[a-f0-9]+$(?![\s\S])/.test(v);
const id=v=>Number.isSafeInteger(v)&&v>0;
const run=v=>typeof v==='string'&&/^[1-9][0-9]{0,15}$(?![\s\S])/.test(v)&&id(Number(v))&&String(Number(v))===v;
const hash=b=>createHash('sha256').update(b).digest('hex');
const blob=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
const canonical=v=>Buffer.from(JSON.stringify(v)+'\n');
const freeze=x=>{if(x&&typeof x==='object'&&!Object.isFrozen(x)){for(const y of Object.values(x))freeze(y);Object.freeze(x);}return x;};
const epochs=new WeakSet(), phases=new WeakMap();
export const isVerifiedRetainedEpochEvidence=v=>epochs.has(v);
export const isVerifiedRetainedPhase=v=>phases.has(v);
const contentKeys=['path','branch','size','sha256','blobSha','repositoryId','ownerId','commit'];
const assetKeys=['repositoryId','ownerId','releaseId','tag','targetCommit','assetId','name','size','sha256'];
const epochWorkflow=Object.freeze({path:'.github/workflows/staging-gate-epoch-claim.yml',name:'Protected staging gate epoch claim',job:'epoch-claim',step:'Claim exact held staging gate epoch'});
const phaseWorkflow=Object.freeze({path:'.github/workflows/staging-gate-phase.yml',name:'Protected staging gate phase',job:'gate-phase',step:'Execute exact held staging gate phase'});
function jsonRecord(bytes,keys){
 check(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=MAX_EVIDENCE_BYTES);
 let value;try{value=JSON.parse(bytes);}catch{gateError('retained_phase_unverified');}
 check(exact(value,keys)&&canonical(value).equals(bytes));return value;
}
function original(c){
 check(isVerifiedRetainedCustody(c),'retained_phase_custody_required');
 const s=c.source;return freeze({...s,bytesDigest:c.release.bytesDigest,recordDigest:c.recordDigest});
}
const identityMatches=(a,b)=>a?.repositoryId===b.repositoryId&&a.ownerId===b.ownerId;
const controller=(c,source,repositoryId,other=[])=>{
 check(exact(c,['commit','runId','runAttempt','repositoryId'])&&c.commit===source.commit&&run(c.runId)&&c.runAttempt==='1'&&c.repositoryId===repositoryId&&![source.runId,...other].includes(c.runId));
 return freeze({...c});
};
function makeReader(base,token,fetcher){
 check(typeof token==='string'&&token.length>0&&token.length<=4096&&!/[\r\n]/.test(token)&&typeof fetcher==='function');
 return async(path,status=200)=>{
  const u=base+path;
  try{
   const r=await fetcher(u,{method:'GET',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}});
   check(r.status===status&&r.redirected===false&&(!r.url||r.url===u)&&!r.headers?.get('link'));
   if(status===404){await r.body?.cancel();return null;}
   let size=0;const parts=[];for await(const b of r.body){size+=b.length;check(size<=1024*1024);parts.push(Buffer.from(b));}
   return JSON.parse(Buffer.concat(parts));
  }catch{gateError('retained_phase_unverified');}
 };
}
async function native(get,c,w,phase=null){
 const repo=await get(''),main=await get('/branches/main');
 check(repo.id===c.repositoryId&&repo.full_name==='niobium-nz/tallyman'&&repo.default_branch==='main'&&main.name==='main'&&main.commit?.sha===c.commit);
 const flow=await get('/actions/workflows/'+w.path.split('/').at(-1));
 check(id(flow.id)&&flow.name===w.name&&flow.path===w.path&&flow.state==='active');
 const r=await get('/actions/runs/'+c.runId);
 check(r.id===Number(c.runId)&&r.workflow_id===flow.id&&r.path===w.path&&r.event==='workflow_dispatch'&&r.head_branch==='main'&&r.head_sha===c.commit&&r.run_attempt===1&&r.display_title===(phase===null?'Tallyman staging gate epoch claim':'Tallyman staging gate phase: '+phase)&&r.status==='completed'&&r.conclusion==='success'&&[r.repository,r.head_repository].every(x=>x?.id===c.repositoryId&&x.full_name===repo.full_name));
 const j=await get('/actions/runs/'+c.runId+'/attempts/1/jobs?per_page=100');
 check(j.total_count===1&&Array.isArray(j.jobs)&&j.jobs.length===1);
 const job=j.jobs[0],steps=Array.isArray(job.steps)?job.steps.filter(x=>x.name===w.step):[];
 check(id(job.id)&&job.name===w.job&&job.run_id===r.id&&(job.run_attempt===undefined||job.run_attempt===1)&&job.head_sha===c.commit&&job.head_branch==='main'&&job.status==='completed'&&job.conclusion==='success'&&steps.length===1&&steps[0].status==='completed'&&steps[0].conclusion==='success');
 return freeze({workflowId:flow.id,jobId:job.id,timing:projectNativeStepTiming({run:r,job,step:steps[0]})});
}
async function retainedReader({custody,ghToken,evidenceToken,ghFetch,evidenceFetch}){
 const identity=custody.privateIdentity,scope='cohort-'+custody.targetDigest.slice(0,32);
 const pub=makeReader(PUBLIC,ghToken,ghFetch),get=makeReader(PRIVATE,evidenceToken,evidenceFetch);
 const small=createEvidenceStore({token:evidenceToken,fetcher:evidenceFetch,expectedIdentity:identity});
 const large=createLargeEvidenceStore({token:evidenceToken,fetcher:evidenceFetch,expectedIdentity:identity});
 async function main(){
  const r=await get(''),b=await get('/branches/main');
  check(r.full_name==='niobium-nz/tallyman.evidence'&&r.name==='tallyman.evidence'&&r.id===identity.repositoryId&&r.owner?.id===identity.ownerId&&r.owner.login==='niobium-nz'&&r.owner.type==='User'&&r.private===true&&r.visibility==='private'&&r.default_branch==='main'&&r.fork===false&&r.archived===false&&r.disabled===false&&b.name==='main'&&hex(b.commit?.sha,40));
  return b.commit.sha;
 }
 const pinned=await main();const unchanged=async()=>check(await main()===pinned);
 async function find(name,expected){
  await unchanged();const path=evidencePath(scope,name);
  const h=await get('/commits?sha='+pinned+'&path='+encodeURIComponent(path)+'&per_page=100');
  check(Array.isArray(h)&&h.length===1&&hex(h[0].sha,40));
  const commit=h[0].sha,d=await get('/commits/'+commit+'?per_page=100');
  check(d.sha===commit&&Array.isArray(d.parents)&&d.parents.length===1&&hex(d.parents[0].sha,40)&&Array.isArray(d.files)&&d.files.length===1);
  const f=d.files[0];check(f.filename===path&&f.status==='added'&&hex(f.sha,40)&&!Object.hasOwn(f,'previous_filename'));
  await get('/contents/'+path+'?ref='+d.parents[0].sha,404);
  const raw=await get('/contents/'+path+'?ref='+commit);
  check(raw.type==='file'&&raw.path===path&&raw.name===path.split('/').at(-1)&&raw.sha===f.sha&&raw.encoding==='base64'&&typeof raw.content==='string'&&id(raw.size)&&raw.size<=MAX_EVIDENCE_BYTES);
  const enc=raw.content.replaceAll('\n',''),bytes=Buffer.from(enc,'base64');
  check(bytes.length===raw.size&&bytes.toString('base64')===enc&&blob(bytes)===raw.sha);
  const receipt=freeze({path,branch:'main',size:bytes.length,sha256:hash(bytes),blobSha:raw.sha,...identity,commit});
  if(expected!==undefined)check(exact(expected,contentKeys)&&same(expected,receipt));
  check((await small.get(scope,name,receipt)).equals(bytes));await unchanged();
  return {receipt,bytes,parent:d.parents[0].sha};
 }
 return {repo:identity,scope,pub,large,find,unchanged,pinned};
}
/** Verify private epoch evidence and matching supplied fixed D1 claim rows.
 * Actual held configuration/current D1 query provenance and genuine owner
 * review must still be independently established by the future controller.
 */
export async function verifyRetainedEpochEvidence({custody,target,hold,rows,ghToken,evidenceToken,ghFetch=fetch,evidenceFetch=fetch}){
 const o=original(custody),targetDigest=deriveEpochTargetDigest(target);
 check(targetDigest===custody.targetDigest&&same(target,custody.target)&&hold==='held-v1'&&Array.isArray(rows)&&rows.length===1);
 const reader=await retainedReader({custody,ghToken,evidenceToken,ghFetch,evidenceFetch});
 const intent=await reader.find('epoch/claim-intent.json'),result=await reader.find('epoch/claim-result.json');
 const i=jsonRecord(intent.bytes,['schemaVersion','state','target','targetDigest','original','custodyResultReceipt','controller','ownerProofDigests','createdAt']);
 check(i.schemaVersion===1&&i.state==='claim_intent'&&same(i.target,target)&&i.targetDigest===targetDigest&&same(i.original,o)&&same(i.custodyResultReceipt,custody.resultReceipt)&&id(i.createdAt)&&exact(i.ownerProofDigests,['headroom','quiescence','review'])&&Object.values(i.ownerProofDigests).every(x=>hex(x,64)));
 const c=controller(i.controller,o,custody.repositoryId,[custody.controller.runId]);
 const claim=verifyHeldEpochClaim({hold,target,rows,source:{commit:o.commit,runId:o.runId,runAttempt:o.runAttempt,artifactDigest:o.artifactDigest,bytesDigest:o.bytesDigest,versionId:o.versionId},privateIntentDigest:intent.receipt.sha256});
 check(claim.createdAt===i.createdAt);
 const r=jsonRecord(result.bytes,['schemaVersion','state','controller','targetDigest','original','custodyResultDigest','intentDigest','intentReceipt','claimDigest']);
 check(r.schemaVersion===1&&r.state==='claimed'&&same(r.controller,c)&&r.targetDigest===targetDigest&&same(r.original,o)&&r.custodyResultDigest===custody.resultReceipt.sha256&&r.intentDigest===intent.receipt.sha256&&same(r.intentReceipt,intent.receipt)&&r.claimDigest===claim.claimDigest&&result.parent===intent.receipt.commit);
 const n=await native(reader.pub,c,epochWorkflow);await reader.unchanged();
 check(same(await native(reader.pub,c,epochWorkflow),n));await reader.unchanged();
 const proof=freeze({targetDigest,original:o,custodyResultDigest:custody.resultReceipt.sha256,claimDigest:claim.claimDigest,native:{workflowId:n.workflowId,jobId:n.jobId},nativeTiming:n.timing,intentReceipt:intent.receipt,resultReceipt:result.receipt,controller:c,privateIdentity:reader.repo,privateMain:reader.pinned});epochs.add(proof);return proof;
}
function expectedBinding(b,{custody,epoch,phase,predecessor}){
 check(exact(b,['targetDigest','epochClaimDigest','custodyResultDigest','original','controller','predecessorReceiptDigest','phase','repositoryId','ownerId'])&&b.targetDigest===epoch.targetDigest&&b.epochClaimDigest===epoch.claimDigest&&b.custodyResultDigest===epoch.custodyResultDigest&&same(b.original,epoch.original)&&b.phase===phase&&b.predecessorReceiptDigest===predecessor.resultReceipt.sha256&&identityMatches(b,epoch.privateIdentity));
 return controller(b.controller,epoch.original,custody.repositoryId,[custody.controller.runId,epoch.controller.runId,predecessor.controller.runId]);
}
function outputSlots(outputs,layout){
 check(Array.isArray(outputs)&&outputs.length<=layout.length);
 let cursor=0;for(const o of outputs){
  check(exact(o,['name','kind','size','sha256','receipt'])&&id(o.size)&&hex(o.sha256,64));
  const index=layout.findIndex((s,n)=>n>=cursor&&s.name===o.name);
  check(index>=cursor&&layout.slice(cursor,index).every(s=>s.optional)&&layout[index].kind===o.kind);cursor=index+1;
 }check(layout.slice(cursor).every(s=>s.optional));
}
/** Read a fixed phase from immutable storage. A retained proof cannot admit
 * the next phase, replace fresh live evidence or prove owner assertions.
 */
export async function rehydratePhaseEvidence({custody,epoch,predecessor=epoch,phase,ghToken,evidenceToken,ghFetch=fetch,evidenceFetch=fetch}){
 const o=original(custody);
 check(isVerifiedRetainedEpochEvidence(epoch)&&same(epoch.original,o)&&epoch.targetDigest===custody.targetDigest&&epoch.custodyResultDigest===custody.resultReceipt.sha256&&identityMatches(epoch.privateIdentity,custody.privateIdentity));
 check((predecessor===epoch||isVerifiedRetainedPhase(predecessor)&&predecessor.phase!==phase&&predecessor.claimDigest===epoch.claimDigest&&predecessor.targetDigest===epoch.targetDigest&&same(predecessor.original,o)&&predecessor.custodyResultDigest===epoch.custodyResultDigest)&&Object.hasOwn(PHASE_EVIDENCE_LAYOUTS,phase));
 const reader=await retainedReader({custody,ghToken,evidenceToken,ghFetch,evidenceFetch}),prefix='phases/'+phase+'/';
 check(reader.pinned===epoch.privateMain&&(predecessor===epoch||predecessor.privateMain===reader.pinned),'retained_phase_history_changed');
 const rr=await reader.find(prefix+'phase-result.json'),r=jsonRecord(rr.bytes,['schemaVersion','state','binding','phaseIntentDigest','phaseIntent','outputs','acceptance']);
 check(r.schemaVersion===1&&r.state==='recorded'&&r.acceptance==='not_evaluated'&&hex(r.phaseIntentDigest,64));
 const c=expectedBinding(r.binding,{custody,epoch,phase,predecessor}),nativeResult=await native(reader.pub,c,phaseWorkflow,phase);
 const ir=await reader.find(prefix+'phase-intent.json',r.phaseIntent),i=jsonRecord(ir.bytes,['schemaVersion','state','binding']);
 check(i.schemaVersion===1&&i.state==='intent'&&same(i.binding,r.binding)&&r.phaseIntentDigest===ir.receipt.sha256);
 outputSlots(r.outputs,PHASE_EVIDENCE_LAYOUTS[phase]);
 let parent=ir.receipt.commit;const byteRecords=new Map(),out=[];
 for(const o of r.outputs){
  const manifest=await reader.find(prefix+'slot-'+o.name+'.json',o.receipt),m=jsonRecord(manifest.bytes,['schemaVersion','binding','phaseIntentDigest','name','kind','file','size','digest','storage','dataReceipt']);
  const name=o.name+'.'+(o.kind==='json'?'json':'bin'),storage=o.kind==='telemetry'?'telemetry':o.size<=MAX_EVIDENCE_BYTES?'contents':'record';
  check(m.schemaVersion===1&&same(m.binding,r.binding)&&m.phaseIntentDigest===ir.receipt.sha256&&m.name===o.name&&m.kind===o.kind&&m.file===name&&m.size===o.size&&m.digest===o.sha256&&m.storage===storage&&o.size<=(o.kind==='telemetry'?32*1024**2:8*1024**2));
  let bytes;
  if(storage==='contents'){
   const d=await reader.find(prefix+name,m.dataReceipt);check(d.parent===parent);parent=d.receipt.commit;bytes=d.bytes;
  }else{
   const a=m.dataReceipt,p=custody.privateArchiveReceipt;
   check(exact(a,assetKeys)&&identityMatches(a,reader.repo)&&a.releaseId===p.releaseId&&a.tag===p.tag&&a.targetCommit===p.targetCommit&&a.name===(storage==='record'?'evidence-record-':'telemetry-')+o.sha256+'.bin');
   bytes=await reader.large.get(reader.scope,storage,o.sha256,a);
  }
  check(manifest.parent===parent&&Buffer.isBuffer(bytes)&&bytes.length===o.size&&hash(bytes)===o.sha256);parent=manifest.receipt.commit;
  byteRecords.set(o.name,{bytes:Buffer.from(bytes),sha256:o.sha256,kind:o.kind});out.push(freeze({name:o.name,kind:o.kind,size:o.size,sha256:o.sha256,receipt:manifest.receipt}));
 }
 check(rr.parent===parent&&same(await native(reader.pub,c,phaseWorkflow,phase),nativeResult));await reader.unchanged();
 const proof=freeze({phase,targetDigest:epoch.targetDigest,original:o,custodyResultDigest:epoch.custodyResultDigest,claimDigest:epoch.claimDigest,controller:c,native:{workflowId:nativeResult.workflowId,jobId:nativeResult.jobId},nativeTiming:nativeResult.timing,predecessorReceiptDigest:predecessor.resultReceipt.sha256,resultReceipt:rr.receipt,intentReceipt:ir.receipt,intentParent:ir.parent,privateMain:reader.pinned,outputs:out});phases.set(proof,byteRecords);return proof;
}
export function readRetainedPhaseSlot(proof,name){
 const r=phases.get(proof)?.get(name);check(r,'retained_phase_slot_unverified');
 return {bytes:Buffer.from(r.bytes),sha256:r.sha256,kind:r.kind};
}
export function readRetainedQueueFacts(proof){
 check(isVerifiedRetainedPhase(proof)&&proof.phase==='capture-queue-facts','retained_queue_facts_required');
 const r=readRetainedPhaseSlot(proof,'facts');check(r.kind==='record'&&r.bytes.length<=4*1024**2,'retained_queue_facts_required');
 return {...r,targetDigest:proof.targetDigest,claimDigest:proof.claimDigest,custodyResultDigest:proof.custodyResultDigest,original:proof.original,controller:proof.controller,resultReceipt:proof.resultReceipt};
}

export function requireRetainedReportedStepInterval({phase,from,to,unit,...extra}={}){
 check(Object.keys(extra).length===0&&(isVerifiedRetainedPhase(phase)||isVerifiedRetainedEpochEvidence(phase))&&phase.nativeTiming!==null,'retained_native_timing_unavailable');
 return checkReportedStepInterval({timing:phase.nativeTiming,from,to,unit});
}
