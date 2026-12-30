// Ordinary staging infrastructure admission only. No epoch claim, closure,
// recovery, fixture effect or environment-setting mutation is implemented here.
import { fail } from './cloudflare.mjs';
import { requireOrdinaryEpochHold, verifyOrdinaryEpochGuard } from '../gates/epoch-guard.mjs';

const HOLD_MESSAGE = 'The staging gate epoch state does not permit ordinary infrastructure apply.';
const check = (condition, code = 'epoch_infrastructure_unverified') => { if (!condition) fail(code, HOLD_MESSAGE); };
const account = /^[a-f0-9]{32}$(?![\s\S])/;
const database = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$(?![\s\S])/;
const tag = /^[A-Za-z0-9_-]{8,128}$(?![\s\S])/;
const versionId = /^[A-Za-z0-9-]{8,128}$(?![\s\S])/;
const tables = ['operational_control', 'audit_events', 'jobs', 'recovery_control'];
const tableSQL = "SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('operational_control','audit_events','jobs','recovery_control')";
// Literal reserved prefix (not SQL LIKE's '_' wildcard), and inspect all
// user schema object types. A view/index/trigger alone is not a clean bootstrap.
const userTableSQL = "SELECT name FROM sqlite_schema WHERE lower(substr(name,1,7))<>'sqlite_' AND name<>'_cf_KV' AND tbl_name<>'_cf_KV' LIMIT 1";

export function requireInfrastructureEpochHold(state, config, mode) {
  if (state.environment !== 'staging') return;
  if (mode !== 'apply') return;
  try { requireOrdinaryEpochHold(config.stagingGateHold); }
  catch (error) { fail(error.code ?? 'epoch_hold_unverified', HOLD_MESSAGE); }
}

function maintenanceBindings(settings, state) {
  const bindings = settings?.bindings;
  if (!Array.isArray(bindings) || bindings.length !== 5 || new Set(bindings.map(b => b.name)).size !== 5) return false;
  const expected = {
    DB: ['d1','id',state.database.id], JOBS:['queue','queue_name',state.queue.name],
    SCANS_ENABLED:['plain_text','text','false'], ENVIRONMENT:['plain_text','text','staging'],
    PROVIDER_MODE:['plain_text','text','fixture']
  };
  return Object.entries(expected).every(([name,[type,key,value]]) =>
    bindings.some(b => b.name===name && b.type===type && b[key]===value));
}

function exactTableRows(rows) {
  return Array.isArray(rows) && rows.every(r => r && Object.keys(r).length===1 && tables.includes(r.name)) &&
    new Set(rows.map(r=>r.name)).size===rows.length;
}

/**
 * Run only after the existing exact read-only infrastructure inspect, but
 * before any ownership checkpoint or mutation. The external hold is checked
 * before even that inspection by the calling apply entrypoint. A plan is
 * read-only and may explicitly report a hold.
 */
export async function verifyInfrastructureEpoch({ api, config, state, snapshot }) {
  if (state.environment !== 'staging') return;
  requireInfrastructureEpochHold(state, config, 'apply');
  const hold = config.stagingGateHold;
  check(account.test(config.accountId), 'epoch_target_invalid');
  // A genuinely not-yet-provisioned D1 cannot hold a journal. Existing
  // inspect already refused unrecorded resources; this is not adoption.
  if (!state.database.id) {
    check(hold === 'unclaimed-v1' && !snapshot.database && !state.ownership.workerCreated && !snapshot.worker,
      'epoch_infrastructure_unverified');
    return;
  }
  check(database.test(state.database.id) && snapshot.database?.uuid === state.database.id &&
    snapshot.database?.name === state.database.name, 'epoch_target_invalid');
  const base = '/accounts/'+config.accountId;
  const d1 = base+'/d1/database/'+state.database.id+'/query';
  const query = async (sql, params=[]) => {
    let r;
    try { r=await api.request('POST',d1,{sql,params}); }
    catch { fail('epoch_rows_unavailable', HOLD_MESSAGE); }
    check(r?.success===true && Array.isArray(r.result) && r.result.length===1 &&
      r.result[0].success===true && Array.isArray(r.result[0].results), 'epoch_rows_unavailable');
    return r.result[0].results;
  };
  const knownTables=await query(tableSQL);
  check(exactTableRows(knownTables),'epoch_schema_unverified');
  let script;
  if (state.ownership.workerCreated) {
    check(snapshot.worker?.id===state.workerName && account.test(state.queue.id) &&
      snapshot.queue?.queue_id===state.queue.id && snapshot.queue?.queue_name===state.queue.name,'epoch_target_invalid');
    const service = await api.get(base+'/workers/services/'+state.workerName);
    script=service?.default_environment?.script;
    check(service?.id===state.workerName && script?.id===state.workerName &&
      typeof script.tag==='string' && tag.test(script.tag) && Array.isArray(script.tags) &&
      script.tags.length===1 && script.tags[0]===state.ownership.marker,'epoch_worker_ownership_unverified');
  }
  if (!knownTables.some(row=>row.name==='audit_events')) {
    // Restrict a table-absence exception to exact initial bootstrap only.
    // A previously deployed Worker or any application schema object is ambiguous;
    // held/closed state never qualifies even after a Time Travel rewind.
    check(hold==='unclaimed-v1' && knownTables.length===0,'epoch_audit_table_unverified');
    const userTables=await query(userTableSQL);
    check(userTables.length===0,'epoch_audit_table_unverified');
    if (script) {
      const settings=await api.get(base+'/workers/scripts/'+state.workerName+'/settings');
      check(maintenanceBindings(settings,state),'epoch_audit_table_unverified');
      const workerPath=base+'/workers/scripts/'+state.workerName;
      const deployments=(await api.get(workerPath+'/deployments'))?.deployments;
      check(Array.isArray(deployments) && deployments.length>0 && deployments.every(item=>
        typeof item?.created_on==='string' && Number.isFinite(Date.parse(item.created_on))), 'epoch_audit_table_unverified');
      const sorted=[...deployments].sort((a,b)=>Date.parse(b.created_on)-Date.parse(a.created_on));
      const active=sorted[0];
      check((sorted.length===1||Date.parse(active.created_on)>Date.parse(sorted[1].created_on)) &&
        Array.isArray(active.versions) && active.versions.length===1 && active.versions[0]?.percentage===100 &&
        typeof active.versions[0].version_id==='string' && versionId.test(active.versions[0].version_id),
        'epoch_audit_table_unverified');
      const id=active.versions[0].version_id, detail=await api.get(workerPath+'/versions/'+id);
      check(detail?.id===id && maintenanceBindings({bindings:detail.resources?.bindings},state),
        'epoch_audit_table_unverified');
    } else {
      check(!snapshot.worker && !state.ownership.workerCreated,'epoch_audit_table_unverified');
    }
    return;
  }
  // A journal can only belong to the complete established owned target.
  // The epoch identity is the complete independently owned Worker/DB/Queue.
  // Access/domain repair still follows the existing inspect/reconcile rules;
  // it is not part of the gate key or a reason to skip the D1 check.
  check(script && knownTables.length===tables.length && state.queue.id && state.database.id,
    'epoch_schema_unverified');
  const target={environment:'staging',accountId:config.accountId,workerName:state.workerName,
    workerTag:script.tag,ownershipMarker:state.ownership.marker,databaseId:state.database.id,queueId:state.queue.id};
  try { await verifyOrdinaryEpochGuard({hold,target,query}); }
  catch(error){ fail(error.code??'epoch_rows_invalid',HOLD_MESSAGE); }
}
