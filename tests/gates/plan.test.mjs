import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planWorkload, PLAN_LIMITS } from '../../scripts/gates/plan.mjs';
import { QUOTAS } from '../../scripts/gates/contract.mjs';
import { buildRetentionFixture, retentionFixtureTiming } from '../../scripts/gates/retention-fixture.mjs';
const HOUR = 3600000, DAY = 24 * HOUR, NOW = Date.parse('2027-01-06T12:00:00Z');
function input(now = NOW) {
  return { schemaVersion: 1, environment: 'staging', startAt: now,
    ledger: { observedAt: now, developmentReservedMicrousd: 0,
      monthly: [{ month: '2027-01', capMicrousd: 5_000_000, reservedMicrousd: 0 },
        { month: retentionFixtureTiming(Math.floor((now + 50 * HOUR) / 1000)).budgetMonth, capMicrousd: 5_000_000, reservedMicrousd: 0 }],
      utcDayStart: Math.floor(now / DAY) * DAY, paidAttemptsToday: 0 }, usage: [] };
}
const run = value => planWorkload(value, { now: value.ledger.observedAt });
function known(id, overrides = {}) {
  return { id, status: 'known', scope: QUOTAS[id].scope, source: 'cloudflare',
    observedAt: NOW, windowStart: Math.floor(NOW / DAY) * DAY, windowEnd: NOW,
    used: 10, plannedAdditional: 100, ...overrides };
}
test('one 245-job successful near-limit pilot supplies disjoint 100-result and near-limit cohorts', () => {
  const value = input(); value.ledger.developmentReservedMicrousd = 5_000;
  const plan = run(value);
  assert.equal(plan.budget.jobs, 395); assert.equal(plan.budget.plannedReservationMicrousd, 987_500);
  assert.equal(plan.budget.queueJobs, 345); assert.equal(plan.budget.retentionJobs, 50);
  assert.equal(plan.budget.developmentRemainingAfterMicrousd, 7_500);
  assert.deepEqual(plan.scans.map(scan => scan.jobs), [245, 81, 19, 10, 10, 10, 10, 10]);
  assert.deepEqual(plan.scans[0].responseProfiles, [{ profile: 'near_limit', jobs: 245 }]);
  assert.equal(plan.scans[0].expectedTerminalState, 'complete');
  assert.equal(plan.scans[1].gridSize, 9); assert.equal(plan.scans[1].keywordCount, 1);
  assert.ok(plan.scans.every(scan => scan.jobs <= 245 && scan.jobs === scan.keywordCount * scan.includedPointCount));
  assert.equal(plan.fetchSamples.maximumGridQuality, 'explicit_unknown_not_successful_measurements');
  assert.equal(plan.queueSamples.externalProviderCalls, 0); assert.equal(plan.queueSamples.ordinarySubmissionJobs, 345);
  assert.equal(plan.executionAuthorized, false);
  assert.equal(plan.validationGate, 'not_evaluated');
  assert.equal(plan.fixtureSetup.implementedByPlanner, false); assert.equal(plan.fixtureSetup.weeklyOrCalibrationAdmissionApplicable, false);
});
test('insufficient retained cumulative or monthly capacity fails without raising ceilings', () => {
  const development = input(); development.ledger.developmentReservedMicrousd = 12_501;
  assert.throws(() => run(development), /insufficient_development_budget/);
  const exact = input(); exact.ledger.developmentReservedMicrousd = 12_500;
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
  assert.equal(dispatch.to + 1, repair.setupFrom); assert.equal(repair.from - repair.setupFrom, 15 * 60000);
  assert.equal(dispatch.from - dispatch.setupFrom, 15 * 60000); assert.ok(repair.to < operations.from);
  assert.equal(plan.timing.firstSetupAt, dispatch.setupFrom); assert.equal(plan.timing.firstInvocationAt, dispatch.from);
  for (const scenario of [dispatch, repair]) {
    const lastTick = scenario.from + 99 * 15 * 60000;
    assert.equal(scenario.captureRequiresObservedFirstTick, true);
    assert.equal(lastTick, scenario.setupFrom + 25 * HOUR);
    assert.equal(scenario.suggestedBenchmarkUntil, scenario.setupFrom + 26 * HOUR);
    assert.ok(lastTick < scenario.suggestedBenchmarkUntil && scenario.to < scenario.suggestedBenchmarkUntil);
  }
  assert.equal((operations.to - operations.from + 1) / HOUR, 100);
  assert.deepEqual(operations.proposedRetentionMix, { maximumInvocations: 2, partialInvocations: 0, idleInvocations: 98 });
  assert.equal(operations.mixRequiresActualWorkloadProof, true);
  assert.equal(operations.maximumScope, 'terminal_job_and_summary_deletions_only');
  assert.equal(operations.auditCleanupMaximumVerified, false);
  const maintenance = plan.retentionSetup.maintenance;
  assert.equal(maintenance.invocations, 5); assert.equal(maintenance.workerHardOff, true); assert.equal(maintenance.scansPaused, true);
  assert.equal(Math.floor((maintenance.to - maintenance.from) / (15 * 60000)) + 1, 5);
  assert.ok(repair.to < maintenance.from && maintenance.to < operations.from);
  assert.equal(new Date(operations.from).getUTCMinutes(), 45); assert.ok(plan.timing.durationHours <= 168);
  assert.deepEqual(plan.daily.map(day => day.plannedAttempts), [245, 100]);
});
test('busy or late UTC days defer the pilot; future-day capacity is unobserved until readback', () => {
  const busy = input(); busy.ledger.paidAttemptsToday = 1; const deferred = run(busy);
  assert.equal(deferred.timing.firstSetupAt, busy.ledger.utcDayStart + DAY);
  assert.equal(deferred.timing.firstInvocationAt, busy.ledger.utcDayStart + DAY + 15 * 60000);
  assert.equal(deferred.daily[0].observedAttempts, null);
  assert.ok(deferred.daily.every(day => day.freshReadbackRequiredBeforeDispatch));
  assert.ok(deferred.timing.deferralReasons.includes('current_day_attempts_leave_less_than_245'));
  const late = input(Date.parse('2027-01-06T23:45:00Z')); const latePlan = run(late);
  assert.equal(latePlan.timing.firstSetupAt, late.ledger.utcDayStart + DAY);
  assert.ok(latePlan.timing.deferralReasons.includes('insufficient_dispatch_time_before_utc_cutoff'));
  const future = input(); future.ledger.paidAttemptsToday = 245; future.startAt = future.ledger.utcDayStart + DAY;
  assert.equal(run(future).timing.firstSetupAt, future.startAt);
  const impossible = input(); impossible.ledger.paidAttemptsToday = 246;
  assert.throws(() => run(impossible), /invalid_or_stale_ledger/);
});
test('crossing Auckland months requires explicit retained capacity in both months', () => {
  const value = input(Date.parse('2027-01-31T10:00:00Z'));
  assert.throws(() => run(value), /monthly_ledger_required_for_planned_admission/);
  value.ledger.monthly.push({ month: '2027-02', capMicrousd: 5_000_000, reservedMicrousd: 0 });
  const plan = run(value);
  assert.deepEqual(plan.budget.monthly.map(row => [row.month, row.plannedReservationMicrousd]), [['2027-01', 612_500], ['2027-02', 250_000], ['2025-12', 125_000]]);
  assert.equal(plan.budget.developmentRemainingAfterMicrousd, 12_500);
});

