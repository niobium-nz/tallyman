// Bounded D1 inspection only. Worker, Queue, credential and headroom checks belong to the caller.
import { isDeepStrictEqual as same } from 'node:util';
import approvedPilot from '../../docs/design/contracts/pilot.example.json' with { type: 'json' };
import { buildCalibrationPlan } from './plan.mjs';
import { CPU_RECORD_ID, parseCpuSignal, sameUsageTarget, USAGE_MAX_BYTES } from '../../src/worker/usage.ts';
import { gateError } from '../gates/private-files.mjs';

const check = (value, code = 'calibration_state_mismatch') => { if (!value) gateError(code); };
const integer = value => Number.isSafeInteger(value) && value >= 0;
const timestamp = value => integer(value) && value > 0 && value <= 253402300799;
const ordered = (values, key = 'id') => [...values].sort((a, b) => String(a[key]).localeCompare(String(b[key])));
const terminal = state => ['succeeded', 'failed', 'unknown', 'cancelled'].includes(state);
const fields = {
  businesses: ['id', 'name', 'enabled'], configs: ['id', 'business_id', 'revision', 'config_json', 'source_commit', 'created_at'],
  keywords: ['id', 'config_id', 'term', 'series_key'], points: ['config_id', 'point_index', 'row_index', 'column_index', 'latitude', 'longitude'],
  scans: ['id', 'business_id', 'config_id', 'schedule_slot', 'scheduled_at', 'budget_month', 'spend_phase', 'expected_jobs',
    'unit_reservation_microusd', 'reserved_microusd', 'state', 'created_at', 'deadline_at', 'finished_at'],
  jobs: ['id', 'scan_id', 'config_id', 'keyword_id', 'point_index', 'state', 'claim_token', 'lease_until', 'last_enqueued_at',
    'started_at', 'finished_at', 'paid_attempts', 'outcome', 'rank', 'observed_at', 'provider_task_id', 'provider_cost_microusd', 'error_code'],
  summaries: ['scan_id', 'keyword_id', 'expected_count', 'measured_count', 'rank_score_sum', 'top3_count', 'top10_count', 'finalized_at'],
  audit: ['id', 'event_type', 'subject_id', 'created_at', 'details_json'],
};
function rows(table, columns, where, order = 'id') {
  return `json((SELECT json_group_array(json_object(${columns.map(key => `'${key}',${key}`).join(',')}))
    FROM (SELECT ${columns.join(',')} FROM ${table}${where ? ` WHERE ${where}` : ''} ORDER BY ${order} LIMIT 1001)))`;
}
const input = key => `(SELECT ${key} FROM wanted)`;
function snapshotQuery(plan, source, now) {
  const scan = `scan_id=${input('scan_id')}`, config = `config_id=${input('config_id')}`;
  const queries = {
    source: rows('audit_events', fields.audit, `id=${input('source_id')}`),
    journals: rows('audit_events', fields.audit, `substr(id,1,length(${input('journal_id')}))=${input('journal_id')}
      OR subject_id=${input('approval_id')}`),
    businesses: rows('businesses', fields.businesses, `id=${input('business_id')}`),
    configs: rows('configs', fields.configs, `id=${input('config_id')}`),
    keywords: rows('keywords', fields.keywords, config), points: rows('grid_points', fields.points, config, 'point_index'),
    scans: rows('scans', fields.scans, `id=${input('scan_id')}`), jobs: rows('jobs', fields.jobs, scan),
    summaries: rows('scan_summaries', fields.summaries, scan, 'keyword_id'),
    cohortAudits: rows('audit_events', fields.audit, `subject_id=${input('scan_id')}
      OR subject_id IN(SELECT value FROM json_each(${input('job_ids')}))`),
    control: rows('operational_control', ['id', 'scans_paused', 'reason', 'updated_at']),
    recovery: rows('recovery_control', ['id', 'active', 'recovery_id', 'blocked_before', 'checkpoint_digest', 'updated_at']),
    phases: rows('spending_phases', ['id', 'cumulative_cap_microusd', 'enabled']),
    months: rows('monthly_budgets', ['month', 'cap_microusd', 'policy_revision'], null, 'month'),
    holds: rows('recovery_reservations', ['recovery_id', 'kind', 'group_key', 'amount_microusd', 'captured_at'], null, 'recovery_id,kind,group_key'),
    ledger: rows('scans', ['id', 'budget_month', 'spend_phase', 'reserved_microusd']),
    triggers: rows('sqlite_master', ['name', 'sql'], "type='trigger'", 'name'),
    cpuRaw: `(SELECT details_json FROM audit_events WHERE id=${input('cpu_id')})`,
    schedules: '(SELECT COUNT(*) FROM schedules)',
    otherEnabled: `(SELECT COUNT(*) FROM businesses WHERE enabled<>0 AND id<>${input('business_id')})`,
    otherJobs: `(SELECT COUNT(*) FROM jobs WHERE state IN('pending','claimed','request_started') AND scan_id<>${input('scan_id')})`,
    otherScans: `(SELECT COUNT(*) FROM scans WHERE state IN('planned','running') AND id<>${input('scan_id')})`,
    recoveredJobs: `(SELECT COUNT(*) FROM recovery_evidence WHERE job_id IN(SELECT value FROM json_each(${input('job_ids')})))`,
    unreviewedRecovery: "(SELECT COUNT(*) FROM recovery_evidence WHERE review_state='unreviewed')",
    recoveredSlots: `(SELECT COUNT(*) FROM recovery_slots WHERE business_id=${input('business_id')} AND schedule_slot=${input('slot')})`,
    paidToday: `(SELECT COUNT(*) FROM (SELECT id FROM jobs WHERE paid_attempts=1 AND started_at>=${input('day')} AND started_at<${input('day_end')}
      UNION SELECT job_id FROM recovery_evidence WHERE started_at>=${input('day')} AND started_at<${input('day_end')}))`,
  };
  const day = Math.floor(now / 86400) * 86400;
  return { sql: `WITH wanted AS(SELECT ? AS business_id,? AS config_id,? AS scan_id,? AS source_id,? AS journal_id,
    ? AS approval_id,? AS job_ids,? AS cpu_id,? AS slot,? AS day,? AS day_end)
    SELECT json_object(${Object.entries(queries).map(([key, query]) => `'${key}',${query}`).join(',')}) AS snapshot`,
  params: [plan.businessId, plan.configId, plan.scanId, source.id, plan.approvalJournalId, plan.approvalId,
    JSON.stringify(plan.jobIds), CPU_RECORD_ID, plan.expected.scheduleSlot, day, day + 86400] };
}

