// Fixed pilot review projection. Actual protected capture is the caller's
// responsibility; this plan never certifies headroom, owner review or effects.
import {parseUsageObservation} from '../../src/worker/usage.ts';
import {CAPACITY_POLICY, QUOTAS} from './contract.mjs';
import {validateRiskManagedCapacity} from './risk-managed-capacity.mjs';
import {gateError} from './private-files.mjs';
const check=(v,c='pilot_capacity_invalid')=>{if(!v)gateError(c);};
const nat=v=>Number.isSafeInteger(v)&&v>=0&&!Object.is(v,-0);
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const exact=(v,keys)=>object(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
// Conservative *estimates*, not Cloudflare meter readings or hard guarantees.
// Local 245 near-limit/100-tick measurement: 343,789 reads,7,909 writes,
// 737,280 peak local bytes. Include every local tick as one UTC day, more
// than 2x D1 margin, planned protected Fetch and control reads, and Queue
// retry margin. No new DB or seat planned; positive 1 reserves margin only.
export const PILOT_FORECAST=Object.freeze({
 account_requests:6000,account_queue_operations:7350,account_d1_rows_read:1000000,
 account_d1_rows_written:25000,account_log_bytes:50000000,account_d1_bytes:16*1024**2,
 account_d1_databases:1,account_access_seats:1,application_queue_operations:7350,
 application_d1_rows_read:1000000,application_d1_rows_written:25000,database_bytes:16*1024**2,
});
const metricKeys=Object.freeze({account_requests:'accountDynamicRequests',account_queue_operations:'accountQueueOperations',
 account_d1_rows_read:'accountD1RowsRead',account_d1_rows_written:'accountD1RowsWritten',account_log_bytes:'accountLogBytes',
 account_d1_bytes:'accountDatabaseBytes',application_queue_operations:'queueOperations',application_d1_rows_read:'d1RowsRead',
 application_d1_rows_written:'d1RowsWritten',database_bytes:'databaseBytes'});
const scale=t=>{check(nat(t)&&t>0&&Number.isSafeInteger(t*1000));return t*1000;};
export function projectPilotDatabaseCount(envelope,stage,peer,observedAt){
 const r=envelope?.result,i=envelope?.result_info;
 // Same one complete fixed D1 inventory, never infer a database count from
 // partial daily insights or Access users. No name or ID in the result.
 const clean=v=>object(v)&&(!Object.hasOwn(v,'truncated')||v.truncated===false)&&
  (!Object.hasOwn(v,'error')||v.error===null)&&(!Object.hasOwn(v,'success')||v.success===true)&&
  ['errors','messages'].every(k=>!Object.hasOwn(v,k)||Array.isArray(v[k])&&v[k].length===0);
 if(!(clean(envelope)&&clean(i)&&envelope.success===true&&Array.isArray(r)&&r.length<=50&&
  i.page===1&&i.count===r.length&&i.total_count===r.length&&i.total_pages===1&&
  (!Object.hasOwn(i,'per_page')||i.per_page===50)&&r.every(x=>clean(x)&&typeof x.uuid==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(x.uuid)&&typeof x.name==='string'&&x.name.length>0&&x.name.length<=128)&&
  new Set(r.map(x=>x.uuid)).size===r.length&&new Set(r.map(x=>x.name)).size===r.length))return null;
 check(stage.id!==peer.id&&stage.name!==peer.name&&[stage,peer].every(m=>r.some(x=>x.uuid===m.id&&x.name===m.name)),'pilot_capacity_inventory_target');
 return { used:r.length, observedAt:scale(observedAt) };
}
export function buildPilotCapacityReview({observation,databaseCount=null,now}){
 check(nat(now)&&now>0);
 const o=parseUsageObservation(observation,Math.floor(now/1000));
 check(o.environment==='staging'&&o.workerName==='tallyman-staging');
 const capturedAt=scale(o.capturedAt);
 const quotas=Object.entries(QUOTAS).map(([id,q])=>{
  const common={id,scope:q.scope,plannedAdditional:PILOT_FORECAST[id]};
  const unknown=(source,reason)=>({...common,source,quality:'unknown',coverage:'unknown',reason,observedAt:null,windowStart:null,windowEnd:null,used:null});
  if(id==='account_access_seats')return unknown('unavailable','not_collected');
  if(id==='account_d1_databases'){
   if(databaseCount===null)return unknown('native_d1_inventory','incomplete');
   if(exact(databaseCount,['unknown'])&&['permission_denied','unavailable'].includes(databaseCount.unknown))
    return unknown('native_d1_inventory',databaseCount.unknown);
   check(exact(databaseCount,['used','observedAt'])&&nat(databaseCount.used)&&nat(databaseCount.observedAt));
   return {...common,source:'native_d1_inventory',quality:'measured',coverage:'complete',reason:null,
    observedAt:databaseCount.observedAt,windowStart:databaseCount.observedAt,windowEnd:databaseCount.observedAt,used:databaseCount.used};
  }
  const metric=o.metrics[metricKeys[id]];
  check(metric!==undefined);
  const source=metric.source==='cloudflare_d1_database_inventory'?'native_d1_inventory':metric.source;
  if(metric.quality==='unknown')return unknown(source,metric.reason);
  // Preserve even stale known applicable UTC-day pressure. Never zero-fill.
  const time=scale(metric.observedAt),start=scale(metric.windowStart),end=scale(metric.windowEnd);
  if(!q.daily)check(start===end,'pilot_capacity_inventory_window');
  // Storage collector observes completion after the snapshot; use the real
  // snapshot clock for the point, not a fictitious later inventory time.
  return {...common,source,quality:metric.quality,coverage:metric.coverage,reason:null,
   observedAt:q.daily?time:end,windowStart:start,windowEnd:end,used:metric.value};
 });
 const review={schemaVersion:2,environment:'staging',capacityPolicy:CAPACITY_POLICY,capturedAt,quotas};
 try {const {counts}=validateRiskManagedCapacity(review,{now,jobs:245});return {review,counts,disposition:'pending_independent_review'};}
 catch(error){if(error?.code==='risk_managed_capacity_known_pressure')return {review,counts:null,disposition:'known_pressure'};throw error;}
}
export function pilotLedgerDisposition(ledger,planClock,now){
 const keys=['development_cap','development_reserved','monthly_cap','monthly_reserved','paid_attempts_today'];
 check(exact(ledger,keys)&&keys.filter(k=>k!=='monthly_cap').every(k=>nat(ledger[k]))&&
  (ledger.monthly_cap===null||nat(ledger.monthly_cap))&&ledger.development_cap<=1000000&&
  (ledger.monthly_cap===null||ledger.monthly_cap<=5000000)&&exact(planClock,['observedAt','day','plannedAt','month'])&&
  [planClock.observedAt,planClock.day,planClock.plannedAt,now].every(nat)&&now>=planClock.observedAt&&
  now-planClock.observedAt<=3600&&planClock.day===Math.floor(now/86400)*86400&&
  planClock.plannedAt%900===0&&planClock.plannedAt>=planClock.observedAt&&/^\d{4}-\d{2}$/.test(planClock.month));
 const parts=Object.fromEntries(new Intl.DateTimeFormat('en-NZ',{timeZone:'Pacific/Auckland',year:'numeric',month:'2-digit'})
  .formatToParts(new Date(planClock.plannedAt*1000)).map(p=>[p.type,p.value]));
 check(planClock.month===parts.year+'-'+parts.month);
 const reasons=[];
 // Whole 395-job proposal must remain affordable; no new budget is granted.
 if(ledger.development_reserved+987500>ledger.development_cap)reasons.push('development_budget');
 if(ledger.monthly_cap===null&&ledger.monthly_reserved!==0||ledger.monthly_reserved+612500>(ledger.monthly_cap??5000000))reasons.push('monthly_budget');
 if(ledger.paid_attempts_today!==0)reasons.push('daily_intents');
 // 245 jobs need ten actual quarter-hour dispatch ticks. Reserve 3 hours
 // before UTC midnight, without claiming tomorrow's capacity.
 if(planClock.plannedAt<now||planClock.plannedAt+10800>=planClock.day+86400)reasons.push('utc_window');
 return reasons;
}
