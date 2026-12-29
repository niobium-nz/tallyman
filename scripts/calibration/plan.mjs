// Pure preparation. The caller verifies the deployed gate, provider settings and Worker hard stop.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import approvedPilot from '../../docs/design/contracts/pilot.example.json' with { type: 'json' };
import { prepareConfig, validateConfig, MAX_DAILY_PAID_ATTEMPTS } from '../../src/db/config.ts';

const DAY = 86400, RESERVATION = 7500;
const INPUT_KEYS = ['approvalId', 'pilotConfig', 'keyword', 'outerPointIndexes', 'sourceCommit', 'artifactDigest',
  'bytesDigest', 'gateEvidenceSha256', 'now'];
const REQUIRED_TRIGGERS = [
  'reserve_scan_budget', 'reserve_phase_budget', 'freeze_scan_reservation', 'scan_no_delete', 'freeze_scan_identity',
  'phase_no_delete', 'protect_development_ceiling', 'protect_monthly_ceiling_insert', 'protect_monthly_ceiling_update',
  'budget_no_delete', 'job_initial_state', 'prevent_paid_replay', 'freeze_job_identity', 'freeze_paid_started_at',
  'scan_daily_attempt_guard', 'protect_paid_evidence', 'config_no_update', 'config_no_delete', 'keyword_no_update',
  'keyword_no_delete', 'point_no_update', 'point_no_delete', 'summary_config_insert', 'summary_config_update',
  'recovery_scan_guard', 'recovery_paid_intent_guard', 'recovery_barrier_monotonic', 'recovery_control_no_delete',
  'recovery_reservation_no_update', 'recovery_reservation_no_delete', 'recovery_evidence_immutable',
  'recovery_evidence_no_delete', 'recovery_slot_no_delete', 'recovery_slot_no_update',
];
function check(value, code) {
  if (!value) { const error = new Error(code); error.code = code; throw error; }
}
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const perimeter = value => Number.isInteger(value) && value >= 0 && value < 49 &&
  (value < 7 || value >= 42 || value % 7 === 0 || value % 7 === 6);

/** Execute statements once as one atomic batch, never separately.
 * This constructs an approval, not proof of a deployed pass. No remote work occurs here.
 */
export async function buildCalibrationPlan(input) {
  check(input && typeof input === 'object' && !Array.isArray(input) &&
    same(Object.keys(input).sort(), [...INPUT_KEYS].sort()), 'invalid_calibration_input');
  const request = structuredClone(input);
  const { approvalId, keyword, sourceCommit, artifactDigest, bytesDigest, gateEvidenceSha256, now } = request;
  check(typeof approvalId === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(approvalId), 'invalid_calibration_approval');
  check(typeof sourceCommit === 'string' && /^[a-f0-9]{40}$/.test(sourceCommit), 'invalid_calibration_commit');
  check([artifactDigest, bytesDigest, gateEvidenceSha256].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)),
    'invalid_calibration_evidence_digest');
  const date = new Date(now * 1000);
  check(Number.isSafeInteger(now) && now > 0 && Number.isFinite(date.valueOf()) &&
    date.getUTCFullYear() >= 1972 && date.getUTCFullYear() <= 9998, 'invalid_calibration_time');
  const pilot = validateConfig(request.pilotConfig), reference = validateConfig(approvedPilot);
  const { limits: _limits, ...definition } = pilot, { limits: _approvedLimits, ...approvedDefinition } = reference;
  check(same(definition, approvedDefinition) && pilot.grid.size === 7 && pilot.grid.excludedPointIndexes.length === 0 &&
    pilot.keywords.length === 5 && pilot.limits.maxJobsPerScan === 245, 'calibration_pilot_not_approved');
  check(typeof keyword === 'string' && pilot.keywords.includes(keyword), 'invalid_calibration_keyword');
  check(Array.isArray(request.outerPointIndexes) && request.outerPointIndexes.length === 2 &&
    request.outerPointIndexes.every(perimeter) && new Set(request.outerPointIndexes).size === 2, 'invalid_calibration_outer_points');
  const pointIndexes = [24, ...request.outerPointIndexes].sort((a, b) => a - b), businessId = pilot.business.id;
  const stem = `${businessId}-cal-${approvalId}`, configId = `${stem}-config`, scanId = `${stem}-scan`;
  const approvalJournalId = `${stem}-approval`, scheduleSlot = `manual:${approvalId}`;
  const local = Object.fromEntries(new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit' })
    .formatToParts(date).map(part => [part.type, part.value]));
  const budgetMonth = `${local.year}-${local.month}`, deadlineAt = now + DAY;
  const selected = structuredClone(pilot);
  selected.enabled = false; selected.keywords = [keyword];
  selected.grid.excludedPointIndexes = Array.from({ length: 49 }, (_value, index) => index).filter(index => !pointIndexes.includes(index));
  const prepared = await prepareConfig(selected, { id: configId, revision: 1, sourceCommit, createdAt: now });
  check(prepared.expectedJobs === 3 && same(prepared.points.map(point => point.pointIndex), pointIndexes), 'calibration_scope_mismatch');
  const { revision: _revision, ...configuration } = prepared;
  configuration.revisionPolicy = 'next_business_revision';
  const pilotConfigSha256 = hash(pilot), configSha256 = hash(prepared.config);
  const keywordIds = prepared.keywords.map(item => item.id), jobIds = prepared.points.map(point => `${scanId}:${keywordIds[0]}:${point.pointIndex}`);
  const expected = { purpose: 'calibration', environment: 'production', providerMode: 'live', phase: 'development',
    jobs: 3, points: 3, keywords: 1, reservedMicrousd: RESERVATION, budgetMonth,
    scheduledAt: now, createdAt: now, deadlineAt, scheduleSlot, scanState: 'planned', jobState: 'pending',
    paidAttempts: 0, businessEnabled: false, scansPaused: true, schedules: 0 };
  const audit = { schemaVersion: 1, operation: 'prepare_calibration', environment: 'production', purpose: 'calibration', approvalId,
    businessId, configId, scanId, sourceCommit, artifactDigest, bytesDigest, gateEvidenceSha256,
    pilotConfigSha256, configSha256, keyword, pointIndexes, createdAt: now, scheduledAt: now, deadlineAt, budgetMonth,
    phase: 'development', jobs: 3, reservedMicrousd: RESERVATION };
  const day = Math.floor(now / DAY) * DAY;
  const statements = preparationStatements({ approvalId, approvalJournalId, businessId, configId, scanId, scheduleSlot,
    now, day, budgetMonth, deadlineAt, pilot, prepared, keywordIds, jobIds, audit });
  return { schemaVersion: 1, environment: 'production', createdAt: now, approvalId, approvalJournalId, businessId, configId, scanId, keywordIds, jobIds,
    configuration, pilotConfigSha256, configSha256, expected, audit, statements };
}

