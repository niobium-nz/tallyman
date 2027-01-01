import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { RETENTION_DELETE_AUDIT } from '../../src/worker/retention.ts';
import {
  deriveEpochTargetDigest, EPOCH_CLAIM_ID, EPOCH_CLOSED_ID, EPOCH_CLAIM_TYPE, EPOCH_CLOSED_TYPE,
  EPOCH_SUBJECT, EPOCH_ROWS_SQL, EPOCH_ROWS_PARAMS, evaluateOrdinaryEpochGuard, verifyOrdinaryEpochGuard
} from '../../scripts/gates/epoch-guard.mjs';

const target = Object.freeze({ environment: 'staging', accountId: '1'.repeat(32), workerName: 'tallyman-staging',
  workerTag: 'fictional-worker-tag', ownershipMarker: 'tallyman:v1:staging',
  databaseId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', queueId: '2'.repeat(32) });
const targetDigest = deriveEpochTargetDigest(target);
const hash = value => createHash('sha256').update(value).digest('hex');
const claim = {
  schemaVersion: 1, state: 'claimed', targetDigest, sourceCommit: 'a'.repeat(40), releaseRunId: '12345',
  releaseRunAttempt: '1', artifactDigest: 'b'.repeat(64), bytesDigest: 'c'.repeat(64),
  privateIntentDigest: 'd'.repeat(64), createdAt: 1000
};
function rows(claimPatch = {}, closedPatch = {}) {
  const c = { ...claim, ...claimPatch };
  const raw = JSON.stringify(c);
  const closed = { schemaVersion: 1, state: 'closed', targetDigest: c.targetDigest, sourceCommit: c.sourceCommit,
    releaseRunId: c.releaseRunId, releaseRunAttempt: c.releaseRunAttempt, artifactDigest: c.artifactDigest,
    bytesDigest: c.bytesDigest, claimDigest: hash(raw), privateClosureIntentDigest: 'e'.repeat(64),
    restorationReceiptDigest: 'f'.repeat(64), quiescenceReceiptDigest: '1'.repeat(64),
    ledgerReceiptDigest: '2'.repeat(64), createdAt: 2000, ...closedPatch };
  return [
    { id: EPOCH_CLAIM_ID, event_type: EPOCH_CLAIM_TYPE, subject_id: EPOCH_SUBJECT, created_at: c.createdAt, details_json: raw },
    { id: EPOCH_CLOSED_ID, event_type: EPOCH_CLOSED_TYPE, subject_id: EPOCH_SUBJECT, created_at: closed.createdAt, details_json: JSON.stringify(closed) }
  ];
}
const evaluate = (hold, records, input = target) => evaluateOrdinaryEpochGuard({ hold, target: input, rows: records });
test('resource-global digest pins exact owned staging identity, ignores object property order', () => {
  assert.equal(deriveEpochTargetDigest(Object.fromEntries(Object.entries(target).reverse())), targetDigest);
  assert.equal(targetDigest, hash(JSON.stringify(['tallyman-staging-gate-target-v1','staging',target.accountId,
    target.workerName,target.workerTag,target.ownershipMarker,target.databaseId,target.queueId])));
  for (const patch of [{ accountId: '3'.repeat(32) }, { workerTag: 'fictional-replaced-worker' },
    { databaseId: 'aaaaaaaa-bbbb-cccc-dddd-111111111111' }, { queueId: '4'.repeat(32) }])
    assert.notEqual(deriveEpochTargetDigest({ ...target, ...patch }), targetDigest);
});
test('service tag accepts the existing underscore alphabet but rejects malformed ends', () => {
  const underscored = { ...target, workerTag: 'fictional_worker-tag' };
  const derived = deriveEpochTargetDigest(underscored);
  assert.notEqual(derived, targetDigest);
  assert.deepEqual(evaluate('closed-v1', rows({ targetDigest: derived }), underscored),
    { state: 'closed', ordinaryAdmission: true });
  for (const workerTag of ['fictional_worker-tag\n', 'fictional_worker-tag\r', 'fictional_worker-tag\r\n',
    'fictional_worker-tag\u2028', 'fictional_worker-tag\u2029', 'fictional_worker-tag ', 'fictional_worker.tag'])
    assert.throws(() => deriveEpochTargetDigest({ ...target, workerTag }), { code: 'epoch_target_invalid' });
});
test('reject production, invalid/name/marker, malformed IDs and arbitrary source/run/epoch fields', () => {
  for (const patch of [{ environment: 'production' }, { workerName: 'tallyman-production' },
    { ownershipMarker: 'tallyman:v1:production' }, { accountId: 'abc' }, { databaseId: 'abc' },
    { queueId: 'abc' }, { workerTag: 'x' }, { accountId: target.accountId + '\n' },
    { sourceCommit: claim.sourceCommit }, { runId: '123' }, { epoch: 'new' }, { now: 100 }])
    assert.throws(() => deriveEpochTargetDigest({ ...target, ...patch }), { code: 'epoch_target_invalid' });
});
test('unclaimed requires exact empty rows; closed requires exact matching pair and returns categorical status only', () => {
  const unclaimed = evaluate('unclaimed-v1', []);
  const closed = evaluate('closed-v1', rows().reverse());
  assert.deepEqual(unclaimed, { state: 'unclaimed', ordinaryAdmission: true });
  assert.deepEqual(closed, { state: 'closed', ordinaryAdmission: true });
  assert.ok(Object.isFrozen(closed));
  assert.throws(() => evaluate('unclaimed-v1', rows()), { code: 'epoch_unclaimed_conflict' });
  for (const single of rows()) assert.throws(() => evaluate('unclaimed-v1', [single]), { code: 'epoch_unclaimed_conflict' });
});
test('external held or unknown blocks before target and D1; rewind and closed without rows do not allow ordinary work', async () => {
  for (const hold of ['held-v1', undefined, null, '', 'clear', 'unclaimed-v1\n', 'closed', 'HELD-V1', true]) {
    let calls = 0;
    await assert.rejects(verifyOrdinaryEpochGuard({ hold, target: {}, query: async () => { calls++; return []; } }),
      { code: hold === 'held-v1' ? 'epoch_held' : 'epoch_hold_unverified' });
    assert.equal(calls, 0);
    assert.throws(() => evaluate(hold, []), { code: hold === 'held-v1' ? 'epoch_held' : 'epoch_hold_unverified' });
  }
  assert.throws(() => evaluate('closed-v1', []), { code: 'epoch_closed_pair_missing' });
  for (const row of rows()) assert.throws(() => evaluate('closed-v1', [row]), { code: 'epoch_closed_pair_missing' });
});
test('orphan, duplicate, extra and malformed rows cannot be treated as absent or closed', () => {
  const [a, b] = rows();
  for (const records of [undefined, null, {}, [a,b,{...a,id:'extra'}]])
    assert.throws(() => evaluate('closed-v1', records), { code: 'epoch_rows_invalid' });
  for (const records of [[a,a], [b,b], [a,{...b,id:'other'}], [null,b]])
    assert.throws(() => evaluate('closed-v1', records), { code: 'epoch_closed_pair_invalid' });
  for (const patch of [{ event_type: 'other' }, { subject_id: 'other' }, { created_at: -1 }, { details_json: '{bad' },
    { details_json: ' ' + a.details_json }, { details_json: a.details_json.replace('"schemaVersion":1','"schemaVersion":1,"schemaVersion":1') },
    { details_json: 'x'.repeat(8193) }, { extra: true }])
    assert.throws(() => evaluate('closed-v1', [{ ...a, ...patch }, b]), { code: 'epoch_record_invalid' });
});
test('strict claim schema and exact target binding reject wrong source, run, artifact types and extra keys', () => {
  for (const patch of [{ state: 'open' }, { schemaVersion: 2 }, { targetDigest: '0'.repeat(64) },
    { sourceCommit: 'a'.repeat(40)+'\n' }, { releaseRunId: '01' }, { releaseRunAttempt: 1 },
    { artifactDigest: null }, { bytesDigest: 'x' }, { createdAt: 0 }, { privateIntentDigest: undefined },
    { extra: 'unexpected' }])
    assert.throws(() => evaluate('closed-v1', rows(patch)), { code: 'epoch_record_invalid' });
  assert.throws(() => evaluate('closed-v1', rows(), { ...target, workerTag: 'fictional-new-tag' }), { code: 'epoch_record_invalid' });
});
test('closure cannot relabel artifact, source, run, claim digest or go backward', () => {
  for (const patch of [{ sourceCommit: '0'.repeat(40) }, { releaseRunId: '999' }, { releaseRunAttempt: '2' },
    { artifactDigest: '0'.repeat(64) }, { bytesDigest: '0'.repeat(64) },
    { claimDigest: '0'.repeat(64) }, { createdAt: 999 }])
    assert.throws(() => evaluate('closed-v1', rows({}, patch)), { code: 'epoch_closed_pair_mismatch' });
  assert.throws(() => evaluate('closed-v1', rows({}, { targetDigest: '0'.repeat(64) })), { code: 'epoch_record_invalid' });
});
test('every independent private receipt digest is required; no closure success inferred from a flag', () => {
  for (const key of ['privateClosureIntentDigest','restorationReceiptDigest','quiescenceReceiptDigest','ledgerReceiptDigest']) {
    assert.throws(() => evaluate('closed-v1', rows({}, { [key]: 'unverified' })), { code: 'epoch_receipt_invalid' });
    assert.throws(() => evaluate('closed-v1', rows({}, { [key]: undefined })), { code: 'epoch_record_invalid' });
  }
  assert.throws(() => evaluate('closed-v1', rows({ privateIntentDigest: 'unverified' })), { code: 'epoch_receipt_invalid' });
  assert.throws(() => evaluate('closed-v1', rows({}, { accepted: true })), { code: 'epoch_record_invalid' });
});
test('async guard calls only fixed bounded SELECT with fixed params, no writes, no target values', async () => {
  const calls = [];
  const result = await verifyOrdinaryEpochGuard({ hold: 'closed-v1', target, query: async (sql, params) => {
    calls.push({ sql, params }); return rows();
  } });
  assert.deepEqual(result, { state: 'closed', ordinaryAdmission: true });
  assert.deepEqual(calls, [{ sql: EPOCH_ROWS_SQL, params: [...EPOCH_ROWS_PARAMS] }]);
  assert.match(calls[0].sql, /^SELECT id,event_type,subject_id,created_at,details_json FROM audit_events/);
  assert.match(calls[0].sql, /ORDER BY id LIMIT 3$/);
  assert.doesNotMatch(calls[0].sql, /UPDATE|INSERT|DELETE|PRAGMA|;/i);
  assert.ok(!JSON.stringify(calls).includes(target.accountId));
  assert.ok(!JSON.stringify(calls).includes(target.databaseId));
  assert.deepEqual(await verifyOrdinaryEpochGuard({ hold: 'unclaimed-v1', target, query: async () => [] }),
    { state: 'unclaimed', ordinaryAdmission: true });
});
test('query transport/schema denial missing response and malformed target all fail closed, no retry', async () => {
  let calls = 0;
  await assert.rejects(verifyOrdinaryEpochGuard({ hold: 'unclaimed-v1', target, query: async () => { calls++; throw new Error('fictional missing audit_events'); } }),
    { code: 'epoch_rows_unavailable' });
  assert.equal(calls, 1);
  await assert.rejects(verifyOrdinaryEpochGuard({ hold: 'unclaimed-v1', target, query: async () => undefined }), { code: 'epoch_rows_invalid' });
  await assert.rejects(verifyOrdinaryEpochGuard({ hold: 'unclaimed-v1', target: {}, query: async () => { calls++; return []; } }), { code: 'epoch_target_invalid' });
  assert.equal(calls, 1);
});
test('caller cannot replace target identity during awaited read', async () => {
  const mutable = { ...target };
  const other = { ...target, workerTag: 'fictional-changed-worker' };
  const otherRows = rows({ targetDigest: deriveEpochTargetDigest(other) });
  await assert.rejects(verifyOrdinaryEpochGuard({ hold: 'closed-v1', target: mutable,
    query: async () => { mutable.workerTag = other.workerTag; return otherRows; } }), { code: 'epoch_record_invalid' });
});
test('claim and closed event types are outside current explicit ephemeral audit allowlist', async () => {
  const source = await readFile(new URL('../../src/worker/retention.ts', import.meta.url), 'utf8');
  const operations = await readFile(new URL('../../src/worker/operations.ts', import.meta.url), 'utf8');
  const ephemeral = source.match(/const EPHEMERAL_AUDIT = "([^"]+)"/)?.[1];
  assert.ok(ephemeral);
  assert.match(operations, /prepare\(RETENTION_DELETE_AUDIT\)/);
  assert.ok(RETENTION_DELETE_AUDIT.includes(ephemeral));
  assert.ok(!RETENTION_DELETE_AUDIT.includes(EPOCH_CLAIM_TYPE));
  assert.ok(!RETENTION_DELETE_AUDIT.includes(EPOCH_CLOSED_TYPE));
  assert.ok(!ephemeral.includes(EPOCH_CLAIM_TYPE));
  assert.ok(!ephemeral.includes(EPOCH_CLOSED_TYPE));
});
