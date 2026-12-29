import { afterEach, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TallymanRepository } from '../../src/db/repository';
import { maintainCollector } from '../../src/worker/maintenance';
import { runOperations } from '../../src/worker/operations';
import { SqliteD1 } from '../db/sqlite-d1';

interface Statement { sql: string; params: (string | number | null)[] }
interface FixtureBatch {
  statements: Statement[]; scanIds: string[]; configIds: string[]; businessIds: string[]; approvalId: string;
  expected: { jobs: number; scanCount: number; reservedMicrousd: number; [key: string]: unknown };
}
interface Prepared {
  schemaVersion: 1; operation: 'prepare_staging_retention'; state: 'prepared'; createdAt: number; completedAt: number;
  request: { schemaVersion: 1; environment: 'staging'; runId: string;
    release: { commit: string; runId: string; runAttempt: string; artifactDigest: string; versionId: string } };
  target: { environment: 'staging'; workerName: string; databaseId: string; queueId: string };
  artifactDigest: string; bytesDigest: string; expected: FixtureBatch['expected']; scanIds: string[];
  configIds: string[]; businessIds: string[]; approvalId: string; scansPaused: true; workerHardOff: true;
}
interface Inspection {
  phase: 'pending' | 'terminal'; journalRaw: string; guard: Statement;
  snapshot: { jobs: Record<string, unknown>[]; scans: Record<string, unknown>[];
    summaries: Record<string, unknown>[]; cohortAudits: Record<string, unknown>[] };
}
const retention = await import(pathToFileURL(resolve('scripts/gates/retention-fixture.mjs')).href) as {
  buildRetentionFixture(input: { runId: string; sourceCommit: string; now: number }): Promise<FixtureBatch>;
};
const state = await import(pathToFileURL(resolve('scripts/gates/retention-state.mjs')).href) as {
  validateRetentionPrepared(prepared: Prepared, input: { now: number }): Promise<FixtureBatch>;
  inspectRetentionJobs(input: { operator: { query(sql: string, params: Statement['params']): Promise<Record<string, unknown>[]> };
    prepared: Prepared; batch: FixtureBatch; phase: 'pending' | 'terminal'; now: number }): Promise<Inspection>;
};
const NOW = Date.parse('2027-03-06T12:00:00Z') / 1000, COMMIT = 'a'.repeat(40), QUARTER = 900;
const opened: SqliteD1[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.sqlite.close(); });

