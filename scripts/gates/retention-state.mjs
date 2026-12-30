// Closed retention lifecycle contracts and read-only D1 assertions. No activation or cleanup.
import { isDeepStrictEqual } from 'node:util';
import { buildRetentionFixture } from './retention-fixture.mjs';
import { gateError } from './private-files.mjs';
import { CPU_RECORD_ID, parseCpuSignal, sameUsageTarget, USAGE_MAX_BYTES } from '../../src/worker/usage.ts';

const check = (value, code) => { if (!value) gateError(code); };
const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const time = value => Number.isSafeInteger(value) && value > 0 && value <= 253402300799;
const integer = value => Number.isSafeInteger(value) && value >= 0;
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9-]{8,128}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const ordered = (rows, key) => [...rows].sort((a, b) => a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0);
const same = (actual, expected, code = 'retention_state_mismatch') => check(isDeepStrictEqual(actual, expected), code);

export function validateRetentionRequest(request) {
  check(exact(request, ['schemaVersion', 'environment', 'runId', 'release']) && request.schemaVersion === 1 &&
    request.environment === 'staging' && typeof request.runId === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(request.runId),
  'invalid_retention_request');
  const release = request.release;
  check(exact(release, ['commit', 'runId', 'runAttempt', 'artifactDigest', 'versionId']) &&
    typeof release.commit === 'string' && /^[a-f0-9]{40}$/.test(release.commit) &&
    typeof release.runId === 'string' && /^\d{1,30}$/.test(release.runId) &&
    typeof release.runAttempt === 'string' && /^\d{1,10}$/.test(release.runAttempt) &&
    digest(release.artifactDigest) && identifier(release.versionId), 'invalid_retention_release');
  return request;
}

export async function validateRetentionPrepared(prepared, { now } = {}) {
  check(exact(prepared, ['schemaVersion', 'operation', 'state', 'createdAt', 'completedAt', 'request', 'target',
    'artifactDigest', 'bytesDigest', 'expected', 'scanIds', 'configIds', 'businessIds', 'approvalId', 'scansPaused', 'workerHardOff']) &&
    prepared.schemaVersion === 1 && prepared.operation === 'prepare_staging_retention' && prepared.state === 'prepared' &&
    prepared.scansPaused === true && prepared.workerHardOff === true, 'invalid_retention_prepared');
  const request = validateRetentionRequest(prepared.request);
  check(time(now) && time(prepared.createdAt) && time(prepared.completedAt) &&
    prepared.createdAt <= prepared.completedAt && prepared.completedAt <= now, 'invalid_retention_prepared_time');
  check(exact(prepared.target, ['environment', 'workerName', 'databaseId', 'queueId']) &&
    prepared.target.environment === 'staging' && prepared.target.workerName === 'tallyman-staging' &&
    identifier(prepared.target.databaseId) && identifier(prepared.target.queueId) &&
    digest(prepared.artifactDigest) && prepared.artifactDigest === request.release.artifactDigest && digest(prepared.bytesDigest),
  'invalid_retention_prepared_target');
  const batch = await buildRetentionFixture({ runId: request.runId, sourceCommit: request.release.commit, now: prepared.createdAt });
  for (const key of ['expected', 'scanIds', 'configIds', 'businessIds', 'approvalId']) {
    same(prepared[key], batch[key], 'retention_prepared_identity_mismatch');
  }
  return batch;
}

function reviewedCpu(raw, target, now) {
  check(raw === null || (typeof raw === 'string' && Buffer.byteLength(raw) <= USAGE_MAX_BYTES), 'invalid_retention_cpu_snapshot');
  if (raw === null) return;
  let signal;
  try { signal = parseCpuSignal(JSON.parse(raw), now); } catch { gateError('invalid_retention_cpu_snapshot'); }
  check(sameUsageTarget(signal, target) && signal.reviewedAt !== null, 'retention_cpu_review_required');
}

