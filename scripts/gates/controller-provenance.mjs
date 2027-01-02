// Prospective fixed staging controllers: native read-only provenance, NOT admission.
import {isDeepStrictEqual as same} from 'node:util';
import {PRECLAIM_NATIVE_CONTRACT as preclaimFlow} from './preclaim-native-contract.mjs';
import {open,realpath} from 'node:fs/promises';
import {constants} from 'node:fs';
import {isAbsolute,join,normalize} from 'node:path';
import {trustedContext} from '../release/common.mjs';
import {FIXTURE_PHASE_SEQUENCE} from './phase-sequence.mjs';
import {gateError} from './private-files.mjs';
import {projectNativeReportedStart} from './retained-native-timing.mjs';

const repoName='niobium-nz/tallyman';
const flows=Object.freeze({
 'epoch-claim':Object.freeze({path:'.github/workflows/staging-gate-epoch-claim.yml',name:'Protected staging gate epoch claim',step:'Claim exact held staging gate epoch'}),
 'gate-phase':Object.freeze({path:'.github/workflows/staging-gate-phase.yml',name:'Protected staging gate phase',step:'Execute exact held staging gate phase'}),
});
const qualificationFlow=Object.freeze({path:'.github/workflows/controller-qualification.yml',name:'Protected staging controller qualification',step:'Qualify native controller provenance without effects'});
const statusFlow=Object.freeze({path:'.github/workflows/staging-gate-hold-status.yml',name:'Protected staging gate hold status',step:'Verify delivered held staging gate status'});
const check=(v,code='gate_controller_untrusted')=>{if(!v)gateError(code);};
const id=v=>Number.isSafeInteger(v)&&v>0;
const strId=v=>typeof v==='string'&&id(Number(v))&&String(Number(v))===v;
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const brands=new WeakSet(),reportedStarts=new WeakMap(),preclaimBrands=new WeakMap(),strictNativeProjection=new WeakMap();
export const isVerifiedPreclaimNative=v=>preclaimBrands.has(v);
export const isVerifiedGateController=value=>brands.has(value);

