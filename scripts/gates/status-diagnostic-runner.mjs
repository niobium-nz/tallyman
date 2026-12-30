// Fixed source-reviewed protected manual staging diagnostic. No configurable
// route/count/target, no provider, mutation or durable evidence.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { loadManifests } from '../release/artifact.mjs';
import { verifyProtection, stagingStatusDiagnosticContext } from '../release/protection.mjs';
import { isMain, check, ReleaseError } from '../release/common.mjs';
import { verifyStatusDiagnosticNative } from './status-diagnostic-native.mjs';
import { diagnosticReadiness, readinessFailureStage } from './readiness.mjs';

const root=fileURLToPath(new URL('../..',import.meta.url));
const operation='staging-status-diagnostic';
export function statusDiagnosticFailure(error){
  // Only a fixed local phase, never the error's message, code, stack, or
  // native payload. ReleaseError denotes the preflight/argument checks here.
  const failedStage=error instanceof ReleaseError?'native_preflight':readinessFailureStage(error);
  return Object.freeze({ok:false,operation:'staging_status_diagnostic',activationReady:false,
    quotaHeadroom:'not_qualified',deployedAcceptance:'not_evaluated',failure:'diagnostic_unavailable',failedStage});
}

export async function statusDiagnosticPreflight(env,ghFetch,verb='preflight'){
  stagingStatusDiagnosticContext(env);
  check(typeof ghFetch==='function'&&!Object.keys(env).some(k=>k.toUpperCase().startsWith('DATAFORSEO'))&&
    !env.MONITORING_ACCESS_SERVICE_TOKEN_ID,'status_diagnostic_configuration');
  await verifyProtection({environment:'staging',token:env.GH_TOKEN,fetcher:ghFetch,context:env,operation});
  await verifyStatusDiagnosticNative(env,ghFetch,verb);
}
export async function runStatusDiagnostic(argv,env,{ghFetch,statusFetch,api,load,wall,monotonic}={}){
  check(Array.isArray(argv)&&argv.length===1&&['preflight','diagnostic'].includes(argv[0]),'status_diagnostic_arguments');
  const snapshot=Object.freeze({...env});
  await statusDiagnosticPreflight(snapshot,ghFetch,argv[0]);
  if(argv[0]==='preflight')return Object.freeze({ok:true,operation:'staging_status_diagnostic_preflight',activationReady:false});
  return diagnosticReadiness({env:snapshot,api,ghFetch,statusFetch,load,wall,monotonic});
}
if(isMain(import.meta)){
  try {
    const argv=process.argv.slice(2),env=Object.freeze({...process.env});
    // CLI preflight receives no Cloudflare API/Access credentials; the second
    // step repeats it before the first Cloudflare call.
    const args={ghFetch:fetch};
    if(argv.length===1&&argv[0]==='diagnostic'){
      Object.assign(args,{api:new CloudflareAPI(env.CLOUDFLARE_API_TOKEN,fetch),statusFetch:fetch,
        load:()=>loadManifests(join(root,'infra/environments'),'staging'),
        wall:Date.now,monotonic:()=>performance.now()});
    }
    console.log(JSON.stringify(await runStatusDiagnostic(argv,env,args)));
  }catch(error){console.error(JSON.stringify(statusDiagnosticFailure(error)));process.exitCode=1;}
}
