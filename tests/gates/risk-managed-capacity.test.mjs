import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QUOTAS, CAPACITY_POLICY } from '../../scripts/gates/contract.mjs';
import { validateRiskManagedCapacity } from '../../scripts/gates/risk-managed-capacity.mjs';
import { validateHeadroom } from '../../scripts/gates/start.mjs';
import { validateCalibrationHeadroom } from '../../scripts/calibration/preflight.mjs';
import { NOW } from './fixtures.mjs';

const day = 86400000, hour = 3600000, midnight = Math.floor(NOW/day)*day;
const inventedCapacity = (proof = false) => ({ schemaVersion: 2, environment: 'staging', capacityPolicy: CAPACITY_POLICY,
  capturedAt: NOW, quotas: Object.entries(QUOTAS).map(([id, policy]) => ({ id, scope: policy.scope,
    source: policy.daily ? 'native_metered_utc' : id === 'account_access_seats' ? 'zero_trust_overview_aggregate' : 'native_d1_inventory',
    quality: 'measured', coverage: 'complete', reason: null, observedAt: NOW, windowStart: policy.daily ? midnight : NOW,
    windowEnd: NOW, used: 0, plannedAdditional: id.endsWith('queue_operations') ? 7350 : 1, ...(proof ? { proofSha256: 'a'.repeat(64) } : {}) })) });
const row = (value, id = 'account_requests') => value.quotas.find(q => q.id === id);
const unknown = (quota, reason = 'unavailable') => Object.assign(quota, { source: 'unavailable', quality: 'unknown', coverage: 'unknown', reason,
  observedAt: null, windowStart: null, windowEnd: null, used: null, ...(Object.hasOwn(quota,'proofSha256') ? {proofSha256:null} : {}) });
const check = (value, extra = {}) => validateRiskManagedCapacity(value, { now: NOW, jobs: 245, ...extra });
const refused = (value, extra, code = 'risk_managed_capacity_invalid') => assert.throws(() => check(value, extra), { code });

