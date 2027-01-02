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
export function projectPilotDatabaseInventory(envelope,stage,peer,observedAt){
 const r=envelope?.result,i=envelope?.result_info;
 // One actual native page, strict on recognized contradictions. Coherent
 // partial rows are a lower bound, never a complete account inventory.
 const clean=v=>object(v)&&(!Object.hasOwn(v,'truncated')||v.truncated===false)&&
  (!Object.hasOwn(v,'error')||v.error===null)&&(!Object.hasOwn(v,'success')||v.success===true)&&
  ['errors','messages'].every(k=>!Object.hasOwn(v,k)||Array.isArray(v[k])&&v[k].length===0);
 if(!(clean(envelope)&&clean(i)&&envelope.success===true&&Array.isArray(r)&&r.length<=50&&
  i.page===1&&i.count===r.length&&nat(i.total_count)&&i.total_count>=r.length&&nat(i.total_pages)&&i.total_pages>=1&&
  i.total_pages===Math.max(1,Math.ceil(i.total_count/50))&&r.length===Math.min(50,i.total_count)&&
  (!Object.hasOwn(i,'per_page')||i.per_page===50)&&r.every(x=>clean(x)&&typeof x.uuid==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(x.uuid)&&typeof x.name==='string'&&x.name.length>0&&x.name.length<=128)&&
  new Set(r.map(x=>x.uuid)).size===r.length&&new Set(r.map(x=>x.name)).size===r.length))return {unknown:'incomplete'};
 const complete=i.total_pages===1&&i.total_count===r.length;
 check(stage.id!==peer.id&&stage.name!==peer.name,'pilot_capacity_inventory_target');
 for(const m of [stage,peer]){
  const matches=r.filter(x=>x.uuid===m.id||x.name===m.name);
  check(matches.length<=1&&matches.every(x=>x.uuid===m.id&&x.name===m.name)&&(!complete||matches.length===1),'pilot_capacity_inventory_target');
 }
 const sizes=r.filter(x=>nat(x.file_size)).map(x=>x.file_size);
 const total=sizes.length?sizes.reduce((a,b)=>a+b,0):null;
 check(total===null||nat(total),'pilot_capacity_inventory_size');
 const owned=r.find(x=>x.uuid===stage.id);
 return {observedAt:scale(observedAt),count:{lowerBound:r.length,complete},
  accountBytes:{lowerBound:total,complete:complete&&sizes.length===r.length},
  databaseBytes:nat(owned?.file_size)?owned.file_size:null};
}
export function buildPilotCapacityReview({observation,databaseInventory={unknown:'not_collected'},now}){
 check(nat(now)&&now>0);
 const o=parseUsageObservation(observation,Math.floor(now/1000));
 check(o.environment==='staging'&&o.workerName==='tallyman-staging');
 const capturedAt=scale(o.capturedAt),inventoryUnknown=exact(databaseInventory,['unknown']);
 const inventoryReason=inventoryUnknown?databaseInventory.unknown:'incomplete';
 let partialPressure=false;
 if(inventoryUnknown)check(['not_collected','permission_denied','unavailable','incomplete'].includes(inventoryReason));
 else{
   const d=databaseInventory;
   check(exact(d,['observedAt','count','accountBytes','databaseBytes'])&&nat(d.observedAt)&&d.observedAt>0&&d.observedAt<=capturedAt&&
    exact(d.count,['lowerBound','complete'])&&nat(d.count.lowerBound)&&d.count.lowerBound<=50&&typeof d.count.complete==='boolean'&&(!d.count.complete||d.count.lowerBound>=2)&&
    exact(d.accountBytes,['lowerBound','complete'])&&(d.accountBytes.lowerBound===null||nat(d.accountBytes.lowerBound))&&
    typeof d.accountBytes.complete==='boolean'&&(!d.accountBytes.complete||d.count.complete&&d.accountBytes.lowerBound!==null)&&
    (d.databaseBytes===null||nat(d.databaseBytes)&&d.accountBytes.lowerBound!==null&&d.accountBytes.lowerBound>=d.databaseBytes),'pilot_capacity_inventory_invalid');
   partialPressure=d.count.lowerBound+PILOT_FORECAST.account_d1_databases>=QUOTAS.account_d1_databases.limit||
    d.accountBytes.lowerBound!==null&&d.accountBytes.lowerBound+PILOT_FORECAST.account_d1_bytes>=QUOTAS.account_d1_bytes.limit;
 }
 const quotas=Object.entries(QUOTAS).map(([id,q])=>{
  const common={id,scope:q.scope,plannedAdditional:PILOT_FORECAST[id]};
  const unknown=(source,reason)=>({...common,source,quality:'unknown',coverage:'unknown',reason,observedAt:null,windowStart:null,windowEnd:null,used:null});
  if(id==='account_access_seats')return unknown('unavailable','not_collected');
  if(id==='account_d1_databases'){
   if(inventoryUnknown||!databaseInventory.count.complete)return unknown('native_d1_inventory',inventoryReason);
   const {count,observedAt}=databaseInventory;
   return {...common,source:'native_d1_inventory',quality:'measured',coverage:'complete',reason:null,
    observedAt,windowStart:observedAt,windowEnd:observedAt,used:count.lowerBound};
  }
  const metric=o.metrics[metricKeys[id]];
  check(metric!==undefined);
  const source=metric.source==='cloudflare_d1_database_inventory'?'native_d1_inventory':metric.source;
  // All storage point roles use the same strict native page, never legacy
  // per-call storage claims with a contradictory response envelope.
  if(id==='database_bytes'||id==='account_d1_bytes'){
   const used=inventoryUnknown?null:id==='database_bytes'?databaseInventory.databaseBytes:
    databaseInventory.accountBytes.complete?databaseInventory.accountBytes.lowerBound:null;
   check(used===null?metric.quality==='unknown':metric.source==='cloudflare_d1_database_inventory'&&metric.quality==='measured'&&
    metric.coverage==='complete'&&metric.value===used&&scale(metric.windowStart)===databaseInventory.observedAt&&scale(metric.windowEnd)===databaseInventory.observedAt,
    'pilot_capacity_storage_mismatch');
   if(used===null)return unknown('native_d1_inventory',inventoryReason);
   const t=databaseInventory.observedAt;return {...common,source:'native_d1_inventory',quality:'measured',coverage:'complete',reason:null,
    observedAt:t,windowStart:t,windowEnd:t,used};
  }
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
 try {const {counts}=validateRiskManagedCapacity(review,{now,jobs:245});return {review,counts,disposition:partialPressure?'known_pressure':'pending_independent_review'};}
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
