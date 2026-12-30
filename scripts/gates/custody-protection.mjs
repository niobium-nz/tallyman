import {trustedContext} from '../release/common.mjs';
import {verifyProtection} from '../release/protection.mjs';
import {gateError} from './private-files.mjs';
const check=(v)=>{if(!v)gateError('custody_untrusted_context');};
function contextFor(env,qualification){
  const context=trustedContext(env);
  check(env.GITHUB_EVENT_NAME==='workflow_dispatch'&&context.runAttempt==='1'&&
    env.GITHUB_WORKFLOW_REF===(qualification?'niobium-nz/tallyman/.github/workflows/original-archive-qualification.yml@refs/heads/main':'niobium-nz/tallyman/.github/workflows/original-custody.yml@refs/heads/main')&&
    env.GITHUB_JOB===(qualification?'original-archive-qualification':'original-custody')&&
    (!qualification||!Object.keys(env).some(k=>k.toUpperCase().startsWith('TALLYMAN_GATE_EVIDENCE_')))&&
    env.TALLYMAN_STAGING_GATE_HOLD==='unclaimed-v1'&&!env.MONITORING_ACCESS_SERVICE_TOKEN_ID&&!Object.keys(env).some(k=>k.toUpperCase().startsWith('DATAFORSEO')));
  return context;
}
export function custodyContext(env){return contextFor(env,false);}
export function archiveQualificationContext(env){return contextFor(env,true);}
export async function verifyCustodyProtection(env,fetcher){return verifyContext(env,fetcher,false);}
export async function verifyArchiveQualificationProtection(env,fetcher){return verifyContext(env,fetcher,true);}
async function verifyContext(env,fetcher,qualification){
  const context=contextFor(env,qualification);
  await verifyProtection({environment:'staging',token:env.GH_TOKEN,context:env,fetcher});
  async function get(path){
    const r=await fetcher('https://api.github.com/repos/niobium-nz/tallyman'+path,{method:'GET',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(15000),
      headers:{Authorization:'Bearer '+env.GH_TOKEN,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}});
    check(r.status===200&&!r.redirected);let size=0;const parts=[];for await(const b of r.body){size+=b.length;check(size<=1024**2);parts.push(Buffer.from(b));}return JSON.parse(Buffer.concat(parts));
  }
  const config=await get('/environments/staging'), branches=await get('/environments/staging/deployment-branch-policies?per_page=100');
  check(config.name==='staging'&&config.deployment_branch_policy?.custom_branch_policies===true&&config.deployment_branch_policy.protected_branches===false&&branches.total_count===1&&branches.branch_policies?.length===1&&branches.branch_policies[0].name==='main'&&branches.branch_policies[0].type==='branch');
  const repo=await get(''),main=await get('/branches/main');
  check(repo.full_name==='niobium-nz/tallyman'&&repo.default_branch==='main'&&Number.isSafeInteger(repo.id)&&repo.id>0&&main.name==='main'&&main.commit?.sha===context.commit);
  return {...context,repositoryId:repo.id};
}
