// Read-only independent current Actions run/job/step verification. This is
// diagnostic provenance only, not a gate/controller brand or admission.
// Shape follows the repository's existing controller-provenance contract.
import { stagingStatusDiagnosticContext, pilotCapacityPlanContext } from '../release/protection.mjs';
import { check } from '../release/common.mjs';

const repo='niobium-nz/tallyman';
const status=Object.freeze({file:'staging-status-diagnostic.yml',name:'Staging paused status diagnostic',job:'status-diagnostic',
 context:stagingStatusDiagnosticContext,steps:Object.freeze({preflight:'Verify current protected main and unclaimed staging hold',diagnostic:'Fixed paused status diagnostic'})});
const pilot=Object.freeze({file:'staging-pilot-capacity.yml',name:'Protected staging pilot capacity preparation',job:'pilot-capacity',
 context:pilotCapacityPlanContext,steps:Object.freeze({plan:'Read and retain current pilot capacity plan'})});
const id=v=>Number.isSafeInteger(v)&&v>0;
const strId=v=>typeof v==='string'&&id(Number(v))&&String(Number(v))===v;
const requireNative=v=>check(v,'status_diagnostic_native_unverified');

export const verifyStatusDiagnosticNative=(env,fetcher,verb)=>verifyNative(env,fetcher,verb,status);
export const verifyPilotCapacityNative=(env,fetcher)=>verifyNative(env,fetcher,'plan',pilot);
async function verifyNative(env,fetcher,verb,profile){
  const identity=profile.context(env),steps=profile.steps,path='.github/workflows/'+profile.file;
  requireNative(Object.hasOwn(steps,verb)&&typeof fetcher==='function'&&strId(identity.runId)&&strId(env.GITHUB_REPOSITORY_ID)&&
    env.GITHUB_WORKFLOW_SHA===identity.commit&&env.GITHUB_SERVER_URL==='https://github.com'&&env.GITHUB_API_URL==='https://api.github.com'&&
    typeof env.GH_TOKEN==='string'&&env.GH_TOKEN.length>0);
  const repositoryId=Number(env.GITHUB_REPOSITORY_ID),sameRepo=r=>r?.id===repositoryId&&r.full_name===repo;
  const get=async suffix=>{
    try{
      const r=await fetcher('https://api.github.com/repos/'+repo+suffix,{
        method:'GET',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(15000),
        headers:{Authorization:'Bearer '+env.GH_TOKEN,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'},
      });
      requireNative(r.status===200&&!r.redirected&&r.body);
      const length=r.headers.get('content-length');
      requireNative(length===null||/^[0-9]+$/.test(length)&&Number(length)<=1024**2);
      const parts=[];let size=0;
      for await(const bytes of r.body){size+=bytes.length;requireNative(size<=1024**2);parts.push(Buffer.from(bytes));}
      // Native fetch may decode a compressed HTTP body. The decoded stream
      // remains independently bounded; compare length only for identity.
      const encoding=r.headers.get('content-encoding');
      requireNative(length===null||encoding&&encoding!=='identity'||Number(length)===size);
      const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(Buffer.concat(parts));
      return JSON.parse(text);
    }catch{requireNative(false);}
  };
  const workflow=await get('/actions/workflows/'+profile.file);
  requireNative(id(workflow?.id)&&workflow.path===path&&workflow.name===profile.name&&workflow.state==='active');
  const run=await get('/actions/runs/'+identity.runId+'/attempts/1');
  requireNative(run?.id===Number(identity.runId)&&run.workflow_id===workflow.id&&run.path===path&&run.event==='workflow_dispatch'&&
    run.head_branch==='main'&&run.head_sha===identity.commit&&run.run_attempt===1&&run.status==='in_progress'&&run.conclusion===null&&
    sameRepo(run.repository)&&sameRepo(run.head_repository));
  const listed=await get('/actions/runs/'+identity.runId+'/attempts/1/jobs?per_page=100');
  requireNative(listed?.total_count===1&&Array.isArray(listed.jobs)&&listed.jobs.length===1);
  const job=listed.jobs[0],nativeSteps=Array.isArray(job?.steps)?job.steps:[],named=nativeSteps.filter(s=>s?.name===steps[verb]);
  requireNative(id(job?.id)&&job.name===profile.job&&job.run_id===run.id&&(job.run_attempt===undefined||job.run_attempt===1)&&
    job.head_sha===identity.commit&&job.head_branch==='main'&&job.status==='in_progress'&&job.conclusion===null&&
    named.length===1&&named[0].status==='in_progress'&&named[0].conclusion===null&&nativeSteps.filter(s=>s?.status==='in_progress').length===1);
  // No run/job/step identity is returned publicly or branded as admission.
  return true;
}