/** Raw source snapshots come from resolveFixtureRelease, including one-hop restoration identity. */
export function retentionSourceCpuGuard({ source, cpuSnapshot, prepared, now } = {}) {
  const request = validateRetentionRequest(prepared?.request), release = request.release;
  check(time(now) && digest(prepared?.bytesDigest) && exact(prepared?.target, ['environment', 'workerName', 'databaseId', 'queueId']) &&
    prepared.target.environment === 'staging' && prepared.target.workerName === 'tallyman-staging' &&
    identifier(prepared.target.databaseId) && identifier(prepared.target.queueId), 'invalid_retention_source');
  reviewedCpu(cpuSnapshot, prepared.target, now);
  check(exact(source, ['recordId', 'recordRaw', 'record', 'originalId', 'originalRaw', 'original']), 'invalid_retention_source');
  for (const key of ['record', 'original']) {
    const raw = source[`${key}Raw`], value = source[key];
    check(typeof raw === 'string' && Buffer.byteLength(raw) <= 65536, 'invalid_retention_source');
    try { same(JSON.parse(raw), value, 'invalid_retention_source'); } catch { gateError('invalid_retention_source'); }
    check(value?.schemaVersion === 1 && value.environment === 'staging' && value.state === 'passed' && value.scansPaused === true &&
      value.commit === release.commit && value.runId === release.runId && value.runAttempt === release.runAttempt &&
      value.artifactDigest === release.artifactDigest && identifier(value.deployedVersion) &&
      (!Object.hasOwn(value, 'bytesDigest') || value.bytesDigest === prepared.bytesDigest), 'invalid_retention_source');
  }
  const originalId = `release-${release.runId}-${release.runAttempt}-staging`;
  check(source.originalId === originalId && !Object.hasOwn(source.original, 'restoration') &&
    source.record.deployedVersion === release.versionId, 'invalid_retention_source');
  if (source.recordId === originalId) {
    check(source.recordRaw === source.originalRaw, 'invalid_retention_source');
  } else {
    const restoration = source.record.restoration;
    check(exact(restoration, ['id', 'originalReleaseId', 'originalReleaseRecord']) &&
      typeof restoration.id === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(restoration.id) &&
      source.recordId === `${originalId}-restore-${restoration.id}` && restoration.originalReleaseId === originalId &&
      restoration.originalReleaseRecord === source.originalRaw && source.record.bytesDigest === prepared.bytesDigest &&
      source.original.deployedVersion !== release.versionId, 'invalid_retention_source');
  }
  return { sql: `SELECT CASE WHEN
    EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='release_record' AND subject_id='release' AND details_json=?)
    AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND event_type='release_record' AND subject_id='release' AND details_json=?)
    AND (?=1 OR (SELECT COUNT(*) FROM audit_events WHERE event_type='release_record' AND subject_id='release'
      AND json_extract(details_json,'$.deployedVersion')=? AND json_extract(details_json,'$.restoration.originalReleaseId')=?)=1)
    AND (SELECT details_json FROM audit_events WHERE id=?) IS ?
    THEN 1 ELSE json_extract('retention_source_changed','$') END AS guarded`,
  params: [source.recordId, source.recordRaw, originalId, source.originalRaw, source.recordId === originalId ? 1 : 0,
    release.versionId, originalId, CPU_RECORD_ID, cpuSnapshot] };
}