it('validates only real pending and fully finalized maintenance states, then refuses the cleanup state', async () => {
  const db = new SqliteD1(); opened.push(db);
  const repository = new TallymanRepository(db.asD1());
  const batch = await retention.buildRetentionFixture({ runId: 'runtime-retention-state', sourceCommit: COMMIT, now: NOW });
  await db.batch(batch.statements.map(statement => db.prepare(statement.sql).bind(...statement.params)));
  const prepared: Prepared = {
    schemaVersion: 1, operation: 'prepare_staging_retention', state: 'prepared', createdAt: NOW, completedAt: NOW + 1,
    request: { schemaVersion: 1, environment: 'staging', runId: 'runtime-retention-state',
      release: { commit: COMMIT, runId: '123', runAttempt: '1', artifactDigest: 'b'.repeat(64),
        versionId: '00000000-0000-4000-8000-000000000001' } },
    target: { environment: 'staging', workerName: 'tallyman-staging', databaseId: 'database-staging', queueId: 'queue-staging' },
    artifactDigest: 'b'.repeat(64), bytesDigest: 'c'.repeat(64), expected: batch.expected,
    scanIds: batch.scanIds, configIds: batch.configIds, businessIds: batch.businessIds, approvalId: batch.approvalId,
    scansPaused: true, workerHardOff: true,
  };
  const operator = { async query(sql: string, params: Statement['params']): Promise<Record<string, unknown>[]> {
    return (await db.prepare(sql).bind(...params).all<Record<string, unknown>>()).results;
  } };
  const inspect = (phase: 'pending' | 'terminal', now: number) => state.inspectRetentionJobs({ operator, prepared, batch, phase, now });
  const guard = (value: Inspection) => db.batch([db.prepare(value.guard.sql).bind(...value.guard.params)]);
  expect(await state.validateRetentionPrepared(prepared, { now: NOW + 1 })).toEqual(batch);
  const pending = await inspect('pending', NOW + 1);
  expect(pending.snapshot.jobs).toHaveLength(50); expect(pending.snapshot.summaries).toHaveLength(0);
  expect((await guard(pending))[0]?.results).toEqual([{ guarded: 1 }]);
  await expect(inspect('terminal', NOW + 1)).rejects.toThrow();

  // All terminal rows, deadline journals and summaries are written by the real collector.
  // A fresh quarter-hour clock on every pass proves per-scan times are not flattened or fabricated.
  for (let pass = 1; pass <= 4; pass++) {
    const now = NOW + pass * QUARTER;
    await maintainCollector(repository, now);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM scans WHERE state='cancelled'").get()!.n).toBe(pass);
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM scan_summaries').get()!.n).toBe(pass * 10);
    await expect(inspect('terminal', now)).rejects.toThrow();
  }
  await expect(inspect('pending', NOW + 4 * QUARTER)).rejects.toThrow();
  await expect(guard(pending)).rejects.toThrow(/malformed JSON/);
  await maintainCollector(repository, NOW + 5 * QUARTER);
  const terminal = await inspect('terminal', NOW + 5 * QUARTER);
  expect(terminal.snapshot.jobs).toHaveLength(50); expect(terminal.snapshot.summaries).toHaveLength(50);
  expect(terminal.snapshot.cohortAudits).toHaveLength(5);
  expect(terminal.snapshot.scans.map(scan => scan.finished_at).sort()).toEqual(
    [1, 2, 3, 4, 5].map(pass => NOW + pass * QUARTER).sort());
  for (const scan of terminal.snapshot.scans) {
    const jobs = terminal.snapshot.jobs.filter(job => job.scan_id === scan.id);
    const summaries = terminal.snapshot.summaries.filter(summary => summary.scan_id === scan.id);
    expect(jobs).toHaveLength(10); expect(summaries).toHaveLength(10);
    expect(jobs.every(job => job.state === 'cancelled' && job.paid_attempts === 0 && job.finished_at === scan.finished_at &&
      job.started_at === null && job.last_enqueued_at === null && job.error_code === 'scan_deadline')).toBe(true);
    expect(summaries.every(summary => summary.expected_count === 1 && summary.measured_count === 0 &&
      summary.finalized_at === scan.finished_at)).toBe(true);
    expect(terminal.snapshot.cohortAudits.find(audit => audit.subject_id === scan.id)?.created_at).toBe(scan.finished_at);
  }
  expect((await guard(terminal))[0]?.results).toEqual([{ guarded: 1 }]);

  const durableScans = db.sqlite.prepare('SELECT * FROM scans ORDER BY id').all();
  const budgets = db.sqlite.prepare('SELECT * FROM monthly_budgets ORDER BY month').all();
  for (let cleanup = 0; cleanup < 2; cleanup++) {
    const now = NOW + (6 + cleanup * 4) * QUARTER;
    expect(await runOperations(repository, now)).toMatchObject({ deletedJobs: 25, deletedSummaries: 25,
      paused: true, recoveryActive: false, developmentReservedMicrousd: 125000 });
    // A stopped/cleaned lifecycle requires its own receipt path, never an invented full terminal cohort.
    await expect(inspect('terminal', now)).rejects.toThrow();
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM jobs').get()!.n).toBe(25 - cleanup * 25);
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM scan_summaries').get()!.n).toBe(25 - cleanup * 25);
  }
  await expect(guard(terminal)).rejects.toThrow(/malformed JSON/);
  expect(db.sqlite.prepare('SELECT * FROM scans ORDER BY id').all()).toEqual(durableScans);
  expect(db.sqlite.prepare('SELECT * FROM monthly_budgets ORDER BY month').all()).toEqual(budgets);
  expect(db.sqlite.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get()!.n).toBe(125000);
  expect(db.sqlite.prepare('SELECT scans_paused FROM operational_control').get()!.scans_paused).toBe(1);
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM businesses WHERE enabled<>0').get()!.n).toBe(0);
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM schedules').get()!.n).toBe(0);
  expect(db.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});
