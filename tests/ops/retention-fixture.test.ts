import { afterEach, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TallymanRepository } from '../../src/db/repository';
import { maintainCollector } from '../../src/worker/maintenance';
import { runOperations } from '../../src/worker/operations';
import { SqliteD1 } from '../db/sqlite-d1';

interface FixtureBatch {
  statements: { sql: string; params: (string | number | null)[] }[];
  scanIds: string[];
  expected: { jobs: number; scanCount: number; reservedMicrousd: number; syntheticScheduledAt: number };
}
// These standalone Node scripts also have SQL guard tests; load the same executable builders here.
const retentionModule = await import(pathToFileURL(resolve('scripts/gates/retention-fixture.mjs')).href) as {
  buildRetentionFixture(input: { runId: string; sourceCommit: string; now: number }): Promise<FixtureBatch>;
};
const fixtureModule = await import(pathToFileURL(resolve('scripts/gates/fixture.mjs')).href) as {
  buildFixtureBatch(input: { runId: string; stage: 'pilot' | 'oversized'; scheduledAt: number; sourceCommit: string; now: number }): Promise<FixtureBatch>;
};
const NOW = Date.parse('2027-03-06T12:00:00Z') / 1000, COMMIT = 'a'.repeat(40), DAY = 86400;
const databases: SqliteD1[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.sqlite.close(); });
const seed = (db: SqliteD1, batch: FixtureBatch) => db.batch(batch.statements.map(statement => db.prepare(statement.sql).bind(...statement.params)));

async function previousCohort(db: SqliteD1, repository: TallymanRepository, stage: 'pilot' | 'oversized', at: number): Promise<void> {
  const batch = await fixtureModule.buildFixtureBatch({ runId: 'prior-cohorts', stage, scheduledAt: at, now: at, sourceCommit: COMMIT });
  await seed(db, batch);
  db.sqlite.exec('UPDATE businesses SET enabled=1; UPDATE operational_control SET scans_paused=0');
  // Retain a real repository-owned paid intent in each prior scan, without any provider transport.
  for (const scanId of batch.scanIds) {
    const id = String(db.sqlite.prepare('SELECT id FROM jobs WHERE scan_id=? ORDER BY id LIMIT 1').get(scanId)!.id);
    const token = `claim-${scanId}`;
    expect(await repository.claimJob(id, token, at + 10)).not.toBeNull();
    expect(await repository.startPaidAttempt(id, token, at + 10, true)).not.toBeNull();
    expect(await repository.recordOutcome(id, token, { state: 'unknown', errorCode: 'synthetic_unresolved' }, at + 11)).toBe(true);
  }
  for (const _scan of batch.scanIds) await maintainCollector(repository, at + DAY);
  db.sqlite.exec('UPDATE businesses SET enabled=0; UPDATE operational_control SET scans_paused=1');
  expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state IN ('pending','claimed','request_started')").get()!.n).toBe(0);
}

it('adds 50 held retention jobs to the 345-job allocation, then ordinary maintenance and two bounded cleanups preserve accounting', async () => {
  const db = new SqliteD1(); databases.push(db); const repository = new TallymanRepository(db.asD1());
  await previousCohort(db, repository, 'pilot', NOW - 2 * DAY);
  await previousCohort(db, repository, 'oversized', NOW - DAY);
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM jobs').get()!.n).toBe(345);
  expect(db.sqlite.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get()!.n).toBe(862500);
  const previousJobs = db.sqlite.prepare('SELECT * FROM jobs ORDER BY id').all();
  const paid = db.sqlite.prepare('SELECT * FROM jobs WHERE paid_attempts=1 ORDER BY id').all();
  expect(paid).toHaveLength(3);

  const batch = await retentionModule.buildRetentionFixture({ runId: 'aged-retention', sourceCommit: COMMIT, now: NOW });
  await seed(db, batch);
  expect(db.sqlite.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get()!.n).toBe(987500);
  const held = db.sqlite.prepare('SELECT * FROM scans ORDER BY id').all();
  const policies = db.sqlite.prepare('SELECT * FROM monthly_budgets ORDER BY month').all();
  const ids = JSON.stringify(batch.scanIds);
  expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM jobs WHERE scan_id IN(SELECT value FROM json_each(?)) AND state='pending' AND paid_attempts=0 AND started_at IS NULL").get(ids)!.n).toBe(50);
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM scan_summaries WHERE scan_id IN(SELECT value FROM json_each(?))').get(ids)!.n).toBe(0);

  for (let invocation = 0; invocation < batch.expected.scanCount; invocation++) await maintainCollector(repository, NOW);
  expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM jobs WHERE scan_id IN(SELECT value FROM json_each(?)) AND state='cancelled' AND paid_attempts=0 AND started_at IS NULL AND finished_at=? AND error_code='scan_deadline'").get(ids, NOW)!.n).toBe(50);
  expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM scans WHERE id IN(SELECT value FROM json_each(?)) AND state='cancelled' AND created_at=? AND finished_at=?").get(ids, NOW, NOW)!.n).toBe(5);
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM scan_summaries WHERE scan_id IN(SELECT value FROM json_each(?)) AND expected_count=1 AND measured_count=0 AND finalized_at=?').get(ids, NOW)!.n).toBe(50);

  const finalizedScans = db.sqlite.prepare('SELECT * FROM scans ORDER BY id').all();
  for (let invocation = 0; invocation < 2; invocation++) {
    const result = await runOperations(repository, NOW + invocation * 3600);
    expect(result).toMatchObject({ paused: true, recoveryActive: false, deletedJobs: 25, deletedSummaries: 25,
      developmentReservedMicrousd: 987500, unknownJobs: 3 });
  }
  expect(await runOperations(repository, NOW + 7200)).toMatchObject({ deletedJobs: 0, deletedSummaries: 0 });
  expect(db.sqlite.prepare('SELECT * FROM jobs ORDER BY id').all()).toEqual(previousJobs);
  expect(db.sqlite.prepare('SELECT * FROM jobs WHERE paid_attempts=1 ORDER BY id').all()).toEqual(paid);
  expect(db.sqlite.prepare('SELECT * FROM scans ORDER BY id').all()).toEqual(finalizedScans);
  expect(finalizedScans).toHaveLength(held.length);
  expect(db.sqlite.prepare('SELECT * FROM monthly_budgets ORDER BY month').all()).toEqual(policies);
  expect(db.sqlite.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get()!.n).toBe(987500);
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM scan_summaries WHERE scan_id IN(SELECT value FROM json_each(?))').get(ids)!.n).toBe(0);
  expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='staging_retention_prepared'").get()!.n).toBe(1);
  expect(db.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  // Cleanup cannot refund admission capacity or make this fixture reusable.
  await expect(seed(db, batch)).rejects.toThrow();
  const another = await retentionModule.buildRetentionFixture({ runId: 'another-retention', sourceCommit: COMMIT, now: NOW });
  await expect(seed(db, another)).rejects.toThrow(/phase_budget_exceeded/);
  expect(db.sqlite.prepare('SELECT SUM(reserved_microusd) AS n FROM scans').get()!.n).toBe(987500);
});
