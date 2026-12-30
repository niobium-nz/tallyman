// Transport qualification only. No private evidence inputs or storage import.
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {archiveQualificationContext,verifyArchiveQualificationProtection} from './custody-protection.mjs';
import {archiveQualificationReadiness} from './readiness.mjs';
import {acquireOriginalArchives} from './original-archive-acquisition.mjs';
import {verifyOriginalArtifactCustody} from './original-artifact-custody.mjs';
const root=fileURLToPath(new URL('../..',import.meta.url));
const reasons=new Set(['original_acquisition_unverified','original_acquisition_metadata','original_acquisition_redirect','original_acquisition_size','original_acquisition_digest','original_acquisition_private_root','original_acquisition_content']);
const failures=new WeakMap(),stages=new Set(['protection','readiness','raw_acquisition','custody_validation','final_readback']);
export function qualificationFailure(error){return failures.get(error)??{ok:false,rawArchiveQualification:'failed',failedStage:'protection',reason:'unverified',durableCustody:'not_created',activationReady:false};}
const check=v=>{if(!v)throw Error('qualification_unverified');};
export async function qualifyOriginalArchive({env=process.env,api,ghFetch=fetch,statusFetch=fetch,now=Date.now}={}){
 let stage='protection',directory;
 try{
  archiveQualificationContext(env);
  const context=await verifyArchiveQualificationProtection(env,ghFetch);
  const observe=()=>archiveQualificationReadiness({env,api,ghFetch,statusFetch,now:()=>Math.floor(now()/1000)});
  stage='readiness';
  const baseline=await observe();
  check(baseline.source.commit===context.commit&&baseline.repositoryId===context.repositoryId&&baseline.source.runId!==context.runId);
  directory=await mkdtemp(join(tmpdir(),'tallyman-original-qualification-'));
  const original={commit:baseline.source.commit,runId:baseline.source.runId,runAttempt:baseline.source.runAttempt,repositoryId:baseline.repositoryId};
  stage='raw_acquisition';
  const archives=await acquireOriginalArchives({context:original,token:env.GH_TOKEN,privateRoot:directory,fetcher:ghFetch,now});
  stage='custody_validation';
  const sealed=await verifyOriginalArtifactCustody({archives,context:original,sourceRoot:root,privateRoot:directory});
  check(sealed.release.artifactDigest===baseline.source.artifactDigest);
  stage='final_readback';
  check(same(await verifyArchiveQualificationProtection(env,ghFetch),context)&&same(await observe(),baseline)&&same(await verifyArchiveQualificationProtection(env,ghFetch),context));
  await rm(directory,{recursive:true,force:true});directory=undefined;
  return {ok:true,rawArchiveQualification:'passed',durableCustody:'not_created',quiescence:'not_evaluated',headroom:'not_qualified',activationReady:false,deployedAcceptance:'not_evaluated'};
 }catch(error){
  const safe=Error('qualification_stopped');
  failures.set(safe,{ok:false,rawArchiveQualification:'failed',failedStage:stages.has(stage)?stage:'protection',
    reason:stage==='raw_acquisition'&&reasons.has(error?.code)?error.code:'unverified',durableCustody:'not_created',activationReady:false});
  throw safe;
 }finally{if(directory)await rm(directory,{recursive:true,force:true});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{check(process.argv.length===2);console.log(JSON.stringify(await qualifyOriginalArchive()));}
 catch(error){console.error(JSON.stringify(qualificationFailure(error)));process.exitCode=1;}
}