test('all twelve known roles are reviewed unchanged; unknown and estimated never become zeros or complete measured counts', () => {
  const v = inventedCapacity(), copy = structuredClone(v);
  assert.deepEqual(check(v).counts, { knownComplete: 12, partialOrEstimated: 0, unknown: 0, stale: 0, knownPressureChecks: 12 });
  assert.deepEqual(check(v).review, copy); assert.deepEqual(v, copy);
  Object.assign(row(v), { source:'cloudflare_graphql_workers', quality:'estimated', coverage:'partial', used: 1.2 });
  unknown(row(v,'account_access_seats'),'not_collected');
  Object.assign(row(v,'account_d1_rows_read'), { source:'cloudflare_d1_database_insights', coverage:'partial', used: 20 });
  assert.deepEqual(check(v).counts, { knownComplete: 9, partialOrEstimated: 2, unknown: 1, stale: 0, knownPressureChecks: 11 });
  assert.equal(row(v,'account_access_seats').used, null);
});
test('all unknown still requires each conservative forecast and explicit reason; no numerical remaining amount', () => {
  const v = inventedCapacity(true);
  v.quotas.forEach((q,i) => unknown(q,['not_collected','permission_denied','unavailable','incomplete','stale'][i%5]));
  const result = check(v,{requireProof:true});
  assert.deepEqual(result.counts,{knownComplete:0,partialOrEstimated:0,unknown:12,stale:2,knownPressureChecks:0});
  assert.ok(result.review.quotas.every(q=>q.used===null&&q.proofSha256===null));
  for (const amount of [0, -1, 735, 7500, Number.MAX_SAFE_INTEGER, 7350.1]) {
    const one=structuredClone(v);row(one,'application_queue_operations').plannedAdditional=amount;
    refused(one,{requireProof:true},'risk_managed_capacity_forecast_invalid');
  }
  for (const mutate of [q=>q.used=0,q=>q.observedAt=NOW,q=>q.windowStart=midnight,q=>q.windowEnd=NOW,q=>q.reason=null,
    q=>q.reason='not_needed',q=>q.proofSha256='b'.repeat(64),q=>q.source='cloudflare_graphql_d1',q=>q.coverage='complete']) {
    const one=structuredClone(v);mutate(row(one));refused(one,{requireProof:true});
  }
});
test('current stale observations and old window ends both advisory, still reject known pressure', () => {
  const v=inventedCapacity();
  row(v).windowEnd=NOW-hour-1;
  assert.equal(check(v).counts.stale,1);
  Object.assign(row(v,'database_bytes'),{observedAt:NOW-hour-1,windowStart:NOW-hour-1,windowEnd:NOW-hour-1});
  assert.equal(check(v).counts.stale,2);
  row(v).observedAt=NOW-hour-1;
  row(v).used=QUOTAS.account_requests.limit-1;
  refused(v,{},'risk_managed_capacity_known_pressure');
  row(v).used=QUOTAS.account_requests.limit-2;
  assert.equal(check(v).counts.stale,2);
  row(v).windowStart=midnight-day;
  refused(v);
  unknown(row(v),'stale');assert.equal(check(v).counts.stale,2);
});
test('role-specific sources, safe arithmetic, quality and exact timestamps reject malformed known facts', () => {
  for(const mutate of [q=>q.source='cloudflare',q=>q.source='zero_trust_overview_aggregate',q=>q.quality='estimated',q=>q.used=-0,
    q=>q.used=NaN,q=>q.used=Infinity,q=>q.used=-1,q=>q.used=0.1,q=>q.used='0',q=>q.used=null,q=>q.reason='stale',
    q=>q.windowStart=midnight-day,q=>q.observedAt=NOW+1,q=>q.windowEnd=NOW+1,q=>q.windowEnd=midnight-1,q=>q.observedAt=0,
    q=>q.scope='application',q=>q.id=['account_requests'],q=>q.extra=true,q=>delete q.reason]) {
    const v=inventedCapacity();mutate(row(v));refused(v);
  }
  for(const id of ['account_d1_bytes','database_bytes','account_access_seats','account_d1_databases']) {
    const v=inventedCapacity();row(v,id).windowStart--;refused(v);
    const incomplete=inventedCapacity();row(incomplete,id).coverage='partial';refused(incomplete);
  }
  for(const [id,source,quality] of [['account_requests','cloudflare_graphql_workers','estimated'],
    ['account_queue_operations','cloudflare_graphql_queues','estimated'],['application_queue_operations','cloudflare_graphql_queues','estimated'],
    ['account_d1_rows_read','cloudflare_d1_database_insights','measured'],['application_d1_rows_written','cloudflare_graphql_d1','estimated'],
    ['account_log_bytes','cloudflare_observability_usage','estimated']]) {
    const v=inventedCapacity();Object.assign(row(v,id),{source,quality,coverage:'partial',used:1});assert.equal(check(v).counts.partialOrEstimated,1);
    row(v,id).coverage='complete';refused(v);
  }
  const v=inventedCapacity();Object.assign(row(v),{source:'cloudflare_graphql_workers',quality:'estimated',coverage:'partial',used:99998.1});
  refused(v,{},'risk_managed_capacity_known_pressure');row(v).used=99998;assert.equal(check(v).counts.partialOrEstimated,1);
  row(v).used=Number.MAX_SAFE_INTEGER;refused(v,{},'risk_managed_capacity_known_pressure');
});
test('captured time, exact role set, cohort forecast and version boundaries fail closed', () => {
  for(const mutate of [v=>v.quotas.pop(),v=>v.quotas[1]=structuredClone(v.quotas[0]),v=>delete v.quotas[0],v=>v.capturedAt=NOW+1,
    v=>v.capturedAt=NOW-hour-1,v=>v.capacityPolicy='measured_complete',v=>v.schemaVersion=1,v=>v.environment='production',v=>v.extra=true]) {
    const v=inventedCapacity();mutate(v);refused(v);
  }
  for(const extra of [{jobs:-1},{jobs:1.5},{jobs:Number.MAX_SAFE_INTEGER},{queueMultiplier:9},{queueMultiplier:10.5},
    {queueMultiplier:Number.MAX_SAFE_INTEGER},{now:undefined},{environment:'production'},{requireProof:'false'}]) refused(inventedCapacity(),extra);
  refused(inventedCapacity(),{queueMultiplier:11},'risk_managed_capacity_forecast_invalid');
  const v=inventedCapacity();row(v).plannedAdditional=0;refused(v,{},'risk_managed_capacity_forecast_invalid');
});
test('old staging v1 unchanged; explicit v2 stage only; paid production calibration still requires its exact strict v1', () => {
  const v2=inventedCapacity(), v1={schemaVersion:1,environment:'staging',capturedAt:NOW,quotas:v2.quotas.map(q=>({id:q.id,scope:q.scope,source:'cloudflare',
    observedAt:q.observedAt,windowStart:q.windowStart,windowEnd:q.windowEnd,used:q.used,plannedAdditional:q.plannedAdditional}))};
  assert.equal(validateHeadroom(v1,NOW,245),v1); unknown(row(v2));assert.equal(validateHeadroom(v2,NOW,245),v2);
  row(v1).used=null;assert.throws(()=>validateHeadroom(v1,NOW,245));row(v1).used=0;
  row(v1).windowEnd=NOW-hour-1;assert.throws(()=>validateHeadroom(v1,NOW,245));row(v1).windowEnd=NOW;
  v1.environment='production';assert.equal(validateCalibrationHeadroom(v1,NOW),v1);
  assert.throws(()=>validateHeadroom(v1,NOW,245));v2.environment='production';
  assert.throws(()=>validateCalibrationHeadroom(v2,NOW));assert.throws(()=>validateHeadroom(v2,NOW,245));
});
