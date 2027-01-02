import { env } from 'cloudflare:workers';
import { applyD1Migrations, type D1Migration } from 'cloudflare:test';
import { Buffer } from 'node:buffer';
import { expect, it, vi } from 'vitest';
import { TallymanRepository } from '../../src/db/repository';
import { runCron } from '../../src/worker/scheduler';
import { consumeBatch } from '../../src/worker/consumer';
import type { Env, JobMessage } from '../../src/worker/env';
// @ts-expect-error Pure JavaScript source builder has no TS declaration.
import { buildFixtureBatch } from '../../scripts/gates/fixture.mjs';
// @ts-expect-error Pure JavaScript source builder has no TS declaration.
import { buildFixtureActivation } from '../../scripts/gates/activation.mjs';
const runtime = env as unknown as Env & { TEST_MIGRATIONS: D1Migration[] };
type Counts = { statements: number; batchCalls: number; rowsRead: number; rowsWritten: number; peakSizeAfter: number };
function meter(raw: D1Database) {
  const phases: Record<string, Counts> = {};
  let phase = 'prepare';
  const count = () => phases[phase] ??= { statements: 0, batchCalls: 0, rowsRead: 0, rowsWritten: 0, peakSizeAfter: 0 };
  const statements = new WeakMap<object, D1PreparedStatement>();
  function observed<T>(result: D1Result<T>): D1Result<T> {
    const m = result.meta;
    if (!result.success || ![m.rows_read, m.rows_written, m.size_after].every(v => Number.isSafeInteger(v) && v >= 0)) throw new Error('local D1 metadata unavailable');
    const row = count(); row.statements++; row.rowsRead += m.rows_read; row.rowsWritten += m.rows_written;
    row.peakSizeAfter = Math.max(row.peakSizeAfter, m.size_after); return result;
  }
  function wrap(native: D1PreparedStatement): D1PreparedStatement {
    const w = {
      bind(...values: unknown[]) { return wrap(native.bind(...values)); },
      async first<T>(column?: string): Promise<T | null> {
        // first() suppresses metadata; execute the same bound query once through all().
        const row = observed(await native.all<Record<string, unknown>>()).results[0];
        if (row === undefined) return null;
        if (column === undefined) return row as T;
        if (!Object.hasOwn(row, column)) throw new Error('local first() missing column');
        return row[column] as T;
      },
      async all<T>() { return observed(await native.all<T>()); },
      async run<T>() { return observed(await native.run<T>()); },
    } as unknown as D1PreparedStatement;
    statements.set(w, native); return w;
  }
  const db = {
    prepare(sql: string) { return wrap(raw.prepare(sql)); },
    async batch<T>(inputs: D1PreparedStatement[]) {
      count().batchCalls++;
      const native = inputs.map(input => { const item = statements.get(input); if (!item) throw new Error('foreign local statement'); return item; });
      return (await raw.batch<T>(native)).map(observed);
    },
  } as unknown as D1Database;
  return { db, phases, select(name: string) { phase = name; } };
}