function preparationStatements({ approvalId, approvalJournalId, businessId, configId, scanId, scheduleSlot,
  now, day, budgetMonth, deadlineAt, pilot, prepared, keywordIds, jobIds, audit }) {
  // Invalid JSON aborts the transaction on a failed guard, including missing controls.
  const statements = [{ sql: `INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
    VALUES(?,'calibration_approved',?,?,CASE WHEN
      EXISTS(SELECT 1 FROM operational_control WHERE id=1 AND scans_paused=1)
      AND EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0 AND blocked_before<?)
      AND EXISTS(SELECT 1 FROM spending_phases WHERE id='production' AND enabled=0)
      AND EXISTS(SELECT 1 FROM spending_phases WHERE id='development' AND enabled=1 AND cumulative_cap_microusd BETWEEN 0 AND 1000000)
      AND NOT EXISTS(SELECT 1 FROM schedules) AND NOT EXISTS(SELECT 1 FROM businesses WHERE enabled<>0)
      AND NOT EXISTS(SELECT 1 FROM jobs WHERE state IN ('pending','claimed','request_started'))
      AND NOT EXISTS(SELECT 1 FROM scans WHERE state IN ('planned','running'))
      AND NOT EXISTS(SELECT 1 FROM recovery_evidence WHERE review_state='unreviewed')
      AND NOT EXISTS(SELECT 1 FROM recovery_slots WHERE business_id=? AND schedule_slot=?)
      AND NOT EXISTS(SELECT 1 FROM audit_events WHERE event_type='calibration_approved' AND subject_id=?)
      AND NOT EXISTS(SELECT 1 FROM configs WHERE id=?) AND NOT EXISTS(SELECT 1 FROM scans WHERE id=? OR (business_id=? AND schedule_slot=?))
      AND NOT EXISTS(SELECT 1 FROM keywords WHERE id IN(SELECT value FROM json_each(?)))
      AND NOT EXISTS(SELECT 1 FROM jobs WHERE id IN(SELECT value FROM json_each(?)))
      AND NOT EXISTS(SELECT 1 FROM businesses WHERE id=? AND name<>?)
      AND NOT EXISTS(SELECT 1 FROM configs WHERE business_id=? AND json_extract(config_json,'$.business') IS NOT ?)
      AND (SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN(SELECT value FROM json_each(?)))=?
      AND (SELECT COUNT(*) FROM (
        SELECT id FROM jobs WHERE paid_attempts=1 AND started_at>=? AND started_at<?
        UNION SELECT job_id FROM recovery_evidence WHERE started_at>=? AND started_at<?)) + 3 <= ?
      AND NOT EXISTS(SELECT 1 FROM (
        SELECT budget_month AS month,reserved_microusd AS amount FROM scans
        UNION ALL SELECT group_key,amount_microusd FROM recovery_reservations WHERE kind='month'
      ) h LEFT JOIN monthly_budgets b ON b.month=h.month GROUP BY h.month
        HAVING MAX(b.cap_microusd) IS NULL OR MAX(b.cap_microusd)>5000000 OR SUM(h.amount)>MAX(b.cap_microusd))
      AND NOT EXISTS(SELECT 1 FROM (
        SELECT spend_phase AS phase,reserved_microusd AS amount FROM scans
        UNION ALL SELECT group_key,amount_microusd FROM recovery_reservations WHERE kind='phase'
      ) h LEFT JOIN spending_phases p ON p.id=h.phase GROUP BY h.phase
        HAVING MAX(p.id) IS NULL OR (MAX(p.cumulative_cap_microusd) IS NOT NULL AND SUM(h.amount)>MAX(p.cumulative_cap_microusd)))
      THEN ? ELSE 'calibration_preconditions_failed' END)`, params: [approvalJournalId, approvalId, now, now,
      businessId, scheduleSlot, approvalId, configId, scanId, businessId, scheduleSlot, JSON.stringify(keywordIds), JSON.stringify(jobIds),
      businessId, pilot.business.name, businessId, JSON.stringify(pilot.business), JSON.stringify(REQUIRED_TRIGGERS), REQUIRED_TRIGGERS.length,
      day, day + DAY, day, day + DAY, MAX_DAILY_PAID_ATTEMPTS, JSON.stringify(audit)] }];
  statements.push(
    { sql: `INSERT INTO monthly_budgets(month,cap_microusd,policy_revision) VALUES(?,?,?)
      ON CONFLICT(month) DO UPDATE SET cap_microusd=MIN(monthly_budgets.cap_microusd,excluded.cap_microusd)`,
    params: [budgetMonth, pilot.limits.monthlyBudgetMicrousd, audit.sourceCommit] },
    { sql: "UPDATE spending_phases SET cumulative_cap_microusd=MIN(cumulative_cap_microusd,?) WHERE id='development'",
      params: [pilot.limits.developmentPhaseBudgetMicrousd] },
    { sql: 'INSERT INTO businesses(id,name,enabled) VALUES(?,?,0) ON CONFLICT(id) DO NOTHING', params: [businessId, pilot.business.name] },
    { sql: `INSERT INTO configs(id,business_id,revision,config_json,source_commit,created_at)
      SELECT ?,?,COALESCE(MAX(revision),0)+1,?,?,? FROM configs WHERE business_id=?`,
    params: [configId, businessId, JSON.stringify(prepared.config), audit.sourceCommit, now, businessId] },
    { sql: `INSERT INTO keywords(id,config_id,term,series_key)
      SELECT json_extract(value,'$.id'),?,json_extract(value,'$.term'),json_extract(value,'$.seriesKey') FROM json_each(?)`,
    params: [configId, JSON.stringify(prepared.keywords)] },
    { sql: `INSERT INTO grid_points(config_id,point_index,row_index,column_index,latitude,longitude)
      SELECT ?,json_extract(value,'$.pointIndex'),json_extract(value,'$.row'),json_extract(value,'$.column'),
        json_extract(value,'$.latitude'),json_extract(value,'$.longitude') FROM json_each(?)`, params: [configId, JSON.stringify(prepared.points)] },
    { sql: `INSERT INTO scans(id,business_id,config_id,schedule_slot,scheduled_at,budget_month,spend_phase,
        expected_jobs,unit_reservation_microusd,reserved_microusd,state,created_at,deadline_at)
      VALUES(?,?,?,?,?,?,'development',3,2500,7500,'planned',?,?)`,
    params: [scanId, businessId, configId, scheduleSlot, now, budgetMonth, now, deadlineAt] },
    { sql: `INSERT INTO jobs(id,scan_id,config_id,keyword_id,point_index)
      SELECT s.id||':'||k.id||':'||p.point_index,s.id,s.config_id,k.id,p.point_index FROM scans s
      JOIN keywords k ON k.config_id=s.config_id JOIN grid_points p ON p.config_id=s.config_id WHERE s.id=?`, params: [scanId] },
    { sql: `SELECT CASE WHEN (SELECT COUNT(*) FROM jobs WHERE scan_id=? AND state='pending' AND paid_attempts=0
        AND claim_token IS NULL AND lease_until IS NULL AND last_enqueued_at IS NULL AND started_at IS NULL AND finished_at IS NULL
        AND outcome IS NULL AND rank IS NULL AND observed_at IS NULL AND provider_task_id IS NULL AND provider_cost_microusd IS NULL
        AND error_code IS NULL)=3
      AND EXISTS(SELECT 1 FROM operational_control WHERE id=1 AND scans_paused=1)
      AND EXISTS(SELECT 1 FROM businesses WHERE id=? AND enabled=0)
      AND NOT EXISTS(SELECT 1 FROM schedules)
      THEN 1 ELSE json_extract('calibration_preparation_incomplete','$') END AS prepared`, params: [scanId, businessId] },
  );
  return statements;
}
