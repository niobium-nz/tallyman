// Closed native reported time projection. No current observation or admission.
import {gateError} from './private-files.mjs';
const check=v=>{if(!v)gateError('retained_native_timing_unverified');};
const object=v=>v&&typeof v==='object'&&!Array.isArray(v);
const positive=v=>Number.isSafeInteger(v)&&v>0;
export function nativeTimestamp(s){
 const m=typeof s==='string'&&/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$(?![\s\S])/.exec(s);
 check(m);
 const [year,month,day,hour,minute,second]=m.slice(1,7).map(Number),ms=Number((m[7]??'').padEnd(3,'0')),zone=m[8];
 check(year>=2000&&month>=1&&month<=12&&day>=1&&day<=31&&hour<=23&&minute<=59&&second<=59);
 const civil=new Date(Date.UTC(year,month-1,day,hour,minute,second,ms));
 check(civil.getUTCFullYear()===year&&civil.getUTCMonth()===month-1&&civil.getUTCDate()===day&&civil.getUTCHours()===hour&&civil.getUTCMinutes()===minute&&civil.getUTCSeconds()===second&&civil.getUTCMilliseconds()===ms);
 let offset=0;
 if(zone!=='Z'){
  const h=Number(zone.slice(1,3)),m=Number(zone.slice(4,6));
  check(h<=14&&m<=59&&(h<14||m===0)&&zone!=='-00:00');
  offset=(zone[0]==='-'?-1:1)*(h*60+m)*60000;
 }
 const value=civil.valueOf()-offset;check(positive(value));return value;
}
function selected(run,job,step){
 check(object(run)&&object(job)&&object(step));
}
function numbered(job,step){
 check(positive(step.number)&&Array.isArray(job.steps)&&job.steps.filter(s=>s?.number===step.number).length===1&&job.steps.some(s=>s===step));
}
export function projectNativeStepTiming({run,job,step,...extra}={}){
 check(Object.keys(extra).length===0);selected(run,job,step);
 const pairs=[[run,'created_at'],[run,'run_started_at'],[run,'updated_at'],[job,'started_at'],[job,'completed_at'],[step,'started_at'],[step,'completed_at']];
 if(pairs.every(([v,k])=>!Object.hasOwn(v,k)))return null;
 check(pairs.every(([v,k])=>Object.hasOwn(v,k)));numbered(job,step);
 const [runCreatedAtMs,runStartedAtMs,runUpdatedAtMs,jobStartedAtMs,jobCompletedAtMs,stepStartedAtMs,stepCompletedAtMs]=pairs.map(([v,k])=>nativeTimestamp(v[k]));
 check(runCreatedAtMs<=runStartedAtMs&&runStartedAtMs<=jobStartedAtMs&&jobStartedAtMs<=stepStartedAtMs&&stepStartedAtMs<=stepCompletedAtMs&&stepCompletedAtMs<=jobCompletedAtMs&&jobCompletedAtMs<=runUpdatedAtMs);
 return Object.freeze({schemaVersion:1,stepNumber:step.number,runCreatedAtMs,runStartedAtMs,runUpdatedAtMs,jobStartedAtMs,jobCompletedAtMs,stepStartedAtMs,stepCompletedAtMs});
}
export function projectNativeReportedStart({run,job,step,...extra}={}){
 check(Object.keys(extra).length===0);selected(run,job,step);
 check([run,job,step].every(v=>!Object.hasOwn(v,'completed_at')||v.completed_at===null));
 const pairs=[[run,'created_at'],[run,'run_started_at'],[job,'started_at'],[step,'started_at']];
 if(pairs.every(([v,k])=>!Object.hasOwn(v,k)))return null;
 check(pairs.every(([v,k])=>Object.hasOwn(v,k)));numbered(job,step);
 const [runCreatedAtMs,runStartedAtMs,jobStartedAtMs,stepStartedAtMs]=pairs.map(([v,k])=>nativeTimestamp(v[k]));
 check(runCreatedAtMs<=runStartedAtMs&&runStartedAtMs<=jobStartedAtMs&&jobStartedAtMs<=stepStartedAtMs);
 return Object.freeze({schemaVersion:1,stepNumber:step.number,runCreatedAtMs,runStartedAtMs,jobStartedAtMs,stepStartedAtMs,actualObservationOrigin:'not_evaluated',effectAuthority:false});
}
export function checkReportedStepInterval({timing,from,to,unit='milliseconds',...extra}={}){
 check(Object.keys(extra).length===0&&object(timing)&&positive(timing.stepStartedAtMs)&&positive(timing.stepCompletedAtMs)&&positive(from)&&positive(to)&&from<=to&&['milliseconds','seconds'].includes(unit));
 const lo=unit==='milliseconds'?timing.stepStartedAtMs:Math.floor(timing.stepStartedAtMs/1000),hi=unit==='milliseconds'?timing.stepCompletedAtMs:Math.floor(timing.stepCompletedAtMs/1000);
 check(from>=lo&&to<=hi);
 return Object.freeze({state:'reported_interval_matches_only',unit,from,to,actualObservationOrigin:'not_evaluated',effectAuthority:false});
}
