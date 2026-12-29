import { afterEach, expect, it, vi } from 'vitest';
import { TallymanRepository } from '../../src/db/repository';
import { LOST_HINT_ARM_EVENT, LOST_HINT_DROP_EVENT, LOST_HINT_ACK_EVENT, lostHintArmId, lostHintDropId, lostHintAckId,
  parseLostHintArm, type LostHintArm } from '../../src/db/lost-hint';
import { consumeBatch } from '../../src/worker/consumer';
import { dispatchPending } from '../../src/worker/dispatcher';
import type { Env, JobMessage } from '../../src/worker/env';
import type { QueueWorkloadEvent } from '../../src/worker/queue-workload';
import { configFixture } from '../db/fixtures';
import { SqliteD1 } from '../db/sqlite-d1';

const NOW = Date.parse('2027-01-06T00:00:00Z') / 1000;
const instances: SqliteD1[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); for (const db of instances.splice(0)) db.sqlite.close(); });
async function setup() {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW * 1000);
  const db = new SqliteD1(); instances.push(db);
  const repository = new TallymanRepository(db.asD1()), config = configFixture();
  config.keywords = ['synthetic']; config.grid.excludedPointIndexes = Array.from({ length: 48 }, (_, i) => i + 1);
  await repository.importConfig(config, { id: 'fixture-config', revision: 1, sourceCommit: 'a'.repeat(40), createdAt: NOW - 10 });
  await repository.setBusinessEnabled(config.business.id, true, NOW - 5); await repository.setPaused(false, 'synthetic', NOW - 5);
  await repository.admitScan({ id: 'fixture-scan', businessId: config.business.id, configId: 'fixture-config',
    scheduleSlot: 'manual:fixture', scheduledAt: NOW, now: NOW, hardEnabled: true, phase: 'development',
    mode: { kind: 'calibration', approvalId: 'fixture', budgetMonth: '2027-01' } });
  const queued: JobMessage[] = [];
  const env: Env = { DB: db.asD1(), JOBS: { sendBatch: vi.fn(async (messages: Iterable<{ body: JobMessage }>) => {
    queued.push(...Array.from(messages, item => item.body));
  }) } as unknown as Queue<JobMessage>, ASSETS: {} as Fetcher, ENVIRONMENT: 'staging', PROVIDER_MODE: 'fixture',
  FIXTURE_SCENARIO: 'oversized', LOCAL_IDENTITY: 'false', SCANS_ENABLED: 'true', APPLICATION_VERSION: 'a'.repeat(40),
  ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com', ACCESS_AUDIENCE: 'synthetic', STAGING_BENCHMARK_UNTIL: String(NOW + 20000) };
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No external calls permitted'));
  expect(await dispatchPending(repository, env, NOW)).toBe(1);
  const original = queued[0]!; if (original.version !== 2) throw new Error('Expected actual v2 dispatch');
  const preparedApprovalId = 'staging-fixture-probe-oversized';
  const arm: LostHintArm = { schemaVersion: 1, runId: 'probe', stage: 'oversized', preparedApprovalId,
    activationApprovalId: `${preparedApprovalId}-activated`, profileJournalId: 'staging-fixture-profile-probe-oversized',
    commit: env.APPLICATION_VERSION, artifactDigest: 'b'.repeat(64), bytesDigest: 'c'.repeat(64),
    sourceVersion: '00000000-0000-4000-8000-000000000001', activatedVersion: '00000000-0000-4000-8000-000000000002',
    fixtureScenario: 'oversized', jobId: original.jobId, scanId: original.scanId, publicationId: original.publicationId,
    publishedAt: NOW, armedAt: NOW + 1, until: NOW + 10000 };
  const armId = lostHintArmId(preparedApprovalId);
  const insertArm = () => db.sqlite.prepare(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
    SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM jobs WHERE id=? AND state='pending' AND paid_attempts=0 AND claim_token IS NULL AND lease_until IS NULL)`)
    .run(armId, LOST_HINT_ARM_EVENT, preparedApprovalId, arm.armedAt, JSON.stringify(arm), arm.jobId).changes;
  const record = (id: string) => db.sqlite.prepare('SELECT * FROM audit_events WHERE id=?').get(id);
  const job = () => db.sqlite.prepare('SELECT * FROM jobs WHERE id=?').get(arm.jobId)!;
  const events = () => output.mock.calls.map(call => JSON.parse(String(call[0])) as QueueWorkloadEvent);
  vi.setSystemTime((NOW + 2) * 1000);
  return { db, repository, env, queued, original, arm, armId, insertArm, record, job, events, output, fetcher };
}
function delivery(body: JobMessage, onAck?: () => void) {
  const message = { body, ack: vi.fn(onAck), retry: vi.fn() };
  return { message, batch: { messages: [message] } as unknown as MessageBatch<JobMessage> };
}

it('records intent before ack, durable pending state after ack, and only then the correlated completion', async () => {
  const f = await setup(); expect(f.insertArm()).toBe(1);
  const event = delivery(f.original, () => {
    expect(f.record(lostHintDropId(f.armId))).toBeTruthy();
    expect(f.record(lostHintAckId(f.armId))).toBeUndefined();
    expect(f.events()).toHaveLength(0);
  });
  await consumeBatch(event.batch, f.env, { repository: f.repository });
  expect(event.message.ack).toHaveBeenCalledOnce(); expect(event.message.retry).not.toHaveBeenCalled();
  expect(f.job()).toMatchObject({ state: 'pending', paid_attempts: 0, claim_token: null, lease_until: null, last_enqueued_at: NOW });
  const drop = JSON.parse(String(f.record(lostHintDropId(f.armId))!.details_json));
  const ack = JSON.parse(String(f.record(lostHintAckId(f.armId))!.details_json));
  const completed = f.events()[0]!;
  expect(completed).toMatchObject({ event: 'tallyman_queue_workload', schemaVersion: 1, profile: 'oversized',
    applicationVersion: f.env.APPLICATION_VERSION, benchmarkUntil: NOW + 20000, at: NOW + 2,
    kind: 'loss_probe_ack', completed: true, batchSize: 1, jobId: f.arm.jobId, scanId: f.arm.scanId,
    publicationId: f.arm.publicationId, deliveryId: drop.deliveryId, attemptId: null, armId: f.armId,
    dropId: lostHintDropId(f.armId), ackId: lostHintAckId(f.armId), providerCalls: 0, outcomeSaved: false,
    resultState: null, errorCode: null, reason: null });
  expect(ack).toEqual({ schemaVersion: 1, armId: f.armId, dropId: lostHintDropId(f.armId),
    publicationId: f.arm.publicationId, deliveryId: drop.deliveryId, token: drop.token, ackedAt: NOW + 2 });
  expect(JSON.parse(String(f.record(drop.deliveryId)!.details_json))).toEqual({ estimatedOps: 2, publicationId: f.arm.publicationId });
  expect(f.fetcher).not.toHaveBeenCalled();
});

it('ordinary one-hour republication completes exactly one real oversized adapter attempt; originals remain ack-only after deadline and terminal state', async () => {
  const f = await setup(); f.insertArm();
  await consumeBatch(delivery(f.original).batch, f.env, { repository: f.repository });
  expect(await dispatchPending(f.repository, f.env, NOW + 3599)).toBe(0);
  expect(await dispatchPending(f.repository, f.env, NOW + 3600)).toBe(1);
  vi.setSystemTime((NOW + 3601) * 1000);
  const later = f.queued[1]!;
  await consumeBatch(delivery(later).batch, f.env, { repository: f.repository });
  expect(f.job()).toMatchObject({ state: 'unknown', paid_attempts: 1, started_at: NOW + 3601, error_code: 'response_too_large' });
  const paid = f.events().at(-1)!;
  expect(paid).toMatchObject({ kind: 'provider_result', completed: true, providerCalls: 1, outcomeSaved: true,
    resultState: 'unknown', errorCode: 'response_too_large', attemptId: f.job().claim_token });
  expect(paid.publicationId).not.toBe(f.original.publicationId);
  vi.setSystemTime((f.arm.until + 1) * 1000);
  await consumeBatch(delivery(f.original).batch, f.env, { repository: f.repository });
  expect(f.events().at(-1)).toMatchObject({ kind: 'suppressed_original_ack', completed: true, providerCalls: 0,
    outcomeSaved: false, attemptId: null, resultState: null, errorCode: null, armId: f.armId });
  await consumeBatch(delivery(later).batch, f.env, { repository: f.repository });
  expect(f.events().at(-1)).toMatchObject({ kind: 'terminal_ack', providerCalls: 0, outcomeSaved: false,
    attemptId: null, resultState: null, errorCode: null });
  expect(f.job().paid_attempts).toBe(1);
  expect(f.db.sqlite.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get()!.n).toBe(2500);
  expect(f.fetcher).not.toHaveBeenCalled();
});

it('concurrent original duplicates elect one intent owner and one post-ack observation', async () => {
  const f = await setup(); f.insertArm();
  const a = delivery(f.original), b = delivery(f.original);
  await Promise.all([consumeBatch(a.batch, f.env, { repository: f.repository }), consumeBatch(b.batch, f.env, { repository: f.repository })]);
  expect(a.message.ack).toHaveBeenCalledOnce(); expect(b.message.ack).toHaveBeenCalledOnce();
  expect(f.events().map(value => value.kind).sort()).toEqual(['loss_probe_ack', 'suppressed_original_ack']);
  expect(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM audit_events WHERE event_type IN (?,?)').get(LOST_HINT_DROP_EVENT, LOST_HINT_ACK_EVENT)!.n).toBe(2);
  expect(f.job()).toMatchObject({ state: 'pending', paid_attempts: 0 });
});

it('arm winning after the consumer read still atomically blocks claim and takes the ack-only branch', async () => {
  const f = await setup();
  const claim = f.repository.claimPublishedJob.bind(f.repository);
  vi.spyOn(f.repository, 'claimPublishedJob').mockImplementation(async (...args) => { expect(f.insertArm()).toBe(1); return claim(...args); });
  await consumeBatch(delivery(f.original).batch, f.env, { repository: f.repository });
  expect(f.events().at(-1)?.kind).toBe('loss_probe_ack');
  expect(f.job()).toMatchObject({ state: 'pending', paid_attempts: 0, claim_token: null });
});

it('claim winning first prevents the guarded arm, and the arm guard rejects original/legacy/early/unconfirmed later publications', async () => {
  const f = await setup();
  expect(await f.repository.claimPublishedJob(f.arm.jobId, crypto.randomUUID(), NOW + 2, f.arm.publicationId)).toBeTruthy();
  expect(f.insertArm()).toBe(0);
  const g = await setup(); g.insertArm();
  for (const publicationId of [null, g.arm.publicationId, crypto.randomUUID()]) {
    expect(await g.repository.claimPublishedJob(g.arm.jobId, crypto.randomUUID(), g.arm.until + 1, publicationId)).toBeNull();
  }
  const early = crypto.randomUUID(), intent = crypto.randomUUID();
  const add = g.db.sqlite.prepare("INSERT INTO audit_events VALUES(?,'queue_publication',?,?,?)");
  add.run(early, g.arm.jobId, NOW + 3599, JSON.stringify({ estimatedOps: 3, status: 'published' }));
  add.run(intent, g.arm.jobId, NOW + 3600, JSON.stringify({ estimatedOps: 3, status: 'intent' }));
  for (const publicationId of [early, intent]) expect(await g.repository.claimPublishedJob(g.arm.jobId, crypto.randomUUID(), NOW + 3601, publicationId)).toBeNull();
  g.db.sqlite.prepare('UPDATE audit_events SET details_json=? WHERE id=?').run(JSON.stringify({ estimatedOps: 3, status: 'published' }), intent);
  expect(await g.repository.claimPublishedJob(g.arm.jobId, crypto.randomUUID(), NOW + 3601, intent)).toBeTruthy();
});

it('legacy armed messages and originals under changed profile, commit or first-drop deadline cannot reach the provider', async () => {
  const f = await setup(); f.insertArm();
  const legacy: JobMessage = { version: 1, jobId: f.arm.jobId, scanId: f.arm.scanId };
  await consumeBatch(delivery(legacy).batch, f.env, { repository: f.repository });
  expect(f.events().at(-1)).toMatchObject({ kind: 'suppressed_legacy_ack', completed: false, providerCalls: 0 });
  for (const env of [{ ...f.env, FIXTURE_SCENARIO: 'near_limit' as const }, { ...f.env, APPLICATION_VERSION: 'd'.repeat(40) }]) {
    await consumeBatch(delivery(f.original).batch, env, { repository: f.repository });
    expect(f.events().at(-1)?.kind).toBe('suppressed_original_ack');
  }
  vi.setSystemTime((f.arm.until + 1) * 1000);
  await consumeBatch(delivery(f.original).batch, f.env, { repository: f.repository });
  expect(f.events().at(-1)?.kind).toBe('suppressed_original_ack');
  expect(f.record(lostHintDropId(f.armId))).toBeUndefined(); expect(f.job().paid_attempts).toBe(0);
});

it.each(['before', 'after'] as const)('ambiguous %s-commit drop write acknowledges safely but cannot manufacture post-ack evidence', async point => {
  const f = await setup(); f.insertArm();
  const begin = f.repository.beginLostHintDrop.bind(f.repository);
  const spy = vi.spyOn(f.repository, 'beginLostHintDrop').mockImplementation(async (...args) => {
    if (point === 'after') await begin(...args); throw new Error('synthetic ambiguous D1 result');
  });
  const delivered = delivery(f.original); await consumeBatch(delivered.batch, f.env, { repository: f.repository });
  expect(delivered.message.ack).toHaveBeenCalledOnce(); expect(delivered.message.retry).not.toHaveBeenCalled();
  expect(f.events().at(-1)).toMatchObject({ kind: 'other_ack', completed: false, reason: 'drop_intent_unverified' });
  expect(f.record(lostHintAckId(f.armId))).toBeUndefined(); expect(f.job().paid_attempts).toBe(0);
  spy.mockRestore();
  if (point === 'after') {
    await consumeBatch(delivery(f.original).batch, f.env, { repository: f.repository });
    expect(f.events().at(-1)?.kind).toBe('suppressed_original_ack');
    expect(f.record(lostHintAckId(f.armId))).toBeUndefined();
  }
});

it('a thrown ack leaves the intent but never a post-ack marker or qualifying completion', async () => {
  const f = await setup(); f.insertArm();
  const event = delivery(f.original, () => { throw new Error('synthetic ack failure'); });
  await consumeBatch(event.batch, f.env, { repository: f.repository });
  expect(f.record(lostHintDropId(f.armId))).toBeTruthy(); expect(f.record(lostHintAckId(f.armId))).toBeUndefined();
  expect(f.events().at(-1)).toMatchObject({ kind: 'retry', completed: false, providerCalls: 0 });
  await consumeBatch(delivery(f.original).batch, f.env, { repository: f.repository });
  expect(f.events().at(-1)?.kind).toBe('suppressed_original_ack'); expect(f.job().paid_attempts).toBe(0);
});

it('a committed post-ack marker with a lost database response still cannot fabricate a verified console completion', async () => {
  const f = await setup(); f.insertArm();
  const observe = f.repository.recordLostHintAck.bind(f.repository);
  vi.spyOn(f.repository, 'recordLostHintAck').mockImplementation(async (...args) => {
    await observe(...args); throw new Error('synthetic lost post-commit response');
  });
  const delivered = delivery(f.original);
  await consumeBatch(delivered.batch, f.env, { repository: f.repository });
  expect(delivered.message.ack).toHaveBeenCalledOnce(); expect(delivered.message.retry).not.toHaveBeenCalled();
  expect(f.record(lostHintAckId(f.armId))).toBeTruthy();
  expect(f.events().at(-1)).toMatchObject({ kind: 'other_ack', completed: false, ackId: null });
  await consumeBatch(delivery(f.original).batch, f.env, { repository: f.repository });
  expect(f.events().at(-1)?.kind).toBe('suppressed_original_ack');
  expect(f.events().some(value => value.kind === 'loss_probe_ack')).toBe(false);
  expect(f.job().paid_attempts).toBe(0);
});

it('expiry observed after the drop-intent write permits ack but starts no post-ack database operation', async () => {
  const f = await setup(); f.insertArm();
  const begin = f.repository.beginLostHintDrop.bind(f.repository), observe = vi.spyOn(f.repository, 'recordLostHintAck');
  vi.spyOn(f.repository, 'beginLostHintDrop').mockImplementation(async (...args) => {
    const result = await begin(...args); vi.setSystemTime(Number(f.env.STAGING_BENCHMARK_UNTIL) * 1000); return result;
  });
  const delivered = delivery(f.original);
  await consumeBatch(delivered.batch, f.env, { repository: f.repository });
  expect(delivered.message.ack).toHaveBeenCalledOnce(); expect(delivered.message.retry).not.toHaveBeenCalled();
  expect(f.record(lostHintDropId(f.armId))).toBeTruthy(); expect(observe).not.toHaveBeenCalled();
  expect(f.events().at(-1)).toMatchObject({ kind: 'other_ack', completed: false, reason: 'benchmark_expired' });
});

it.each(['pause', 'recovery', 'error', 'expiry'] as const)('post-ack %s cannot produce the durable pending observation or a fake success', async change => {
  const f = await setup(); f.insertArm();
  const observer = vi.spyOn(f.repository, 'recordLostHintAck');
  if (change === 'error') observer.mockRejectedValue(new Error('synthetic write failure'));
  const delivered = delivery(f.original, () => {
    if (change === 'pause') f.db.sqlite.prepare("UPDATE operational_control SET scans_paused=1 WHERE id=1").run();
    if (change === 'recovery') f.db.sqlite.prepare("UPDATE recovery_control SET active=1 WHERE id=1").run();
    if (change === 'expiry') vi.setSystemTime(Number(f.env.STAGING_BENCHMARK_UNTIL) * 1000);
  });
  await consumeBatch(delivered.batch, f.env, { repository: f.repository });
  expect(delivered.message.ack).toHaveBeenCalledOnce(); expect(delivered.message.retry).not.toHaveBeenCalled();
  expect(f.record(lostHintAckId(f.armId))).toBeUndefined();
  expect(f.events().at(-1)).toMatchObject({ kind: 'other_ack', completed: false, providerCalls: 0 });
  if (change === 'expiry') expect(observer).not.toHaveBeenCalled();
});

it('later real claim between ack and observation prevents any claim of pending post-ack state', async () => {
  const f = await setup(); f.insertArm(); vi.setSystemTime((NOW + 3601) * 1000);
  await dispatchPending(f.repository, f.env, NOW + 3600);
  const later = f.queued[1]!; if (later.version !== 2) throw new Error('Expected v2');
  const observe = f.repository.recordLostHintAck.bind(f.repository);
  vi.spyOn(f.repository, 'recordLostHintAck').mockImplementation(async (...args) => {
    expect(await f.repository.claimPublishedJob(f.arm.jobId, crypto.randomUUID(), NOW + 3601, later.publicationId)).toBeTruthy();
    return observe(...args);
  });
  await consumeBatch(delivery(f.original).batch, f.env, { repository: f.repository });
  expect(f.events().at(-1)).toMatchObject({ kind: 'other_ack', completed: false, reason: 'post_ack_pending_unverified' });
  expect(f.record(lostHintAckId(f.armId))).toBeUndefined(); expect(f.job()).toMatchObject({ state: 'claimed', paid_attempts: 0 });
});

it('test-injected collection is never classified as a full adapter workload', async () => {
  const f = await setup();
  await consumeBatch(delivery(f.original).batch, f.env, { repository: f.repository, collect: async () => ({
    state: 'unknown', outcome: null, rank: null, errorCode: 'response_too_large', providerTaskId: null, providerStatusCode: null,
    observedAt: null, actualCostMicrousd: null, organicCount: 0, pauseCollection: false, pauseReason: null,
  }) });
  expect(f.events().at(-1)).toMatchObject({ kind: 'other_ack', completed: false, providerCalls: 0,
    outcomeSaved: true, reason: 'test_injected_transport' });
});

it('production keeps the existing claim path and adds no arm reads or staging console output', async () => {
  const f = await setup(), readArm = vi.spyOn(f.repository, 'getLostHintArm'), claim = vi.spyOn(f.repository, 'claimPublishedJob');
  const env: Env = { ...f.env, ENVIRONMENT: 'production', PROVIDER_MODE: 'live', DATAFORSEO_APIKEY_BASE64: btoa('synthetic:only') };
  delete env.FIXTURE_SCENARIO; delete env.STAGING_BENCHMARK_UNTIL;
  await consumeBatch(delivery(f.original).batch, env, { repository: f.repository, collect: async () => ({
    state: 'unknown', outcome: null, rank: null, errorCode: 'transport_error', providerTaskId: null, providerStatusCode: null,
    observedAt: null, actualCostMicrousd: null, organicCount: 0, pauseCollection: false, pauseReason: null,
  }) });
  expect(readArm).not.toHaveBeenCalled(); expect(claim).not.toHaveBeenCalled(); expect(f.events()).toHaveLength(0);
  expect(f.fetcher).not.toHaveBeenCalled();
});

it('closed shared arm parsing and raw marker guards reject changed authorization', async () => {
  const f = await setup(); expect(parseLostHintArm(f.arm)).toEqual(f.arm);
  for (const alter of [{ extra: 1 }, { fixtureScenario: 'ranked' }, { publicationId: 'missing' }, { until: f.arm.armedAt }, { runId: undefined }])
    expect(() => parseLostHintArm({ ...f.arm, ...alter })).toThrow('invalid_lost_hint_arm');
  f.insertArm(); const record = await f.repository.getLostHintArm(f.arm.jobId); expect(record).toBeTruthy();
  f.db.sqlite.prepare('UPDATE audit_events SET details_json=? WHERE id=?').run(JSON.stringify({ ...f.arm, until: f.arm.until + 1 }), f.armId);
  expect(await f.repository.beginLostHintDrop(record!, crypto.randomUUID(), crypto.randomUUID(), NOW + 2)).toBeNull();
});
