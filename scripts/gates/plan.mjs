#!/usr/bin/env node
// Offline planning only: no API adapters, credentials, execution, reset or activation.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { QUOTAS } from './contract.mjs';
import { validateRiskManagedCapacity } from './risk-managed-capacity.mjs';
import { retentionFixtureTiming } from './retention-fixture.mjs';
import { gateError, readPrivateJSON, writePrivateJSON } from './private-files.mjs';

export const PLAN_LIMITS = Object.freeze({ developmentMicrousd: 1_000_000, monthlyMicrousd: 5_000_000,
  reservationPerJobMicrousd: 2500, dailyPaidAttempts: 245, jobsPerScan: 245,
  dispatchBatch: 25, queueBatch: 1, queueConcurrency: 2, publicationsPerJob: 4,
  retentionJobsPerRun: 25, retentionSummariesPerRun: 25, retentionAuditPerRun: 100 });
const HOUR = 3600000, DAY = 24 * HOUR, QUARTER = 15 * 60000;
const integer = value => Number.isSafeInteger(value) && value >= 0;
function requireValue(value, code) { if (!value) gateError(code); }
function keys(value, expected) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === [...expected].sort().join(',');
}
const utcDay = at => Math.floor(at / DAY) * DAY;
const fresh = (at, now) => integer(at) && at <= now && at >= now - HOUR;
const monthAt = at => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit' })
    .formatToParts(new Date(at)).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}`;
};
function nextOperationsTick(at) {
  const candidate = Math.floor(at / HOUR) * HOUR + 45 * 60000;
  return candidate < at ? candidate + HOUR : candidate;
}

function usageChecks(values, now) {
  requireValue(Array.isArray(values) && values.length <= Object.keys(QUOTAS).length, 'invalid_usage_input');
  const supplied = new Map();
  for (const value of values) {
    requireValue(value && typeof value.id === 'string' && Object.hasOwn(QUOTAS, value.id) && !supplied.has(value.id), 'invalid_usage_input');
    if (value.status === 'unknown') requireValue(keys(value, ['id', 'status']), 'invalid_usage_input');
    else {
      requireValue(value.status === 'known' && keys(value, ['id', 'status', 'scope', 'source', 'observedAt', 'windowStart', 'windowEnd', 'used', 'plannedAdditional']), 'invalid_usage_input');
      requireValue(value.scope === QUOTAS[value.id].scope && value.source === 'cloudflare' &&
        ['observedAt', 'windowStart', 'windowEnd', 'used', 'plannedAdditional'].every(key => integer(value[key])) &&
        Number.isSafeInteger(value.used + value.plannedAdditional), 'invalid_usage_input');
    }
    supplied.set(value.id, value);
  }
  const checks = Object.entries(QUOTAS).map(([id, expected]) => {
    const value = supplied.get(id);
    if (!value || value.status === 'unknown') return { id, scope: expected.scope, status: 'unknown' };
    if (!fresh(value.observedAt, now) || value.windowEnd > value.observedAt || value.windowEnd < value.observedAt - HOUR ||
      value.windowStart > value.windowEnd || (expected.daily && value.windowStart !== utcDay(now))) {
      return { id, scope: expected.scope, status: 'stale_or_invalid_window' };
    }
    const additionalHeadroom = expected.limit - value.used - value.plannedAdditional;
    return { id, scope: expected.scope, status: additionalHeadroom > 0 ? 'within_supplied_forecast' : 'insufficient',
      observedUsage: value.used, suppliedPlannedAdditional: value.plannedAdditional, remainingAfterForecast: additionalHeadroom };
  });
  const status = checks.some(check => check.status === 'insufficient') ? 'insufficient' :
    checks.some(check => check.status !== 'within_supplied_forecast') ? 'unknown_or_stale' : 'within_supplied_forecasts';
  return { status, checks, verifiedCloudflareMeasurements: false,
    interpretation: 'Caller-supplied observations only. Recheck current account usage before every work window; future-day headroom is unknown.' };
}

function riskCapacityPlan(value, now) {
  const interpretation = 'Caller-supplied current-day risk review only; unknown usage and future days have no established remaining capacity.';
  try {
    const { counts } = validateRiskManagedCapacity(value, { now, jobs: PLAN_LIMITS.jobsPerScan });
    return { status: 'reviewed_risk_only', counts, verifiedCloudflareMeasurements: false, interpretation };
  } catch (error) {
    if (error.code !== 'risk_managed_capacity_known_pressure') throw error;
    return { status: 'insufficient', verifiedCloudflareMeasurements: false, interpretation };
  }
}

/** Build a bounded, synthetic staging proposal; it grants no authority to execute it. */
export function planWorkload(input, { now = Date.now() } = {}) {
  requireValue(integer(now) && keys(input, ['schemaVersion', 'environment', 'startAt', 'ledger', 'usage']) &&
    [1, 2].includes(input.schemaVersion) && input.environment === 'staging', 'invalid_plan_input');
  requireValue(integer(input.startAt) && input.startAt >= now && input.startAt <= now + DAY, 'invalid_plan_start');
  const ledger = input.ledger;
  requireValue(keys(ledger, ['observedAt', 'developmentReservedMicrousd', 'monthly', 'utcDayStart', 'paidAttemptsToday']) &&
    fresh(ledger.observedAt, now) && integer(ledger.developmentReservedMicrousd) && ledger.developmentReservedMicrousd <= PLAN_LIMITS.developmentMicrousd &&
    ledger.utcDayStart === utcDay(now) && integer(ledger.paidAttemptsToday) && ledger.paidAttemptsToday <= PLAN_LIMITS.dailyPaidAttempts &&
    Array.isArray(ledger.monthly) && ledger.monthly.length >= 1 && ledger.monthly.length <= 3, 'invalid_or_stale_ledger');
  const months = new Map();
  for (const row of ledger.monthly) {
    requireValue(keys(row, ['month', 'capMicrousd', 'reservedMicrousd']) && typeof row.month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(row.month) &&
      !months.has(row.month) && integer(row.capMicrousd) && row.capMicrousd <= PLAN_LIMITS.monthlyMicrousd &&
      integer(row.reservedMicrousd) && row.reservedMicrousd <= row.capMicrousd, 'invalid_monthly_ledger');
    months.set(row.month, row);
  }
  const queueJobs = 345, retentionJobs = 50, jobs = queueJobs + retentionJobs;
  const reservation = jobs * PLAN_LIMITS.reservationPerJobMicrousd;
  requireValue(PLAN_LIMITS.developmentMicrousd - ledger.developmentReservedMicrousd >= reservation, 'insufficient_development_budget');
  let pilotAt = Math.ceil(input.startAt / QUARTER) * QUARTER;
  // Keep the complete 245-job run on a day with capacity for all of its intents.
  // Reserve a setup quarter before ten dispatch slots and a drain allowance.
  const reasons = [];
  if ((utcDay(pilotAt) === ledger.utcDayStart && ledger.paidAttemptsToday > 0) ||
      pilotAt + 11 * QUARTER >= utcDay(pilotAt) + DAY) {
    if (utcDay(pilotAt) === ledger.utcDayStart && ledger.paidAttemptsToday > 0) reasons.push('current_day_attempts_leave_less_than_245');
    if (pilotAt + 11 * QUARTER >= utcDay(pilotAt) + DAY) reasons.push('insufficient_dispatch_time_before_utc_cutoff');
    pilotAt = utcDay(pilotAt) + DAY;
  }
  // Activation cannot run before scheduledAt. Repair also needs a real 60-second lease to expire.
  // These first ticks are proposals; activation/propagation delays require actual capture readback.
  const dispatchAt = pilotAt + QUARTER, dispatchEnd = dispatchAt + 100 * QUARTER;
  const repairAt = dispatchEnd, repairDispatchAt = repairAt + QUARTER, repairEnd = repairDispatchAt + 100 * QUARTER;
  // After stopping repair, reserve time for five ordinary deadline-maintenance ticks under both pauses.
  const retentionImportAt = repairEnd, maintenanceFrom = retentionImportAt + QUARTER, maintenanceLast = retentionImportAt + 5 * QUARTER;
  const retention = retentionFixtureTiming(Math.floor(retentionImportAt / 1000));
  const operationsAt = nextOperationsTick(maintenanceLast + QUARTER), operationsEnd = operationsAt + 100 * HOUR;
  requireValue(operationsEnd - pilotAt <= 7 * DAY, 'plan_exceeds_evidence_window');
  const scans = [
    { purpose: 'complete_pilot', gridSize: 7, keywordCount: 5, includedPointCount: 49, jobs: 245, fixtureReservationAt: pilotAt,
      phase: 'development', expectedTerminalState: 'complete',
      responseProfiles: [{ profile: 'near_limit', jobs: 245 }] },
    { purpose: 'oversized_grid', gridSize: 9, keywordCount: 1, includedPointCount: 81, jobs: 81, fixtureReservationAt: repairAt,
      phase: 'development', expectedTerminalState: 'partial', responseProfiles: [{ profile: 'oversized', jobs: 81 }] },
    { purpose: 'oversized_tail', gridSize: 7, keywordCount: 1, includedPointCount: 19, jobs: 19, fixtureReservationAt: repairAt,
      phase: 'development', expectedTerminalState: 'partial', responseProfiles: [{ profile: 'oversized', jobs: 19 }] },
  ].map(scan => ({ ...scan, budgetMonth: monthAt(scan.fixtureReservationAt), reservedMicrousd: scan.jobs * PLAN_LIMITS.reservationPerJobMicrousd }));
  for (let group = 1; group <= 5; group++) scans.push({ purpose: 'synthetic_retention', group, gridSize: 3, keywordCount: 10,
    includedPointCount: 1, jobs: 10, fixtureReservationAt: retentionImportAt, phase: 'development', expectedTerminalState: 'cancelled',
    responseProfiles: [], neverPublished: true, paidAttempts: 0, syntheticScheduledAt: retention.syntheticScheduledAt * 1000,
    budgetMonth: retention.budgetMonth, reservedMicrousd: 10 * PLAN_LIMITS.reservationPerJobMicrousd });
  const monthlyReservations = new Map();
  for (const scan of scans) monthlyReservations.set(scan.budgetMonth, (monthlyReservations.get(scan.budgetMonth) ?? 0) + scan.reservedMicrousd);
  const monthly = [...monthlyReservations].map(([month, additional]) => {
    const current = months.get(month);
    requireValue(current, 'monthly_ledger_required_for_planned_admission');
    requireValue(current.capMicrousd - current.reservedMicrousd >= additional, 'insufficient_monthly_budget');
    return { month, capMicrousd: current.capMicrousd, reservedBeforeMicrousd: current.reservedMicrousd,
      plannedReservationMicrousd: additional, remainingAfterMicrousd: current.capMicrousd - current.reservedMicrousd - additional };
  });
  const daily = [{ utcDayStart: utcDay(pilotAt), plannedAttempts: 245 }, { utcDayStart: utcDay(repairAt), plannedAttempts: 100 }]
    .map(day => ({ ...day, dailyCap: PLAN_LIMITS.dailyPaidAttempts,
      observedAttempts: day.utcDayStart === ledger.utcDayStart ? ledger.paidAttemptsToday : null,
      freshReadbackRequiredBeforeDispatch: true }));
  requireValue(new Set(daily.map(day => day.utcDayStart)).size === daily.length &&
    daily.every(day => day.plannedAttempts + (day.observedAttempts ?? 0) <= PLAN_LIMITS.dailyPaidAttempts), 'daily_attempt_plan_exceeded');
  const risk = input.schemaVersion === 2;
  const review = risk ? riskCapacityPlan(input.usage, now) : usageChecks(input.usage, now);
  return { schemaVersion: input.schemaVersion, kind: 'staging_workload_plan', environment: 'staging', providerMode: 'fixture',
    validationGate: 'not_evaluated', executionAuthorized: false, status: review.status === 'insufficient' ? (risk ? 'blocked_capacity' : 'blocked_headroom') : 'plan_only',
    limits: PLAN_LIMITS, budget: { jobs, queueJobs, retentionJobs, plannedReservationMicrousd: reservation,
      developmentReservedBeforeMicrousd: ledger.developmentReservedMicrousd,
      developmentRemainingAfterMicrousd: PLAN_LIMITS.developmentMicrousd - ledger.developmentReservedMicrousd - reservation, monthly },
    timing: { firstSetupAt: pilotAt, firstInvocationAt: dispatchAt, evidenceWindowEndsAt: operationsEnd,
      durationHours: (operationsEnd - pilotAt) / HOUR, deferralReasons: reasons },
    fixtureSetup: { required: true, implementedByPlanner: false, path: 'staging_only_fixture_import_with_normal_schema_and_budget_guards',
      weeklyOrCalibrationAdmissionApplicable: false },
    retentionSetup: { fixtureImportAt: retentionImportAt, syntheticScheduledAt: retention.syntheticScheduledAt * 1000,
      syntheticDeadlineAt: retention.deadlineAt * 1000, budgetMonth: retention.budgetMonth, jobs: retentionJobs,
      expectedSummaries: 50, reservedMicrousd: retentionJobs * PLAN_LIMITS.reservationPerJobMicrousd,
      paidAttempts: 0, neverPublished: true, actualImportClockRequired: true,
      freshMonthAndEligibleWorkReadbackRequired: true, implementedByPlanner: false,
      maintenance: { from: maintenanceFrom, to: maintenanceLast, invocations: 5, cron: '*/15 * * * *',
        workerHardOff: true, scansPaused: true, purpose: 'ordinary_deadline_cancellation_and_finalization' } },
    scans, daily, scheduledScenarios: [
      { scenario: 'scheduled_dispatch_25', setupFrom: pilotAt, from: dispatchAt, to: dispatchEnd - 1,
        suggestedBenchmarkUntil: pilotAt + 26 * HOUR, captureRequiresObservedFirstTick: true, invocations: 100, cron: '*/15 * * * *',
        workload: 'representative_mix', maximumBatch: 25, actualMaximumBatchObservationRequired: true },
      { scenario: 'scheduled_repair_25', setupFrom: repairAt, from: repairDispatchAt, to: repairEnd - 1,
        suggestedBenchmarkUntil: repairAt + 26 * HOUR, captureRequiresObservedFirstTick: true, invocations: 100, cron: '*/15 * * * *',
        workload: 'representative_mix', maximumBatch: 25, actualMaximumBatchObservationRequired: true },
      { scenario: 'scheduled_operations', from: operationsAt, to: operationsEnd - 1, invocations: 100, cron: '45 * * * *',
        workload: 'operations_only_with_representative_retention', maximumJobBatch: 25, maximumSummaryBatch: 25,
        proposedRetentionMix: { maximumInvocations: 2, partialInvocations: 0, idleInvocations: 98 },
        maximumScope: 'terminal_job_and_summary_deletions_only', auditCleanupMaximumVerified: false,
        mixRequiresActualWorkloadProof: true },
    ],
    queueSamples: { queue_results_100: 100, queue_near_limit: 100, queue_over_limit: 100,
      otherSuccessfulPilotJobs: 45, ordinarySubmissionJobs: queueJobs, externalProviderCalls: 0,
      cohortRule: 'Use distinct first/second 100-invocation windows from the single near_limit pilot profile; both contain 100 result items. Never count one invocation twice.' },
    fetchSamples: { fetch_cold_auth: 100, fetch_protected_assets: 100, fetch_max_grid: 100,
      maximumGridSource: 'oversized_grid', maximumGridPoints: 81, maximumGridQuality: 'explicit_unknown_not_successful_measurements' },
    usage: { nominalQueueOperationsLowerBound: queueJobs * 3, measuredD1Operations: 'unknown', measuredQueueOperations: 'unknown',
      note: 'The queue lower bound excludes extra delivery/repair activity and is not a full quota forecast.',
      ...(risk ? { capacityReview: review } : { headroom: review }) },
    requiredWorkloadControls: [
      'Keep executable bytes identical. Use one near_limit version for the complete pilot/dispatch window, then pause and drain before the oversized repair window; record version readback.',
      'Retain per-invocation workload counts; the 100 scheduled samples are a representative mix, never 100 claimed full batches.',
      'Fixture timestamps are not weekly or calibration admission inputs. The staging-only preparation tool preserves schema/budget guards and leaves pending jobs and businesses disabled.',
      'Prepare 25 real unpaid claims from already-reserved oversized jobs, let leases expire and record actual claim recovery. Publication repair separately requires genuine prior publication evidence and the four-publication ceiling; never fabricate timestamps or audit rows.',
      'Run dispatch/repair and operations cron windows separately to isolate scheduled telemetry; no simultaneous scheduled workload is implied.',
      'Reserve setup before the first proposed Cron tick. Derive capture windows from actual first invocations and observe all 100 ticks; installation and propagation delays do not count as samples.',
      'Use a finite benchmark expiry strictly after the last observed tick. The proposed 26-hour deadline leaves room after the 100th tick at scheduledAt plus 25 hours; expiry at exactly that tick excludes it. A delayed capture must still fit the existing 26-hour cohort limit.',
      'Do not replay or reset paid jobs, remove reservations, increase budgets, import production identities, or attach provider credentials.',
      risk ? 'Recheck budgets, UTC-day attempts and risk-managed capacity using latest available honest usage before every work window; stop on known pressure or insufficient forecast, never treat unknown as zero.' :
        'Recheck budgets, UTC-day attempts and measured account headroom before each work window; stop if the allocation no longer fits.',
      'The 395 held jobs include 50 explicitly aged retention jobs that are never published or paid. Import with the actual clock; recheck the historical budget month and all recovery offsets rather than assuming zero.',
      'Keep both pauses during five ordinary maintenance ticks. Observe 50 unpaid cancellations and 50 summaries before operations capture; never rewrite prior timestamps or outcomes to create old history.',
      'The aged schedule must exceed recovery blocked_before. Refuse an advanced barrier, never lower it; order recovery rehearsal accordingly.',
      'The retention fixture alone supplies two full 25-job/25-summary cleanups and 98 idle retention ticks. Inventory other eligible history and record actual per-invocation counts; never relabel extra work or claim 100 full batches. Audit cleanup alone is insufficient.',
      'This allocation does not establish a maximum 100-row audit cleanup or every alert/CPU-signal branch. Record those workloads separately; proposed retention counts are not a deployed CPU pass.',
      'All 395 jobs permanently reserve 987500 micro-USD, leaving at most five ordinary jobs under the existing allowance. Additional work needs observed capacity; deletion and a new month do not refund it.',
      'Maintain the normal 24-hour scan deadlines; timing is a proposal and does not guarantee queue completion.',
      'Build and measure real workloads before collecting telemetry. This planner creates no fixtures, triggers, requests or proofs.',
    ] };
}

export async function main(argv = process.argv.slice(2)) {
  requireValue(argv.length === 4 && argv[0] === '--input' && argv[2] === '--output', 'invalid_plan_arguments');
  const plan = planWorkload((await readPrivateJSON(argv[1], 128 * 1024)).value);
  await writePrivateJSON(argv[3], plan);
  console.log(JSON.stringify({ planner: 'staging_workload', status: plan.status, validation_gate: 'not_evaluated',
    jobs: plan.budget.jobs, reserved_microusd: plan.budget.plannedReservationMicrousd,
    queue_jobs: plan.budget.queueJobs, retention_jobs: plan.budget.retentionJobs,
    development_remaining_microusd: plan.budget.developmentRemainingAfterMicrousd,
    ...(plan.schemaVersion === 2 ? { capacity_review: plan.usage.capacityReview.status } : { headroom: plan.usage.headroom.status }) }));
  return ['blocked_headroom', 'blocked_capacity'].includes(plan.status) ? 1 : 0;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(code => { process.exitCode = code; }).catch(() => {
    console.log(JSON.stringify({ planner: 'staging_workload', status: 'not_created', validation_gate: 'not_evaluated' }));
    process.exitCode = 1;
  });
}