function fixedContext(env,qualification,status=false,preclaim=false,held=false){
 const identity=trustedContext(env),job=env.GITHUB_JOB,flow=preclaim?preclaimFlow:status?statusFlow:qualification?qualificationFlow:flows[job];
 check((preclaim?job===preclaimFlow.job:status?job==='epoch-hold-status':qualification?job==='controller-qualification':Object.hasOwn(flows,job))&&identity.runAttempt==='1'&&strId(identity.runId)&&strId(env.GITHUB_REPOSITORY_ID)&&
  env.GITHUB_EVENT_NAME==='workflow_dispatch'&&env.GITHUB_WORKFLOW_REF===repoName+'/'+flow.path+'@refs/heads/main'&&
  env.GITHUB_WORKFLOW_SHA===identity.commit&&env.GITHUB_SERVER_URL==='https://github.com'&&env.GITHUB_API_URL==='https://api.github.com'&&
  env.TARGET_ENVIRONMENT==='staging'&&env.TALLYMAN_STAGING_GATE_HOLD===(qualification||preclaim?'unclaimed-v1':'held-v1')&&typeof env.GH_TOKEN==='string'&&!!env.GH_TOKEN&&
  !Object.keys(env).some(k=>/^(DATAFORSEO|MONITORING_)/i.test(k))&&
  (!(qualification||status||preclaim)||!Object.keys(env).some(k=>/^(CLOUDFLARE_|CF_|ACCESS_SERVICE_|TALLYMAN_ACCESS_|TALLYMAN_GATE_EVIDENCE_)/i.test(k))));
 if(preclaim||qualification||held)check(env.GH_TOKEN.length<=4096&&env.GH_TOKEN.trim()===env.GH_TOKEN&&!/[\u0000-\u001f\u007f]/.test(env.GH_TOKEN));
 return {identity,job,flow,repositoryId:Number(env.GITHUB_REPOSITORY_ID)};
}
const parse=(bytes,code,strict=false)=>{
 try{
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:strict}).decode(bytes),value=JSON.parse(text);
  if(strict){
   // Reject ambiguous wire metadata without imposing compact serialization on
   // GitHub's native event/API JSON. Legacy parser semantics stay unchanged.
   const tokens=text.match(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]|[^\s{}\[\]:,"]+/gs)??[];let i=0;
   const visit=depth=>{
    check(depth<=32&&i<tokens.length,code);const t=tokens[i++];
    if(t==='{'){
     const seen=new Set();if(tokens[i]==='}'){i++;return;}
     for(;;){const key=JSON.parse(tokens[i++]);check(typeof key==='string'&&!seen.has(key),code);seen.add(key);check(tokens[i++]===':',code);visit(depth+1);if(tokens[i]==='}'){i++;break;}check(tokens[i++]===',',code);}
    }else if(t==='['){
     if(tokens[i]===']'){i++;return;}
     for(;;){visit(depth+1);if(tokens[i]===']'){i++;break;}check(tokens[i++]===',',code);}
    }
   };
   visit(0);check(i===tokens.length,code);
  }
  return value;
 }catch{gateError(code);}
};
function eventPhase(event,{job,flow,repositoryId}){
 check(event?.repository?.id===repositoryId&&event.repository.full_name===repoName&&
  ['main','refs/heads/main'].includes(event.ref)&&event.workflow===flow.path,'gate_controller_event_invalid');
 if(job==='epoch-claim'||job==='controller-qualification'||job==='epoch-hold-status'||job===preclaimFlow.job){
  check(event.inputs===null||exact(event.inputs,[]),'gate_controller_event_invalid');
  return null;
 }
 check(exact(event.inputs,['phase'])&&typeof event.inputs.phase==='string'&&FIXTURE_PHASE_SEQUENCE.includes(event.inputs.phase),'gate_controller_event_invalid');
 return event.inputs.phase;
}
async function readEvent(env,strict=false){
 // Native hosted runner file only. No caller path, symlink or fallback.
 const temp=env.RUNNER_TEMP,path=env.GITHUB_EVENT_PATH;
 check(typeof temp==='string'&&isAbsolute(temp)&&normalize(temp)===temp&&path===join(temp,'_github_workflow','event.json'),'gate_controller_event_path_unverified');
 let file,bytes,offset;
 try{
  check(await realpath(path)===path,'gate_controller_event_file_unverified');
  file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  const stat=await file.stat();
  check(stat.isFile()&&stat.size>0&&stat.size<=1024**2,'gate_controller_event_file_unverified');
  bytes=Buffer.alloc(stat.size+1);offset=0;
  while(offset<bytes.length){const {bytesRead}=await file.read(bytes,offset,bytes.length-offset,null);if(!bytesRead)break;offset+=bytesRead;}
  check(offset===stat.size,'gate_controller_event_file_unverified');
 }catch{gateError('gate_controller_event_file_unverified');}finally{await file?.close();}
 return parse(bytes.subarray(0,offset),'gate_controller_event_invalid',strict);
}
async function api(env,fetcher,path,strict=false){
 let raw;
 try{
  const url='https://api.github.com/repos/'+repoName+path;
  const r=await fetcher(url,{method:'GET',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',
   signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+env.GH_TOKEN,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}});
  check(r.status===200&&!r.redirected,'gate_controller_native_unavailable');
  if(strict)check(r.redirected===false&&(!r.url||r.url===url)&&!r.headers.get('link')&&r.body,'gate_controller_native_unavailable');
  const parts=[];let size=0;for await(const b of r.body){size+=b.length;check(size<=1024**2,'gate_controller_native_unavailable');parts.push(Buffer.from(b));}
  raw=Buffer.concat(parts);
 }catch{gateError('gate_controller_native_unavailable');}
 return parse(raw,'gate_controller_native_unavailable',strict);
}
/** The only production entry point reads the fixed native event file. A
 * successful result is a process-local brand, not authorization to mutate. */
