// Fixed categorical output only. No owner, scope, idle or effect authority.
import {pathToFileURL} from 'node:url';
import {observeExternalHoldDelivery} from './controller-provenance.mjs';
export function externalHoldFailure(){return Object.freeze({externalHoldDelivery:'unverified',scopeUniqueness:'not_evaluated',transitionIdle:'not_evaluated',gateAdmission:false});}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{if(process.argv.length!==2)throw Error('unexpected_argument');console.log(JSON.stringify(await observeExternalHoldDelivery()));}
 catch{console.error(JSON.stringify(externalHoldFailure()));process.exitCode=1;}
}
