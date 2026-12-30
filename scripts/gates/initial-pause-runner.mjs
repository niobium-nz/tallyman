// Fixed protected one-time restrictive staging pause. No inputs, no activation.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { loadManifests } from '../release/artifact.mjs';
import { deploymentCredentials } from '../release/deploy.mjs';
import { initialPauseContext, verifyProtection } from '../release/protection.mjs';
import { initialPauseReadiness } from './readiness.mjs';
import { verifyPinnedSmallProof } from './small-evidence-pin.mjs';
import { createEvidenceStore } from './evidence-store.mjs';
import { createInitialQueuePauseJournal } from './initial-pause-journal.mjs';
import { pauseFixtureQueue } from './queue-control.mjs';
import { gateError } from './private-files.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const check = (condition, code) => { if (!condition) gateError(code); };
const same = isDeepStrictEqual;

// Adapter injection is in-process only for fictional offline fixtures.
// The CLI admits no args and always uses the ordinary verified adapters.
export async function runInitialPause({ env=process.env, api, ghFetch=fetch, evidenceFetch=fetch,
  statusFetch=fetch, now=Date.now, manifestDir=join(root,'infra/environments') }={}) {
  const context=initialPauseContext(env);
  check(!Object.keys(env).some(key=>key.toUpperCase().startsWith('DATAFORSEO')) &&
    !env.MONITORING_ACCESS_SERVICE_TOKEN_ID, 'initial_pause_invalid_configuration');
  const protect=()=>verifyProtection({ environment:'staging', operation:'initial-pause',
    token:env.GH_TOKEN, fetcher:ghFetch, context:env });
  await protect();
  // Exact approved proof is required even before the first Cloudflare read.
  const proof=()=>verifyPinnedSmallProof({ pin:env.TALLYMAN_GATE_EVIDENCE_PROOF_PIN,
    ghToken:env.GH_TOKEN, evidenceToken:env.TALLYMAN_GATE_EVIDENCE_TOKEN,
    fetcher: (url, opts) => {
      // Both API calls use the same fixed GitHub authority but distinct exact repo.
      const destination=new URL(url);
      check(destination.origin==='https://api.github.com' &&
        (destination.pathname.startsWith('/repos/niobium-nz/tallyman/') ||
         destination.pathname==='/repos/niobium-nz/tallyman.evidence' ||
         destination.pathname.startsWith('/repos/niobium-nz/tallyman.evidence/')), 'initial_pause_proof_target_invalid');
      return destination.pathname.startsWith('/repos/niobium-nz/tallyman.evidence') ? evidenceFetch(url,opts) : ghFetch(url,opts);
    }, now:now(), sourceCommit:context.commit });
  const verified=await proof();
  const evidenceIdentity={ repositoryId:verified.repositoryId, ownerId:verified.ownerId };
  const { accountId,token }=deploymentCredentials(env);
  const connection=api??new CloudflareAPI(token);
  const observe=()=>initialPauseReadiness({env,api:connection,ghFetch,statusFetch,
    now:()=>Math.floor(now()/1000),load:()=>loadManifests(manifestDir,'staging')});
  const baseline=await observe();
  check(baseline.accountId===accountId && baseline.source.commit===context.commit,'initial_pause_source_changed');
  const target={accountId,environment:'staging',workerName:baseline.state.workerName,queueId:baseline.state.queue.id};
  const scope='cohort-'+createHash('sha256').update(JSON.stringify(target)).digest('hex').slice(0,32);
  const journal=createInitialQueuePauseJournal({state:baseline.state,accountId,source:baseline.source,
    verifiedProof:verified,token:env.TALLYMAN_GATE_EVIDENCE_TOKEN,fetcher:evidenceFetch,
    verifyBeforeEffect:async ({source,target:journalTarget,intentReceipt})=>{
      await protect();
      check(same(verified,await proof()),'initial_pause_proof_changed');
      const current=await observe();
      check(same(current,baseline) && same(source,baseline.source) && same(journalTarget,target),'initial_pause_source_changed');
      // Verify the durable intent captured the SAME initial configuration;
      // the existing pause command independently rechecks it again before PATCH.
      const store=createEvidenceStore({token:env.TALLYMAN_GATE_EVIDENCE_TOKEN,fetcher:evidenceFetch,expectedIdentity:evidenceIdentity});
      const bytes=await store.get(scope,'initial-queue-pause/intent.json',intentReceipt);
      let envelope;
      try { envelope=JSON.parse(bytes); } catch { gateError('initial_pause_intent_invalid'); }
      check(same(envelope?.source,baseline.source) && same(envelope?.target,target) &&
        same(envelope?.record?.stableConfig,baseline.queue),'initial_pause_intent_invalid');
      await protect();
    }});
  const directory=await mkdtemp(join(tmpdir(),'tallyman-initial-pause-'));
  try {
    const result=await pauseFixtureQueue({outputDir:directory,manifestDir,env,api:connection,initialJournal:journal});
    check(result.paused===true && result.quiescenceVerified===false,'initial_pause_result_unverified');
    return {ok:true,operation:'initial_staging_queue_pause',queueDelivery:'paused',durableEvidence:'verified',
      quiescence:'not_evaluated',headroom:'not_qualified',activationReady:false,deployedAcceptance:'not_evaluated'};
  } finally { await rm(directory,{recursive:true,force:true}); }
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    check(process.argv.length===2,'initial_pause_arguments_invalid');
    console.log(JSON.stringify(await runInitialPause()));
  } catch {
    console.error(JSON.stringify({ok:false,operation:'initial_staging_queue_pause',
      disposition:'stopped_review_private_intent_no_retry',activationReady:false}));
    process.exitCode=1;
  }
}
