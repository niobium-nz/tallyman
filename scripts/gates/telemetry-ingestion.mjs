// Pure native response predicates. Generic CPU failures are retained.
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const clean=v=>object(v)&&(!Object.hasOwn(v,'truncated')||v.truncated===false)&&(!Object.hasOwn(v,'errors')||Array.isArray(v.errors)&&v.errors.length===0);
const sampled=v=>!Object.hasOwn(v,'sampleInterval')||v.sampleInterval===1;
const optional=(v,k,allowNull=false)=>!Object.hasOwn(v,k)||allowNull&&v[k]===null||clean(v[k])&&sampled(v[k]);
const natural=v=>Number.isSafeInteger(v)&&v>=0&&!Object.is(v,-0);
export function telemetryIngestionEventConsistent(event){
 return clean(event)&&sampled(event)&&['$metadata','$workers','$cloudflare'].every(k=>optional(event,k,true));
}
export function telemetrySeriesConsistent(block,{positiveOnly=false}={}){
 if(!Object.hasOwn(block,'series'))return true;
 if(!Array.isArray(block.series))return false;
 return block.series.every(s=>clean(s)&&sampled(s)&&Array.isArray(s.data)&&s.data.every(b=>object(b)&&
  (!Object.hasOwn(b,'truncated')||b.truncated===false)&&Object.hasOwn(b,'sampleInterval')&&b.sampleInterval===1&&
  (!Object.hasOwn(b,'interval')||b.interval===1)&&
  (!Object.hasOwn(b,'count')||natural(b.count))&&
  (!Object.hasOwn(b,'aggregates')||object(b.aggregates)&&(!Object.hasOwn(b.aggregates,'_interval')||b.aggregates._interval===1)&&(!Object.hasOwn(b.aggregates,'_count')||natural(b.aggregates._count)))&&
  (!Object.hasOwn(b,'errors')||natural(b.errors)&&(!positiveOnly||b.errors===0))));
}
export function telemetryIngestionEnvelopeConsistent(envelope,{positiveOnly=false}={}){
 const r=envelope?.result,run=r?.run,block=r?.events;
 if(![envelope,r,run,block].every(v=>clean(v)&&sampled(v)&&optional(v,'result_info')&&optional(v,'statistics',v===r||v===run)))return false;
 for(const [v,documented] of [[envelope,false],[r,true],[run,true],[block,false]]){
  const s=v.statistics;
  if(s==null||!Object.hasOwn(s,'abr_level'))continue;
  if(s.abr_level!==1&&!(documented&&s.abr_level===null))return false;
 }
 return telemetrySeriesConsistent(block,{positiveOnly});
}