test('retention uses the builder date rules and adds held capacity without paid attempts or Queue work', async () => {
  const plan = run(input()), setup = plan.retentionSetup;
  const fixture = await buildRetentionFixture({ runId: 'plan-check', sourceCommit: 'a'.repeat(40), now: setup.fixtureImportAt / 1000 });
  assert.equal(setup.budgetMonth, fixture.expected.budgetMonth);
  assert.equal(setup.syntheticScheduledAt, fixture.expected.syntheticScheduledAt * 1000);
  assert.equal(setup.syntheticDeadlineAt, fixture.expected.deadlineAt * 1000);
  assert.equal(setup.jobs, fixture.expected.jobs); assert.equal(setup.expectedSummaries, fixture.expected.summariesAfterDeadlineMaintenance);
  assert.equal(setup.reservedMicrousd, fixture.expected.reservedMicrousd);
  assert.equal(setup.paidAttempts, 0); assert.equal(setup.neverPublished, true); assert.equal(setup.actualImportClockRequired, true);
  const retention = plan.scans.filter(scan => scan.purpose === 'synthetic_retention');
  assert.equal(retention.length, 5);
  assert.ok(retention.every(scan => scan.neverPublished && scan.paidAttempts === 0 && scan.expectedTerminalState === 'cancelled' && scan.responseProfiles.length === 0));
  assert.equal(plan.scans.reduce((sum, scan) => sum + scan.reservedMicrousd, 0), 987500);
  assert.equal(plan.daily.reduce((sum, day) => sum + day.plannedAttempts, 0), 345);
  assert.equal(plan.usage.nominalQueueOperationsLowerBound, 1035);
});

