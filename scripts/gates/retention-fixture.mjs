// Pure staging retention fixture. Historical schedule values are synthetic; import times are real.
import { prepareConfig, APPLICATION_MONTHLY_CAP_MICROUSD, DEVELOPMENT_CAP_MICROUSD,
  RESERVATION_PER_JOB_MICROUSD } from '../../src/db/config.ts';
import { gateError } from './private-files.mjs';

const DAY = 86400, GROUPS = 5, KEYWORDS = 10;
const check = (value, code) => { if (!value) gateError(code); };
const REQUIRED_TRIGGERS = [
  'reserve_scan_budget', 'reserve_phase_budget', 'freeze_scan_reservation', 'scan_no_delete', 'freeze_scan_identity',
  'protect_development_ceiling', 'protect_monthly_ceiling_insert', 'protect_monthly_ceiling_update',
  'job_initial_state', 'prevent_paid_replay', 'freeze_job_identity', 'freeze_paid_started_at', 'protect_paid_evidence',
  'config_no_update', 'config_no_delete', 'keyword_no_update', 'keyword_no_delete', 'point_no_update', 'point_no_delete',
  'summary_config_insert', 'summary_config_update', 'recovery_scan_guard', 'recovery_paid_intent_guard', 'recovery_barrier_monotonic',
];

function definition(businessId, group) {
  return {
    schemaVersion: 1, enabled: false,
    business: { id: businessId, name: `Synthetic retention group ${group}`,
      target: { kind: 'place_id', value: `synthetic-retention-${group}` }, centre: { latitude: -36.85, longitude: 174.76 },
      identityProvenance: 'Synthetic retention-only fixture imported now with an explicitly aged schedule; no historical provider observation and never submit to a provider' },
    keywords: Array.from({ length: KEYWORDS }, (_, index) => `synthetic retention phrase ${index + 1}`),
    grid: { size: 3, spacingMetres: 750, excludedPointIndexes: [0, 1, 2, 3, 5, 6, 7, 8] },
    schedule: { timeZone: 'Pacific/Auckland', weekday: 'Wednesday', localTime: '12:00', lateStartWindowHours: 24 },
    search: { provider: 'dataforseo-live', languageCode: 'en', device: 'desktop', os: 'windows', zoom: 17, depth: 100,
      scoredDepth: 20, searchThisArea: true, searchPlaces: false, scoringVersion: 1 },
    limits: { maxJobsPerScan: 245, monthlyBudgetMicrousd: APPLICATION_MONTHLY_CAP_MICROUSD,
      developmentPhaseBudgetMicrousd: DEVELOPMENT_CAP_MICROUSD, reservationPerJobMicrousd: RESERVATION_PER_JOB_MICROUSD,
      maxProviderResponseBytes: 1048576, providerTimeoutSeconds: 20, automaticPaidAttemptsPerJob: 1 },
    retention: { resultMonths: 13, rawProviderResponses: false },
  };
}

/** Shared seconds-based date rules for offline planning and actual fixture creation. */
export function retentionFixtureTiming(now) {
  const date = new Date(now * 1000);
  check(Number.isSafeInteger(now) && now > 0 && Number.isFinite(date.valueOf()) && date.getUTCFullYear() >= 1972 &&
    date.getUTCFullYear() <= 9999, 'invalid_retention_time');
  // Earlier than the 13-calendar-month boundary on every day, without pretending the import happened then.
  const scheduledAt = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 14, 1) / 1000, deadlineAt = scheduledAt + DAY;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit' })
    .formatToParts(new Date(scheduledAt * 1000)).map(part => [part.type, part.value]));
  const budgetMonth = `${parts.year}-${parts.month}`;
  return { importedAt: now, syntheticScheduledAt: scheduledAt, deadlineAt, budgetMonth };
}

