// Read-only retained large fictional proof admission; not custody authorization.
import { createHash } from 'node:crypto';
import { createLargeEvidenceStore } from './evidence-assets.mjs';
import { isVerifiedSmallProof } from './small-evidence-pin.mjs';
import { gateError } from './private-files.mjs';
const PUBLIC='https://api.github.com/repos/niobium-nz/tallyman';
const PATH='.github/workflows/evidence-assets-proof.yml';
const NAME='fictional-storage-proof.bin';
export const LARGE_PROOF_SIZE=1048593;
export const LARGE_PROOF_SHA256='f4bf9b8dec6e3e28b2ec33266145d244fe97a6bce1ec054ace053bab67d2ef9a';
const FILES=Object.freeze({
  [PATH]:'5fc799665829947665f066817d09603a50522db2',
  'scripts/gates/evidence-assets-proof.mjs':'2640e33cb1ca9031102fc0ab741404af2cb13721',
  'scripts/gates/evidence-assets.mjs':'46c6d755fdceff2076655354a6837fed7a24641a',
  'scripts/gates/small-evidence-pin.mjs':'73de627677ae1f33d9e4bc2ef358cd3357e3823b',
  'scripts/gates/evidence-store.mjs':'26466eec66fc68e4f22e0352d104a4a9520a4ffc',
  'scripts/gates/private-files.mjs':'f412b4552488a90b6f307d1a87b716bfac97e74c',
  'scripts/release/common.mjs':'981182fa0490bd03eb6b7c900af9e6b8ed186fe4',
  'scripts/release/protection.mjs':'c0a64c3c14a5bbef597ca1802d2e7c7da11f2165'
});
// Only the explicitly reviewed record-kind extension is compatible with the
// retained #28 proof; historical proof blobs remain exact and unchanged.
const CURRENT_ASSET_ADAPTERS=Object.freeze([FILES['scripts/gates/evidence-assets.mjs'],'772e2f27d46682922a634bbad8d5bc940acc704a']);
const verified=new WeakSet();
export const isVerifiedLargeProof=v=>verified.has(v);
const keys=['schemaVersion','repositoryId','ownerId','runId','runAttempt','headSha','releaseId','tag','targetCommit','assetId','name','size','sha256'];
const id=v=>Number.isSafeInteger(v)&&v>0;
const runId=v=>typeof v==='string'&&/^[1-9][0-9]{0,15}$(?![\s\S])/.test(v)&&id(Number(v))&&String(Number(v))===v;
const sha=v=>typeof v==='string'&&/^[a-f0-9]{40}$(?![\s\S])/.test(v);
const fail=(ok,code='large_evidence_proof_unverified')=>{if(!ok)gateError(code);};
const timestamp=v=>{
  if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$(?![\s\S])/.test(v))return NaN;
  const ms=Date.parse(v);
  return Number.isFinite(ms)&&new Date(ms).toISOString()===(v.includes('.')?v:v.slice(0,-1)+'.000Z')?ms:NaN;
};
function parse(pin){
  fail(typeof pin==='string'&&Buffer.byteLength(pin)<=4096,'large_evidence_pin_invalid');
  let p;try{p=JSON.parse(pin);}catch{gateError('large_evidence_pin_invalid');}
  fail(p&&typeof p==='object'&&!Array.isArray(p)&&Object.keys(p).length===keys.length&&keys.every(k=>Object.hasOwn(p,k))&&
    JSON.stringify(p)===pin&&p.schemaVersion===1&&id(p.repositoryId)&&id(p.ownerId)&&runId(p.runId)&&p.runAttempt===1&&sha(p.headSha)&&
    id(p.releaseId)&&p.tag==='tallyman-evidence-v1-proof-'+p.runId&&sha(p.targetCommit)&&id(p.assetId)&&p.name===NAME&&
    p.size===LARGE_PROOF_SIZE&&p.sha256===LARGE_PROOF_SHA256,'large_evidence_pin_invalid');
  return Object.freeze(p);
}
export async function verifyPinnedLargeProof({pin,smallProof,ghToken,evidenceToken,fetcher,now=Date.now(),sourceCommit}){
  const p=parse(pin);
  fail(isVerifiedSmallProof(smallProof)&&smallProof.repositoryId===p.repositoryId&&smallProof.ownerId===p.ownerId&&smallProof.sourceCommit===sourceCommit&&
    sha(sourceCommit)&&id(now)&&typeof fetcher==='function'&&typeof ghToken==='string'&&ghToken.length>0&&typeof evidenceToken==='string'&&evidenceToken.length>0);
  const age=v=>Number.isFinite(v)&&v<=now&&now-v<=14*86400000;
  const read=async suffix=>{
    try{
      const r=await fetcher(PUBLIC+suffix,{method:'GET',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',
        signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+ghToken,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}});
      fail(r.status===200&&r.redirected===false&&(!r.url||r.url===PUBLIC+suffix));
      let size=0;const chunks=[];
      for await(const b of r.body){size+=b.length;fail(size<=1024*1024);chunks.push(Buffer.from(b));}
      return JSON.parse(Buffer.concat(chunks));
    }catch{gateError('large_evidence_proof_unverified');}
  };
  const main=async()=>{const branch=await read('/branches/main');fail(branch.name==='main'&&branch.commit?.sha===sourceCommit);};
  await main();
  const workflow=await read('/actions/workflows/evidence-assets-proof.yml');
  fail(id(workflow.id)&&workflow.path===PATH&&workflow.name==='Private large evidence storage proof'&&workflow.state==='active');
  const run=await read('/actions/runs/'+p.runId), ended=timestamp(run.updated_at);
  fail(run.id===Number(p.runId)&&run.workflow_id===workflow.id&&run.path===PATH&&run.event==='workflow_dispatch'&&run.status==='completed'&&run.conclusion==='success'&&
    run.head_branch==='main'&&run.run_attempt===1&&run.head_sha===p.headSha&&age(ended)&&[run.repository,run.head_repository].every(r=>r?.full_name==='niobium-nz/tallyman'));
  const list=await read('/actions/runs/'+p.runId+'/attempts/1/jobs?per_page=100');
  fail(list.total_count===1&&Array.isArray(list.jobs)&&list.jobs.length===1);
  const job=list.jobs[0], completed=timestamp(job?.completed_at);
  const steps=Array.isArray(job?.steps)?job.steps.filter(s=>s.name==='Prove private large evidence write and readback'):[];
  fail(id(job.id)&&job.name==='evidence-assets-proof'&&job.run_id===run.id&&(job.run_attempt===undefined||job.run_attempt===1)&&
    job.head_sha===p.headSha&&job.head_branch==='main'&&job.status==='completed'&&job.conclusion==='success'&&age(completed)&&completed<=ended&&
    steps.length===1&&steps[0].status==='completed'&&steps[0].conclusion==='success');
  for(const [path,expected] of Object.entries(FILES)){
    // The retained actual proof must still have the exact #28 historical
    // blob. Current code may only use an explicitly reviewed successor of
    // the asset adapter; no accept-any-current or new historical fallback.
    const historical=await read('/contents/'+path+'?ref='+p.headSha);
    fail(historical.type==='file'&&historical.path===path&&historical.sha===expected);
    if(sourceCommit!==p.headSha){
      const current=await read('/contents/'+path+'?ref='+sourceCommit);
      const compatible=path==='scripts/gates/evidence-assets.mjs'?CURRENT_ASSET_ADAPTERS:[expected];
      fail(current.type==='file'&&current.path===path&&compatible.includes(current.sha));
    }
  }
  const receipt={repositoryId:p.repositoryId,ownerId:p.ownerId,releaseId:p.releaseId,tag:p.tag,targetCommit:p.targetCommit,
    assetId:p.assetId,name:p.name,size:p.size,sha256:p.sha256};
  try{
    const retained=await createLargeEvidenceStore({token:evidenceToken,fetcher,expectedIdentity:{repositoryId:p.repositoryId,ownerId:p.ownerId}})
      .get('proof-'+p.runId,'proof',null,receipt);
    fail(retained.length===LARGE_PROOF_SIZE&&createHash('sha256').update(retained).digest('hex')===LARGE_PROOF_SHA256);
    for(let i=0;i<retained.length;i++)fail(retained[i]===i%251);
  }catch{gateError('large_evidence_retained_proof_unverified');}
  await main();
  const result=Object.freeze({...receipt,runId:p.runId,runAttempt:1,headSha:p.headSha,sourceCommit});
  verified.add(result);return result;
}
