// Source-only bounded phase evidence writer. No CLI, network, cloud effect,
// runner or owner authorization; injected transports must already be trusted.
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open,lstat,realpath,mkdir} from 'node:fs/promises';
import {join,resolve,sep,dirname,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {gateError,writePrivateJSON,privatePath} from './private-files.mjs';
import {SCENARIOS} from './contract.mjs';

const root=resolve(fileURLToPath(new URL('../..',import.meta.url)));
const check=(v,code='phase_evidence_invalid')=>{if(!v)gateError(code);};
const digest=b=>createHash('sha256').update(b).digest('hex');
const blob=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
const sha=v=>typeof v==='string'&&/^[a-f0-9]{40}$(?![\s\S])/.test(v);
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$(?![\s\S])/.test(v);
const nat=v=>typeof v==='string'&&/^[1-9][0-9]{0,19}$(?![\s\S])/.test(v)&&Number.isSafeInteger(Number(v));
const id=v=>Number.isSafeInteger(v)&&v>0;
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const compact=v=>Buffer.from(JSON.stringify(v)+'\n');
const pretty=v=>Buffer.from(JSON.stringify(v,null,2)+'\n');
const SMALL=512*1024, RECORD=8*1024**2, TELEMETRY=32*1024**2;
const restore=['intent','deployment-preparing','deployment-prepared','deployment-deployed','deployment-passed','result'];
const pair=['intent','result'], profile=['intent','profile-intent','profile-result','result'], resume=['intent','queue-intent','queue-result','result'];
const layouts={
 'pilot-prepare':pair,'pilot-start':profile,'pilot-resume':resume,'pilot-stop':pair,'pilot-queue-pause':pair,'pilot-restore':restore,
 'oversized-prepare':pair,'oversized-claims':['intent','profile-intent','profile-result','claim-intent','result'],
 'oversized-start':['intent','profile-result','result'],'oversized-loss-probe':pair,'oversized-resume':resume,
 'oversized-close-begin':['intent','database-result','cron-intent','cron-result','queue-intent','queue-result','result'],
 'oversized-close-finish':pair,'oversized-stop':pair,'oversized-restore':restore,
 'retention-prepare':pair,'retention-maintenance-start':profile,'retention-maintenance-finish':pair,
 'retention-operations-start':pair,'retention-stop':pair,'retention-restore':restore,
};
const plans=Object.fromEntries(Object.entries(layouts).map(([phase,slots])=>[phase,Object.freeze(slots.map(name=>Object.freeze({name,kind:'json'})))]));
for(const id of Object.keys(SCENARIOS)){
 const slots=[{name:'diagnostic',kind:'json',optional:true},{name:'raw',kind:'telemetry',optional:false}];
 if(SCENARIOS[id]==='scheduled'||id==='queue_over_limit')slots.push({name:'workload',kind:'json',optional:true});
 slots.push({name:'scenario-result',kind:'json'});
 plans['capture-'+id]=Object.freeze(slots.map(Object.freeze));
}
plans['capture-queue-facts']=Object.freeze([Object.freeze({name:'facts',kind:'record'})]);
plans['capture-summary']=Object.freeze([Object.freeze({name:'summary',kind:'json'})]);
export const PHASE_EVIDENCE_LAYOUTS=Object.freeze(plans);
const writers=new WeakSet(),writerBindings=new WeakMap();
export const isPhaseEvidenceWriter=value=>writers.has(value);
export function currentPhaseWriterBinding(writer){const meta=writerBindings.get(writer);check(meta&&meta.opened(),'phase_evidence_writer_binding_invalid');return meta.binding;}

function binding(input){
 check(exact(input,['targetDigest','epochClaimDigest','custodyResultDigest','original','controller','predecessorReceiptDigest','phase','repositoryId','ownerId'])&&
  hash(input.targetDigest)&&hash(input.epochClaimDigest)&&hash(input.custodyResultDigest)&&hash(input.predecessorReceiptDigest)&&id(input.repositoryId)&&id(input.ownerId)&&
  typeof input.phase==='string'&&Object.hasOwn(plans,input.phase));
 const o=input.original,c=input.controller;
 check(exact(o,['commit','runId','runAttempt','artifactDigest','bytesDigest','versionId','recordDigest'])&&typeof o.versionId==='string'&&/^[A-Za-z0-9-]{8,128}$(?![\s\S])/.test(o.versionId)&&hash(o.recordDigest)&&sha(o.commit)&&nat(o.runId)&&nat(o.runAttempt)&&hash(o.artifactDigest)&&hash(o.bytesDigest)&&
  exact(c,['commit','runId','runAttempt','repositoryId'])&&sha(c.commit)&&c.commit===o.commit&&nat(c.runId)&&c.runId!==o.runId&&c.runAttempt==='1'&&id(c.repositoryId));
 return Object.freeze({...input,original:Object.freeze({...o}),controller:Object.freeze({...c})});
}
function smallReceipt(receipt,path,bytes,b){
 check(receipt?.repositoryId===b.repositoryId&&receipt.ownerId===b.ownerId&&receipt.path===path&&receipt.branch==='main'&&
  sha(receipt.commit)&&receipt.blobSha===blob(bytes)&&receipt.sha256===digest(bytes)&&receipt.size===bytes.length,'phase_evidence_receipt_mismatch');
 return Object.freeze({repositoryId:receipt.repositoryId,ownerId:receipt.ownerId,path,branch:'main',commit:receipt.commit,blobSha:receipt.blobSha,sha256:receipt.sha256,size:receipt.size});
}
function assetReceipt(receipt,kind,bytes,b,scope,release){
 const d=digest(bytes),name=(kind==='record'?'evidence-record-':'telemetry-')+d+'.bin';
 check(receipt?.repositoryId===b.repositoryId&&receipt.ownerId===b.ownerId&&receipt.tag==='tallyman-evidence-v1-'+scope&&
  receipt.releaseId===release.releaseId&&receipt.targetCommit===release.targetCommit&&id(receipt.assetId)&&receipt.name===name&&receipt.sha256===d&&receipt.size===bytes.length,'phase_evidence_receipt_mismatch');
 return Object.freeze({repositoryId:b.repositoryId,ownerId:b.ownerId,tag:receipt.tag,releaseId:receipt.releaseId,targetCommit:receipt.targetCommit,assetId:receipt.assetId,name,sha256:d,size:bytes.length});
}
async function absent(path){
 try{await lstat(path);gateError('phase_evidence_local_exists');}
 catch(e){if(e.code!=='ENOENT')throw e;}
}
async function privateDirectoryIdentity(directory){
 const st=await lstat(directory);
 check(st.isDirectory()&&!st.isSymbolicLink()&&(st.mode&0o077)===0&&await realpath(directory)===directory&&directory!==root&&!directory.startsWith(root+sep),'phase_evidence_private_root');
 return {dev:st.dev,ino:st.ino,mode:st.mode};
}
async function localCopy(directory,name,bytes){
 const f=await open(join(directory,name),constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
 try{await f.writeFile(bytes);await f.sync();}finally{await f.close();}
}
/** The supplied verifier must re-establish the actual held epoch/controller
 * independently; exact matching context is checked, never a boolean. This
 * source-only transport cannot itself establish that provenance. The private
 * writer brand identifies only this transport contract, not owner approval.
 */
export async function createPhaseEvidenceWriter({context,verifyContext,small,large,release,localRoot}){
 const b=binding(context),layout=plans[b.phase],scope='cohort-'+b.targetDigest.slice(0,32),prefix='phases/'+b.phase+'/';
 check(typeof verifyContext==='function'&&typeof small?.requireAbsent==='function'&&typeof small?.put==='function'&&typeof small?.get==='function'&&
  typeof large?.put==='function'&&typeof large?.get==='function'&&release?.repositoryId===b.repositoryId&&release.ownerId===b.ownerId&&
  release.tag==='tallyman-evidence-v1-'+scope&&id(release.releaseId)&&sha(release.targetCommit));
 const pinnedRelease=Object.freeze({...release});
 const directory=resolve(localRoot),pinnedDirectory=await privateDirectoryIdentity(directory);
 const rootUnchanged=async()=>check(same(await privateDirectoryIdentity(directory),pinnedDirectory),'phase_evidence_private_root');
 const pinnedCopy=async(name,bytes)=>{
  await rootUnchanged();check(await privatePath(join(directory,name))===join(directory,name),'phase_evidence_private_root');
  await absent(join(directory,name));await rootUnchanged();
  await localCopy(directory,name,bytes);await rootUnchanged();
 };
 let state='new',busy=false,cursor=0,phaseIntent=null,phaseIntentDigest=null;
 const outputs=[];
 const slotName=(slot,kind)=>slot+'.'+(kind==='json'?'json':'bin');
 const manifestName=slot=>'slot-'+slot+'.json';
 const path=name=>'gate-evidence/v1/'+scope+'/'+prefix+name;
 const preflight=async()=>{await rootUnchanged();check(same(binding(await verifyContext()),b),'phase_evidence_context_changed');await rootUnchanged();};
 const exclusive=async operation=>{
   check(!busy,'phase_evidence_busy');busy=true;
   try{return await operation();}catch(e){state='failed';throw e;}finally{busy=false;}
 };
 const putSmall=async(name,bytes)=>{
   check(bytes.length>0&&bytes.length<=SMALL);
   await small.requireAbsent(scope,prefix+name);
   const receipt=smallReceipt(await small.put(scope,prefix+name,bytes),path(name),bytes,b);
   check((await small.get(scope,prefix+name,receipt)).equals(bytes),'phase_evidence_readback_failed');
   return receipt;
 };
 const getManifest=async(name,receipt,bytes)=>check((await small.get(scope,prefix+name,receipt)).equals(bytes),'phase_evidence_readback_failed');
 const restoration=b.phase.endsWith('-restore');
 const failureSlot=Object.freeze({name:'deployment-failed',kind:'json'});
 const protectedNames=['phase-intent.json','phase-result.json',...layout.flatMap(s=>[slotName(s.name,s.kind),manifestName(s.name)]),
   ...(restoration?[slotName(failureSlot.name,failureSlot.kind),manifestName(failureSlot.name)]:[])];
 const writer={
   begin:()=>exclusive(async()=>{
     check(state==='new','phase_evidence_state');
     await preflight();
     for(const name of protectedNames){await absent(join(directory,name));await small.requireAbsent(scope,prefix+name);}
     await preflight();
     const bytes=compact({schemaVersion:1,state:'intent',binding:b});
     phaseIntent=await putSmall('phase-intent.json',bytes);phaseIntentDigest=digest(bytes);
     await preflight();await getManifest('phase-intent.json',phaseIntent,bytes);
     await pinnedCopy('phase-intent.json',bytes);
     state='open';return phaseIntent;
   }),
   writeJSON:(name,value)=>write(name,pretty(value),'json'),
   writeRaw:(name,bytes)=>write(name,bytes,'raw'),
   finish:()=>exclusive(async()=>{
     check(state==='open'&&layout.slice(cursor).every(s=>s.optional),'phase_evidence_incomplete');
     await preflight();
     const intent=compact({schemaVersion:1,state:'intent',binding:b});
     await getManifest('phase-intent.json',phaseIntent,intent);
     for(const record of outputs){
       await getManifest(manifestName(record.name),record.receipt,record.manifestBytes);
       const retained=record.storage==='contents'?await small.get(scope,prefix+record.file,record.dataReceipt):
        await large.get(scope,record.storage,record.digest,record.dataReceipt);
       check(Buffer.isBuffer(retained)&&retained.length===record.size&&digest(retained)===record.digest,'phase_evidence_readback_failed');
     }
     const bytes=compact({schemaVersion:1,state:'recorded',binding:b,phaseIntentDigest,phaseIntent,
       outputs:outputs.map(({manifestBytes,...r})=>({name:r.name,kind:r.kind,size:r.size,sha256:r.digest,receipt:r.receipt})),acceptance:'not_evaluated'});
     await preflight();const receipt=await putSmall('phase-result.json',bytes);
     await preflight();await getManifest('phase-result.json',receipt,bytes);
     await pinnedCopy('phase-result.json',bytes);state='closed';return Object.freeze({receipt,sha256:digest(bytes)});
   })
 };
 function write(name,value,method){
   return exclusive(async()=>{
     check(state==='open','phase_evidence_state');
     const failedDeployment=restoration&&name===failureSlot.name;
     const index=layout.findIndex((s,i)=>i>=cursor&&s.name===name);
     check(failedDeployment?cursor>0:index>=cursor&&layout.slice(cursor,index).every(s=>s.optional),'phase_evidence_slot_order');
     const slot=failedDeployment?failureSlot:layout[index];
     check((slot.kind==='json'&&method==='json')||(slot.kind!=='json'&&method==='raw'),'phase_evidence_slot_kind');
     check(Buffer.isBuffer(value)&&value.length>0&&value.length<=(slot.kind==='telemetry'?TELEMETRY:RECORD),'phase_evidence_size');
     const bytes=Buffer.from(value),d=digest(bytes),file=slotName(name,slot.kind);
     if(restoration&&name.startsWith('deployment-')){
       let parsed;try{parsed=JSON.parse(bytes);}catch{gateError('phase_evidence_deployment_state_invalid');}
       check(parsed&&parsed.state===name.slice('deployment-'.length),'phase_evidence_deployment_state_invalid');
     }
     await preflight();
     const intent=compact({schemaVersion:1,state:'intent',binding:b});
     await getManifest('phase-intent.json',phaseIntent,intent);
     await absent(join(directory,file));await absent(join(directory,manifestName(name)));
     await small.requireAbsent(scope,prefix+manifestName(name));
     await small.requireAbsent(scope,prefix+file);
     let storage,dataReceipt;
     if(slot.kind==='telemetry'||bytes.length>SMALL){
       storage=slot.kind==='telemetry'?'telemetry':'record';
       dataReceipt=assetReceipt(await large.put(scope,storage,d,pinnedRelease,bytes),storage,bytes,b,scope,pinnedRelease);
       check((await large.get(scope,storage,d,dataReceipt)).equals(bytes),'phase_evidence_readback_failed');
     }else{storage='contents';dataReceipt=await putSmall(file,bytes);}
     const metadata={schemaVersion:1,binding:b,phaseIntentDigest,name,kind:slot.kind,file,size:bytes.length,digest:d,storage,dataReceipt};
     const manifestBytes=compact(metadata),receipt=await putSmall(manifestName(name),manifestBytes);
     await preflight();
     await getManifest(manifestName(name),receipt,manifestBytes);
     const rechecked=storage==='contents'?await small.get(scope,prefix+file,dataReceipt):await large.get(scope,storage,d,dataReceipt);
     check(Buffer.isBuffer(rechecked)&&rechecked.equals(bytes),'phase_evidence_readback_failed');
     await pinnedCopy(file,bytes);await pinnedCopy(manifestName(name),manifestBytes);
     outputs.push({...metadata,manifestBytes,receipt});if(failedDeployment)state='failed';else cursor=index+1;return receipt;
   });
 }
 Object.freeze(writer);writers.add(writer);writerBindings.set(writer,Object.freeze({binding:b,directory,opened:()=>state==='open',fail:()=>{state='failed';}}));return writer;
}

// Explicit invocation seam only. The future protected controller must require
// a genuine independently admitted writer, begin it before an existing
// command and finish it only after that exact successful command. Undefined
// preserves the existing manually controlled local CLI behavior; this seam
// does not itself admit a held epoch or authorize any cloud operation.
export function phaseJSONWriter({writer,phase,outputDir}) {
 if(writer===undefined)return writePrivateJSON;
 const meta=writerBindings.get(writer);
 check(meta&&isPhaseEvidenceWriter(writer)&&meta.opened()&&meta.binding.phase===phase&&
  typeof outputDir==='string'&&resolve(outputDir)===meta.directory,'phase_evidence_writer_binding_invalid');
 const allowed=new Set(plans[phase].filter(slot=>slot.kind==='json').map(slot=>slot.name));
 if(phase.endsWith('-restore'))allowed.add('deployment-failed');
 return async(path,value)=>{
  check(typeof path==='string'&&path===resolve(path)&&dirname(path)===meta.directory&&meta.opened(),'phase_evidence_writer_binding_invalid');
  const file=basename(path);
  check(file.endsWith('.json')&&allowed.has(file.slice(0,-5)),'phase_evidence_slot_kind');
  await writer.writeJSON(file.slice(0,-5),value);
 };
}


// Fixed evaluator aliases only. The phase writer first retains and
// independently reads back the original bytes; no caller-supplied filename.
export function phaseCaptureOutput({writer,phase,outputDir}) {
 const meta=writerBindings.get(writer),output=resolve(outputDir);
 check(meta&&isPhaseEvidenceWriter(writer)&&meta.opened()&&meta.binding.phase===phase&&
  meta.directory===join(output,'phase-evidence',phase)&&
  (phase==='capture-summary'||phase==='capture-queue-facts'||Object.hasOwn(SCENARIOS,phase.slice(8))&&phase.startsWith('capture-')),
  'phase_evidence_writer_binding_invalid');
 const layout=plans[phase];
 return async(name,value)=>{
  check(meta.opened(),'phase_evidence_writer_binding_invalid');
  const slot=layout.find(x=>x.name===name);check(slot,'phase_evidence_slot_kind');
  const bytes=slot.kind==='json'?pretty(value):Buffer.isBuffer(value)?Buffer.from(value):null;
  check(Buffer.isBuffer(bytes)&&bytes.length>0,'phase_evidence_slot_kind');
  const alias=name==='facts'?'facts.json':name==='summary'?'telemetry.json':
    name==='diagnostic'?'diagnostics/'+phase.slice(8)+'.json':'proofs/'+digest(bytes)+'.json';
  const path=join(output,alias),parent=dirname(path);
  const privateDirectory=privateDirectoryIdentity;
  const rootIdentity=await privateDirectory(output);
  if(name==='diagnostic')await mkdir(parent,{recursive:true,mode:0o700});
  const parentIdentity=await privateDirectory(parent);
  check(await privatePath(path)===path,'phase_evidence_private_root');
  await absent(path);
  if(slot.kind==='json')await writer.writeJSON(name,JSON.parse(bytes));else await writer.writeRaw(name,bytes);
  // A durable slot can exist even if the exclusive alias fails. Stop and
  // inspect the retained phase; never retry or overwrite.
  try{
    check(same(await privateDirectory(output),rootIdentity)&&same(await privateDirectory(parent),parentIdentity)&&
      await privatePath(path)===path,'phase_evidence_private_root');
    await absent(path);
    await localCopy(parent,basename(path),bytes);
  }catch(error){meta.fail();throw error;}
 };
}
