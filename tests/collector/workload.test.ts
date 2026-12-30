import { afterEach, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import worker from '../../src/worker';
import { TallymanRepository } from '../../src/db/repository';
import type { Env, JobMessage } from '../../src/worker/env';
import { maintainCollector } from '../../src/worker/maintenance';
import { OPERATIONS_CRON, runCron, runScheduled } from '../../src/worker/scheduler';
import { emptyWorkloadCounts, type ScheduledWorkloadEvent } from '../../src/worker/scheduled-workload';
import { configFixture } from '../db/fixtures';
import { SqliteD1 } from '../db/sqlite-d1';

const NOW = Date.parse('2027-01-05T23:00:00Z') / 1000, CRON = '*/15 * * * *';
const opened: SqliteD1[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of opened.splice(0)) db.sqlite.close(); });
function environment(db: SqliteD1, changes: Partial<Env> = {}): Env {
  return { DB: db.asD1(), JOBS: { sendBatch: vi.fn(async () => {}) } as unknown as Queue<JobMessage>,
    ASSETS: { fetch: vi.fn() } as unknown as Fetcher, ENVIRONMENT: 'local', PROVIDER_MODE: 'fixture', LOCAL_IDENTITY: 'true',
    SCANS_ENABLED: 'true', APPLICATION_VERSION: 'private-version-not-for-log', ...changes };
}
async function setup(points = 27) {
  const db = new SqliteD1(); opened.push(db); const repository = new TallymanRepository(db.asD1());
  const config = configFixture(); config.keywords = ['private synthetic phrase'];
  config.grid.excludedPointIndexes = Array.from({ length: 49 - points }, (_, index) => index + points);
  await repository.importConfig(config, { id: 'private-config', revision: 1, sourceCommit: 'abcdef123456', createdAt: NOW - 10 });
  await repository.setBusinessEnabled(config.business.id, true, NOW - 5);
  await repository.setPaused(false, 'private test reason', NOW - 5);
  await repository.activateConfig({ businessId: config.business.id, configId: 'private-config', nextSlot: '2027-01-06', nextDueAt: NOW, now: NOW - 1 });
  return { db, repository, env: environment(db) };
}
const controller = (cron = CRON) => ({ cron } as ScheduledController);
const logs = () => vi.spyOn(console, 'log').mockImplementation(() => {});
const event = (log: ReturnType<typeof logs>, index: number): ScheduledWorkloadEvent => log.mock.calls.map(call=>JSON.parse(String(call[0]))).filter(v=>v.event==='tallyman_scheduled_workload')[index] as ScheduledWorkloadEvent;
function staging(env: Env): Env {
  return { ...env, ENVIRONMENT: 'staging', LOCAL_IDENTITY: 'false', ACCESS_ISSUER: 'https://private.cloudflareaccess.com',
    ACCESS_AUDIENCE: 'private-audience', STAGING_BENCHMARK_UNTIL: String(NOW + 600) };
}

it('emits one closed privacy-safe event per successful invocation with actual 25, 2, then idle publications', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
  const f = await setup(), log = logs(), outbound = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
  for (let tick = 0; tick < 3; tick++) await worker.scheduled(controller(), f.env);
  expect(log).toHaveBeenCalledTimes(3);
  expect([0, 1, 2].map(index => event(log, index).counts.publishedJobs)).toEqual([25, 2, 0]);
  expect([0, 1, 2].map(index => event(log, index).status)).toEqual(['worked', 'worked', 'idle']);
  for (let index = 0; index < 3; index++) {
    const value = event(log, index);
    expect(Object.keys(value).sort()).toEqual(['branch', 'completed', 'counts', 'event', 'schemaVersion', 'status']);
    expect(Object.keys(value.counts).sort()).toEqual(Object.keys(emptyWorkloadCounts()).sort());
    expect(value).toMatchObject({ event: 'tallyman_scheduled_workload', schemaVersion: 1, branch: 'collector', completed: true });
    expect(value.counts).toEqual({ ...emptyWorkloadCounts(), publishedJobs: [25, 2, 0][index] });
    expect(log.mock.calls[index]).toHaveLength(1);
    expect(String(log.mock.calls[index]![0])).not.toMatch(/private|fixture-business|phrase|requestId|invocationId|versionId|account|keyword|config/);
  }
  expect(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='queue_publication' AND json_extract(details_json,'$.status')='published'").get()!.n).toBe(27);
  expect(outbound).not.toHaveBeenCalled();
});

