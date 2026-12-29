import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planWorkload, PLAN_LIMITS } from '../../scripts/gates/plan.mjs';
import { QUOTAS } from '../../scripts/gates/contract.mjs';
const HOUR = 3600000, DAY = 24 * HOUR, NOW = Date.parse('2027-01-06T12:00:00Z');
function input(now = NOW) {
  return { schemaVersion: 1, environment: 'staging', startAt: now,
    ledger: { observedAt: now, developmentReservedMicrousd: 0,
      monthly: [{ month: '2027-01', capMicrousd: 5_000_000, reservedMicrousd: 0 }],
      utcDayStart: Math.floor(now / DAY) * DAY, paidAttemptsToday: 0 }, usage: [] };
}
const run = value => planWorkload(value, { now: value.ledger.observedAt });
function known(id, overrides = {}) {
  return { id, status: 'known', scope: QUOTAS[id].scope, source: 'cloudflare',
    observedAt: NOW, windowStart: Math.floor(NOW / DAY) * DAY, windowEnd: NOW,
    used: 10, plannedAdditional: 100, ...overrides };
}
test('one 245-job successful near-limit pilot supplies disjoint 100-result and near-limit cohorts', () => {
  const value = input(); value.ledger.developmentReservedMicrousd = 50_000;
  const plan = run(value);
  assert.equal(plan.budget.jobs, 345); assert.equal(plan.budget.plannedReservationMicrousd, 862_500);
  assert.equal(plan.budget.developmentRemainingAfterMicrousd, 87_500);
  assert.deepEqual(plan.scans.map(scan => scan.jobs), [245, 81, 19]);
  assert.deepEqual(plan.scans[0].responseProfiles, [{ profile: 'near_limit', jobs: 245 }]);
  assert.equal(plan.scans[0].expectedTerminalState, 'complete');
  assert.equal(plan.scans[1].gridSize, 9); assert.equal(plan.scans[1].keywordCount, 1);
  assert.ok(plan.scans.every(scan => scan.jobs <= 245 && scan.jobs === scan.keywordCount * scan.includedPointCount));
  assert.equal(plan.fetchSamples.maximumGridQuality, 'explicit_unknown_not_successful_measurements');
  assert.equal(plan.queueSamples.externalProviderCalls, 0); assert.equal(plan.executionAuthorized, false);
  assert.equal(plan.validationGate, 'not_evaluated');
  assert.equal(plan.fixtureSetup.implementedByPlanner, false); assert.equal(plan.fixtureSetup.weeklyOrCalibrationAdmissionApplicable, false);
});
test('insufficient retained cumulative or monthly capacity fails without raising ceilings', () => {
  const development = input(); development.ledger.developmentReservedMicrousd = 137_501;
  assert.throws(() => run(development), /insufficient_development_budget/);
  const exact = input(); exact.ledger.developmentReservedMicrousd = 137_500;
  assert.equal(run(exact).budget.developmentRemainingAfterMicrousd, 0);
  const monthly = input(); monthly.ledger.monthly[0] = { month: '2027-01', capMicrousd: 1_000_000, reservedMicrousd: 137_501 };
  assert.throws(() => run(monthly), /insufficient_monthly_budget/);
  monthly.ledger.monthly[0].capMicrousd = 20_000_000;
  assert.throws(() => run(monthly), /invalid_monthly_ledger/);
});
test('scheduled mixes include a real maximum and isolated 100-hour operations without overlapping endpoint ticks', () => {
  const plan = run(input()), [dispatch, repair, operations] = plan.scheduledScenarios;
  assert.deepEqual(plan.scheduledScenarios.map(scenario => scenario.invocations), [100, 100, 100]);
  assert.equal(dispatch.workload, 'representative_mix'); assert.equal(repair.workload, 'representative_mix');
  assert.equal(dispatch.actualMaximumBatchObservationRequired, true); assert.equal(repair.maximumBatch, 25);
  assert.equal(Math.floor((dispatch.to - dispatch.from) / (15 * 60000)) + 1, 100);
  assert.equal(Math.floor((repair.to - repair.from) / (15 * 60000)) + 1, 100);
  assert.equal(dispatch.to + 1, repair.from); assert.ok(repair.to < operations.from);
  assert.equal((operations.to - operations.from + 1) / HOUR, 100);
  assert.equal(new Date(operations.from).getUTCMinutes(), 45); assert.ok(plan.timing.durationHours <= 168);
  assert.deepEqual(plan.daily.map(day => day.plannedAttempts), [245, 100]);
});
test('busy or late UTC days defer the pilot; future-day capacity is unobserved until readback', () => {
  const busy = input(); busy.ledger.paidAttemptsToday = 1; const deferred = run(busy);
  assert.equal(deferred.timing.firstInvocationAt, busy.ledger.utcDayStart + DAY);
  assert.equal(deferred.daily[0].observedAttempts, null);
  assert.ok(deferred.daily.every(day => day.freshReadbackRequiredBeforeDispatch));
  assert.ok(deferred.timing.deferralReasons.includes('current_day_attempts_leave_less_than_245'));
  const late = input(Date.parse('2027-01-06T23:45:00Z')); const latePlan = run(late);
  assert.equal(latePlan.timing.firstInvocationAt, late.ledger.utcDayStart + DAY);
  assert.ok(latePlan.timing.deferralReasons.includes('insufficient_dispatch_time_before_utc_cutoff'));
  const future = input(); future.ledger.paidAttemptsToday = 245; future.startAt = future.ledger.utcDayStart + DAY;
  assert.equal(run(future).timing.firstInvocationAt, future.startAt);
  const impossible = input(); impossible.ledger.paidAttemptsToday = 246;
  assert.throws(() => run(impossible), /invalid_or_stale_ledger/);
});
test('crossing Auckland months requires explicit retained capacity in both months', () => {
  const value = input(Date.parse('2027-01-31T10:00:00Z'));
  assert.throws(() => run(value), /monthly_ledger_required_for_planned_admission/);
  value.ledger.monthly.push({ month: '2027-02', capMicrousd: 5_000_000, reservedMicrousd: 0 });
  const plan = run(value);
  assert.deepEqual(plan.budget.monthly.map(row => [row.month, row.plannedReservationMicrousd]), [['2027-01', 612_500], ['2027-02', 250_000]]);
  assert.equal(plan.budget.developmentRemainingAfterMicrousd, 137_500);
});
test('missing queue/D1 observations stay unknown; queue lower bound is not a complete forecast', () => {
  const plan = run(input());
  assert.equal(plan.usage.measuredD1Operations, 'unknown'); assert.equal(plan.usage.measuredQueueOperations, 'unknown');
  assert.equal(plan.usage.nominalQueueOperationsLowerBound, 1035); assert.equal(plan.usage.headroom.status, 'unknown_or_stale');
  for (const id of ['account_queue_operations', 'account_d1_rows_read', 'account_d1_rows_written']) {
    assert.deepEqual(plan.usage.headroom.checks.find(check => check.id === id), { id, scope: 'account', status: 'unknown' });
  }
  assert.equal(plan.usage.headroom.verifiedCloudflareMeasurements, false);
});
test('fresh quota deficits block a proposal; stale and wrong-window counters are not known headroom', () => {
  const exhausted = input(); exhausted.usage = [known('account_queue_operations', { used: 9999, plannedAdditional: 1 })];
  assert.equal(run(exhausted).status, 'blocked_headroom');
  for (const overrides of [{ observedAt: NOW - HOUR - 1 }, { windowStart: NOW - DAY }, { windowEnd: NOW + 1 }, { observedAt: NOW + 1 }]) {
    const value = input(); value.usage = [known('account_d1_rows_read', overrides)];
    assert.equal(run(value).usage.headroom.checks.find(check => check.id === 'account_d1_rows_read').status, 'stale_or_invalid_window');
  }
  const scoped = input(); scoped.usage = [known('account_queue_operations', { scope: 'application' })];
  assert.throws(() => run(scoped), /invalid_usage_input/);
});
test('complete supplied forecasts still cannot pass the deployed gate or verify their own provenance', () => {
  const value = input();
  value.usage = Object.entries(QUOTAS).map(([id, quota]) => known(id, { used: 0, plannedAdditional: Math.max(0, quota.limit - 1) }));
  const plan = run(value);
  assert.equal(plan.usage.headroom.status, 'within_supplied_forecasts');
  assert.equal(plan.usage.headroom.verifiedCloudflareMeasurements, false); assert.equal(plan.validationGate, 'not_evaluated');
});
test('production, credentials, missing/stale reservations and duplicate usage sources are rejected', () => {
  for (const mutate of [
    value => { value.environment = 'production'; }, value => { value.token = 'do-not-accept-secrets'; },
    value => { delete value.ledger.developmentReservedMicrousd; }, value => { value.ledger.observedAt -= HOUR + 1; },
    value => { value.ledger.utcDayStart -= DAY; }, value => { value.usage = [known('account_queue_operations'), known('account_queue_operations')]; },
  ]) { const value = input(); mutate(value); assert.throws(() => planWorkload(value, { now: NOW })); }
  assert.equal(PLAN_LIMITS.publicationsPerJob, 4); assert.equal(PLAN_LIMITS.reservationPerJobMicrousd, 2500);
});