const columns = {
  businesses: ['id', 'name', 'enabled'], configs: ['id', 'business_id', 'revision', 'config_json', 'source_commit', 'created_at'],
  keywords: ['id', 'config_id', 'term', 'series_key'], points: ['config_id', 'point_index', 'row_index', 'column_index', 'latitude', 'longitude'],
  scans: ['id', 'business_id', 'config_id', 'schedule_slot', 'scheduled_at', 'budget_month', 'spend_phase', 'expected_jobs',
    'unit_reservation_microusd', 'reserved_microusd', 'state', 'created_at', 'deadline_at', 'finished_at'],
  jobs: ['id', 'scan_id', 'config_id', 'keyword_id', 'point_index', 'state', 'claim_token', 'lease_until', 'last_enqueued_at',
    'started_at', 'finished_at', 'paid_attempts', 'outcome', 'rank', 'observed_at', 'provider_task_id', 'provider_cost_microusd', 'error_code'],
  summaries: ['scan_id', 'keyword_id', 'expected_count', 'measured_count', 'rank_score_sum', 'top3_count', 'top10_count', 'finalized_at'],
  audit: ['id', 'event_type', 'subject_id', 'created_at', 'details_json'],
};
function rows(table, fields, where, order) {
  return `json((SELECT json_group_array(json_object(${fields.map(key => `'${key}',${key}`).join(',')}))
    FROM (SELECT ${fields.join(',')} FROM ${table}${where ? ` WHERE ${where}` : ''} ORDER BY ${order} LIMIT 1001)))`;
}
function snapshotQuery(batch) {
  const selected = table => `${table} IN(SELECT value FROM wanted_${table === 'scan_id' ? 'scans' : table === 'config_id' ? 'configs' : 'businesses'})`;
  const queries = {
    journal: rows('audit_events', columns.audit, 'id=?', 'id'),
    businesses: rows('businesses', columns.businesses, 'id IN(SELECT value FROM wanted_businesses)', 'id'),
    configs: rows('configs', columns.configs, 'id IN(SELECT value FROM wanted_configs)', 'id'),
    keywords: rows('keywords', columns.keywords, selected('config_id'), 'id'),
    points: rows('grid_points', columns.points, selected('config_id'), 'config_id,point_index'),
    scans: rows('scans', columns.scans, 'id IN(SELECT value FROM wanted_scans)', 'id'),
    jobs: rows('jobs', columns.jobs, selected('scan_id'), 'id'),
    summaries: rows('scan_summaries', columns.summaries, selected('scan_id'), 'scan_id,keyword_id'),
    cohortAudits: rows('audit_events', columns.audit,
      'subject_id IN(SELECT value FROM wanted_scans) OR subject_id IN(SELECT id FROM jobs WHERE scan_id IN(SELECT value FROM wanted_scans))', 'id'),
    control: rows('operational_control', ['id', 'scans_paused', 'reason', 'updated_at'], undefined, 'id'),
    recovery: rows('recovery_control', ['id', 'active', 'recovery_id', 'blocked_before', 'checkpoint_digest', 'updated_at'], undefined, 'id'),
    phases: rows('spending_phases', ['id', 'cumulative_cap_microusd', 'enabled'], undefined, 'id'),
    months: rows('monthly_budgets', ['month', 'cap_microusd', 'policy_revision'], undefined, 'month'),
    holds: rows('recovery_reservations', ['recovery_id', 'kind', 'group_key', 'amount_microusd', 'captured_at'], undefined, 'recovery_id,kind,group_key'),
    ledger: rows('scans', ['id', 'budget_month', 'spend_phase', 'reserved_microusd'], undefined, 'id'),
    triggers: rows('sqlite_master', ['name', 'sql'], 'type=\'trigger\' AND name IN(SELECT value FROM json_each(?))', 'name'),
    cpuRaw: '(SELECT details_json FROM audit_events WHERE id=?)',
    schedules: '(SELECT COUNT(*) FROM schedules)', enabledBusinesses: '(SELECT COUNT(*) FROM businesses WHERE enabled<>0)',
    unrelatedJobs: "(SELECT COUNT(*) FROM jobs WHERE state IN('pending','claimed','request_started') AND scan_id NOT IN(SELECT value FROM wanted_scans))",
    unrelatedScans: "(SELECT COUNT(*) FROM scans WHERE state IN('planned','running') AND id NOT IN(SELECT value FROM wanted_scans))",
    recoveredJobs: '(SELECT COUNT(*) FROM recovery_evidence WHERE job_id IN(SELECT id FROM jobs WHERE scan_id IN(SELECT value FROM wanted_scans)))',
    recoveredSlots: '(SELECT COUNT(*) FROM recovery_slots r JOIN scans s ON s.business_id=r.business_id AND s.schedule_slot=r.schedule_slot WHERE s.id IN(SELECT value FROM wanted_scans))',
  };
  return { sql: `WITH wanted_scans AS(SELECT value FROM json_each(?)), wanted_configs AS(SELECT value FROM json_each(?)),
    wanted_businesses AS(SELECT value FROM json_each(?)) SELECT json_object(${Object.entries(queries)
    .map(([key, query]) => `'${key}',${query}`).join(',')}) AS snapshot`,
  params: [JSON.stringify(batch.scanIds), JSON.stringify(batch.configIds), JSON.stringify(batch.businessIds), batch.approvalId,
    batch.statements[0].params[4], CPU_RECORD_ID] };
}