async function canonicalPlan(plan) {
  check(plan?.schemaVersion === 1 && plan.environment === 'production' && plan.configuration && plan.audit && plan.expected,
    'invalid_calibration_plan');
  const rebuilt = await buildCalibrationPlan({ approvalId: plan.approvalId,
    pilotConfig: { ...structuredClone(approvedPilot), limits: plan.configuration.config.limits },
    keyword: plan.audit.keyword, outerPointIndexes: plan.audit.pointIndexes.filter(index => index !== 24),
    sourceCommit: plan.audit.sourceCommit, artifactDigest: plan.audit.artifactDigest, bytesDigest: plan.audit.bytesDigest,
    gateEvidenceSha256: plan.audit.gateEvidenceSha256, now: plan.createdAt });
  const { statements: _statements, ...expected } = rebuilt, { statements: _provided, ...actual } = plan;
  check(same(actual, expected), 'invalid_calibration_plan');
  return rebuilt.configuration;
}
function validateSource(source, plan, now) {
  check(source && source.event_type === 'release_record' && source.subject_id === 'release' && timestamp(source.created_at) &&
    source.created_at <= now && typeof source.details_json === 'string' && Buffer.byteLength(source.details_json) <= 65536,
  'invalid_calibration_source');
  let record; try { record = JSON.parse(source.details_json); } catch { gateError('invalid_calibration_source'); }
  check(record?.schemaVersion === 1 && record.environment === 'production' && record.state === 'passed' && record.scansPaused === true &&
    record.commit === plan.audit.sourceCommit && record.artifactDigest === plan.audit.artifactDigest &&
    (!Object.hasOwn(record, 'bytesDigest') || record.bytesDigest === plan.audit.bytesDigest) &&
    /^[0-9]+$/.test(record.runId) && /^[0-9]+$/.test(record.runAttempt) &&
    source.id === `release-${record.runId}-${record.runAttempt}-production` &&
    typeof record.deployedVersion === 'string' && /^[A-Za-z0-9-]{8,128}$/.test(record.deployedVersion) &&
    !Object.hasOwn(record, 'restoration'), 'invalid_calibration_source');
}
function validateCpu(raw, state, now) {
  check(raw === null || (typeof raw === 'string' && Buffer.byteLength(raw) <= USAGE_MAX_BYTES), 'calibration_cpu_invalid');
  if (raw === null) return;
  let signal; try { signal = parseCpuSignal(JSON.parse(raw), now); } catch { gateError('calibration_cpu_invalid'); }
  check(sameUsageTarget(signal, { environment: 'production', databaseId: state.database.id,
    workerName: state.workerName, queueId: state.queue.id }) && signal.reviewedAt !== null, 'calibration_cpu_review_required');
}
function validateBudgets(snapshot, plan, empty) {
  const phases = new Map(snapshot.phases.map(row => [row.id, row])), months = new Map(snapshot.months.map(row => [row.month, row]));
  check(phases.size === 2 && phases.get('development')?.enabled === 1 && phases.get('production')?.enabled === 0 &&
    integer(phases.get('development')?.cumulative_cap_microusd) && phases.get('development').cumulative_cap_microusd <= 1000000,
  'calibration_phase_mismatch');
  check(snapshot.phases.every(row => row.cumulative_cap_microusd === null || integer(row.cumulative_cap_microusd)) &&
    snapshot.months.every(row => /^\d{4}-(0[1-9]|1[0-2])$/.test(row.month) && integer(row.cap_microusd) && row.cap_microusd <= 5000000),
  'calibration_budget_mismatch');
  const monthHeld = new Map(), phaseHeld = new Map();
  const add = (map, key, amount) => { check(integer(amount), 'calibration_budget_mismatch');
    const total = (map.get(key) ?? 0) + amount; check(integer(total), 'calibration_budget_mismatch'); map.set(key, total); };
  for (const row of snapshot.ledger) { add(monthHeld, row.budget_month, row.reserved_microusd); add(phaseHeld, row.spend_phase, row.reserved_microusd); }
  for (const row of snapshot.holds) { check(['month', 'phase'].includes(row.kind), 'calibration_budget_mismatch');
    add(row.kind === 'month' ? monthHeld : phaseHeld, row.group_key, row.amount_microusd); }
  for (const [month, amount] of monthHeld) check(months.has(month) && amount <= months.get(month).cap_microusd, 'calibration_budget_mismatch');
  for (const [phase, amount] of phaseHeld) check(phases.has(phase) &&
    (phases.get(phase).cumulative_cap_microusd === null || amount <= phases.get(phase).cumulative_cap_microusd), 'calibration_budget_mismatch');
  const month = plan.expected.budgetMonth, limits = plan.configuration.config.limits;
  const extra = empty ? 7500 : 0;
  check((monthHeld.get(month) ?? 0) + extra <= Math.min(months.get(month)?.cap_microusd ?? limits.monthlyBudgetMicrousd, limits.monthlyBudgetMicrousd) &&
    (phaseHeld.get('development') ?? 0) + extra <= Math.min(phases.get('development').cumulative_cap_microusd, limits.developmentPhaseBudgetMicrousd),
  'calibration_budget_capacity');
}
function validateJobs(snapshot, plan, now, phase) {
  check(snapshot.jobs.length === 3 && same(snapshot.jobs.map(row => row.id), [...plan.jobIds].sort()), 'calibration_job_identity');
  const keyword = plan.keywordIds[0], points = plan.configuration.points;
  for (const job of snapshot.jobs) {
    check(job.scan_id === plan.scanId && job.config_id === plan.configId && job.keyword_id === keyword &&
      points.some(point => point.pointIndex === job.point_index) && job.id === `${plan.scanId}:${keyword}:${job.point_index}` &&
      ['pending', 'claimed', 'request_started', 'succeeded', 'failed', 'unknown', 'cancelled'].includes(job.state) &&
      [0, 1].includes(job.paid_attempts), 'calibration_job_identity');
    for (const key of ['last_enqueued_at', 'started_at', 'finished_at', 'observed_at']) check(job[key] === null ||
      (timestamp(job[key]) && job[key] >= plan.expected.createdAt && job[key] <= now), 'calibration_job_time');
    check(job.claim_token === null || (typeof job.claim_token === 'string' && job.claim_token.length > 0 && job.claim_token.length <= 200), 'calibration_job_claim');
    check(job.lease_until === null || (timestamp(job.lease_until) && job.lease_until > plan.expected.createdAt), 'calibration_job_claim');
    if (job.paid_attempts === 0) check(['pending', 'claimed', 'failed', 'cancelled'].includes(job.state) && job.started_at === null &&
      job.provider_task_id === null && job.provider_cost_microusd === null && job.outcome === null && job.rank === null && job.observed_at === null,
    'calibration_paid_state');
    else check(['request_started', 'succeeded', 'failed', 'unknown'].includes(job.state) && timestamp(job.started_at) &&
      job.claim_token !== null && job.lease_until !== null && job.started_at < plan.expected.deadlineAt, 'calibration_paid_state');
    if (job.state === 'pending') check(job.claim_token === null && job.lease_until === null && job.finished_at === null && job.error_code === null, 'calibration_job_claim');
    if (job.state === 'claimed') check(job.claim_token !== null && job.lease_until !== null && job.finished_at === null && job.error_code === null, 'calibration_job_claim');
    if (job.state === 'request_started') check(job.finished_at === null, 'calibration_job_time');
    if (terminal(job.state)) check(timestamp(job.finished_at), 'calibration_job_time');
    if (job.state === 'succeeded') check(['ranked', 'not_found'].includes(job.outcome) &&
      (job.outcome === 'ranked' ? integer(job.rank) && job.rank >= 1 && job.rank <= 20 : job.rank === null) &&
      timestamp(job.observed_at) && typeof job.provider_task_id === 'string' && job.provider_task_id.length > 0 &&
      job.provider_task_id.length <= 200 && job.error_code === null, 'calibration_result_mismatch');
    else check(job.outcome === null && job.rank === null && job.observed_at === null, 'calibration_result_mismatch');
    check(job.provider_cost_microusd === null || integer(job.provider_cost_microusd), 'calibration_result_mismatch');
    if (phase === 'prepared') check(job.state === 'pending' && job.last_enqueued_at === null, 'calibration_prepared_touched');
  }
  if (phase === 'terminal') check(snapshot.jobs.every(job => terminal(job.state)), 'calibration_not_terminal');
}