/** Execute once as one atomic RemoteOperations.batch after verifying the paused staging target. */
export async function buildRetentionFixture({ runId, sourceCommit, now, ...extra } = {}) {
  check(Object.keys(extra).length === 0 && typeof runId === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(runId), 'invalid_retention_run');
  check(typeof sourceCommit === 'string' && /^[a-f0-9]{40}$/.test(sourceCommit), 'invalid_retention_commit');
  const { syntheticScheduledAt: scheduledAt, deadlineAt, budgetMonth } = retentionFixtureTiming(now);
  const prepared = [];
  for (let group = 1; group <= GROUPS; group++) {
    const businessId = `sr-${Buffer.from(runId).toString('hex')}-${group}`, configId = `sr-${runId}-${group}-config`, scanId = `sr-${runId}-${group}-scan`;
    const config = await prepareConfig(definition(businessId, group), { id: configId, revision: 1, sourceCommit, createdAt: now });
    prepared.push({ businessId, configId, scanId, config, group });
  }
  const scanIds = prepared.map(item => item.scanId), configIds = prepared.map(item => item.configId), businessIds = prepared.map(item => item.businessId);
  const keywordIds = prepared.flatMap(item => item.config.keywords.map(keyword => keyword.id));
  const jobIds = prepared.flatMap(item => item.config.keywords.map(keyword => `${item.scanId}:${keyword.id}:4`));
  const approvalId = `staging-retention-${runId}`, jobs = GROUPS * KEYWORDS;
  const expected = { providerMode: 'fixture', purpose: 'synthetic_retention', importedAt: now, syntheticScheduledAt: scheduledAt,
    deadlineAt, budgetMonth, phase: 'development', jobs, reservedMicrousd: jobs * RESERVATION_PER_JOB_MICROUSD,
    scanCount: GROUPS, configCount: GROUPS, businessCount: GROUPS, summariesAfterDeadlineMaintenance: jobs,
    scanState: 'planned', jobState: 'pending', paidAttempts: 0, businessesEnabled: false, schedules: 0,
    terminalization: 'ordinary_deadline_maintenance',
    scans: prepared.map(item => ({ scanId: item.scanId, configId: item.configId, businessId: item.businessId,
      jobs: KEYWORDS, points: 1, keywords: KEYWORDS, reservedMicrousd: KEYWORDS * RESERVATION_PER_JOB_MICROUSD,
      scheduledAt, deadlineAt, createdAt: now })) };
  const audit = { schemaVersion: 1, runId, sourceCommit, importedAt: now, syntheticScheduledAt: scheduledAt,
    historicalProviderObservations: false, providerMode: 'fixture', purpose: 'synthetic_retention',
    scanIds, configIds, businessIds, jobs, reservedMicrousd: expected.reservedMicrousd, paidAttempts: 0 };
  const statements = [{ sql: `INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
    VALUES(?,'staging_retention_prepared',?,?,CASE WHEN
      EXISTS(SELECT 1 FROM operational_control WHERE id=1 AND scans_paused=1)
      AND EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0 AND blocked_before<?)
      AND EXISTS(SELECT 1 FROM spending_phases WHERE id='production' AND enabled=0)
      AND EXISTS(SELECT 1 FROM spending_phases WHERE id='development' AND enabled=1 AND cumulative_cap_microusd BETWEEN 0 AND 1000000)
      AND NOT EXISTS(SELECT 1 FROM schedules) AND NOT EXISTS(SELECT 1 FROM businesses WHERE enabled<>0)
      AND NOT EXISTS(SELECT 1 FROM jobs WHERE state IN ('pending','claimed','request_started'))
      AND NOT EXISTS(SELECT 1 FROM scans WHERE state IN ('planned','running'))
      AND (SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN(SELECT value FROM json_each(?)))=?
      AND NOT EXISTS(SELECT 1 FROM businesses WHERE id IN(SELECT value FROM json_each(?)))
      AND NOT EXISTS(SELECT 1 FROM configs WHERE id IN(SELECT value FROM json_each(?)))
      AND NOT EXISTS(SELECT 1 FROM scans WHERE id IN(SELECT value FROM json_each(?)))
      AND NOT EXISTS(SELECT 1 FROM keywords WHERE id IN(SELECT value FROM json_each(?)))
      THEN ? ELSE 'retention_fixture_preconditions_failed' END)`,
    params: [approvalId, approvalId, now, scheduledAt, JSON.stringify(REQUIRED_TRIGGERS), REQUIRED_TRIGGERS.length,
      JSON.stringify(businessIds), JSON.stringify(configIds), JSON.stringify(scanIds), JSON.stringify(keywordIds), JSON.stringify(audit)] }];
  statements.push({ sql: `INSERT INTO monthly_budgets(month,cap_microusd,policy_revision) VALUES(?,?,?)
    ON CONFLICT(month) DO NOTHING`, params: [budgetMonth, APPLICATION_MONTHLY_CAP_MICROUSD, sourceCommit] });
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
        params: [item.scanId, item.businessId, item.configId, `retention:${runId}:${item.group}`, scheduledAt, budgetMonth,
          config.expectedJobs, config.expectedJobs * RESERVATION_PER_JOB_MICROUSD, now, deadlineAt] },
      { sql: `INSERT INTO jobs(id,scan_id,config_id,keyword_id,point_index)
        SELECT s.id||':'||k.id||':'||p.point_index,s.id,s.config_id,k.id,p.point_index FROM scans s
        JOIN keywords k ON k.config_id=s.config_id JOIN grid_points p ON p.config_id=s.config_id WHERE s.id=?`, params: [item.scanId] },
    );
  }
  return { statements, expected, scanIds, configIds, businessIds, keywordIds, jobIds, approvalId, audit };
}
