// Fixed private five-record readback and separate prospective historical
// metadata association only. No writer, default transport, owner or gate authority.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {isVerifiedRetainedEpochEvidence} from './retained-phase-evidence.mjs';
import {projectNativeStepTiming,checkReportedStepInterval} from './retained-native-timing.mjs';
import {isVerifiedRetainedCustody} from './original-custody-rehydrate.mjs';
import {evidencePath,MAX_EVIDENCE_BYTES} from './evidence-store.mjs';
import {validatePreclaimLinks} from './preclaim-record-contract.mjs';
import {gateError} from './private-files.mjs';
const fail=v=>{if(!v)gateError('retained_preclaim_storage_unverified');};
const BASE='https://api.github.com/repos/niobium-nz/tallyman.evidence';
const names=Object.freeze(['intent','headroom','quiescence','review','result']);
const hex=(v,n)=>typeof v==='string'&&v.length===n&&/^[a-f0-9]+$(?![\s\S])/.test(v);
const id=v=>Number.isSafeInteger(v)&&v>0;
const hash=b=>createHash('sha256').update(b).digest('hex');
const blob=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
const freeze=x=>{if(x&&typeof x==='object'&&!Object.isFrozen(x)){for(const y of Object.values(x))freeze(y);Object.freeze(x);}return x;};
const retained=new WeakMap(),historical=new WeakMap();
export const isVerifiedHistoricalPreclaimAssociation=v=>historical.has(v);
export const isVerifiedRetainedPreclaimStorage=v=>retained.has(v);
// Scan syntax-validated bounded JSON tokens for duplicate/escaped keys. This
// shares the startup SQL diagnostic's finite-depth token semantics.
function noDuplicateKeys(text){
 const tokens=text.match(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]|[^\s{}\[\]:,"]+/gs)??[];let i=0;
 function value(depth){
  fail(depth<=24&&i<tokens.length);const t=tokens[i++];
  if(t==='{'){
   const seen=new Set();if(tokens[i]==='}'){i++;return;}
   for(;;){const key=JSON.parse(tokens[i++]);fail(typeof key==='string'&&!seen.has(key));seen.add(key);fail(tokens[i++]===':');value(depth+1);if(tokens[i]==='}'){i++;break;}fail(tokens[i++]===',');}
  }else if(t==='['){
   if(tokens[i]===']'){i++;return;}
   for(;;){value(depth+1);if(tokens[i]===']'){i++;break;}fail(tokens[i++]===',');}
  }
 }
 value(0);fail(i===tokens.length);
}
function decode(bytes,canonical=false){
 const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes),value=JSON.parse(text);
 noDuplicateKeys(text);
 if(canonical)fail(Buffer.from(JSON.stringify(value)+'\n').equals(bytes));
 return value;
}
function content(raw,path){
 fail(raw?.type==='file'&&raw.path===path&&raw.name===path.split('/').at(-1)&&raw.encoding==='base64'&&typeof raw.content==='string'&&id(raw.size)&&raw.size<=MAX_EVIDENCE_BYTES&&hex(raw.sha,40));
 const encoded=raw.content.replaceAll('\n',''),bytes=Buffer.from(encoded,'base64');
 fail(bytes.length===raw.size&&bytes.toString('base64')===encoded&&blob(bytes)===raw.sha);
 return {bytes,blobSha:raw.sha};
}
function reader(base,token,fetcher){
 fail(typeof token==='string'&&token.length>0&&token.length<=4096&&token.trim()===token&&!/[\u0000-\u001f\u007f]/.test(token)&&typeof fetcher==='function');
  return async(suffix,status=200)=>{
   const url=base+suffix;
   const response=await fetcher(url,{method:'GET',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',signal:AbortSignal.timeout(15000),
    headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}});
   fail(response.status===status&&response.redirected===false&&(!response.url||response.url===url)&&!response.headers.get('link'));
   if(status===404){await response.body?.cancel();return null;}
   fail(response.body);const chunks=[];let size=0;
   for await(const bytes of response.body){size+=bytes.length;fail(size<=1024**2);chunks.push(Buffer.from(bytes));}
   return decode(Buffer.concat(chunks));
  };
}
async function privateReader(custody,evidenceToken,evidenceFetch){
 fail(isVerifiedRetainedCustody(custody));
 const identity=custody.privateIdentity,scope='cohort-'+custody.targetDigest.slice(0,32);
 const get=reader(BASE,evidenceToken,evidenceFetch);
  const main=async()=>{
   const repo=await get(''),branch=await get('/branches/main');
   fail(repo?.full_name==='niobium-nz/tallyman.evidence'&&repo.name==='tallyman.evidence'&&repo.id===identity.repositoryId&&
    repo.owner?.id===identity.ownerId&&repo.owner.login==='niobium-nz'&&repo.owner.type==='User'&&repo.private===true&&repo.visibility==='private'&&
    repo.default_branch==='main'&&repo.fork===false&&repo.archived===false&&repo.disabled===false&&branch?.name==='main'&&hex(branch.commit?.sha,40));
   return branch.commit.sha;
  };
  const pinned=await main(),unchanged=async()=>fail(await main()===pinned);
  async function find(name,parent,seen){
   await unchanged();const path=evidencePath(scope,name);
   const history=await get('/commits?sha='+pinned+'&path='+encodeURIComponent(path)+'&per_page=100');
   fail(Array.isArray(history)&&history.length===1&&hex(history[0]?.sha,40)&&!seen.has(history[0].sha));
   const commit=history[0].sha,d=await get('/commits/'+commit+'?per_page=100');
   fail(d?.sha===commit&&Array.isArray(d.parents)&&d.parents.length===1&&d.parents[0]?.sha===parent&&Array.isArray(d.files)&&d.files.length===1);
   const f=d.files[0];fail(f?.filename===path&&f.status==='added'&&hex(f.sha,40)&&!Object.hasOwn(f,'previous_filename'));
   await get('/contents/'+path+'?ref='+parent,404);
   const observed=content(await get('/contents/'+path+'?ref='+commit),path);
   fail(observed.blobSha===f.sha);
   const current=content(await get('/contents/'+path+'?ref=main'),path);
   fail(current.blobSha===observed.blobSha&&current.bytes.equals(observed.bytes));
   const receipt={path,branch:'main',size:observed.bytes.length,sha256:hash(observed.bytes),blobSha:observed.blobSha,...identity,commit};
   const value=decode(observed.bytes,true);seen.add(commit);await unchanged();
   return {receipt,bytes:observed.bytes,value};
  }
  return {pinned,unchanged,find};
}
async function readFive(custody,r){
 let parent=custody.resultReceipt.commit;const records={},seen=new Set([parent]);
 for(const name of names){
  records[name]=await r.find('preclaim/'+name+'.json',parent,seen);
  parent=records[name].receipt.commit;
 }
 return {records,parent,seen};
}
export async function verifyRetainedPreclaimStorage({custody,evidenceToken,evidenceFetch,...extra}={}){
 try{
  fail(Object.keys(extra).length===0);
  const r=await privateReader(custody,evidenceToken,evidenceFetch);
  const {records,parent}=await readFive(custody,r),{pinned,unchanged}=r;
  const identity=custody.privateIdentity;
  fail(parent===pinned);
  // Use only the recorded completion time to check the old candidate shape
  // and arithmetic; it is not an acquisition clock, native time or freshness.
  const digests=validatePreclaimLinks(custody,records,records.result.value.completedAt);
  await unchanged();
  const proof=freeze({disposition:'retained_preclaim_storage_only',targetDigest:custody.targetDigest,custodyResultReceipt:structuredClone(custody.resultReceipt),
   resultReceipt:structuredClone(records.result.receipt),privateMain:pinned,privateIdentity:structuredClone(identity),digests,
   nativePreclaimProvenance:'not_evaluated',ownerReview:'not_evaluated',headroom:'not_qualified',quiescence:'not_evaluated',effectAuthority:false});
  retained.set(proof,records);return proof;
 }catch{gateError('retained_preclaim_storage_unverified');}
}
export function readRetainedPreclaimRecord(proof,name){
 const records=retained.get(proof);fail(records&&names.includes(name));
 const r=records[name];return {receipt:structuredClone(r.receipt),bytes:Buffer.from(r.bytes)};
}