/** One snapshot read. Apply guard in the same atomic batch as any subsequent lifecycle journal/write. */
export async function inspectCalibrationState(context, { phase, expectedCpu, expectedJournalRows } = {}) {
  check(['empty', 'prepared', 'active', 'terminal', 'stopped', 'owned'].includes(phase), 'invalid_calibration_phase');
  const { operator, state, plan, source } = context;
  const now = typeof context.now === 'function' ? context.now() : context.now;
  check(timestamp(now) && state?.environment === 'production' && state.workerName === 'tallyman-production' &&
    typeof state.database?.id === 'string' && typeof state.queue?.id === 'string', 'invalid_calibration_context');
  const canonical = await canonicalPlan(plan); validateSource(source, plan, now);
  check(plan.expected.createdAt <= now, 'calibration_future_plan');
  if (phase === 'empty' || phase === 'prepared') check(now < plan.expected.deadlineAt, 'calibration_deadline_passed');
  const query = snapshotQuery(plan, source, now), result = await operator.query(query.sql, query.params);
  check(Array.isArray(result) && result.length === 1 && typeof result[0].snapshot === 'string' &&
    Buffer.byteLength(result[0].snapshot) <= 512000, 'calibration_state_unavailable');
  const raw = result[0].snapshot;
  let snapshot; try { snapshot = JSON.parse(raw); } catch { gateError('calibration_state_unavailable'); }
  check(Object.values(snapshot).every(value => !Array.isArray(value) || value.length <= 1000), 'calibration_state_limit');
  check(same(snapshot.source, [source]), 'calibration_source_changed');
  if (expectedJournalRows !== undefined) check(same(snapshot.journals, ordered(expectedJournalRows)), 'calibration_journals_changed');
  const approval = { id: plan.approvalJournalId, event_type: 'calibration_approved', subject_id: plan.approvalId,
    created_at: plan.expected.createdAt, details_json: JSON.stringify(plan.audit) };
  const approvals = snapshot.journals.filter(row => row.id === approval.id || row.event_type === 'calibration_approved');
  check(same(approvals, phase === 'empty' ? [] : [approval]), 'calibration_approval_mismatch');
  for (const journal of [...snapshot.journals, ...snapshot.cohortAudits]) check(timestamp(journal.created_at) &&
    journal.created_at <= now && typeof journal.details_json === 'string' && Buffer.byteLength(journal.details_json) <= 65536,
  'calibration_journal_invalid');
  check(snapshot.control.length === 1 && snapshot.control[0].id === 1 && [0, 1].includes(snapshot.control[0].scans_paused) &&
    snapshot.recovery.length === 1 && snapshot.recovery[0].id === 1, 'calibration_controls_mismatch');
  if (phase !== 'owned') check(snapshot.recovery[0].active === 0 &&
    snapshot.recovery[0].blocked_before < plan.expected.scheduledAt, 'calibration_controls_mismatch');
  if (['empty', 'prepared', 'stopped'].includes(phase)) check(snapshot.control[0].scans_paused === 1, 'calibration_pause_required');
  for (const key of ['schedules', 'otherEnabled', 'otherJobs', 'otherScans']) check(snapshot[key] === 0, 'calibration_unrelated_work');
  if (phase !== 'owned') {
    for (const key of ['recoveredJobs', 'recoveredSlots', 'unreviewedRecovery']) check(snapshot[key] === 0, 'calibration_unrelated_work');
    check(integer(snapshot.paidToday) && snapshot.paidToday + (['empty', 'prepared'].includes(phase) ? 3 : 0) <= 245, 'calibration_daily_capacity');
  }
  const required = ['prevent_paid_replay', 'freeze_paid_started_at', 'recovery_paid_intent_guard', 'recovery_scan_guard',
    'freeze_scan_reservation', 'scan_no_delete', 'freeze_job_identity', 'freeze_scan_identity', 'job_initial_state',
    'config_no_update', 'keyword_no_update', 'point_no_update'];
  check(required.every(name => snapshot.triggers.some(row => row.name === name && typeof row.sql === 'string')), 'calibration_schema_mismatch');
  if (phase !== 'owned') validateCpu(snapshot.cpuRaw, state, now);
  if (expectedCpu !== undefined) check(snapshot.cpuRaw === expectedCpu, 'calibration_cpu_changed');
  if (phase !== 'owned') validateBudgets(snapshot, plan, phase === 'empty');
  if (phase === 'owned') check([0, 1].includes(snapshot.businesses[0]?.enabled), 'calibration_business_mismatch');
  const business = { id: plan.businessId, name: canonical.config.business.name,
    enabled: phase === 'owned' ? snapshot.businesses[0].enabled : ['active', 'terminal'].includes(phase) ? 1 : 0 };
  if (phase === 'empty') {
    check(snapshot.businesses.length === 0 || same(snapshot.businesses, [business]), 'calibration_business_mismatch');
    for (const key of ['configs', 'keywords', 'points', 'scans', 'jobs', 'summaries', 'cohortAudits']) check(snapshot[key].length === 0, 'calibration_already_prepared');
  } else {
    check(same(snapshot.businesses, [business]) && snapshot.configs.length === 1 && integer(snapshot.configs[0].revision) &&
      snapshot.configs[0].revision > 0, 'calibration_business_mismatch');
    check(same(snapshot.configs[0], { id: plan.configId, business_id: plan.businessId, revision: snapshot.configs[0].revision,
      config_json: JSON.stringify(canonical.config), source_commit: canonical.sourceCommit, created_at: canonical.createdAt }), 'calibration_config_mismatch');
    check(same(snapshot.keywords, canonical.keywords.map(row => ({ id: row.id, config_id: plan.configId, term: row.term, series_key: row.seriesKey }))) &&
      same(snapshot.points, canonical.points.map(row => ({ config_id: plan.configId, point_index: row.pointIndex, row_index: row.row,
        column_index: row.column, latitude: row.latitude, longitude: row.longitude }))), 'calibration_config_mismatch');
    validateJobs(snapshot, plan, now, phase);
    check(snapshot.scans.length === 1, 'calibration_scan_mismatch');
    const scan = snapshot.scans[0], allTerminal = snapshot.jobs.every(job => terminal(job.state));
    const finalized = ['complete', 'partial', 'cancelled'].includes(scan.state);
    if (phase === 'terminal') check(finalized, 'calibration_not_terminal');
    const finished = finalized ? scan.finished_at : null;
    const scanState = finalized ? snapshot.jobs.every(job => job.state === 'succeeded') ? 'complete'
      : snapshot.jobs.every(job => job.state === 'cancelled') ? 'cancelled' : 'partial' : scan.state;
    check(same(scan, { id: plan.scanId, business_id: plan.businessId, config_id: plan.configId, schedule_slot: plan.expected.scheduleSlot,
      scheduled_at: plan.expected.scheduledAt, budget_month: plan.expected.budgetMonth, spend_phase: 'development', expected_jobs: 3,
      unit_reservation_microusd: 2500, reserved_microusd: 7500, state: scanState, created_at: plan.expected.createdAt,
      deadline_at: plan.expected.deadlineAt, finished_at: finished }) &&
      (finalized ? allTerminal && timestamp(finished) && finished >= Math.max(...snapshot.jobs.map(job => job.finished_at)) && finished <= now
        : ['planned', 'running'].includes(scan.state)), 'calibration_scan_mismatch');
    if (phase === 'prepared') check(scan.state === 'planned' && snapshot.cohortAudits.length === 0, 'calibration_prepared_touched');
    if (finalized) {
      const measured = snapshot.jobs.filter(job => job.state === 'succeeded');
      check(same(snapshot.summaries, [{ scan_id: plan.scanId, keyword_id: plan.keywordIds[0], expected_count: 3,
        measured_count: measured.length, rank_score_sum: measured.reduce((sum, job) => sum + (job.outcome === 'ranked' ? job.rank : 21), 0),
        top3_count: measured.filter(job => job.rank !== null && job.rank <= 3).length,
        top10_count: measured.filter(job => job.rank !== null && job.rank <= 10).length, finalized_at: finished }]), 'calibration_summary_mismatch');
    } else check(snapshot.summaries.length === 0, 'calibration_summary_mismatch');
  }
  return { phase, snapshot, cpuSnapshot: snapshot.cpuRaw,
    guard: { sql: `SELECT CASE WHEN (${query.sql}) IS ? THEN 1 ELSE json_extract('calibration_state_changed','$') END AS guarded`,
      params: [...query.params, raw] } };
}
