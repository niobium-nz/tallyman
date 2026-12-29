// Database evidence never establishes the exact contents of an external Queue.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { buildFixtureActivation, prepareFixtureControl } from './activation.mjs';
import { validateClaimPreparation } from './claimed-profile.mjs';
import { resolveFixtureRelease } from './release-record.mjs';
import { CPU_RECORD_ID } from '../../src/worker/usage.ts';
import { parseLostHintArm, lostHintArmId, LOST_HINT_ARM_EVENT } from '../../src/db/lost-hint.ts';
import { gateError } from './private-files.mjs';
const check = (value, code = 'repair_state_mismatch') => { if (!value) gateError(code); };
const integer = value => Number.isSafeInteger(value) && value >= 0;
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const sorted = (rows, key = 'id') => [...rows].sort((a, b) => String(a[key]).localeCompare(String(b[key])));
const fields = {
  businesses: ['id', 'name', 'enabled'], configs: ['id', 'business_id', 'revision', 'config_json', 'source_commit', 'created_at'],
  keywords: ['id', 'config_id', 'term', 'series_key'], points: ['config_id', 'point_index', 'row_index', 'column_index', 'latitude', 'longitude'],
  scans: ['id', 'business_id', 'config_id', 'schedule_slot', 'scheduled_at', 'budget_month', 'spend_phase', 'expected_jobs',
    'unit_reservation_microusd', 'reserved_microusd', 'state', 'created_at', 'deadline_at', 'finished_at'],
  jobs: ['id', 'scan_id', 'config_id', 'keyword_id', 'point_index', 'state', 'claim_token', 'lease_until', 'last_enqueued_at',
    'started_at', 'finished_at', 'paid_attempts', 'outcome', 'rank', 'observed_at', 'provider_task_id', 'provider_cost_microusd', 'error_code'],
  audit: ['id', 'event_type', 'subject_id', 'created_at', 'details_json'],
};
function rows(table, columns, where, order = 'id') {
  return `json((SELECT json_group_array(json_object(${columns.map(key => `'${key}',${key}`).join(',')}))
    FROM (SELECT ${columns.join(',')} FROM ${table}${where ? ` WHERE ${where}` : ''} ORDER BY ${order} LIMIT 1001)))`;
}
function snapshotQuery(batch, prepared, claims, activation, source, now) {
  const scans = 'IN(SELECT value FROM wanted_scans)', configs = 'IN(SELECT value FROM wanted_configs)';
  const queries = {
    markers: rows('audit_events', fields.audit, 'id IN(SELECT value FROM json_each(?)) OR (subject_id=? AND event_type IN(\'staging_fixture_prepared\',\'staging_fixture_claims_prepared\',\'staging_fixture_profile\',\'staging_fixture_activated\'))'),
    lossArms: rows('audit_events', fields.audit, `id=? OR (event_type='${LOST_HINT_ARM_EVENT}' AND
      (subject_id=? OR json_extract(details_json,'$.jobId') IN(SELECT id FROM jobs WHERE scan_id ${scans})))`),
    releases: rows('audit_events', fields.audit, "event_type='release_record' AND subject_id='release' AND (id=? OR (json_extract(details_json,'$.deployedVersion')=? AND json_extract(details_json,'$.restoration.originalReleaseId')=?))"),
    businesses: rows('businesses', fields.businesses, 'id IN(SELECT value FROM wanted_businesses)'),
    configs: rows('configs', fields.configs, `id ${configs}`), keywords: rows('keywords', fields.keywords, `config_id ${configs}`),
    points: rows('grid_points', fields.points, `config_id ${configs}`, 'config_id,point_index'),
    scans: rows('scans', fields.scans, `id ${scans}`), jobs: rows('jobs', fields.jobs, `scan_id ${scans}`),
    cohortAudits: rows('audit_events', fields.audit, `subject_id ${scans} OR subject_id IN(SELECT id FROM jobs WHERE scan_id ${scans})`),
    control: rows('operational_control', ['id', 'scans_paused', 'reason', 'updated_at']),
    recovery: rows('recovery_control', ['id', 'active', 'recovery_id', 'blocked_before', 'checkpoint_digest', 'updated_at']),
    phases: rows('spending_phases', ['id', 'cumulative_cap_microusd', 'enabled']),
    months: rows('monthly_budgets', ['month', 'cap_microusd', 'policy_revision'], undefined, 'month'),
    holds: rows('recovery_reservations', ['recovery_id', 'kind', 'group_key', 'amount_microusd', 'captured_at'], undefined, 'recovery_id,kind,group_key'),
    ledger: rows('scans', ['id', 'budget_month', 'spend_phase', 'reserved_microusd']),
    triggers: rows('sqlite_master', ['name', 'sql'], "type='trigger' AND name IN(SELECT value FROM json_each(?))", 'name'),
    cpuRaw: '(SELECT details_json FROM audit_events WHERE id=?)', schedules: '(SELECT COUNT(*) FROM schedules)',
    enabledBusinesses: '(SELECT COUNT(*) FROM businesses WHERE enabled<>0)',
    summaries: `(SELECT COUNT(*) FROM scan_summaries WHERE scan_id ${scans})`,
    unrelatedJobs: `(SELECT COUNT(*) FROM jobs WHERE state IN('pending','claimed','request_started') AND scan_id NOT ${scans})`,
    unrelatedScans: `(SELECT COUNT(*) FROM scans WHERE state IN('planned','running') AND id NOT ${scans})`,
    recoveredJobs: `(SELECT COUNT(*) FROM recovery_evidence WHERE job_id IN(SELECT id FROM jobs WHERE scan_id ${scans}))`,
    recoveredSlots: `(SELECT COUNT(*) FROM recovery_slots r JOIN scans s ON s.business_id=r.business_id AND s.schedule_slot=r.schedule_slot WHERE s.id ${scans})`,
    paidToday: `(SELECT COUNT(*) FROM (SELECT id FROM jobs WHERE paid_attempts=1 AND started_at>=? AND started_at<?
      UNION SELECT job_id FROM recovery_evidence WHERE started_at>=? AND started_at<?))`,
  };
  const day = Math.floor(now / 86400) * 86400;
  return { sql: `WITH wanted_scans AS(SELECT value FROM json_each(?)),wanted_configs AS(SELECT value FROM json_each(?)),
    wanted_businesses AS(SELECT value FROM json_each(?)) SELECT json_object(${Object.entries(queries)
    .map(([key, query]) => `'${key}',${query}`).join(',')}) AS snapshot`, params: [JSON.stringify(batch.scanIds), JSON.stringify(batch.configIds),
    JSON.stringify(batch.businessIds), JSON.stringify([batch.approvalId, claims.claimReceipt.claimApprovalId, claims.profile.journalId, activation.approvalId]),
    batch.approvalId, lostHintArmId(prepared.approvalId), prepared.approvalId,
    source.originalId, prepared.request.release.versionId, source.originalId, batch.statements[0].params[3], CPU_RECORD_ID,
    day, day + 86400, day, day + 86400] };
}
export function validateRepairBudgets(snapshot) {
  const phases = new Map(snapshot.phases.map(row => [row.id, row])), months = new Map(snapshot.months.map(row => [row.month, row]));
  check(phases.size === 2 && phases.get('development')?.enabled === 1 && phases.get('production')?.enabled === 0 &&
    integer(phases.get('development')?.cumulative_cap_microusd) && phases.get('development').cumulative_cap_microusd <= 1000000,
  'repair_phase_mismatch');
  check(snapshot.phases.every(row => row.cumulative_cap_microusd === null || integer(row.cumulative_cap_microusd)) &&
    snapshot.months.every(row => /^\d{4}-(0[1-9]|1[0-2])$/.test(row.month) && integer(row.cap_microusd) && row.cap_microusd <= 5000000), 'repair_budget_mismatch');
  const monthHeld = new Map(), phaseHeld = new Map();
  const add = (map, key, amount) => {
    check(integer(amount), 'repair_budget_mismatch'); const total = (map.get(key) ?? 0) + amount;
    check(integer(total), 'repair_budget_mismatch'); map.set(key, total);
  };
  for (const row of snapshot.ledger) { add(monthHeld, row.budget_month, row.reserved_microusd); add(phaseHeld, row.spend_phase, row.reserved_microusd); }
  for (const row of snapshot.holds) {
    check(['month', 'phase'].includes(row.kind), 'repair_budget_mismatch');
    add(row.kind === 'month' ? monthHeld : phaseHeld, row.group_key, row.amount_microusd);
  }
  for (const [key, amount] of monthHeld) check(months.has(key) && amount <= months.get(key).cap_microusd, 'repair_budget_mismatch');
  for (const [key, amount] of phaseHeld) check(phases.has(key) && (phases.get(key).cumulative_cap_microusd === null ||
    amount <= phases.get(key).cumulative_cap_microusd), 'repair_budget_mismatch');
}
export function canonicalRepairRows(batch, prepared, publications) {
  const expected = { businesses: [], configs: [], keywords: [], points: [], scans: [], jobs: [] };
  for (const scan of batch.expected.scans) {
    const statement = prefix => batch.statements.find(item => item.sql.startsWith(prefix) && item.params[0] === scan.configId);
    const config = statement('INSERT INTO configs').params, configValue = JSON.parse(config[3]);
    expected.configs.push(Object.fromEntries(fields.configs.map((key, index) => [key, config[index]])));
    expected.businesses.push({ id: scan.businessId, name: configValue.business.name, enabled: 1 });
    const keywords = JSON.parse(statement('INSERT INTO keywords').params[1]), points = JSON.parse(statement('INSERT INTO grid_points').params[1]);
    for (const keyword of keywords) expected.keywords.push({ id: keyword.id, config_id: scan.configId, term: keyword.term, series_key: keyword.seriesKey });
    for (const point of points) expected.points.push({ config_id: scan.configId, point_index: point.pointIndex, row_index: point.row,
      column_index: point.column, latitude: point.latitude, longitude: point.longitude });
    const scanParams = batch.statements.find(item => item.sql.startsWith('INSERT INTO scans') && item.params[0] === scan.scanId).params;
    expected.scans.push({ id: scan.scanId, business_id: scan.businessId, config_id: scan.configId, schedule_slot: scanParams[3],
      scheduled_at: scan.scheduledAt, budget_month: batch.expected.budgetMonth, spend_phase: 'development', expected_jobs: scan.jobs,
      unit_reservation_microusd: 2500, reserved_microusd: scan.reservedMicrousd, state: 'planned', created_at: prepared.createdAt,
      deadline_at: scan.deadlineAt, finished_at: null });
    for (const keyword of keywords) for (const point of points) {
      const id = `${scan.scanId}:${keyword.id}:${point.pointIndex}`, published = publications.get(id) ?? [];
      expected.jobs.push({ id, scan_id: scan.scanId, config_id: scan.configId, keyword_id: keyword.id, point_index: point.pointIndex,
        state: 'pending', claim_token: null, lease_until: null, last_enqueued_at: published.length ? Math.max(...published.map(row => row.created_at)) : null,
        started_at: null, finished_at: null, paid_attempts: 0, outcome: null, rank: null, observed_at: null,
        provider_task_id: null, provider_cost_microusd: null, error_code: null });
    }
  }
  return expected;
}
/** One bounded D1 read. Prepend guard to the atomic insert-only Queue-resume journal batch. */
export async function inspectRepairReady({ operator, prepared, claims, activation, source, now } = {}) {
  check(activation?.schemaVersion === 1 && activation.operation === 'activate_staging_fixtures' && activation.state === 'activated' &&
    activation.stage === 'oversized' && activation.profileReused === true && activation.queueDeliveryPaused === true &&
    activation.scansPaused === false && activation.workerHardOff === false && same(activation.request, prepared?.request) &&
    same(activation.target, prepared.target) && same(activation.claimReceipt, claims?.claimReceipt) && same(activation.profile, claims.profile) &&
    activation.preparedApprovalId === prepared.approvalId && activation.artifactDigest === prepared.artifactDigest &&
    activation.bytesDigest === prepared.bytesDigest && integer(activation.expected?.activatedAt) &&
    integer(activation.completedAt) && activation.completedAt >= activation.expected.activatedAt && activation.completedAt <= now,
  'repair_activation_mismatch');
  check(exact(source, ['recordId', 'recordRaw', 'record', 'originalId', 'originalRaw', 'original']), 'repair_source_mismatch');
  validateClaimPreparation(claims, prepared, activation.until, now);
  const context = await prepareFixtureControl({ prepared, now, until: activation.until, cpuSnapshot: null }), batch = context.batch;
  const active = await buildFixtureActivation({ prepared, claimReceipt: claims.claimReceipt, now: activation.expected.activatedAt,
    until: activation.until, cpuSnapshot: null });
  check(active.approvalId === activation.approvalId && same(active.expected, activation.expected) && batch.expected.jobs === 100,
    'repair_activation_mismatch');
  const query = snapshotQuery(batch, prepared, claims, activation, source, now), result = await operator.query(query.sql, query.params);
  check(Array.isArray(result) && result.length === 1 && typeof result[0].snapshot === 'string' &&
    Buffer.byteLength(result[0].snapshot) <= 512000, 'repair_snapshot_unavailable');
  const raw = result[0].snapshot; let snapshot;
  try { snapshot = JSON.parse(raw); } catch { gateError('repair_snapshot_unavailable'); }
  check(Object.values(snapshot).every(value => !Array.isArray(value) || value.length <= 1000), 'repair_snapshot_limit');
  await prepareFixtureControl({ prepared, now, until: activation.until, cpuSnapshot: snapshot.cpuRaw });
  const resolved = await resolveFixtureRelease({ release: prepared.request.release, bytesDigest: prepared.bytesDigest,
    operator: { query: async (_sql, params) => snapshot.releases.filter(row => params.length === 1 ? row.id === params[0] :
      JSON.parse(row.details_json).deployedVersion === params[0] && JSON.parse(row.details_json).restoration?.originalReleaseId === params[1])
      .map(({ id, details_json }) => ({ id, details_json })) } });
  check(same(resolved, source), 'repair_source_mismatch');
  const { bindingsAfter: _bindings, ...profileRecord } = claims.profile;
  const marker = (id, event_type, created_at, details_json) => ({ id, event_type, subject_id: batch.approvalId, created_at, details_json });
  check(same(snapshot.markers, sorted([
    marker(batch.approvalId, 'staging_fixture_prepared', prepared.createdAt, batch.statements[0].params.at(-1)),
    marker(claims.profile.journalId, 'staging_fixture_profile', claims.profile.completedAt, JSON.stringify(profileRecord)),
    marker(claims.claimReceipt.claimApprovalId, 'staging_fixture_claims_prepared', claims.claimReceipt.claimedAt, JSON.stringify(claims.claimReceipt)),
    marker(active.approvalId, 'staging_fixture_activated', activation.expected.activatedAt, active.statements[0].params.at(-1)),
  ])), 'repair_marker_mismatch');
  check(snapshot.control.length === 1 && snapshot.control[0].id === 1 && snapshot.control[0].scans_paused === 0 &&
    snapshot.recovery.length === 1 && snapshot.recovery[0].id === 1 && snapshot.recovery[0].active === 0 &&
    snapshot.recovery[0].blocked_before < prepared.request.scheduledAt && snapshot.enabledBusinesses === 2, 'repair_controls_mismatch');
  for (const key of ['schedules', 'summaries', 'unrelatedJobs', 'unrelatedScans', 'recoveredJobs', 'recoveredSlots']) check(snapshot[key] === 0, 'repair_unrelated_work');
  check(same(snapshot.triggers.map(row => row.name), [...JSON.parse(batch.statements[0].params[3])].sort()), 'repair_schema_mismatch');
  check(integer(snapshot.paidToday) && snapshot.paidToday + 100 <= 245, 'repair_daily_cap'); validateRepairBudgets(snapshot);
  const recovered = new Map(), publications = new Map(), jobIds = new Set(snapshot.jobs.map(row => row.id));
  const originals = new Map(claims.claimReceipt.claims.map(claim => [claim.jobId, claim]));
  for (const row of snapshot.cohortAudits) {
    check(jobIds.has(row.subject_id) && integer(row.created_at) && row.created_at >= activation.expected.activatedAt && row.created_at <= now,
      'repair_audit_time_mismatch');
    let details; try { details = JSON.parse(row.details_json); } catch { gateError('repair_audit_invalid'); }
    if (row.event_type === 'claim_recovered') {
      const claim = originals.get(row.subject_id);
      check(claim && !recovered.has(row.subject_id) && row.id === `claim-recovered:${claim.jobId}:${claim.token}` &&
        exact(details, ['schemaVersion', 'claimToken', 'leaseUntil', 'recoveredAt']) && details.schemaVersion === 1 &&
        details.claimToken === claim.token && details.leaseUntil === claim.leaseUntil && details.recoveredAt === row.created_at &&
        row.created_at >= claim.leaseUntil && row.details_json === JSON.stringify(details), 'repair_recovery_evidence_mismatch');
      recovered.set(row.subject_id, row);
    } else {
      check(row.event_type === 'queue_publication' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(row.id) &&
        exact(details, ['estimatedOps', 'status']) && details.estimatedOps === 3 && details.status === 'published', 'repair_publication_unresolved');
      const values = publications.get(row.subject_id) ?? []; values.push(row); publications.set(row.subject_id, values);
      check(values.length <= 4, 'repair_publication_limit');
    }
  }
  check(recovered.size === 25, 'repair_recovery_evidence_missing');
  for (const claim of originals.values()) {
    const publication = publications.get(claim.jobId);
    check(publication?.length && publication.every(row => row.created_at >= recovered.get(claim.jobId).created_at), 'repair_publication_missing');
  }
  const expected = canonicalRepairRows(batch, prepared, publications);
  for (const [key, values] of Object.entries(expected)) {
    const sortKey = key === 'points' ? 'config_id' : 'id';
    check(same(sorted(snapshot[key], sortKey), sorted(values, sortKey)), 'repair_cohort_mismatch');
  }
  check(snapshot.lossArms.length <= 1, 'repair_loss_probe_mismatch');
  let lossProbe = null;
  if (snapshot.lossArms.length) {
    const row = snapshot.lossArms[0];
    let arm;
    try { arm = parseLostHintArm(JSON.parse(row.details_json)); } catch { gateError('repair_loss_probe_mismatch'); }
    const jobId = [...originals.keys()].sort()[0], job = snapshot.jobs.find(item => item.id === jobId);
    const published = publications.get(jobId), scan = snapshot.scans.find(item => item.id === job?.scan_id);
    check(row.id === lostHintArmId(prepared.approvalId) && row.event_type === LOST_HINT_ARM_EVENT &&
      row.subject_id === prepared.approvalId && row.created_at === arm.armedAt &&
      arm.runId === prepared.request.runId && arm.preparedApprovalId === prepared.approvalId &&
      arm.activationApprovalId === activation.approvalId && arm.profileJournalId === claims.profile.journalId &&
      arm.commit === prepared.request.release.commit && arm.artifactDigest === prepared.artifactDigest &&
      arm.bytesDigest === prepared.bytesDigest && arm.sourceVersion === prepared.request.release.versionId &&
      arm.activatedVersion === activation.activatedVersion && arm.jobId === jobId && arm.scanId === job?.scan_id &&
      published?.length === 1 && arm.publicationId === published[0].id && arm.publishedAt === published[0].created_at &&
      arm.armedAt >= activation.completedAt && arm.armedAt <= now && arm.until > now &&
      arm.until === Math.min(activation.until, scan.deadline_at) && arm.until - arm.armedAt > 7200,
    'repair_loss_probe_mismatch');
    lossProbe = { armId: row.id, arm };
  }
  const recoveryTimes = [...recovered.values()].map(row => row.created_at), publicationTimes = [...publications.values()].flat().map(row => row.created_at);
  const proof = { schemaVersion: 1, runId: prepared.request.runId, stage: 'oversized', preparedApprovalId: prepared.approvalId,
    claimApprovalId: claims.claimReceipt.claimApprovalId, activationApprovalId: active.approvalId,
    activatedAt: activation.expected.activatedAt, until: activation.until, jobs: 100, recoveredClaims: 25, publishedRecoveredClaims: 25,
    publishedJobs: publications.size, publicationCount: publicationTimes.length, firstRecoveredAt: Math.min(...recoveryTimes),
    lastRecoveredAt: Math.max(...recoveryTimes), firstPublishedAt: Math.min(...publicationTimes), lastPublishedAt: Math.max(...publicationTimes),
    queueContents: 'unknown', lossProbe, snapshotDigest: createHash('sha256').update(raw).digest('hex') };
  return { proof, cpuSnapshot: snapshot.cpuRaw,
    guard: { sql: `SELECT CASE WHEN (${query.sql}) IS ? THEN 1 ELSE json_extract('repair_state_changed','$') END AS repaired`,
      params: [...query.params, raw] } };
}