async function verifyNative(env,fetcher,qualification,status=false,preclaim=false,held=false){
 const c=fixedContext(env,qualification,status,preclaim,held),{identity,repositoryId,job,flow}=c;
 const strict=preclaim||qualification||held;
 const phase=eventPhase(await readEvent(env,strict),c);
 const get=path=>api(env,fetcher,path,strict);
 const repo=await get('');
 const sameRepo=r=>r?.id===repositoryId&&r.full_name===repoName;
 check(sameRepo(repo)&&repo.default_branch==='main');
 const config=await get('/environments/staging'),branches=await get('/environments/staging/deployment-branch-policies?per_page=100');
 const rules=config.protection_rules;
 check(Array.isArray(rules)&&(rules.length===0||(rules.length===1&&rules[0]?.type==='branch_policy'&&Object.keys(rules[0]).every(k=>['type','id','node_id'].includes(k)))), 'gate_controller_environment_invalid');
 check(config.name==='staging'&&id(config.id)&&config.deployment_branch_policy?.custom_branch_policies===true&&config.deployment_branch_policy.protected_branches===false&&
  branches.total_count===1&&(!strict||Array.isArray(branches.branch_policies))&&branches.branch_policies?.length===1&&branches.branch_policies[0].type==='branch'&&branches.branch_policies[0].name==='main','gate_controller_environment_invalid');
 const flowMeta=await get('/actions/workflows/'+flow.path.split('/').at(-1));
 check(id(flowMeta.id)&&flowMeta.path===flow.path&&flowMeta.name===flow.name&&flowMeta.state==='active');
 const run=await get('/actions/runs/'+identity.runId+'/attempts/1');
 check(run.id===Number(identity.runId)&&run.workflow_id===flowMeta.id&&run.path===flow.path&&run.event==='workflow_dispatch'&&
  run.head_branch==='main'&&run.head_sha===identity.commit&&run.run_attempt===1&&run.display_title===(preclaim?preclaimFlow.title:status?'Tallyman staging gate hold status':qualification?'Tallyman staging controller qualification':job==='epoch-claim'?'Tallyman staging gate epoch claim':'Tallyman staging gate phase: '+phase)&&run.status==='in_progress'&&run.conclusion===null&&sameRepo(run.repository)&&sameRepo(run.head_repository));
 const listed=await get('/actions/runs/'+identity.runId+'/attempts/1/jobs?per_page=100');
 check(listed.total_count===1&&(!strict||Array.isArray(listed.jobs))&&listed.jobs?.length===1,'gate_controller_job_unverified');
 const j=listed.jobs[0],steps=Array.isArray(j.steps)?j.steps:[],named=steps.filter(s=>s.name===flow.step);
 check(id(j.id)&&j.name===job&&j.run_id===run.id&&(j.run_attempt===undefined||j.run_attempt===1)&&j.head_sha===identity.commit&&j.head_branch==='main'&&
  j.status==='in_progress'&&j.conclusion===null&&named.length===1&&named[0].status==='in_progress'&&named[0].conclusion===null&&
  steps.filter(s=>s.status==='in_progress').length===1,'gate_controller_job_unverified');
 const main=await get('/branches/main');
 check(main.name==='main'&&main.protected===true&&main.commit?.sha===identity.commit,'gate_controller_source_not_current');
 // Re-read the fixed native event after native proof. No external value is
 // returned except the exact phase and trusted numeric controller identity.
 check(eventPhase(await readEvent(env,strict),c)===phase,'gate_controller_event_invalid');
 const result=Object.freeze({...identity,repositoryId,workflowId:flowMeta.id,jobId:j.id,job,phase});
 if(!status){let timing;try{timing=projectNativeReportedStart({run,job:j,step:named[0]});}catch{gateError('gate_controller_reported_start_unverified');}
  if(!qualification)reportedStarts.set(result,timing);
  if(strict){check(timing!==null,'gate_controller_reported_start_unavailable');
   const branch=branches.branch_policies[0];
   check(Object.keys(branch).every(k=>['id','node_id','type','name'].includes(k))&&[...rules,branch].every(v=>(!Object.hasOwn(v,'id')||id(v.id))&&(!Object.hasOwn(v,'node_id')||typeof v.node_id==='string'&&v.node_id.length>0&&v.node_id.length<=256)),'gate_controller_environment_invalid');
   strictNativeProjection.set(result,{environmentId:config.id,rules:structuredClone(rules),branch:structuredClone(branch),timing});
  }}
 return result;
}

