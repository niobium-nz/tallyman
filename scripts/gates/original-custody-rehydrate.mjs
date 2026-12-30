// Retained custody read-only building block. No workflow or activation entrypoint.
import {createHash} from 'node:crypto';
import {mkdtemp,writeFile,rm,lstat,realpath} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {createEvidenceStore,evidencePath,MAX_EVIDENCE_BYTES} from './evidence-store.mjs';
import {createLargeEvidenceStore} from './evidence-assets.mjs';
import {deriveEpochTargetDigest} from './epoch-guard.mjs';
import {isVerifiedSmallProof} from './small-evidence-pin.mjs';
import {isVerifiedLargeProof} from './large-evidence-pin.mjs';
import {verifyOriginalArtifactCustody} from './original-artifact-custody.mjs';
import {gateError} from './private-files.mjs';
const privateAPI='https://api.github.com/repos/niobium-nz/tallyman.evidence';
const publicAPI='https://api.github.com/repos/niobium-nz/tallyman';
const sha=b=>createHash('sha256').update(b).digest('hex');
const blob=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
const id=v=>Number.isSafeInteger(v)&&v>0;
const hex=(v,n)=>typeof v==='string'&&v.length===n&&/^[a-f0-9]+$/.test(v);
const run=v=>typeof v==='string'&&/^[1-9][0-9]{0,15}$/.test(v)&&id(Number(v))&&String(Number(v))===v;
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const check=v=>{if(!v)gateError('retained_custody_unverified');};
const verified=new WeakSet();
export const isVerifiedRetainedCustody=value=>verified.has(value);
function freeze(value){if(value&&typeof value==='object'&&!Object.isFrozen(value)){for(const x of Object.values(value))freeze(x);Object.freeze(value);}return value;}
const names={intent:'original-custody/intent.json',result:'original-custody/result.json',staging:'original-custody/staging-receipt.bin',production:'original-custody/production-receipt.bin'};
const kinds=['release','staging','production'];
const ownRoot=resolve(fileURLToPath(new URL('../..',import.meta.url)));
const utc=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$(?![\s\S])/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===(v.includes('.')?v:v.slice(0,-1)+'.000Z');
const contentKeys=['path','branch','size','sha256','blobSha','repositoryId','ownerId','commit'];
const assetKeys=['repositoryId','ownerId','releaseId','tag','targetCommit','assetId','name','size','sha256'];
function parse(bytes,keys){
  check(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=MAX_EVIDENCE_BYTES);
  let v;try{v=JSON.parse(bytes);}catch{gateError('retained_custody_unverified');}
  check(exact(v,keys)&&Buffer.from(JSON.stringify(v)+'\n').equals(bytes));return v;
}
function checkSource(source){
  check(exact(source,['commit','runId','runAttempt','artifactDigest','versionId'])&&hex(source.commit,40)&&run(source.runId)&&run(source.runAttempt)&&hex(source.artifactDigest,64)&&typeof source.versionId==='string'&&/^[A-Za-z0-9-]{8,128}$(?![\s\S])/.test(source.versionId));
}
function checkController(c,source,repositoryId){
  check(exact(c,['commit','runId','runAttempt','repositoryId'])&&c.commit===source.commit&&run(c.runId)&&c.runId!==source.runId&&c.runAttempt==='1'&&c.repositoryId===repositoryId);
}
function identityMatches(x,i){return x.repositoryId===i.repositoryId&&x.ownerId===i.ownerId;}
function nativeArchive(m,k,source,repoId){
  check(exact(m,['id','name','expired','expires_at','size_in_bytes','digest','workflow_run'])&&id(m.id)&&m.name===`tallyman-${k}-${source.commit}-${source.runAttempt}`&&m.expired===false&&utc(m.expires_at)&&id(m.size_in_bytes)&&m.size_in_bytes<=(k==='release'?100*1024**2:MAX_EVIDENCE_BYTES)&&typeof m.digest==='string'&&m.digest.startsWith('sha256:')&&hex(m.digest.slice(7),64)&&exact(m.workflow_run,['id','repository_id','head_repository_id','head_branch','head_sha'])&&m.workflow_run.id===Number(source.runId)&&m.workflow_run.repository_id===repoId&&m.workflow_run.head_repository_id===repoId&&m.workflow_run.head_branch==='main'&&m.workflow_run.head_sha===source.commit);
}
function matchBytes(bytes,m){check(Buffer.isBuffer(bytes)&&bytes.length===m.size_in_bytes&&'sha256:'+sha(bytes)===m.digest);}
// Fixed-route metadata reader. All credentials remain on their pinned API.
function reader(base,token,fetcher){
  check(typeof token==='string'&&token.length>0&&token.length<=4096&&!/[\r\n]/.test(token));
  return async(path,status=200)=>{
    try{
      const u=base+path,r=await fetcher(u,{method:'GET',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}});
      check(r.status===status&&r.redirected===false&&(!r.url||r.url===u)&&!r.headers?.get('link'));
      if(status===404){await r.body?.cancel();return null;}
      let size=0,parts=[];for await(const b of r.body){size+=b.length;check(size<=1024*1024);parts.push(Buffer.from(b));}
      return JSON.parse(Buffer.concat(parts));
    }catch{gateError('retained_custody_unverified');}
  };
}
async function custodyRun(get,c){
  const repo=await get(''), main=await get('/branches/main');
  check(repo.id===c.repositoryId&&repo.full_name==='niobium-nz/tallyman'&&repo.default_branch==='main'&&main.name==='main'&&main.commit?.sha===c.commit);
  const w=await get('/actions/workflows/original-custody.yml');
  check(id(w.id)&&w.path==='.github/workflows/original-custody.yml'&&w.name==='Protected original archive custody'&&w.state==='active');
  const r=await get('/actions/runs/'+c.runId);
  check(r.id===Number(c.runId)&&r.workflow_id===w.id&&r.path===w.path&&r.event==='workflow_dispatch'&&r.head_branch==='main'&&r.head_sha===c.commit&&r.run_attempt===1&&r.status==='completed'&&r.conclusion==='success'&&[r.repository,r.head_repository].every(x=>x?.id===c.repositoryId&&x.full_name===repo.full_name));
  const j=await get('/actions/runs/'+c.runId+'/attempts/1/jobs?per_page=100');
  check(j.total_count===1&&j.jobs?.length===1);
  const job=j.jobs[0], steps=job.steps?.filter(x=>x.name==='Verify and retain exact original archives in private custody');
  check(id(job.id)&&job.name==='original-custody'&&job.run_id===r.id&&(job.run_attempt===undefined||job.run_attempt===1)&&job.head_sha===c.commit&&job.head_branch==='main'&&job.status==='completed'&&job.conclusion==='success'&&steps?.length===1&&steps[0].status==='completed'&&steps[0].conclusion==='success');
  return {workflowId:w.id,jobId:job.id};
}
// Relative to a stable private main, prove a unique creation commit with only
// that file added, and independently read the exact original and current bytes.
async function locate({get,store,scope,name,main,identity}){
  const path=evidencePath(scope,name);
  const history=await get('/commits?sha='+main+'&path='+encodeURIComponent(path)+'&per_page=100');
  check(Array.isArray(history)&&history.length===1&&hex(history[0].sha,40));
  const commit=history[0].sha, detail=await get('/commits/'+commit+'?per_page=100');
  check(detail.sha===commit&&detail.parents?.length===1&&hex(detail.parents[0].sha,40)&&detail.files?.length===1);
  const f=detail.files[0];check(f.filename===path&&f.status==='added'&&hex(f.sha,40)&&!Object.hasOwn(f,'previous_filename'));
  await get('/contents/'+path+'?ref='+detail.parents[0].sha,404);
  const raw=await get('/contents/'+path+'?ref='+commit);
  check(raw.type==='file'&&raw.path===path&&raw.name===path.split('/').at(-1)&&raw.sha===f.sha&&raw.encoding==='base64'&&typeof raw.content==='string'&&id(raw.size)&&raw.size<=MAX_EVIDENCE_BYTES);
  const encoded=raw.content.replaceAll('\n',''),bytes=Buffer.from(encoded,'base64');
  check(bytes.length===raw.size&&bytes.toString('base64')===encoded&&blob(bytes)===raw.sha);
  const receipt={path,branch:'main',size:bytes.length,sha256:sha(bytes),blobSha:raw.sha,...identity,commit};
  check((await store.get(scope,name,receipt)).equals(bytes));
  return {receipt,bytes,parent:detail.parents[0].sha};
}
export async function rehydrateOriginalCustody({target,source,recordDigest,repositoryId,smallProof,largeProof,ghToken,evidenceToken,ghFetch=fetch,evidenceFetch=fetch,sourceRoot,privateRoot}){
  checkSource(source);check(id(repositoryId)&&hex(recordDigest,64));
  source=Object.freeze({...source});target=Object.freeze({...target});
  check(isVerifiedSmallProof(smallProof)&&isVerifiedLargeProof(largeProof)&&smallProof.sourceCommit===source.commit&&largeProof.sourceCommit===source.commit&&identityMatches(smallProof,largeProof));
  const targetDigest=deriveEpochTargetDigest(target), scope='cohort-'+targetDigest.slice(0,32);
  const identity={repositoryId:smallProof.repositoryId,ownerId:smallProof.ownerId};
  const get=reader(privateAPI,evidenceToken,evidenceFetch),pub=reader(publicAPI,ghToken,ghFetch);
  const store=createEvidenceStore({token:evidenceToken,fetcher:evidenceFetch,expectedIdentity:identity});
  const assets=createLargeEvidenceStore({token:evidenceToken,fetcher:evidenceFetch,expectedIdentity:identity});
  async function privateMain(){
    const r=await get(''),b=await get('/branches/main');
    check(r.full_name==='niobium-nz/tallyman.evidence'&&r.id===identity.repositoryId&&r.owner?.id===identity.ownerId&&r.owner.login==='niobium-nz'&&r.owner.type==='User'&&r.private===true&&r.visibility==='private'&&r.default_branch==='main'&&r.fork===false&&r.archived===false&&r.disabled===false&&b.name==='main'&&hex(b.commit?.sha,40));
    return b.commit.sha;
  }
  const main=await privateMain();
  const find=async name=>{check(await privateMain()===main);const x=await locate({get,store,scope,name,main,identity});check(await privateMain()===main);return x;};
  const rr=await find(names.result);
  const result=parse(rr.bytes,['schemaVersion','state','controller','targetDigest','source','intentDigest','intentReceipt','archiveReceipt','receiptFiles','bytesDigest']);
  check(result.schemaVersion===1&&result.state==='verified'&&result.targetDigest===targetDigest&&same(result.source,source)&&hex(result.intentDigest,64)&&hex(result.bytesDigest,64));
  checkController(result.controller,source,repositoryId);
  const native=await custodyRun(pub,result.controller);
  const ir=await find(names.intent);
  check(exact(result.intentReceipt,contentKeys)&&same(ir.receipt,result.intentReceipt)&&sha(ir.bytes)===result.intentDigest);
  const intent=parse(ir.bytes,['schemaVersion','state','controller','target','targetDigest','source','recordDigest','bytesDigest','archives','proofs']);
  check(intent.schemaVersion===1&&intent.state==='intent'&&same(intent.controller,result.controller)&&same(intent.target,target)&&intent.targetDigest===targetDigest&&same(intent.source,source)&&intent.recordDigest===recordDigest&&intent.bytesDigest===result.bytesDigest&&same(intent.proofs,{small:smallProof,large:largeProof})&&exact(intent.archives,kinds)&&exact(result.receiptFiles,['staging','production']));
  for(const k of kinds)nativeArchive(intent.archives[k],k,source,repositoryId);
  check(new Set(kinds.map(k=>intent.archives[k].id)).size===3&&exact(result.archiveReceipt,assetKeys)&&identityMatches(result.archiveReceipt,identity)&&result.archiveReceipt.targetCommit===ir.receipt.commit);
  const bytes={release:await assets.get(scope,'archive',null,result.archiveReceipt)};
  matchBytes(bytes.release,intent.archives.release);
  let parent=ir.receipt.commit;
  for(const k of ['staging','production']){
    const retained=await find(names[k]);
    check(exact(result.receiptFiles[k],contentKeys)&&same(retained.receipt,result.receiptFiles[k])&&retained.parent===parent);parent=retained.receipt.commit;bytes[k]=retained.bytes;matchBytes(bytes[k],intent.archives[k]);
  }
  // Verify original native metadata as retained at acquisition, not the now
  // expirable GitHub artifact endpoint. No native artifact download occurs.
  check(rr.parent===parent);
  sourceRoot=resolve(sourceRoot);privateRoot=resolve(privateRoot);
  for(const root of [sourceRoot,ownRoot])check(privateRoot!==root&&!privateRoot.startsWith(root+'/'));
  const stat=await lstat(privateRoot);check(stat.isDirectory()&&!stat.isSymbolicLink()&&(stat.mode&0o077)===0&&await realpath(privateRoot)===privateRoot);
  const directory=await mkdtemp(join(privateRoot,'retained-custody-'));
  try{
    const archives={};
    for(const k of kinds){const path=join(directory,k+'.zip');await writeFile(path,bytes[k],{flag:'wx',mode:0o600});archives[k]={path,metadata:intent.archives[k]};}
    const sealed=await verifyOriginalArtifactCustody({archives,context:{commit:source.commit,runId:source.runId,runAttempt:source.runAttempt,repositoryId},sourceRoot,privateRoot:directory});
    check(sealed.release.artifactDigest===source.artifactDigest&&sealed.release.bytesDigest===result.bytesDigest&&await privateMain()===main&&same(await custodyRun(pub,result.controller),native));
    const admission=freeze({directory,artifactDir:sealed.artifactDir,release:sealed.release,archiveReceipts:sealed.archiveReceipts,resultReceipt:rr.receipt,intentReceipt:ir.receipt,privateArchiveReceipt:result.archiveReceipt,controller:result.controller,target,targetDigest,source,recordDigest,repositoryId,privateIdentity:identity});
    verified.add(admission);return admission;
  }catch{await rm(directory,{recursive:true,force:true});gateError('retained_custody_unverified');}
}
