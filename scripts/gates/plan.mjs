#!/usr/bin/env node
// Offline planning only: no API adapters, credentials, execution, reset or activation.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { QUOTAS } from './contract.mjs';
import { gateError, readPrivateJSON, writePrivateJSON } from './private-files.mjs';

export const PLAN_LIMITS = Object.freeze({ developmentMicrousd: 1_000_000, monthlyMicrousd: 5_000_000,
  reservationPerJobMicrousd: 2500, dailyPaidAttempts: 245, jobsPerScan: 245,
  dispatchBatch: 25, queueBatch: 1, queueConcurrency: 2, publicationsPerJob: 4 });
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

/** Build a bounded, synthetic staging proposal; it grants no authority to execute it. */
export function planWorkload(input, { now = Date.now() } = {}) {
  requireValue(integer(now) && keys(input, ['schemaVersion', 'environment', 'startAt', 'ledger', 'usage']) &&
    input.schemaVersion === 1 && input.environment === 'staging', 'invalid_plan_input');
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
  const jobs = 345, reservation = jobs * PLAN_LIMITS.reservationPerJobMicrousd;
  requireValue(PLAN_LIMITS.developmentMicrousd - ledger.developmentReservedMicrousd >= reservation, 'insufficient_development_budget');
  let pilotAt = Math.ceil(input.startAt / QUARTER) * QUARTER;
  // Keep the complete 245-job run on a day with capacity for all of its intents.
  // Ten quarter-hour dispatch slots include a drain allowance, not a completion guarantee.
  const reasons = [];
  if ((utcDay(pilotAt) === ledger.utcDayStart && ledger.paidAttemptsToday > 0) ||
      pilotAt + 10 * QUARTER >= utcDay(pilotAt) + DAY) {
    if (utcDay(pilotAt) === ledger.utcDayStart && ledger.paidAttemptsToday > 0) reasons.push('current_day_attempts_leave_less_than_245');
    if (pilotAt + 10 * QUARTER >= utcDay(pilotAt) + DAY) reasons.push('insufficient_dispatch_time_before_utc_cutoff');
    pilotAt = utcDay(pilotAt) + DAY;
  }
  const dispatchEnd = pilotAt + 100 * QUARTER;
  const repairAt = dispatchEnd, repairEnd = repairAt + 100 * QUARTER;
  const operationsAt = nextOperationsTick(repairEnd), operationsEnd = operationsAt + 100 * HOUR;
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
  const headroom = usageChecks(input.usage, now);
  return { schemaVersion: 1, kind: 'staging_workload_plan', environment: 'staging', providerMode: 'fixture',
    validationGate: 'not_evaluated', executionAuthorized: false, status: headroom.status === 'insufficient' ? 'blocked_headroom' : 'plan_only',
    limits: PLAN_LIMITS, budget: { jobs, plannedReservationMicrousd: reservation,
      developmentReservedBeforeMicrousd: ledger.developmentReservedMicrousd,
      developmentRemainingAfterMicrousd: PLAN_LIMITS.developmentMicrousd - ledger.developmentReservedMicrousd - reservation, monthly },
    timing: { firstInvocationAt: pilotAt, evidenceWindowEndsAt: operationsEnd, durationHours: (operationsEnd - pilotAt) / HOUR, deferralReasons: reasons },
    fixtureSetup: { required: true, implementedByPlanner: false, path: 'staging_only_fixture_import_with_normal_schema_and_budget_guards',
      weeklyOrCalibrationAdmissionApplicable: false },
    scans, daily, scheduledScenarios: [
      { scenario: 'scheduled_dispatch_25', from: pilotAt, to: dispatchEnd - 1, invocations: 100, cron: '*/15 * * * *',
        workload: 'representative_mix', maximumBatch: 25, actualMaximumBatchObservationRequired: true },
      { scenario: 'scheduled_repair_25', from: repairAt, to: repairEnd - 1, invocations: 100, cron: '*/15 * * * *',
        workload: 'representative_mix', maximumBatch: 25, actualMaximumBatchObservationRequired: true },
      { scenario: 'scheduled_operations', from: operationsAt, to: operationsEnd - 1, invocations: 100, cron: '45 * * * *',
        workload: 'operations_only_with_representative_retention' },
    ],
    queueSamples: { queue_results_100: 100, queue_near_limit: 100, queue_over_limit: 100,
      otherSuccessfulPilotJobs: 45, ordinarySubmissionJobs: jobs, externalProviderCalls: 0,
      cohortRule: 'Use distinct first/second 100-invocation windows from the single near_limit pilot profile; both contain 100 result items. Never count one invocation twice.' },
    fetchSamples: { fetch_cold_auth: 100, fetch_protected_assets: 100, fetch_max_grid: 100,
      maximumGridSource: 'oversized_grid', maximumGridPoints: 81, maximumGridQuality: 'explicit_unknown_not_successful_measurements' },
    usage: { nominalQueueOperationsLowerBound: jobs * 3, measuredD1Operations: 'unknown', measuredQueueOperations: 'unknown',
      note: 'The queue lower bound excludes extra delivery/repair activity and is not a full quota forecast.', headroom },
    requiredWorkloadControls: [
      'Keep executable bytes identical. Use one near_limit version for the complete pilot/dispatch window, then pause and drain before the oversized repair window; record version readback.',
      'Retain per-invocation workload counts; the 100 scheduled samples are a representative mix, never 100 claimed full batches.',
      'Fixture timestamps are not weekly or calibration admission inputs. The staging-only preparation tool preserves schema/budget guards and leaves pending jobs and businesses disabled.',
      'Prepare 25 real unpaid claims from already-reserved oversized jobs, let leases expire and record actual claim recovery. Publication repair separately requires genuine prior publication evidence and the four-publication ceiling; never fabricate timestamps or audit rows.',
      'Run dispatch/repair and operations cron windows separately to isolate scheduled telemetry; no simultaneous scheduled workload is implied.',
      'Do not replay or reset paid jobs, remove reservations, increase budgets, import production identities, or attach provider credentials.',
      'Recheck budgets, UTC-day attempts and measured account headroom before each work window; stop if the allocation no longer fits.',
      'Additional history, control or retention fixtures are not funded by the 345-job allocation; use already-accounted fixtures or replan within remaining capacity. Audit cleanup alone does not prove maximum terminal-job retention work.',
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
    development_remaining_microusd: plan.budget.developmentRemainingAfterMicrousd,
    headroom: plan.usage.headroom.status }));
  return plan.status === 'blocked_headroom' ? 1 : 0;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(code => { process.exitCode = code; }).catch(() => {
    console.log(JSON.stringify({ planner: 'staging_workload', status: 'not_created', validation_gate: 'not_evaluated' }));
    process.exitCode = 1;
  });
}
