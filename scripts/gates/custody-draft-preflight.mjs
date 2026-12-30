// Exact read-only private draft/tag preflight before the durable custody intent.
import {gateError} from './private-files.mjs';
const API='https://api.github.com/repos/niobium-nz/tallyman.evidence';
const check=v=>{if(!v)gateError('custody_draft_absence_unverified');};
const id=v=>Number.isSafeInteger(v)&&v>0;
export async function requireCustodyDraftAbsent({scope,token,fetcher,expectedIdentity}){
  check(/^cohort-[a-f0-9]{32}$(?![\s\S])/.test(scope)&&typeof token==='string'&&token.length>0&&typeof fetcher==='function'&&id(expectedIdentity?.repositoryId)&&id(expectedIdentity?.ownerId));
  const tag='tallyman-evidence-v1-'+scope;
  async function get(suffix){
    const url=API+suffix;
    try{
      const r=await fetcher(url,{method:'GET',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(15000),
        headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}});
      check(r.redirected===false&&(!r.url||r.url===url));return r;
    }catch{gateError('custody_draft_absence_unverified');}
  }
  async function body(r){
    check(r.status===200);let size=0;const chunks=[];
    for await(const b of r.body){size+=b.length;check(size<=1024*1024);chunks.push(Buffer.from(b));}
    try{return JSON.parse(Buffer.concat(chunks));}catch{gateError('custody_draft_absence_unverified');}
  }
  async function repo(){
    const r=await body(await get(''));
    check(r.id===expectedIdentity.repositoryId&&r.owner?.id===expectedIdentity.ownerId&&r.owner.login==='niobium-nz'&&r.owner.type==='User'&&r.name==='tallyman.evidence'&&r.full_name==='niobium-nz/tallyman.evidence'&&r.private===true&&r.visibility==='private'&&r.default_branch==='main'&&r.fork===false&&r.archived===false&&r.disabled===false);
  }
  await repo();
  const response=await get('/releases?per_page=100');check(!response.headers.has('link'));
  const releases=await body(response);
  check(Array.isArray(releases)&&releases.length<100&&releases.every(r=>id(r.id)&&typeof r.tag_name==='string'&&r.tag_name!==tag)&&new Set(releases.map(r=>r.id)).size===releases.length);
  await repo();
  const ref=await get('/git/ref/tags/'+tag);
  check(ref.status===404);
  try{await ref.body?.cancel();}catch{}
  await repo();
  return true;
}
