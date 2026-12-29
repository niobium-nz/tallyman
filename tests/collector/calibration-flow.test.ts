import { afterEach, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import pilot from '../../docs/design/contracts/pilot.example.json';
import { TallymanRepository } from '../../src/db/repository';
import { consumeBatch } from '../../src/worker/consumer';
import { dispatchPending } from '../../src/worker/dispatcher';
import { runScheduled } from '../../src/worker/scheduler';
import { maintainCollector } from '../../src/worker/maintenance';
import { readApi } from '../../src/worker/api';
import type { ProviderJob, ProviderResult } from '../../src/provider';
import type { Env, JobMessage } from '../../src/worker/env';
import { SqliteD1 } from '../db/sqlite-d1';

interface CalibrationPlan {
  statements: { sql: string; params: (string | number | null)[] }[];
  businessId: string; configId: string; scanId: string; keywordIds: string[]; jobIds: string[];
  expected: { jobs: number; reservedMicrousd: number; deadlineAt: number };
}
const { buildCalibrationPlan } = await import(pathToFileURL(resolve('scripts/calibration/plan.mjs')).href) as {
  buildCalibrationPlan(input: Record<string, unknown>): Promise<CalibrationPlan>;
};
const NOW = Date.parse('2027-01-06T00:00:00Z') / 1000, COMMIT = 'a'.repeat(40);
const databases: SqliteD1[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of databases.splice(0)) db.sqlite.close(); });

async function setup(approvalId: string) {
  const outbound = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network forbidden in calibration integration'));
  const db = new SqliteD1(); databases.push(db);
  const repository = new TallymanRepository(db.asD1());
  const plan = await buildCalibrationPlan({ approvalId, pilotConfig: structuredClone(pilot), keyword: pilot.keywords[0],
    outerPointIndexes: [0, 48], sourceCommit: COMMIT, artifactDigest: 'b'.repeat(64), bytesDigest: 'c'.repeat(64),
    gateEvidenceSha256: 'd'.repeat(64), now: NOW });
  await db.batch(plan.statements.map(statement => db.prepare(statement.sql).bind(...statement.params)));
  const queued: JobMessage[] = [];
  const env: Env = {
    DB: db.asD1(), JOBS: { sendBatch: async (messages: Iterable<{ body: JobMessage }>) => {
      queued.push(...Array.from(messages, message => message.body));
    } } as unknown as Queue<JobMessage>, ASSETS: { fetch: vi.fn() } as unknown as Fetcher,
    ENVIRONMENT: 'production', PROVIDER_MODE: 'live', LOCAL_IDENTITY: 'false', SCANS_ENABLED: 'false',
    APPLICATION_VERSION: COMMIT, ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com', ACCESS_AUDIENCE: 'synthetic-audience',
    DATAFORSEO_APIKEY_BASE64: Buffer.from('synthetic-calibration:synthetic-only-password').toString('base64'),
  };
  const activate = () => {
    // Protected activation/secret setup is tested separately. Simulate only its
    // authorized control changes; keep the real jobs, accounting and guards.
    db.sqlite.prepare('UPDATE businesses SET enabled=1 WHERE id=?').run(plan.businessId);
    db.sqlite.exec('UPDATE operational_control SET scans_paused=0');
    env.SCANS_ENABLED = 'true';
  };
  const deliver = async (body: JobMessage, at: number, collect: (job: ProviderJob) => Promise<ProviderResult>) => {
    const message = { id: crypto.randomUUID(), body, ack: vi.fn(), retry: vi.fn() };
    await consumeBatch({ messages: [message] } as unknown as MessageBatch<JobMessage>, env,
      { now: () => at, repository, collect });
    return message;
  };
  return { db, repository, plan, env, queued, activate, deliver, outbound };
}

