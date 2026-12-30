import test from 'node:test';
import assert from 'node:assert/strict';
import { freePlanStatus } from '../../scripts/infra/free-plans.mjs';

const free = (id = 'teams_free', state = 'Provisioned', price = 0) => ({ rate_plan: { id }, state, price });
test('one current no-cost Access entitlement; absent Workers is the Free default', () => {
  assert.equal(freePlanStatus([]), 'access_enrollment_required');
  for (const state of ['Paid', 'Provisioned']) {
    assert.equal(freePlanStatus([free('teams_free', state)]), 'verified');
    assert.equal(freePlanStatus([free('teams_free', state), free('workers_free')]), 'verified');
  }
  assert.equal(freePlanStatus([free(), free('workers_paid', 'Expired', 5), free('teams_standard', 'Cancelled', 7)]), 'verified');
});
test('do not infer Free from malformed state, price or product inventory', () => {
  for (const rows of [null, {}, [null], [{}], [free(), free()], [free(), free('workers_free'), free('workers_free')],
    [free('teams_free', 'active')], [free('teams_free', 'AwaitingPayment')], [free('teams_free', 'Trial')],
    [free('teams_free', 'Failed')], [free('teams_free', 'Paid', null)], [free('teams_free', 'Paid', '0')],
    [{ state: 'Provisioned', rate_plan: { id: 'teams_free' } }], [free(), { state: 'Paid', price: 5 }]])
    assert.equal(freePlanStatus(rows), 'free_plan_unverified');
  for (const row of [free('workers_paid'), free('teams_standard'), free('not_free_workers'), free('teams_free', 'Paid', 0.01)])
    assert.equal(freePlanStatus([row]), 'paid_plan');
  assert.equal(freePlanStatus([free('teams_free', 'Cancelled'), free('teams_free', 'Expired')]), 'access_enrollment_required');
  assert.equal(freePlanStatus([free(), free('unrelated_product', 'Paid', 100)]), 'verified');
});