function validateBudgets(snapshot) {
  const phases = new Map(snapshot.phases.map(row => [row.id, row]));
  check(phases.size === 2 && phases.get('development')?.enabled === 1 && phases.get('production')?.enabled === 0 &&
    integer(phases.get('development')?.cumulative_cap_microusd) && phases.get('development').cumulative_cap_microusd <= 1000000,
  'retention_phase_mismatch');
  check(snapshot.phases.every(row => row.cumulative_cap_microusd === null || integer(row.cumulative_cap_microusd)), 'retention_budget_mismatch');
  const months = new Map(snapshot.months.map(row => [row.month, row]));
  check(snapshot.months.every(row => typeof row.month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(row.month) &&
    integer(row.cap_microusd) && row.cap_microusd <= 5000000), 'retention_budget_mismatch');
  const monthHeld = new Map(), phaseHeld = new Map();
  const add = (map, key, value) => {
    check(integer(value), 'retention_budget_mismatch');
    const total = (map.get(key) ?? 0) + value; check(integer(total), 'retention_budget_mismatch'); map.set(key, total);
  };
  for (const row of snapshot.ledger) { add(monthHeld, row.budget_month, row.reserved_microusd); add(phaseHeld, row.spend_phase, row.reserved_microusd); }
  for (const row of snapshot.holds) {
    check(row.kind === 'month' || row.kind === 'phase', 'retention_budget_mismatch');
    add(row.kind === 'month' ? monthHeld : phaseHeld, row.group_key, row.amount_microusd);
  }
  for (const [month, total] of monthHeld) check(months.has(month) && total <= months.get(month).cap_microusd, 'retention_budget_mismatch');
  for (const [phase, total] of phaseHeld) {
    const policy = phases.get(phase);
    check(policy && (policy.cumulative_cap_microusd === null ||
      (integer(policy.cumulative_cap_microusd) && total <= policy.cumulative_cap_microusd)), 'retention_budget_mismatch');
  }
}