it('measures exact 245-job staging near-limit fixture using local workerd D1 without external provider', async () => {
  await applyD1Migrations(runtime.DB, runtime.TEST_MIGRATIONS);
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('external network forbidden'));
  let logBytes = 0, logs = 0;
  const log = vi.spyOn(console, 'log').mockImplementation((...args) => { logBytes += Buffer.byteLength(args.map(String).join(' '), 'utf8'); logs++; });
  const measured = meter(runtime.DB), db = measured.db;
  const COMMIT = '73abce1ca1f4c2ae781e2d0ab1b822cb1ca3eaec', ARTIFACT = 'b'.repeat(64), BYTES = 'c'.repeat(64);
  const start = Math.ceil(Date.now() / 900000) * 900, until = start + 26 * 3600;
  const apply = (rows: { sql: string; params: unknown[] }[]) => db.batch(rows.map(row => db.prepare(row.sql).bind(...row.params)));
  try {
    const batch = await buildFixtureBatch({ runId: 'local-pilot-capacity', stage: 'pilot', scheduledAt: start, sourceCommit: COMMIT, now: start });
    await apply(batch.statements);
    const prepared = { schemaVersion: 1, operation: 'prepare_staging_fixtures', state: 'prepared', createdAt: start,
      request: { schemaVersion: 1, environment: 'staging', runId: 'local-pilot-capacity', stage: 'pilot', scheduledAt: start,
        release: { commit: COMMIT, runId: '123', runAttempt: '1', artifactDigest: ARTIFACT, versionId: 'staging-version' } },
      target: { environment: 'staging', workerName: 'tallyman-staging', databaseId: 'staging-database', queueId: 'staging-queue' },
      artifactDigest: ARTIFACT, bytesDigest: BYTES, expected: batch.expected, scanIds: batch.scanIds, configIds: batch.configIds,
      businessIds: batch.businessIds, approvalId: batch.approvalId, completedAt: start, scansPaused: true, workerHardOff: true };
    measured.select('activate'); await apply((await buildFixtureActivation({ prepared, now: start, until, cpuSnapshot: null })).statements);
    const queued: JobMessage[] = [];
    const sendBatch = vi.fn(async (messages: Iterable<{ body: JobMessage }>) => { queued.push(...Array.from(messages, row => row.body)); });
    const stage: Env = { ...runtime, DB: db, JOBS: { sendBatch } as unknown as Queue<JobMessage>, ENVIRONMENT: 'staging',
      PROVIDER_MODE: 'fixture', FIXTURE_SCENARIO: 'near_limit', LOCAL_IDENTITY: 'false', SCANS_ENABLED: 'true',
      STAGING_BENCHMARK_UNTIL: String(until), APPLICATION_VERSION: COMMIT,
      ACCESS_ISSUER: 'https://fixture.example.invalid', ACCESS_AUDIENCE: 'invented' };
    const repository = new TallymanRepository(db);
    let published = 0, fullTicks = 0, idleTicks = 0, maxBatch = 0, deliveries = 0, acks = 0;
    for (let index = 0; index < 100; index++) {
      const now = start + index * 900;
      measured.select(index < 10 ? 'productiveTicks' : 'idleTicks');
      await runCron('*/15 * * * *', stage, { now, repository });
      const messages = queued.splice(0);
      published += messages.length; maxBatch = Math.max(maxBatch, messages.length);
      if (messages.length === 25) fullTicks++;
      if (messages.length === 0) idleTicks++;
      expect(messages.length).toBeLessThanOrEqual(25);
      measured.select('deliveries');
      for (const body of messages) {
        expect(body.version).toBe(2); deliveries++;
        const message = { body, ack: vi.fn(), retry: vi.fn() };
        await consumeBatch({ messages: [message] } as unknown as MessageBatch<JobMessage>, stage, { now: () => now, repository });
        expect(message.ack).toHaveBeenCalledOnce(); expect(message.retry).not.toHaveBeenCalled(); acks++;
      }
    }
    measured.select('inspection');
    expect(await db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state='succeeded' AND paid_attempts=1").first('n')).toBe(245);
    expect(await db.prepare('SELECT state,reserved_microusd FROM scans').first()).toMatchObject({ state: 'complete', reserved_microusd: 612500 });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM scan_summaries').first('n')).toBe(5);
    expect(published).toBe(245); expect(deliveries).toBe(245); expect(acks).toBe(245);
    expect(maxBatch).toBe(25); expect(fullTicks).toBe(9); expect(idleTicks).toBe(90);
    expect(network).not.toHaveBeenCalled();
    // Guard the local estimate basis, not native quota/CPU acceptance. Any
    // substantial future amplification needs a refreshed conservative plan.
    const all=Object.values(measured.phases);
    expect(all.reduce((n,p)=>n+p.rowsRead,0)).toBeLessThanOrEqual(500000);
    expect(all.reduce((n,p)=>n+p.rowsWritten,0)).toBeLessThanOrEqual(12500);
    expect(Math.max(...all.map(p=>p.peakSizeAfter))).toBeLessThanOrEqual(8*1024**2);
    expect(logBytes).toBeLessThanOrEqual(5*1024**2);
    const result = { localOnly: true, billingMeter: false, syntheticClock: true, externalProviderCalls: 0, published, deliveries, acks,
      scheduledTicks: 100, fullTicks, idleTicks, maxBatch, localD1: measured.phases, customQueueLogCalls: logs, customQueueLogTextBytes: logBytes };
    log.mockRestore(); console.info('LOCAL_PILOT_CAPACITY '+JSON.stringify(result));
  } finally { log.mockRestore(); network.mockRestore(); }
}, 120000);
