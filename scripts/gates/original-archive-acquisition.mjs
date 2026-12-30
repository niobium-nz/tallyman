// Review-only original archive acquisition adapter. No CLI/default fetch,
// workflow, acquisition authorization, storage upload or Cloudflare effect.
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateError } from './private-files.mjs';

const repository='niobium-nz/tallyman', base='https://api.github.com/repos/'+repository+'/';
const root=resolve(fileURLToPath(new URL('../..',import.meta.url)));
const workflowPath='.github/workflows/release.yml';
const kinds=['release','staging','production'];
const jobs=['build','staging','production'];
const requiredSteps={
 build:['Build once and seal tested source, output and migrations','Upload original sealed Release archive'],
 staging:['Verify protected main-only environment before cloud access','Pause, migrate, deploy sealed artifact and verify private reads','Upload original staging Release receipt'],
 production:['Verify production review and branch protection','Promote identical bytes, remain paused and verify private reads','Upload original production Release receipt']
};
const passedSteps=job=>Array.isArray(job.steps)&&requiredSteps[job.name].every(name=>job.steps.filter(step=>step.name===name).length===1&&job.steps.some(step=>step.name===name&&step.status==='completed'&&step.conclusion==='success'));
const positive=v=>Number.isSafeInteger(v)&&v>0;
const natural=v=>typeof v==='string'&&/^[1-9][0-9]{0,15}$(?![\s\S])/.test(v)&&positive(Number(v))&&String(Number(v))===v;
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const check=(ok,code='original_acquisition_unverified')=>{if(!ok)gateError(code);};
const limit=k=>k==='release'?100*1024**2:512*1024;
const options=()=>({method:'GET',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',signal:AbortSignal.timeout(120000)});
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
async function cancel(response){try{await response?.body?.cancel();}catch{}}
async function stream(response,maximum,consume){
  check(response?.body&&typeof response.body.getReader==='function');
  const reader=response.body.getReader();let size=0;
  try{
    while(true){
      const {done,value}=await reader.read();if(done)break;
      check(value instanceof Uint8Array&&value.length>0&&size+value.length<=maximum,'original_acquisition_size');
      size+=value.length;await consume(value);
    }
    return size;
  }finally{try{await reader.cancel();}catch{}reader.releaseLock();}
}
function signedLocation(raw){
  // Require the exact HTTPS authority syntax, not userinfo, explicit port,
  // Unicode/domain normalization, escaped hostname, or a guessed tenant.
  check(typeof raw==='string'&&raw.length<=8192&&/^https:\/\/[^/?#]+\//.test(raw)&&!/[^\x21-\x7e]|[\\#]/.test(raw),'original_acquisition_redirect');
  let u;try{u=new URL(raw);}catch{gateError('original_acquisition_redirect');}
  const authority=raw.slice(8,raw.indexOf('/',8));
  check(u.protocol==='https:'&&authority===u.hostname&&u.port===''&&!u.username&&!u.password&&!u.hash&&
    (u.hostname==='results-receiver.actions.githubusercontent.com'||/^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/.test(u.hostname))&&
    u.pathname.length>1&&u.pathname.length<=2048&&u.search.length>1&&u.search.length<=6000&&u.href===raw,
    'original_acquisition_redirect');
  return raw;
}
function expiry(value,now){
  // Native timestamps are ISO UTC seconds or milliseconds; reject rollover,
  // alternate offsets or lossy normalization rather than accepting Date.parse alone.
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$(?![\s\S])/.test(value))return false;
  const ms=Date.parse(value);
  return Number.isFinite(ms)&&new Date(ms).toISOString()===(value.includes('.')?value:value.slice(0,-1)+'.000Z')&&ms>now;
}
function projection(a,kind,c,now){
  const w=a?.workflow_run;
  check(positive(a?.id)&&a.name===`tallyman-${kind}-${c.commit}-${c.runAttempt}`&&a.expired===false&&expiry(a.expires_at,now)&&
    positive(a.size_in_bytes)&&a.size_in_bytes<=limit(kind)&&typeof a.digest==='string'&&/^sha256:[a-f0-9]{64}$(?![\s\S])/.test(a.digest)&&
    w?.id===Number(c.runId)&&w.repository_id===c.repositoryId&&w.head_repository_id===c.repositoryId&&w.head_branch==='main'&&w.head_sha===c.commit,
    'original_acquisition_metadata');
  return {id:a.id,name:a.name,expired:false,expires_at:a.expires_at,size_in_bytes:a.size_in_bytes,digest:a.digest,
    workflow_run:{id:w.id,repository_id:w.repository_id,head_repository_id:w.head_repository_id,head_branch:w.head_branch,head_sha:w.head_sha}};
}
export async function acquireOriginalArchives({context,token,privateRoot,fetcher,now=Date.now}){
  check(exact(context,['commit','runId','runAttempt','repositoryId'])&&typeof context.commit==='string'&&/^[a-f0-9]{40}$(?![\s\S])/.test(context.commit)&&natural(context.runId)&&natural(context.runAttempt)&&positive(context.repositoryId)&&
    typeof token==='string'&&token.length>0&&token.length<=4096&&!/[\r\n]/.test(token)&&typeof fetcher==='function'&&typeof now==='function');
  const c=Object.freeze({...context});let directory;
  const start=now();check(Number.isSafeInteger(start)&&start>0);
  const headers={Authorization:`Bearer ${token}`,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'};
  async function api(path,redirect='error'){
    const url=path?base+path:base.slice(0,-1);
    const r=await fetcher(url,{...options(),redirect,headers:{...headers}});
    check(r?.redirected===false&&(!r.url||r.url===url));return r;
  }
  async function json(path){
    const r=await api(path);if(r.status!==200){await cancel(r);gateError('original_acquisition_metadata');}
    const chunks=[];await stream(r,1024**2,b=>chunks.push(Buffer.from(b)));
    try{return JSON.parse(Buffer.concat(chunks));}catch{gateError('original_acquisition_metadata');}
  }
  async function inventory(){
    const repo=await json('');check(repo.id===c.repositoryId&&repo.full_name===repository&&repo.default_branch==='main','original_acquisition_metadata');
    const w=await json('actions/workflows/release.yml');check(positive(w.id)&&w.name==='Release'&&w.path===workflowPath&&w.state==='active','original_acquisition_metadata');
    const run=await json(`actions/runs/${c.runId}`);
    check(run.id===Number(c.runId)&&run.run_attempt===Number(c.runAttempt)&&run.workflow_id===w.id&&run.name==='Release'&&run.path===workflowPath&&
      run.status==='completed'&&run.conclusion==='success'&&run.head_branch==='main'&&run.head_sha===c.commit&&['push','workflow_dispatch'].includes(run.event)&&
      [run.repository,run.head_repository].every(r=>r?.id===c.repositoryId&&r.full_name===repository),'original_acquisition_metadata');
    const attempt=await json(`actions/runs/${c.runId}/attempts/${c.runAttempt}`);
    check(attempt.id===run.id&&attempt.run_attempt===run.run_attempt&&attempt.workflow_id===run.workflow_id&&attempt.head_sha===c.commit&&attempt.head_branch==='main'&&attempt.status==='completed'&&attempt.conclusion==='success'&&
      [attempt.repository,attempt.head_repository].every(r=>r?.id===c.repositoryId&&r.full_name===repository),'original_acquisition_metadata');
    const j=await json(`actions/runs/${c.runId}/attempts/${c.runAttempt}/jobs?per_page=100`);
    check(j.total_count===3&&Array.isArray(j.jobs)&&j.jobs.length===3&&new Set(j.jobs.map(x=>x.id)).size===3&&jobs.every(n=>j.jobs.filter(x=>x.name===n&&positive(x.id)&&x.run_id===run.id&&x.head_sha===c.commit&&(x.run_attempt===undefined||x.run_attempt===run.run_attempt)&&x.status==='completed'&&x.conclusion==='success'&&passedSteps(x)).length===1),'original_acquisition_metadata');
    const list=await json(`actions/runs/${c.runId}/artifacts?per_page=100`);
    check(list.total_count===3&&Array.isArray(list.artifacts)&&list.artifacts.length===3&&new Set(list.artifacts.map(a=>a.id)).size===3,'original_acquisition_metadata');
    const result={};
    const observation=now();check(Number.isSafeInteger(observation)&&observation>=start);
    for(const k of kinds){
      const hits=list.artifacts.filter(a=>a.name===`tallyman-${k}-${c.commit}-${c.runAttempt}`);
      check(hits.length===1,'original_acquisition_metadata');
      const p=projection(hits[0],k,c,observation);
      check(equal(p,projection(await json(`actions/artifacts/${p.id}`),k,c,observation)),'original_acquisition_metadata');
      result[k]=p;
    }
    return {workflowId:w.id,jobIds:jobs.map(n=>j.jobs.find(x=>x.name===n).id),artifacts:result};
  }
  try{
    privateRoot=resolve(privateRoot);const st=await lstat(privateRoot);
    check(st.isDirectory()&&!st.isSymbolicLink()&&(st.mode&0o077)===0&&await realpath(privateRoot)===privateRoot&&privateRoot!==root&&!privateRoot.startsWith(root+sep),'original_acquisition_private_root');
    const before=await inventory();directory=await mkdtemp(join(privateRoot,'original-archives-'));
    const result={};
    for(const k of kinds){
      const m=before.artifacts[k], r=await api(`actions/artifacts/${m.id}/zip`,'manual');
      let location;try{check(r.status===302,'original_acquisition_redirect');location=signedLocation(r.headers.get('location'));}finally{await cancel(r);}
      // No API headers, credentials, cookies or referrer on this sole GET.
      const raw=await fetcher(location,{...options(),headers:{Accept:'application/zip','Accept-Encoding':'identity'}});
      if(raw?.status!==200||raw.redirected!==false||raw.url&&raw.url!==location){await cancel(raw);gateError('original_acquisition_redirect');}
      const type=raw.headers.get('content-type'), encoding=raw.headers.get('content-encoding'), length=raw.headers.get('content-length');
      if(!['application/zip','application/octet-stream'].includes(type)||(encoding!==null&&encoding!=='identity')||
        (length!==null&&length!==String(m.size_in_bytes))){
        await cancel(raw);gateError('original_acquisition_content');
      }
      const path=join(directory,k+'.zip'), file=await open(path,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
      try{
        const digest=createHash('sha256');
        const size=await stream(raw,m.size_in_bytes,async b=>{digest.update(b);await file.writeFile(b);});
        check(size===m.size_in_bytes&&'sha256:'+digest.digest('hex')===m.digest,'original_acquisition_digest');
        await file.sync();
      }finally{await file.close();}
      result[k]={path,metadata:m};
    }
    check(equal(before,await inventory()),'original_acquisition_metadata');
    return result;
  }catch(error){
    if(directory)await rm(directory,{recursive:true,force:true});
    const codes=['original_acquisition_unverified','original_acquisition_metadata','original_acquisition_redirect','original_acquisition_size','original_acquisition_digest','original_acquisition_private_root','original_acquisition_content'];
    gateError(codes.includes(error?.code)?error.code:'original_acquisition_unverified');
  }
}