/** One D1 read; callers must reapply guard inside the same atomic batch as their subsequent journal write. */
export async function inspectRetentionJobs({ operator, prepared, batch, phase, now } = {}) {
  check(phase === 'pending' || phase === 'terminal', 'invalid_retention_phase');
  const canonical = await validateRetentionPrepared(prepared, { now });
  same(batch, canonical, 'retention_batch_mismatch');
  const query = snapshotQuery(batch), result = await operator.query(query.sql, query.params);
  check(Array.isArray(result) && result.length === 1 && typeof result[0].snapshot === 'string' &&
    Buffer.byteLength(result[0].snapshot) <= 512000, 'retention_state_unavailable');
  const raw = result[0].snapshot;
  let snapshot; try { snapshot = JSON.parse(raw); } catch { gateError('retention_state_unavailable'); }
  check(Object.values(snapshot).every(value => !Array.isArray(value) || value.length <= 1000), 'retention_state_limit');
  const journal = { id: batch.approvalId, event_type: 'staging_retention_prepared', subject_id: batch.approvalId,
    created_at: prepared.createdAt, details_json: JSON.stringify(batch.audit) };
  same(snapshot.journal, [journal], 'retention_journal_mismatch');
  check(snapshot.control.length === 1 && snapshot.control[0].id === 1 && snapshot.control[0].scans_paused === 1 &&
    snapshot.recovery.length === 1 && snapshot.recovery[0].id === 1 && snapshot.recovery[0].active === 0 &&
    snapshot.recovery[0].blocked_before < batch.expected.syntheticScheduledAt, 'retention_controls_mismatch');
  for (const key of ['schedules', 'enabledBusinesses', 'unrelatedJobs', 'unrelatedScans', 'recoveredJobs', 'recoveredSlots']) {
    check(snapshot[key] === 0, 'retention_unrelated_work');
  }
  same(snapshot.triggers.map(row => row.name), [...JSON.parse(batch.statements[0].params[4])].sort(), 'retention_schema_mismatch');
  reviewedCpu(snapshot.cpuRaw, prepared.target, now);
  validateBudgets(snapshot);
  const expected = { businesses: [], configs: [], keywords: [], points: [], scans: [], jobs: [], summaries: [], cohortAudits: [] };
  for (const scan of batch.expected.scans) {
    const statement = prefix => batch.statements.find(value => value.sql.startsWith(prefix) && value.params[0] === scan.configId);
    const config = statement('INSERT INTO configs').params;
    expected.configs.push(Object.fromEntries(columns.configs.map((key, index) => [key, config[index]])));
    const business = JSON.parse(config[3]).business;
    expected.businesses.push({ id: scan.businessId, name: business.name, enabled: 0 });
    const keywords = JSON.parse(statement('INSERT INTO keywords').params[1]);
    for (const keyword of keywords) expected.keywords.push({ id: keyword.id, config_id: scan.configId, term: keyword.term, series_key: keyword.seriesKey });
    const points = JSON.parse(statement('INSERT INTO grid_points').params[1]);
    for (const point of points) expected.points.push({ config_id: scan.configId, point_index: point.pointIndex, row_index: point.row,
      column_index: point.column, latitude: point.latitude, longitude: point.longitude });
    const actualScan = snapshot.scans.find(row => row.id === scan.scanId);
    const actualDeadline = snapshot.cohortAudits.find(row => row.id === `deadline:${scan.scanId}`);
    const finishedAt = phase === 'pending' ? null : actualScan?.finished_at;
    if (phase === 'terminal') check(time(finishedAt) && finishedAt >= prepared.createdAt && finishedAt <= now &&
      time(actualDeadline?.created_at) && actualDeadline.created_at >= prepared.createdAt && actualDeadline.created_at <= finishedAt,
    'retention_terminal_time_mismatch');
    expected.scans.push({ id: scan.scanId, business_id: scan.businessId, config_id: scan.configId,
      schedule_slot: batch.statements.find(value => value.sql.startsWith('INSERT INTO scans') && value.params[0] === scan.scanId).params[3],
      scheduled_at: scan.scheduledAt, budget_month: batch.expected.budgetMonth, spend_phase: 'development', expected_jobs: 10,
      unit_reservation_microusd: 2500, reserved_microusd: 25000, state: phase === 'pending' ? 'planned' : 'cancelled',
      created_at: prepared.createdAt, deadline_at: scan.deadlineAt, finished_at: finishedAt });
    if (phase === 'terminal') expected.cohortAudits.push({ id: `deadline:${scan.scanId}`, event_type: 'scan_deadline',
      subject_id: scan.scanId, created_at: actualDeadline.created_at, details_json: '{}' });
    for (const keyword of keywords) {
      expected.jobs.push({ id: `${scan.scanId}:${keyword.id}:4`, scan_id: scan.scanId, config_id: scan.configId, keyword_id: keyword.id,
        point_index: 4, state: phase === 'pending' ? 'pending' : 'cancelled', claim_token: null, lease_until: null,
        last_enqueued_at: null, started_at: null, finished_at: phase === 'pending' ? null : actualDeadline.created_at, paid_attempts: 0,
        outcome: null, rank: null, observed_at: null, provider_task_id: null, provider_cost_microusd: null,
        error_code: phase === 'pending' ? null : 'scan_deadline' });
      if (phase === 'terminal') expected.summaries.push({ scan_id: scan.scanId, keyword_id: keyword.id, expected_count: 1,
        measured_count: 0, rank_score_sum: 0, top3_count: 0, top10_count: 0, finalized_at: finishedAt });
    }
  }
  for (const [key, values] of Object.entries(expected)) {
    const sortKey = key === 'points' ? 'config_id' : key === 'summaries' ? 'keyword_id' : 'id';
    same(ordered(snapshot[key], sortKey), ordered(values, sortKey));
  }
  return { phase, journalRaw: journal.details_json, snapshot,
    guard: { sql: `SELECT CASE WHEN (${query.sql}) IS ? THEN 1 ELSE json_extract('retention_state_changed','$') END AS guarded`,
      params: [...query.params, raw] } };
}

