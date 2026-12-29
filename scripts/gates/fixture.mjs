// Builds a synthetic staging transaction only. The caller must verify the remote staging target.
import { prepareConfig, APPLICATION_MONTHLY_CAP_MICROUSD, DEVELOPMENT_CAP_MICROUSD, RESERVATION_PER_JOB_MICROUSD } from '../../src/db/config.ts';

const DAY = 86400;
const REQUIRED_TRIGGERS = [
  'reserve_scan_budget', 'reserve_phase_budget', 'freeze_scan_reservation', 'scan_no_delete', 'freeze_scan_identity',
  'protect_development_ceiling', 'protect_monthly_ceiling_insert', 'protect_monthly_ceiling_update',
  'job_initial_state', 'prevent_paid_replay', 'freeze_job_identity', 'freeze_paid_started_at',
  'config_no_update', 'config_no_delete', 'keyword_no_update', 'keyword_no_delete', 'point_no_update', 'point_no_delete',
  'summary_config_insert', 'summary_config_update', 'recovery_scan_guard', 'recovery_paid_intent_guard',
];
function check(value, code) { if (!value) { const error = new Error(code); error.code = code; throw error; } }
const timestamp = value => Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000 - DAY;
function budgetMonth(at) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit' })
    .formatToParts(new Date(at * 1000)).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}`;
}
function fixtureConfig(businessId, variant) {
  const size = variant === 'grid' ? 9 : 7;
  return {
    schemaVersion: 1, enabled: false,
    business: { id: businessId, name: `Synthetic staging ${variant}`, target: { kind: 'place_id', value: `synthetic-place-${variant}` },
      centre: { latitude: -36.85, longitude: 174.76 }, identityProvenance: 'Synthetic staging measurement; never submit this identity to a live provider' },
    keywords: variant === 'pilot'
      ? ['synthetic phrase one', 'synthetic phrase two', 'synthetic phrase three', 'synthetic phrase four', 'synthetic phrase five']
      : ['synthetic phrase one'],
    grid: { size, spacingMetres: 750, excludedPointIndexes: variant === 'tail' ? Array.from({ length: 30 }, (_value, index) => index + 19) : [] },
    schedule: { timeZone: 'Pacific/Auckland', weekday: 'Wednesday', localTime: '12:00', lateStartWindowHours: 24 },
    search: { provider: 'dataforseo-live', languageCode: 'en', device: 'desktop', os: 'windows', zoom: 17, depth: 100,
      scoredDepth: 20, searchThisArea: true, searchPlaces: false, scoringVersion: 1 },
    limits: { maxJobsPerScan: 245, monthlyBudgetMicrousd: APPLICATION_MONTHLY_CAP_MICROUSD,
      developmentPhaseBudgetMicrousd: DEVELOPMENT_CAP_MICROUSD, reservationPerJobMicrousd: RESERVATION_PER_JOB_MICROUSD,
      maxProviderResponseBytes: 1_048_576, providerTimeoutSeconds: 20, automaticPaidAttemptsPerJob: 1 },
    retention: { resultMonths: 13, rawProviderResponses: false },
  };
}

/** SQL and bound values for one atomic RemoteOperations.batch; never execute statements separately. */
export async function buildFixtureBatch({ runId, stage, scheduledAt, sourceCommit, now, ...extra } = {}) {
  check(Object.keys(extra).length === 0 && typeof runId === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(runId), 'invalid_fixture_run');
  check(stage === 'pilot' || stage === 'oversized', 'invalid_fixture_stage');
  check(typeof sourceCommit === 'string' && /^[a-f0-9]{40}$/.test(sourceCommit), 'invalid_fixture_source_commit');
  check(timestamp(now) && timestamp(scheduledAt) && scheduledAt >= now && scheduledAt <= now + DAY && scheduledAt % 900 === 0, 'invalid_fixture_time');
  const month = budgetMonth(scheduledAt), variants = stage === 'pilot' ? ['pilot'] : ['grid', 'tail'];
  const prepared = [];
  for (const variant of variants) {
    const suffix = variant[0];
    // Hex preserves every permitted runId (including consecutive/trailing hyphens) as a valid business slug.
    const businessId = `sf-${Buffer.from(runId).toString('hex')}-${suffix}`;
    const configId = `sf-${runId}-${suffix}-config`, scanId = `sf-${runId}-${suffix}-scan`;
    const config = await prepareConfig(fixtureConfig(businessId, variant), { id: configId, revision: 1, sourceCommit, createdAt: now });
    prepared.push({ variant, businessId, configId, scanId, config });
  }
  const scanIds = prepared.map(item => item.scanId), configIds = prepared.map(item => item.configId), businessIds = prepared.map(item => item.businessId);
  const approvalId = `staging-fixture-${runId}-${stage}`;
  const jobs = prepared.reduce((sum, item) => sum + item.config.expectedJobs, 0);
  const expected = { stage, providerMode: 'fixture', fixtureScenario: stage === 'pilot' ? 'near_limit' : 'oversized',
    scanCount: prepared.length, configCount: prepared.length, businessCount: prepared.length, jobs,
    reservedMicrousd: jobs * RESERVATION_PER_JOB_MICROUSD, budgetMonth: month, phase: 'development',
    scanState: 'planned', jobState: 'pending', paidAttempts: 0, schedules: 0, businessesEnabled: false,
    scans: prepared.map(item => ({ scanId: item.scanId, configId: item.configId, businessId: item.businessId,
      jobs: item.config.expectedJobs, points: item.config.points.length, keywords: item.config.keywords.length,
      reservedMicrousd: item.config.expectedJobs * RESERVATION_PER_JOB_MICROUSD, scheduledAt, deadlineAt: scheduledAt + DAY })) };
  const audit = JSON.stringify({ schemaVersion: 1, runId, stage, sourceCommit, scheduledAt, scanIds, configIds, businessIds,
    jobs, reservedMicrousd: expected.reservedMicrousd, providerMode: 'fixture' });
  // A failed control/collision check supplies invalid JSON to an existing CHECK constraint.
  // This fails the transaction, including missing control rows, rather than silently inserting zero rows.
  // The preparation marker is insert-only here; it is not a calibration/release approval.
  const statements = [{ sql: `INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
    VALUES (?,'staging_fixture_prepared',?,?,CASE WHEN
      EXISTS(SELECT 1 FROM operational_control WHERE id=1 AND scans_paused=1)
      AND EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0)
      AND EXISTS(SELECT 1 FROM spending_phases WHERE id='production' AND enabled=0)
      AND EXISTS(SELECT 1 FROM spending_phases WHERE id='development' AND enabled=1 AND cumulative_cap_microusd BETWEEN 0 AND 1000000)
      AND NOT EXISTS(SELECT 1 FROM schedules)
      AND NOT EXISTS(SELECT 1 FROM jobs WHERE state IN ('pending','claimed','request_started'))
      AND (SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN(SELECT value FROM json_each(?)))=?
      AND NOT EXISTS(SELECT 1 FROM businesses WHERE id IN(SELECT value FROM json_each(?)))
      AND NOT EXISTS(SELECT 1 FROM configs WHERE id IN(SELECT value FROM json_each(?)))
      AND NOT EXISTS(SELECT 1 FROM scans WHERE id IN(SELECT value FROM json_each(?)))
      AND NOT EXISTS(SELECT 1 FROM keywords WHERE id IN(SELECT value FROM json_each(?)))
      THEN ? ELSE 'fixture_preconditions_failed' END)`,
    params: [approvalId, approvalId, now, JSON.stringify(REQUIRED_TRIGGERS), REQUIRED_TRIGGERS.length,
      JSON.stringify(businessIds), JSON.stringify(configIds), JSON.stringify(scanIds),
      JSON.stringify(prepared.flatMap(item => item.config.keywords.map(keyword => keyword.id))), audit] }];
  // Reuse an existing month without changing its tighter cap or policy revision.
  statements.push({ sql: `INSERT INTO monthly_budgets(month,cap_microusd,policy_revision) VALUES(?,?,?)
    ON CONFLICT(month) DO NOTHING`, params: [month, APPLICATION_MONTHLY_CAP_MICROUSD, sourceCommit] });
  for (const item of prepared) {
    const config = item.config;
    statements.push(
      { sql: 'INSERT INTO businesses(id,name,enabled) VALUES(?,?,0)', params: [item.businessId, config.config.business.name] },
      { sql: 'INSERT INTO configs(id,business_id,revision,config_json,source_commit,created_at) VALUES(?,?,?,?,?,?)',
        params: [item.configId, item.businessId, 1, JSON.stringify(config.config), sourceCommit, now] },
      { sql: `INSERT INTO keywords(id,config_id,term,series_key)
        SELECT json_extract(value,'$.id'),?,json_extract(value,'$.term'),json_extract(value,'$.seriesKey') FROM json_each(?)`,
        params: [item.configId, JSON.stringify(config.keywords)] },
      { sql: `INSERT INTO grid_points(config_id,point_index,row_index,column_index,latitude,longitude)
        SELECT ?,json_extract(value,'$.pointIndex'),json_extract(value,'$.row'),json_extract(value,'$.column'),
          json_extract(value,'$.latitude'),json_extract(value,'$.longitude') FROM json_each(?)`, params: [item.configId, JSON.stringify(config.points)] },
      { sql: `INSERT INTO scans(id,business_id,config_id,schedule_slot,scheduled_at,budget_month,spend_phase,
          expected_jobs,unit_reservation_microusd,reserved_microusd,state,created_at,deadline_at)
        VALUES(?,?,?,?,?,?,'development',?,2500,?,'planned',?,?)`,
        params: [item.scanId, item.businessId, item.configId, `fixture:${runId}:${stage}:${item.variant}`,
          scheduledAt, month, config.expectedJobs, config.expectedJobs * RESERVATION_PER_JOB_MICROUSD, now, scheduledAt + DAY] },
      { sql: `INSERT INTO jobs(id,scan_id,config_id,keyword_id,point_index)
        SELECT s.id||':'||k.id||':'||p.point_index,s.id,s.config_id,k.id,p.point_index FROM scans s
        JOIN keywords k ON k.config_id=s.config_id JOIN grid_points p ON p.config_id=s.config_id WHERE s.id=?`, params: [item.scanId] },
    );
  }
  return { statements, expected, scanIds, configIds, businessIds, approvalId };
}
