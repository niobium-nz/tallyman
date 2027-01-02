// Actual fixed protected *read-only Cloudflare* preparation. Retains just one
// private current-plan report; never changes a hold, claims or starts work.
import {isMain,check} from '../release/common.mjs';
import {pilotCapacityPlanContext,verifyProtection} from '../release/protection.mjs';
import {verifyPilotCapacityNative} from './status-diagnostic-native.mjs';
import {pilotPlanReadiness,readinessFailureStage} from './readiness.mjs';
import {buildPilotCapacityReview,pilotLedgerDisposition} from './pilot-capacity-plan.mjs';
import {verifyPinnedSmallProof,isVerifiedSmallProof} from './small-evidence-pin.mjs';
import {createWorkflowFreeEvidenceStore} from './workflow-free-evidence-store.mjs';

export async function runPilotCapacity({env=process.env,ghFetch=fetch,evidenceFetch=fetch,api,statusFetch=fetch,analyticsFetch=fetch,now=Date.now,load}={}){
 const context=Object.freeze({...env});
 const identity=pilotCapacityPlanContext(context);
 const fence=async()=>{
  check(Object.keys(env).length===Object.keys(context).length&&Object.keys(context).every(k=>env[k]===context[k]),'pilot_capacity_context_changed');
  await verifyProtection({environment:'staging',token:context.GH_TOKEN,fetcher:ghFetch,context,operation:'pilot-capacity'});
  await verifyPilotCapacityNative(context,ghFetch);
 };
 await fence();
 // Only the existing exact public-source or existing private evidence repo.
 const proofFetch=(url,opts)=>{
  const u=new URL(url),p=u.pathname;
  check(u.origin==='https://api.github.com','pilot_capacity_proof_route');
  if(p==='/repos/niobium-nz/tallyman.evidence'||p.startsWith('/repos/niobium-nz/tallyman.evidence/'))return evidenceFetch(url,opts);
  check(p.startsWith('/repos/niobium-nz/tallyman/'),'pilot_capacity_proof_route');return ghFetch(url,opts);
 };
 const proof=await verifyPinnedSmallProof({pin:context.TALLYMAN_GATE_EVIDENCE_PROOF_PIN,ghToken:context.GH_TOKEN,
  evidenceToken:context.TALLYMAN_GATE_EVIDENCE_TOKEN,fetcher:proofFetch,now:now(),sourceCommit:identity.commit});
 check(isVerifiedSmallProof(proof),'pilot_capacity_storage_unverified');
 const store=createWorkflowFreeEvidenceStore({token:context.TALLYMAN_GATE_EVIDENCE_TOKEN,fetcher:evidenceFetch,
  expectedIdentity:{repositoryId:proof.repositoryId,ownerId:proof.ownerId}});
 const scope='proof-'+identity.runId,name='pilot-capacity-plan.json';
 await store.requireAbsent(scope,name);
 const observed=await pilotPlanReadiness({env:context,api,ghFetch,statusFetch,analyticsFetch,now:()=>Math.floor(now()/1000),...(load?{load}:{})});
 check(observed.source.commit===identity.commit&&observed.source.runId!==identity.runId,'pilot_capacity_source_mismatch');
 const captured=now();
 const capacity=buildPilotCapacityReview({observation:observed.observation,databaseInventory:observed.databaseInventory,now:captured});
 const ledgerReasons=pilotLedgerDisposition(observed.ledger,observed.planClock,Math.floor(captured/1000));
 const disposition=capacity.disposition==='known_pressure'?'blocked_known_pressure':ledgerReasons.length?'defer_ledger_or_utc_window':'pending_independent_review';
 const privateReport={schemaVersion:1,operation:'staging_pilot_capacity_preparation',identity,source:observed.source,targetDigest:observed.targetDigest,
  capturedAt:captured,observation:observed.observation,databaseInventory:observed.databaseInventory,planClock:observed.planClock,ledger:observed.ledger,
  capacity:capacity.review,counts:capacity.counts,ledgerReasons,disposition,headroomReviewed:false,activationReady:false,deployedAcceptance:'not_evaluated'};
 const bytes=Buffer.from(JSON.stringify(privateReport,null,2)+'\n');
 await fence();
 // Existing immutable create-only private store independently reads the exact
 // bytes back. No repeat/adoption after failure; no output on ambiguous write.
 await store.put(scope,name,bytes);
 await fence();
 return {ok:true,operation:privateReport.operation,disposition,counts:capacity.counts,ledgerReasons,
  privatePlan:'retained_for_independent_review',headroomReviewed:false,activationReady:false,deployedAcceptance:'not_evaluated'};
}
if(isMain(import.meta)){
 try{check(process.argv.length===2,'pilot_capacity_arguments');console.log(JSON.stringify(await runPilotCapacity()));}
 catch(error){console.error(JSON.stringify({ok:false,operation:'staging_pilot_capacity_preparation',failedStage:readinessFailureStage(error),
   disposition:'stopped_review_private_attempt_no_retry',activationReady:false}));process.exitCode=1;}
}