// Final post-operations retention state is deliberately not the terminal
// pre-operations state. No mutation, provenance brand or gate approval here.
const CLEAN_MAX_ROWS=1000, CLEAN_MAX_BYTES=1024*1024;
const cleanFields={
  priorJobs:{table:'jobs',where:'scan_id NOT IN(SELECT value FROM wanted_scans)',order:'id'},
  priorSummaries:{table:'scan_summaries',where:'scan_id NOT IN(SELECT value FROM wanted_scans)',order:'scan_id,keyword_id'},
  recoveryEvidence:{table:'recovery_evidence',order:'recovery_id,job_id'},
  recoverySlots:{table:'recovery_slots',order:'business_id,schedule_slot'},
  recoveryReservations:{table:'recovery_reservations',order:'recovery_id,kind,group_key'}
};
// Explicit full row column inventory from the committed migrations. No caller
// selects table names, SQL or columns. Count and limited array are one SELECT.
const cleanColumns={
  priorJobs:columns.jobs,priorSummaries:columns.summaries,
  recoveryEvidence:['recovery_id','job_id','scan_id','prior_state','started_at','provider_task_id','review_state'],
  recoverySlots:['business_id','schedule_slot','recovery_id'],
  recoveryReservations:['recovery_id','kind','group_key','amount_microusd','captured_at']
};
function cleanPreservationQuery(batch){
  const queries={};
  for(const [key,{table,where,order}] of Object.entries(cleanFields)){
    queries[key]=rows(table,cleanColumns[key],where,order);
    queries[key+'Count']=`(SELECT COUNT(*) FROM ${table}${where?' WHERE '+where:''})`;
  }
  return {sql:`WITH wanted_scans AS(SELECT value FROM json_each(?)) SELECT json_object(${Object.entries(queries).map(([key,query])=>`'${key}',${query}`).join(',')}) AS snapshot`,
    params:[JSON.stringify(batch.scanIds)]};
}
async function strictSelect(read,query){
  check(typeof read==='function','retention_cleaned_read_unavailable');
  let result;try{result=await read(query.sql,[...query.params]);}catch{gateError('retention_cleaned_read_unavailable');}
  check(result?.success===true&&result.truncated!==true&&result.result_info?.truncated!==true&&(!Object.hasOwn(result,'errors')||(Array.isArray(result.errors)&&result.errors.length===0))&&
    Array.isArray(result.result)&&result.result.length===1&&result.result[0]?.success===true&&result.result[0].truncated!==true&&result.result[0].meta?.truncated!==true&&Array.isArray(result.result[0].results)&&
    result.result[0].results.length===1,'retention_cleaned_read_unavailable');
  return result.result[0].results[0];
}
async function strictSnapshot(read,query){
  const result=await strictSelect(read,query);
  check(exact(result,['snapshot'])&&typeof result.snapshot==='string'&&Buffer.byteLength(result.snapshot)<=CLEAN_MAX_BYTES,'retention_cleaned_read_unavailable');
  let value;try{value=JSON.parse(result.snapshot);}catch{gateError('retention_cleaned_read_unavailable');}
  check(value&&typeof value==='object'&&!Array.isArray(value)&&Object.values(value).every(v=>!Array.isArray(v)||v.length<=CLEAN_MAX_ROWS),
    'retention_cleaned_snapshot_limit');
  return value;
}
function validatePreservation(value){
  const keys=Object.keys(cleanFields);
  check(exact(value,keys.flatMap(k=>[k,k+'Count'])),'retention_cleaned_preservation_invalid');
  for(const k of keys){
    check(Array.isArray(value[k])&&integer(value[k+'Count'])&&value[k+'Count']===value[k].length&&value[k].length<=CLEAN_MAX_ROWS&&
      value[k].every(row=>exact(row,cleanColumns[k])),'retention_cleaned_preservation_invalid');
  }
  return value;
}
export async function validateRetainedRetentionTerminalSnapshot(prepared,batch,terminalSnapshot,now){
  // Re-run the existing canonical terminal validator against the independently
  // retained exact snapshot only; this is pure data validation, not a live read
  // or evidence of provenance. No missing fields can be substituted.
  check(terminalSnapshot&&typeof terminalSnapshot==='object'&&Buffer.byteLength(JSON.stringify(terminalSnapshot))<=512000,
    'retention_cleaned_terminal_invalid');
  const terminal=await inspectRetentionJobs({operator:{query:async()=>[{snapshot:JSON.stringify(terminalSnapshot)}]},prepared,batch,phase:'terminal',now});
  check(terminal.snapshot.jobs.length===50&&terminal.snapshot.summaries.length===50&&
    terminal.snapshot.scans.length===5&&terminal.snapshot.scans.every(s=>s.reserved_microusd===25000)&&
    terminal.snapshot.jobs.every(j=>j.paid_attempts===0),'retention_cleaned_terminal_invalid');
  return terminal.snapshot;
}
async function sourceRead(read,source,snapshot,prepared,now){
  const guard=retentionSourceCpuGuard({source,cpuSnapshot:snapshot.cpuRaw,prepared,now});
  const result=await strictSelect(read,guard);
  check(exact(result,['guarded'])&&result.guarded===1,'retention_cleaned_source_changed');
}
/** Future retention operations-start must retain this bounded snapshot before
 * any operations effect, alongside the exact terminal state/private receipt.
 * The caller must independently verify provenance and native phase success. */
