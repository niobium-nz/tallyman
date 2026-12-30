// Staging-only configuration/readback. No native call or authority.
import {check} from './common.mjs';
export const STAGING_OBSERVABILITY=Object.freeze({enabled:true,headSamplingRate:1,redactQueryString:true,
  issues:Object.freeze({enabled:false}),logs:Object.freeze({enabled:true,headSamplingRate:1,invocationLogs:true,persist:true,destinations:Object.freeze([])}),
  traces:Object.freeze({enabled:false,destinations:Object.freeze([])})});
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const optionalObject=v=>v===undefined||v===null||object(v);
const none=(s,k)=>!Object.hasOwn(s,k)||Array.isArray(s[k])&&s[k].length===0;
const destinations=v=>v===undefined||Array.isArray(v)&&v.length===0;
export function verifyNoExternalStagingLogSinks(settings){
 check(object(settings)&&(!Object.hasOwn(settings,'logpush')||settings.logpush===false)&&none(settings,'tail_consumers')&&none(settings,'streaming_tail_consumers')&&
  optionalObject(settings.observability)&&optionalObject(settings.observability?.logs)&&optionalObject(settings.observability?.traces)&&
  destinations(settings.observability?.logs?.destinations)&&destinations(settings.observability?.traces?.destinations),'staging_external_log_sink_unverified');
 return true;
}
export function verifyStagingInvocationLogging(settings){
 verifyNoExternalStagingLogSinks(settings);const o=settings.observability,l=o?.logs;
 check(o?.enabled===true&&o.head_sampling_rate===1&&o.redact_query_string===true&&o.issues?.enabled===false&&l?.enabled===true&&
  l.head_sampling_rate===1&&l.invocation_logs===true&&l.persist===true&&Array.isArray(l.destinations)&&l.destinations.length===0&&
  o.traces?.enabled===false&&Array.isArray(o.traces.destinations)&&o.traces.destinations.length===0&&settings.logpush===false,'staging_invocation_logging_unverified');
 return Object.freeze({configured:true,invocationLogs:true,samplingRate:1,queryStringRedacted:true,namedExportsConfigured:false,externalSinkReadback:'none_reported',acceptance:'not_evaluated'});
}
