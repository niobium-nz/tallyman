// Fixed protected custody only: original raw archive, independent private append.
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {custodyContext,verifyCustodyProtection} from './custody-protection.mjs';
import {custodyReadiness} from './readiness.mjs';
import {verifyPinnedSmallProof,isVerifiedSmallProof} from './small-evidence-pin.mjs';
import {verifyPinnedLargeProof,isVerifiedLargeProof} from './large-evidence-pin.mjs';
import {acquireOriginalArchives} from './original-archive-acquisition.mjs';
import {verifyOriginalArtifactCustody} from './original-artifact-custody.mjs';
import {createLargeEvidenceStore} from './evidence-assets.mjs';
import {createWorkflowFreeEvidenceStore} from './workflow-free-evidence-store.mjs';
import {gateError} from './private-files.mjs';
import {appendOriginalCustody} from './original-custody-append.mjs';
import {requireCustodyDraftAbsent} from './custody-draft-preflight.mjs';
const root=fileURLToPath(new URL('../..',import.meta.url));
const check=(v,code='custody_unverified')=>{if(!v)gateError(code);};
const stages=new WeakMap();
const allowedStages=new Set(['protection','proofs','readiness','raw_acquisition','custody_validation','private_preflight','private_append']);
const acquisitionReasons=new Set(['original_acquisition_unverified','original_acquisition_metadata','original_acquisition_redirect','original_acquisition_size','original_acquisition_digest','original_acquisition_private_root','original_acquisition_content']);
function stopped(stage,error){
  const safeStage=allowedStages.has(stage)?stage:'protection';
  return Object.freeze({ok:false,operation:'original_archive_custody',failedStage:safeStage,
    reason:safeStage==='raw_acquisition'&&acquisitionReasons.has(error?.code)?error.code:'unverified',
    disposition:safeStage==='private_append'?'stopped_review_private_intent_no_retry':'stopped_before_private_intent_no_automatic_retry',activationReady:false});
}
export function custodyFailureSummary(error){return stages.get(error)??stopped('protection');}

export async function runOriginalCustody({env=process.env,api,ghFetch=fetch,evidenceFetch=fetch,statusFetch=fetch,now=Date.now}={}){
  let stage='protection';
  try {
  const context=custodyContext(env);
  const proofFetch=(url,opts)=>{
    const u=new URL(url),p=u.pathname;
    if(u.origin==='https://api.github.com'&&(p==='/repos/niobium-nz/tallyman.evidence'||p.startsWith('/repos/niobium-nz/tallyman.evidence/')))return evidenceFetch(url,opts);
    if(u.origin==='https://api.github.com'&&p.startsWith('/repos/niobium-nz/tallyman/'))return ghFetch(url,opts);
    check(u.origin==='https://release-assets.githubusercontent.com'&&!opts.headers.Authorization,'custody_proof_route');
    return evidenceFetch(url,opts);
  };
  async function proofs(){
    const small=await verifyPinnedSmallProof({pin:env.TALLYMAN_GATE_EVIDENCE_PROOF_PIN,ghToken:env.GH_TOKEN,evidenceToken:env.TALLYMAN_GATE_EVIDENCE_TOKEN,fetcher:proofFetch,now:now(),sourceCommit:context.commit});
    const large=await verifyPinnedLargeProof({pin:env.TALLYMAN_GATE_EVIDENCE_LARGE_PROOF_PIN,smallProof:small,ghToken:env.GH_TOKEN,evidenceToken:env.TALLYMAN_GATE_EVIDENCE_TOKEN,fetcher:proofFetch,now:now(),sourceCommit:context.commit});
    check(isVerifiedSmallProof(small)&&isVerifiedLargeProof(large)&&small.repositoryId===large.repositoryId&&small.ownerId===large.ownerId);
    return {small,large};
  }
  const observe=()=>custodyReadiness({env,api,ghFetch,statusFetch,now:()=>Math.floor(now()/1000)});
  const controller=await verifyCustodyProtection(env,ghFetch);
  stage='proofs';const retained=await proofs();
  stage='readiness';const baseline=await observe();
  check(baseline.repositoryId===controller.repositoryId&&baseline.source.runId!==controller.runId);
  check(baseline.source.commit===context.commit);
  const expectedIdentity={repositoryId:retained.small.repositoryId,ownerId:retained.small.ownerId};
  const store=createWorkflowFreeEvidenceStore({token:env.TALLYMAN_GATE_EVIDENCE_TOKEN,fetcher:evidenceFetch,expectedIdentity});
  const assets=createLargeEvidenceStore({token:env.TALLYMAN_GATE_EVIDENCE_TOKEN,fetcher:evidenceFetch,expectedIdentity});
  const directory=await mkdtemp(join(tmpdir(),'tallyman-original-custody-'));
  async function fence(){
    check(same(await verifyCustodyProtection(env,ghFetch),controller),'custody_controller_changed');
    check(same(await proofs(),retained)&&same(await observe(),baseline),'custody_precondition_changed');
    check(same(await verifyCustodyProtection(env,ghFetch),controller),'custody_controller_changed');
  }
  try{
    const original={commit:baseline.source.commit,runId:baseline.source.runId,runAttempt:baseline.source.runAttempt,repositoryId:baseline.repositoryId};
    stage='raw_acquisition';
    const archives=await acquireOriginalArchives({context:original,token:env.GH_TOKEN,privateRoot:directory,fetcher:ghFetch,now});
    stage='custody_validation';
    const sealed=await verifyOriginalArtifactCustody({archives,context:original,sourceRoot:root,privateRoot:directory});
    check(sealed.release.artifactDigest===baseline.source.artifactDigest,'custody_original_release_mismatch');
    stage='private_preflight';
    await appendOriginalCustody({baseline,controller,retained,archives,sealed,store,assets,fence,onBeforeIntent:()=>{stage='private_append';},preflight:scope=>requireCustodyDraftAbsent({scope,token:env.TALLYMAN_GATE_EVIDENCE_TOKEN,fetcher:evidenceFetch,expectedIdentity})});
    return {ok:true,operation:'original_archive_custody',custody:'verified',activationReady:false,deployedAcceptance:'not_evaluated'};
  }finally{await rm(directory,{recursive:true,force:true});}
  }catch(error){const safe=new Error('custody_stopped');stages.set(safe,stopped(stage,error));throw safe;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{check(process.argv.length===2);console.log(JSON.stringify(await runOriginalCustody()));}
  catch(error){console.error(JSON.stringify(custodyFailureSummary(error)));process.exitCode=1;}
}