export async function verifyGateController({env=process.env,fetcher=fetch,...extra}={}){
 check(Object.keys(extra).length===0&&env&&typeof env==='object'&&!Array.isArray(env)&&typeof fetcher==='function');
 const {second}=await repeatStrictNative(env,fetcher,'held');
 brands.add(second);return second;
}
// A stable public run identity alone is not a stable native environment or
// reported start. Compare two distinct genuine complete native projections.
export function sameVerifiedGateController(first,last){
 return first!==last&&brands.has(first)&&brands.has(last)&&same(first,last)&&
  strictNativeProjection.has(first)&&strictNativeProjection.has(last)&&same(strictNativeProjection.get(first),strictNativeProjection.get(last));
}

// Qualification is separately fixed and never emits or brands gate identity.
export async function qualifyGateController({env=process.env,fetcher=fetch,...extra}={}){
 check(Object.keys(extra).length===0&&env&&typeof env==='object'&&!Array.isArray(env)&&typeof fetcher==='function');
 await repeatStrictNative(env,fetcher,'qualification');
 return Object.freeze({controllerQualification:'passed',gateAdmission:false});
}

export function readControllerReportedStart(controller){
 check(brands.has(controller)&&reportedStarts.has(controller),'gate_controller_reported_start_unverified');
 return reportedStarts.get(controller);
}
export function requireControllerReportedStepStarted({controller,atMs,...extra}={}){
 check(Object.keys(extra).length===0&&id(atMs),'gate_controller_reported_start_unverified');
 const timing=readControllerReportedStart(controller);
 check(timing!==null,'gate_controller_reported_start_unavailable');
 check(atMs>=timing.stepStartedAtMs,'gate_controller_reported_start_unverified');
 return Object.freeze({state:'reported_start_lower_bound_matches_only',atMs,actualObservationOrigin:'not_evaluated',effectAuthority:false});
}

// Categorically verify only the explicitly delivered hold value; no brand.
export async function observeExternalHoldDelivery({env=process.env,fetcher=fetch,...extra}={}){
 check(Object.keys(extra).length===0);
 await verifyNative(Object.freeze({...env}),fetcher,false,true);
 return Object.freeze({externalHoldDelivery:'held_confirmed',scopeUniqueness:'not_evaluated',transitionIdle:'not_evaluated',gateAdmission:false});
}

// Fixed private shared strict repeat. Each dedicated wrapper selects only
// its internal identity. No caller mode selector; qualification has no brand.
async function repeatStrictNative(env,fetcher,mode){
 check(['held','qualification','preclaim'].includes(mode));
 const snapshot=Object.freeze({...env}),unchanged=()=>check(same({...env},snapshot));
 const inspect=()=>verifyNative(snapshot,fetcher,mode==='qualification',false,mode==='preclaim',mode==='held');
 const first=await inspect();unchanged();
 const second=await inspect();unchanged();
 const projected=strictNativeProjection.get(first);
 check(projected&&same(first,second)&&same(projected,strictNativeProjection.get(second)),mode==='qualification'?'gate_controller_qualification_drift':mode==='preclaim'?'gate_controller_preclaim_drift':'gate_controller_held_drift');
 return {second,projected};
}

// Independently read the prospective unclaimed preclaim current metadata twice.
// No current held gate controller brand is produced, nor permission to retain,
// write, claim or advance any phase. The empty D1 marker readback is separate.
export async function verifyPreclaimNative({env,fetcher,...extra}={}){
 check(Object.keys(extra).length===0&&env&&typeof env==='object'&&!Array.isArray(env)&&typeof fetcher==='function');
 const {second,projected}=await repeatStrictNative(env,fetcher,'preclaim');
 const result=Object.freeze({...second,disposition:'current_preclaim_reported_metadata_only',effectAuthority:false,
  holdDelivery:'unclaimed_snapshot_only',markerRows:'not_evaluated',ownerReview:'not_evaluated',headroom:'not_qualified',quiescence:'not_evaluated'});
 preclaimBrands.set(result,projected);return result;
}
export function readPreclaimReportedStart(value){
 check(preclaimBrands.has(value),'gate_controller_reported_start_unverified');return preclaimBrands.get(value).timing;
}

// Private metadata equality without exposing the environment projection.
// Two genuine independently obtained brands only; neither grants authority.
export function sameVerifiedPreclaimNative(first,last){
 return first!==last&&preclaimBrands.has(first)&&preclaimBrands.has(last)&&same(first,last)&&same(preclaimBrands.get(first),preclaimBrands.get(last));
}