export async function captureRetentionPreservation({read,prepared,batch,terminalSnapshot,source,now}){
  const terminal=await validateRetainedRetentionTerminalSnapshot(prepared,batch,terminalSnapshot,now);
  const current=await strictSnapshot(read,snapshotQuery(batch));
  same(current,terminal,'retention_cleaned_terminal_changed');
  await sourceRead(read,source,current,prepared,now);
  const preservation=validatePreservation(await strictSnapshot(read,cleanPreservationQuery(batch)));
  same(await strictSnapshot(read,snapshotQuery(batch)),terminal,'retention_cleaned_terminal_changed');
  same(validatePreservation(await strictSnapshot(read,cleanPreservationQuery(batch))),preservation,'retention_cleaned_preservation_changed');
  await sourceRead(read,source,terminal,prepared,now);
  return {schemaVersion:1,preparedApprovalId:prepared.approvalId,source:{recordId:source.recordId,recordRaw:source.recordRaw,originalId:source.originalId,originalRaw:source.originalRaw},preservation};
}
/** Final read-only assertion. A successful result is only cleaned-state
 * evidence, not a proof of quiescence, telemetry counts, native provenance,
 * actual restore approval, or owner authorization. */
export async function verifyRetentionCleaned({read,prepared,batch,terminalSnapshot,preservationReceipt,source,now}){
  const terminal=await validateRetainedRetentionTerminalSnapshot(prepared,batch,terminalSnapshot,now);
  check(exact(preservationReceipt,['schemaVersion','preparedApprovalId','source','preservation'])&&preservationReceipt.schemaVersion===1&&
    preservationReceipt.preparedApprovalId===prepared.approvalId,'retention_cleaned_preservation_invalid');
  same(preservationReceipt.source,{recordId:source.recordId,recordRaw:source.recordRaw,originalId:source.originalId,originalRaw:source.originalRaw},'retention_cleaned_source_changed');
  const expectedPreservation=validatePreservation(preservationReceipt.preservation);
  async function observe(){
    const current=await strictSnapshot(read,snapshotQuery(batch));
    check(exact(current,Object.keys(terminal)),'retention_cleaned_snapshot_invalid');
    // The complete target arrays must be empty: not merely absence of a
    // sampled list of 50 known IDs. All non-cohort rows are checked separately.
    check(Array.isArray(current.jobs)&&current.jobs.length===0&&Array.isArray(current.summaries)&&current.summaries.length===0,'retention_cleaned_rows_remain');
    check(current.control.length===1&&current.control[0].id===1&&current.control[0].scans_paused===1&&
      integer(current.control[0].updated_at)&&current.control[0].updated_at>=terminal.control[0].updated_at,'retention_cleaned_controls_changed');
    for(const key of Object.keys(terminal)){
      // Stop may update pause reason/time, and operations may update reviewed
      // CPU observation. Other target/ledger/recovery/audit data is exact.
      if(!['jobs','summaries','control','cpuRaw'].includes(key))same(current[key],terminal[key],'retention_cleaned_preservation_changed');
    }
    validateBudgets(current);reviewedCpu(current.cpuRaw,prepared.target,now);
    await sourceRead(read,source,current,prepared,now);
    const preservation=validatePreservation(await strictSnapshot(read,cleanPreservationQuery(batch)));
    same(preservation,expectedPreservation,'retention_cleaned_preservation_changed');
    return {current,preservation};
  }
  const first=await observe(),second=await observe();
  same(second,first,'retention_cleaned_snapshot_changed');
  return Object.freeze({state:'cleaned_verified',deletedCohortJobs:50,deletedCohortSummaries:50,retainedCohortScans:5,
    retainedReservationMicrousd:125000,quiescence:'not_evaluated',measurementGate:'not_evaluated'});
}