it('runs exactly three ordinary production intents, preserves unknown quality and never repeats duplicates', async () => {
  const f = await setup('collector-three');
  const { db, repository, plan, env } = f;
  expect(plan.expected).toMatchObject({ jobs: 3, reservedMicrousd: 7500 });
  expect(await dispatchPending(repository, env, NOW)).toBe(0);
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM schedules').get()!.n).toBe(0);
  expect(db.sqlite.prepare("SELECT enabled FROM spending_phases WHERE id='production'").get()!.enabled).toBe(0);
  f.activate();
  expect(await runScheduled(env, { now: NOW + 1, repository })).toEqual({ admission: 'none_due', published: 3 });
  expect(f.queued).toHaveLength(3);
  const ambiguousId = plan.jobIds[2]!;
  const collect = vi.fn(async (job: ProviderJob): Promise<ProviderResult> => {
    expect(plan.jobIds).toContain(job.jobId);
    expect(job.keyword).toBe(pilot.keywords[0]); expect(job.target).toEqual(pilot.business.target);
    expect(job.reservationMicrousd).toBe(2500);
    expect(await repository.getJob(job.jobId)).toMatchObject({ state: 'request_started', paid_attempts: 1,
      started_at: NOW + 2, claim_token: job.attemptId });
    if (job.jobId === ambiguousId) throw new Error('Synthetic lost provider response after paid intent');
    return { state: 'succeeded', outcome: 'ranked', rank: 3, errorCode: null,
      providerTaskId: `synthetic-${job.jobId}`, providerStatusCode: 20000,
      observedAt: new Date((NOW + 2) * 1000).toISOString(), actualCostMicrousd: 2000,
      organicCount: 100, pauseCollection: false, pauseReason: null };
  });
  for (const message of f.queued) {
    const delivery = await f.deliver(message, NOW + 2, collect);
    expect(delivery.ack).toHaveBeenCalledOnce(); expect(delivery.retry).not.toHaveBeenCalled();
  }
  expect(collect).toHaveBeenCalledTimes(3);
  expect(new Set(collect.mock.calls.map(([job]) => job.jobId)).size).toBe(3);
  expect(await repository.getJob(ambiguousId)).toMatchObject({ state: 'unknown', paid_attempts: 1,
    error_code: 'transport_error', started_at: NOW + 2, finished_at: NOW + 2 });
  expect(db.sqlite.prepare('SELECT state,expected_jobs,reserved_microusd FROM scans WHERE id=?').get(plan.scanId))
    .toMatchObject({ state: 'partial', expected_jobs: 3, reserved_microusd: 7500 });
  expect(db.sqlite.prepare('SELECT SUM(paid_attempts) AS n FROM jobs').get()!.n).toBe(3);
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM scans').get()!.n).toBe(1);
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM schedules').get()!.n).toBe(0);
  expect(db.sqlite.prepare("SELECT enabled FROM spending_phases WHERE id='production'").get()!.enabled).toBe(0);
  const response = await readApi(new Request(`https://tallyman.niobium.co.nz/api/v1/scans/${plan.scanId}/grid?keywordId=${encodeURIComponent(plan.keywordIds[0]!)}`), env, (NOW + 3) * 1000);
  expect(response.status).toBe(200);
  const grid = await response.json() as { points: { state: string; rank: number | null; rankScore: number | null }[]; summary: unknown };
  expect(grid.points).toHaveLength(3);
  expect(grid.points.find(point => point.state === 'unknown')).toMatchObject({ rank: null, rankScore: null });
  expect(grid.summary).toMatchObject({ expectedCount: 3, measuredCount: 2, complete: false });
  for (const message of f.queued) {
    const duplicate = await f.deliver(message, NOW + 900, collect);
    expect(duplicate.ack).toHaveBeenCalledOnce(); expect(duplicate.retry).not.toHaveBeenCalled();
  }
  expect(await runScheduled(env, { now: NOW + 3601, repository })).toEqual({ admission: 'none_due', published: 0 });
  expect(collect).toHaveBeenCalledTimes(3);
  expect(db.sqlite.prepare('SELECT SUM(paid_attempts) AS paid FROM jobs').get()!.paid).toBe(3);
  expect(db.sqlite.prepare('SELECT SUM(reserved_microusd) AS held FROM scans').get()!.held).toBe(7500);
  expect(f.outbound).not.toHaveBeenCalled();
});

it('rejects late delivery at the natural deadline without spending or refunding reservations', async () => {
  const f = await setup('collector-deadline'); f.activate();
  expect(await dispatchPending(f.repository, f.env, NOW + 1)).toBe(3);
  const collect = vi.fn(async (): Promise<ProviderResult> => { throw new Error('Expired work must never reach provider collection'); });
  const deadline = f.plan.expected.deadlineAt;
  expect(await dispatchPending(f.repository, f.env, deadline)).toBe(0);
  for (const message of f.queued) {
    const delivery = await f.deliver(message, deadline, collect);
    expect(delivery.retry).toHaveBeenCalledOnce(); expect(delivery.ack).not.toHaveBeenCalled();
  }
  expect(dbRows(f.db, 'SELECT state,paid_attempts,started_at FROM jobs')).toEqual(Array.from({ length: 3 }, () =>
    ({ state: 'pending', paid_attempts: 0, started_at: null })));
  expect(await maintainCollector(f.repository, deadline)).toMatchObject({ deadlineJobsCancelled: 3, deadlinePaidUnknown: 0 });
  for (const message of f.queued) {
    const delivery = await f.deliver(message, deadline + 1, collect);
    expect(delivery.ack).toHaveBeenCalledOnce(); expect(delivery.retry).not.toHaveBeenCalled();
  }
  expect(f.db.sqlite.prepare('SELECT state,reserved_microusd FROM scans WHERE id=?').get(f.plan.scanId))
    .toMatchObject({ state: 'cancelled', reserved_microusd: 7500 });
  expect(f.db.sqlite.prepare('SELECT SUM(paid_attempts) AS n FROM jobs').get()!.n).toBe(0);
  expect(f.db.sqlite.prepare('SELECT COUNT(*) AS n FROM schedules').get()!.n).toBe(0);
  expect(collect).not.toHaveBeenCalled(); expect(f.outbound).not.toHaveBeenCalled();
});

function dbRows(db: SqliteD1, sql: string): unknown[] { return JSON.parse(JSON.stringify(db.sqlite.prepare(sql).all())); }
