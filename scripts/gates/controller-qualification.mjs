// Fixed native runner qualification only; cannot authorize a held gate.
import {pathToFileURL} from 'node:url';
import {qualifyGateController} from './controller-provenance.mjs';

const allowed=new Set([
 'gate_controller_untrusted','untrusted_release_context','untrusted_release_identity',
 'gate_controller_event_path_unverified','gate_controller_event_file_unverified',
 'gate_controller_event_invalid','gate_controller_native_unavailable',
 'gate_controller_environment_invalid','gate_controller_job_unverified',
 'gate_controller_source_not_current','gate_controller_reported_start_unverified',
 'gate_controller_reported_start_unavailable','gate_controller_qualification_drift',
]);
export function qualificationFailure(error){
 return Object.freeze({controllerQualification:'failed',reason:allowed.has(error?.code)?error.code:'unverified',gateAdmission:false});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  if(process.argv.length!==2)throw Error('unexpected_argument');
  console.log(JSON.stringify(await qualifyGateController()));
 }catch(error){
  console.error(JSON.stringify(qualificationFailure(error)));
  process.exitCode=1;
 }
}