test('the historical month needs an explicit observed ledger and preserves tighter capacity and held offsets', () => {
  const missing = input(); missing.ledger.monthly.pop();
  assert.throws(() => run(missing), /monthly_ledger_required_for_planned_admission/);
  const tight = input(); tight.ledger.monthly[1].capMicrousd = 130000; tight.ledger.monthly[1].reservedMicrousd = 5001;
  assert.throws(() => run(tight), /insufficient_monthly_budget/);
  tight.ledger.monthly[1].reservedMicrousd = 5000;
  const month = run(tight).budget.monthly.find(row => row.month === tight.ledger.monthly[1].month);
  assert.deepEqual(month, { month: tight.ledger.monthly[1].month, capMicrousd: 130000, reservedBeforeMicrousd: 5000,
    plannedReservationMicrousd: 125000, remainingAfterMicrousd: 0 });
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

test('version 2 planning applies risk review only, with no measured or execution authority', () => {
  const v=input();v.schemaVersion=2;v.usage={schemaVersion:2,environment:'staging',capacityPolicy:'risk_managed_free',capturedAt:NOW,
    quotas:Object.entries(QUOTAS).map(([id,q])=>({id,scope:q.scope,source:'unavailable',quality:'unknown',coverage:'unknown',reason:'unavailable',
      observedAt:null,windowStart:null,windowEnd:null,used:null,plannedAdditional:id.endsWith('queue_operations')?7350:1}))};
  const p=run(v);assert.equal(p.schemaVersion,2);assert.equal(p.status,'plan_only');assert.equal(p.validationGate,'not_evaluated');
  assert.equal(p.executionAuthorized,false);assert.equal(Object.hasOwn(p.usage,'headroom'),false);
  assert.equal(p.usage.capacityReview.status,'reviewed_risk_only');assert.equal(p.usage.capacityReview.counts.unknown,12);
  assert.equal(p.usage.capacityReview.verifiedCloudflareMeasurements,false);
  Object.assign(v.usage.quotas[0],{source:'cloudflare_graphql_workers',quality:'estimated',coverage:'partial',reason:null,used:99999.1,
    windowStart:Math.floor(NOW/DAY)*DAY,windowEnd:NOW-HOUR-1,observedAt:NOW});
  const blocked=run(v);assert.equal(blocked.status,'blocked_capacity');assert.equal(blocked.usage.capacityReview.status,'insufficient');
  assert.equal(blocked.executionAuthorized,false);
  v.usage.quotas[0].used=2;v.usage.quotas.find(q=>q.id==='application_queue_operations').plannedAdditional=1;
  assert.throws(()=>run(v),{code:'risk_managed_capacity_forecast_invalid'});
  assert.throws(()=>run({...v,schemaVersion:1}));assert.throws(()=>run({...v,usage:[]}));
});