it('reports actual bounded unpaid recovery and stale paid transitions without assuming every selected job changed', async () => {
  const wall = vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000), f = await setup();
  await runScheduled(f.env, { now: NOW, repository: f.repository });
  const ids = f.db.sqlite.prepare('SELECT id FROM jobs ORDER BY id').all().map(row => String(row.id));
  for (let index = 0; index < 26; index++) expect(await f.repository.claimJob(ids[index]!, `token-${index}`, NOW)).not.toBeNull();
  expect(await f.repository.claimJob(ids[26]!, 'paid-token', NOW)).not.toBeNull();
  expect(await f.repository.startPaidAttempt(ids[26]!, 'paid-token', NOW, true)).not.toBeNull();
  await f.repository.setPaused(true, 'test pause', NOW);
  const log = logs(), paused = { ...f.env, SCANS_ENABLED: 'false' };
  wall.mockReturnValue((NOW + 121) * 1000); await worker.scheduled(controller(), paused);
  expect(event(log, 0).counts).toEqual({ ...emptyWorkloadCounts(), unpaidClaimsRecovered: 25, paidClaimsUnknown: 1 });
  expect(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='claim_recovered'").get()!.n).toBe(25);
  expect(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state='unknown' AND paid_attempts=1").get()!.n).toBe(1);
  wall.mockReturnValue((NOW + 122) * 1000); await worker.scheduled(controller(), paused);
  expect(event(log, 1).counts).toEqual({ ...emptyWorkloadCounts(), unpaidClaimsRecovered: 1 });
  expect(log).toHaveBeenCalledTimes(2);
});

it('reports actual deadline cancellations and paid unknown rows from the completed deadline batch', async () => {
  const wall = vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000), f = await setup(5);
  await runScheduled(f.env, { now: NOW, repository: f.repository });
  const id = String(f.db.sqlite.prepare('SELECT id FROM jobs ORDER BY id LIMIT 1').get()!.id);
  expect(await f.repository.claimJob(id, 'paid-at-deadline', NOW + 86399)).not.toBeNull();
  expect(await f.repository.startPaidAttempt(id, 'paid-at-deadline', NOW + 86399, true)).not.toBeNull();
  await f.repository.setPaused(true, 'test pause', NOW + 86399);
  wall.mockReturnValue((NOW + 86400) * 1000); const log = logs();
  await worker.scheduled(controller(), { ...f.env, SCANS_ENABLED: 'false' });
  expect(event(log, 0).counts).toEqual({ ...emptyWorkloadCounts(), deadlineJobsCancelled: 4, deadlinePaidUnknown: 1 });
  expect(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM jobs WHERE error_code='scan_deadline'").get()!.n).toBe(5);
});

it('preserves known completed recovery counts when expiry prevents subsequent maintenance', async () => {
  const wall = vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000), f = await setup(1);
  await runScheduled(f.env, { now: NOW, repository: f.repository });
  const id = String(f.db.sqlite.prepare('SELECT id FROM jobs').get()!.id);
  await f.repository.claimJob(id, 'expired-claim', NOW);
  const recovery = f.repository.recoverExpiredClaims.bind(f.repository);
  vi.spyOn(f.repository, 'recoverExpiredClaims').mockImplementation(async (...args) => {
    const value = await recovery(...args); wall.mockReturnValue((NOW + 600) * 1000); return value;
  });
  const value = await runCron(CRON, staging(f.env), { now: NOW + 61, repository: f.repository });
  expect(value).toMatchObject({ status: 'benchmark_expired', completed: false,
    counts: { ...emptyWorkloadCounts(), unpaidClaimsRecovered: 1 } });
  expect(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='claim_recovered'").get()!.n).toBe(1);
});

it('counts a resolved Queue send even if expiry prevents bookkeeping, but never turns an ambiguous send into completion', async () => {
  const wall = vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000), f = await setup(2);
  vi.mocked(f.env.JOBS.sendBatch).mockImplementation(async () => {
    wall.mockReturnValue((NOW + 600) * 1000);
    return { metadata: { metrics: { backlogCount: 2, backlogBytes: 0 } } };
  });
  const value = await runCron(CRON, staging(f.env), { now: NOW, repository: f.repository });
  expect(value).toMatchObject({ status: 'benchmark_expired', completed: false, counts: { ...emptyWorkloadCounts(), publishedJobs: 2 } });
  expect(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM jobs WHERE last_enqueued_at IS NULL').get()!.n).toBe(2);
  expect(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='queue_publication' AND json_extract(details_json,'$.status')='intent'").get()!.n).toBe(2);

  wall.mockReturnValue(NOW * 1000); const failed = await setup(2), log = logs();
  vi.mocked(failed.env.JOBS.sendBatch).mockRejectedValue(new Error('acknowledgement lost'));
  await expect(worker.scheduled(controller(), failed.env)).rejects.toThrow('acknowledgement lost');
  expect(log).not.toHaveBeenCalled();
  expect(failed.db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='queue_publication'").get()!.n).toBe(2);
});

it('distinguishes idle, expired and external/database recovery locks without inventing successful work', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
  const db = new SqliteD1(); opened.push(db); const base = environment(db, { SCANS_ENABLED: 'false' });
  const prepare = vi.spyOn(db, 'prepare'), batch = vi.spyOn(db, 'batch'), log = logs();
  await worker.scheduled(controller(), { ...staging(base), STAGING_BENCHMARK_UNTIL: String(NOW) });
  await worker.scheduled(controller(OPERATIONS_CRON), { ...base, RECOVERY_LOCK: 'private-incident:private-digest' });
  expect(prepare).not.toHaveBeenCalled(); expect(batch).not.toHaveBeenCalled();
  expect(event(log, 0)).toMatchObject({ status: 'benchmark_expired', completed: false, counts: emptyWorkloadCounts() });
  expect(event(log, 1)).toMatchObject({ status: 'recovery_locked', completed: false, counts: emptyWorkloadCounts() });
  db.sqlite.exec('UPDATE recovery_control SET active=1');
  await worker.scheduled(controller(), base); await worker.scheduled(controller(OPERATIONS_CRON), base);
  expect(event(log, 2)).toMatchObject({ status: 'recovery_locked', completed: false, counts: emptyWorkloadCounts() });
  expect(event(log, 3)).toMatchObject({ status: 'recovery_locked', completed: false, counts: emptyWorkloadCounts() });
  db.sqlite.exec('UPDATE recovery_control SET active=0'); await worker.scheduled(controller(OPERATIONS_CRON), base);
  expect(event(log, 4)).toMatchObject({ branch: 'operations', status: 'idle', completed: true, counts: emptyWorkloadCounts() });
});

it('reports actual 25-job and 25-summary operation batches, then honest idle, from ordinary maintenance fixtures', async () => {
  const wall = vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000), db = new SqliteD1(); opened.push(db);
  const repository = new TallymanRepository(db.asD1());
  const retention = await import(pathToFileURL(resolve('scripts/gates/retention-fixture.mjs')).href) as {
    buildRetentionFixture(value: { runId: string; sourceCommit: string; now: number }): Promise<{ statements: { sql: string; params: (string | number | null)[] }[] }>;
  };
  const fixture = await retention.buildRetentionFixture({ runId: 'workload-retention', sourceCommit: 'a'.repeat(40), now: NOW });
  await db.batch(fixture.statements.map(row => db.prepare(row.sql).bind(...row.params)));
  for (let tick = 1; tick <= 5; tick++) await maintainCollector(repository, NOW + tick * 900);
  const log = logs(), env = environment(db, { SCANS_ENABLED: 'false' });
  for (let tick = 0; tick < 3; tick++) {
    wall.mockReturnValue((NOW + 5400 + tick * 3600) * 1000); await worker.scheduled(controller(OPERATIONS_CRON), env);
  }
  expect([0, 1, 2].map(index => event(log, index).counts)).toEqual([
    { ...emptyWorkloadCounts(), deletedJobs: 25, deletedSummaries: 25 },
    { ...emptyWorkloadCounts(), deletedJobs: 25, deletedSummaries: 25 }, emptyWorkloadCounts(),
  ]);
  expect(event(log, 2)).toMatchObject({ status: 'idle', completed: true });
  expect(db.sqlite.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get()!.n).toBe(125000);
});

it('staging scheduled Queue API observation reports resolved and ambiguous sends without changing publication journal or handler result', async () => {
  const wall = vi.spyOn(Date,'now').mockReturnValue(NOW*1000), f=await setup(2), log=logs();
  await worker.scheduled(controller(),staging(f.env));
  let rows=log.mock.calls.map(c=>JSON.parse(String(c[0])));
  expect(rows).toHaveLength(2);expect(rows[0]).toMatchObject({event:'tallyman_scheduled_workload',counts:{...emptyWorkloadCounts(),publishedJobs:2}});
  expect(rows[1]).toMatchObject({event:'tallyman_queue_api_observation',schemaVersion:1,handler:'scheduled',handlerResult:'returned',receivedMessages:null,
    sendBatchAttempted:1,sendBatchResolved:1,sendBatchAmbiguous:0,sendMessagesAttempted:2,sendMessagesResolved:2,sendMessagesAmbiguous:0,
    ackAttempted:0,retryAttempted:0,remoteReceipt:'not_observed',nativeOutcome:'not_evaluated',billableOperations:'not_evaluated',accountCoverage:'not_evaluated'});
  expect(f.env.JOBS.sendBatch).toHaveBeenCalledTimes(1);
  expect(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='queue_publication' AND json_extract(details_json,'$.status')='published'").get()!.n).toBe(2);
  const failed=await setup(2);log.mockClear();wall.mockReturnValue(NOW*1000);
  const problem=new Error('fictional secret error');vi.mocked(failed.env.JOBS.sendBatch).mockRejectedValueOnce(problem);
  await expect(worker.scheduled(controller(),staging(failed.env))).rejects.toBe(problem);
  rows=log.mock.calls.map(c=>JSON.parse(String(c[0])));expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({event:'tallyman_queue_api_observation',handlerResult:'threw',sendBatchAttempted:1,sendBatchResolved:0,sendBatchAmbiguous:1,sendMessagesAttempted:2,sendMessagesResolved:0,sendMessagesAmbiguous:2});
  expect(failed.env.JOBS.sendBatch).toHaveBeenCalledTimes(1);
  expect(failed.db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='queue_publication' AND json_extract(details_json,'$.status')='intent'").get()!.n).toBe(2);
  expect(JSON.stringify(rows)).not.toContain('fictional secret error');
});

it('staging scheduled resolved send before expiry retains returned API observation but workload remains incomplete', async () => {
  const wall=vi.spyOn(Date,'now').mockReturnValue(NOW*1000),f=await setup(2),log=logs();
  vi.mocked(f.env.JOBS.sendBatch).mockImplementation(async()=>{wall.mockReturnValue((NOW+600)*1000);return {metadata:{metrics:{backlogCount:2,backlogBytes:0}}};});
  await worker.scheduled(controller(),staging(f.env));
  const rows=log.mock.calls.map(c=>JSON.parse(String(c[0])));
  expect(rows[0]).toMatchObject({event:'tallyman_scheduled_workload',status:'benchmark_expired',completed:false,counts:{...emptyWorkloadCounts(),publishedJobs:2}});
  expect(rows[1]).toMatchObject({event:'tallyman_queue_api_observation',handlerResult:'returned',sendBatchResolved:1,sendMessagesResolved:2});
  expect(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='queue_publication' AND json_extract(details_json,'$.status')='intent'").get()!.n).toBe(2);
});