// Prospective contract only. No workflow is created by this source.
const PUBLIC='https://api.github.com/repos/niobium-nz/tallyman';
const future=Object.freeze({path:'.github/workflows/staging-gate-preclaim.yml',name:'Protected staging gate preclaim',
 title:'Tallyman staging gate preclaim',job:'preclaim',step:'Retain exact unclaimed staging gate preclaim evidence'});
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
async function nativePreclaim(get,c){
 const repo=await get(''),main=await get('/branches/main');
 const sameRepo=r=>r?.id===c.repositoryId&&r.full_name==='niobium-nz/tallyman';
 fail(sameRepo(repo)&&repo.default_branch==='main'&&main?.name==='main'&&main.protected===true&&main.commit?.sha===c.commit);
 const workflow=await get('/actions/workflows/staging-gate-preclaim.yml');
 fail(id(workflow?.id)&&workflow.path===future.path&&workflow.name===future.name&&workflow.state==='active');
 const run=await get('/actions/runs/'+c.runId+'/attempts/1');
 fail(run?.id===Number(c.runId)&&run.workflow_id===workflow.id&&run.path===future.path&&run.event==='workflow_dispatch'&&run.head_branch==='main'&&
  run.head_sha===c.commit&&run.run_attempt===1&&run.display_title===future.title&&run.status==='completed'&&run.conclusion==='success'&&sameRepo(run.repository)&&sameRepo(run.head_repository));
 const jobs=await get('/actions/runs/'+c.runId+'/attempts/1/jobs?per_page=100');
 fail(jobs?.total_count===1&&Array.isArray(jobs.jobs)&&jobs.jobs.length===1);
 const j=jobs.jobs[0],steps=Array.isArray(j?.steps)?j.steps.filter(s=>s?.name===future.step):[];
 fail(id(j?.id)&&j.name===future.job&&j.run_id===run.id&&(j.run_attempt===undefined||j.run_attempt===1)&&j.head_sha===c.commit&&j.head_branch==='main'&&
  j.status==='completed'&&j.conclusion==='success'&&steps.length===1&&steps[0].status==='completed'&&steps[0].conclusion==='success');
 const timing=projectNativeStepTiming({run,job:j,step:steps[0]});fail(timing!==null);
 return freeze({workflowId:workflow.id,jobId:j.id,timing});
}
export async function verifyHistoricalPreclaimAssociation({custody,epoch,evidenceToken,evidenceFetch,ghToken,ghFetch,...extra}={}){
 try{
  fail(Object.keys(extra).length===0&&isVerifiedRetainedCustody(custody)&&isVerifiedRetainedEpochEvidence(epoch)&&
   epoch.targetDigest===custody.targetDigest&&same(epoch.original,{...custody.source,bytesDigest:custody.release.bytesDigest,recordDigest:custody.recordDigest})&&
   epoch.custodyResultDigest===custody.resultReceipt.sha256&&same(epoch.privateIdentity,custody.privateIdentity)&&epoch.nativeTiming!==null);
  const pub=reader(PUBLIC,ghToken,ghFetch);
  const r=await privateReader(custody,evidenceToken,evidenceFetch);
  fail(r.pinned===epoch.privateMain);
  const {records,parent,seen}=await readFive(custody,r);
  const intent=await r.find('epoch/claim-intent.json',parent,seen),i=intent.value;
  fail(same(intent.receipt,epoch.intentReceipt)&&exact(i,['schemaVersion','state','target','targetDigest','original','custodyResultReceipt','controller','ownerProofDigests','createdAt'])&&
   i.schemaVersion===1&&i.state==='claim_intent'&&same(i.target,custody.target)&&i.targetDigest===custody.targetDigest&&same(i.original,epoch.original)&&
   same(i.custodyResultReceipt,custody.resultReceipt)&&same(i.controller,epoch.controller)&&id(i.createdAt)&&id(i.createdAt*1000));
  const digests=validatePreclaimLinks(custody,records,i.createdAt*1000,epoch.controller);
  fail(same(i.ownerProofDigests,digests));
  const prior=records.intent.value.binding.controller,native=await nativePreclaim(pub,prior);
  const from=records.intent.value.createdAt,to=records.result.value.completedAt;
  checkReportedStepInterval({timing:native.timing,from,to});
  // All other record times are already ordered within intent/result by the
  // old shape checks. The recorded claim clock is second-resolution.
  checkReportedStepInterval({timing:epoch.nativeTiming,from:i.createdAt,to:i.createdAt,unit:'seconds'});
  fail(native.timing.jobCompletedAtMs<=epoch.nativeTiming.stepStartedAtMs);
  await r.unchanged();
  fail(same(await nativePreclaim(pub,prior),native));await r.unchanged();
  const proof=freeze({disposition:'retained_historical_preclaim_association_only',targetDigest:custody.targetDigest,custodyResultReceipt:structuredClone(custody.resultReceipt),
   preclaimResultReceipt:structuredClone(records.result.receipt),epochIntentReceipt:structuredClone(intent.receipt),epochResultReceipt:structuredClone(epoch.resultReceipt),
   privateMain:r.pinned,privateIdentity:structuredClone(custody.privateIdentity),digests,priorController:structuredClone(prior),native,
   nativePreclaimProvenance:'reported_terminal_metadata_only',ownerReview:'not_evaluated',headroom:'not_qualified',quiescence:'not_evaluated',effectAuthority:false});
  historical.set(proof,records);return proof;
 }catch{gateError('retained_historical_preclaim_unverified');}
}
export function readHistoricalPreclaimRecord(proof,name){
 const records=historical.get(proof);fail(records&&names.includes(name));
 const r=records[name];return {receipt:structuredClone(r.receipt),bytes:Buffer.from(r.bytes)};
}
