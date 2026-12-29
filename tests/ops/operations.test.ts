import { afterEach, describe, expect, it } from 'vitest';
import { TallymanRepository } from '../../src/db/repository';
import { runOperations, type UsageObservation } from '../../src/worker/operations';
import { configFixture } from '../db/fixtures';
import { SqliteD1 } from '../db/sqlite-d1';

const NOW = Math.floor(Date.parse('2027-03-06T12:00:00Z') / 1000);
const OLD = Math.floor(Date.parse('2024-10-01T00:00:00Z') / 1000);
const instances: SqliteD1[] = [];
afterEach(() => { for (const db of instances.splice(0)) db.sqlite.close(); });
async function fixture() {
  const db = new SqliteD1(); instances.push(db); const repository = new TallymanRepository(db.asD1());
  await repository.importConfig(configFixture(), { id: 'config', revision: 1, sourceCommit: 'abcdef123456', createdAt: OLD });
  db.sqlite.exec("UPDATE spending_phases SET enabled=1 WHERE id='production'; UPDATE operational_control SET scans_paused=0; INSERT INTO monthly_budgets VALUES('2024-10',5000000,'test');");
  db.sqlite.prepare("INSERT INTO scans VALUES('old','fixture-business','config','2024-10-02',?,'2024-10','production',245,2500,612500,'partial',?,?,?)").run(OLD, OLD, OLD + 86400, OLD + 86400);
  db.sqlite.exec("INSERT INTO jobs(id,scan_id,config_id,keyword_id,point_index) SELECT 'old:'||k.id||':'||p.point_index,'old','config',k.id,p.point_index FROM keywords k CROSS JOIN grid_points p WHERE p.config_id='config'; UPDATE jobs SET state='cancelled',finished_at=1730000000;");
  const ids = db.sqlite.prepare('SELECT id FROM jobs ORDER BY id').all().map(row => String(row.id));
  return { db, repository, ids };
}
const usage = (change: Partial<UsageObservation> = {}): UsageObservation => ({ observedAt: NOW, d1RowsRead: 100, d1RowsWritten: 10, databaseBytes: 10000, dynamicRequests: 50, logBytes: 100, cpuLimitTerminations: 0, ...change });

describe('bounded operational maintenance', () => {
  it('expires detail in bounded batches while preserving accounting, unresolved intent and active publication evidence', async () => {
    const { db, repository, ids } = await fixture();
    db.sqlite.prepare("UPDATE jobs SET state='unknown',paid_attempts=1,started_at=?,finished_at=? WHERE id=?").run(OLD, OLD + 100, ids[0]!);
    db.sqlite.prepare("UPDATE jobs SET state='request_started',paid_attempts=1,started_at=? WHERE id=?").run(OLD, ids[1]!);
    db.sqlite.prepare("UPDATE jobs SET state='failed',paid_attempts=1,started_at=?,finished_at=? WHERE id=?").run(NOW - 10, NOW - 5, ids[2]!);
    db.sqlite.exec("INSERT INTO scan_summaries SELECT 'old',id,49,0,0,0,0,1730000000 FROM keywords;");
    const audit = db.sqlite.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)');
    for (let i = 0; i < 105; i++) audit.run(`ephemeral-${i}`, 'queue_delivery', 'removed', OLD, '{}');
    audit.run('active-queue', 'queue_publication', ids[0]!, OLD, '{}');
    audit.run('release', 'release_approved', 'release-id', OLD, '{}');
    const first = await runOperations(repository, NOW, usage());
    expect(first.deletedJobs).toBe(100); expect(first.deletedAuditEvents).toBe(100);
    expect(first.unknownJobs).toBe(1); expect(first.alerts.map(a => a.code)).toContain('unknown_paid_outcome');
    await runOperations(repository, NOW, usage()); await runOperations(repository, NOW, usage());
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM jobs').get()?.n).toBe(3);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE id IN ('active-queue','release')").get()?.n).toBe(2);
    expect(db.sqlite.prepare('SELECT SUM(reserved_microusd) AS total FROM scans').get()?.total).toBe(612500);
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM scan_summaries').get()?.n).toBe(1);
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM configs').get()?.n).toBe(1);
    expect(db.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
  it('uses a calendar-month boundary and keeps recent terminal detail', async () => {
    const { db, repository } = await fixture();
    const boundary = Math.floor(Date.parse('2026-02-06T12:00:00Z') / 1000);
    db.sqlite.exec("INSERT INTO monthly_budgets VALUES('2026-02',5000000,'test');");
    db.sqlite.prepare("INSERT INTO scans SELECT 'boundary',business_id,config_id,'2026-02-06',?,'2026-02',spend_phase,1,2500,2500,'cancelled',?,?,? FROM scans WHERE id='old'").run(boundary, boundary, boundary + 86400, boundary + 86400);
    db.sqlite.exec("INSERT INTO jobs(id,scan_id,config_id,keyword_id,point_index) SELECT 'boundary-job','boundary','config',id,0 FROM keywords LIMIT 1; UPDATE jobs SET state='cancelled' WHERE id='boundary-job';");
    await runOperations(repository, NOW, usage());
    expect(db.sqlite.prepare("SELECT id FROM jobs WHERE id='boundary-job'").get()?.id).toBe('boundary-job');
  });
  it('holds collection on observed quota/CPU stops and distinguishes unavailable or stale telemetry', async () => {
    const { db, repository } = await fixture();
    const missing = await runOperations(repository, NOW);
    expect(missing.alerts.map(a => a.code)).toContain('usage_observation_missing'); expect(missing.paused).toBe(false);
    const stale = await runOperations(repository, NOW, usage({ observedAt: NOW - 3601, d1RowsWritten: 999999 }));
    expect(stale.alerts.map(a => a.code)).toContain('usage_observation_stale'); expect(stale.paused).toBe(false);
    const stopped = await runOperations(repository, NOW, usage({ d1RowsWritten: 50000, cpuLimitTerminations: 1 }));
    expect(stopped.paused).toBe(true); expect(stopped.alerts.filter(a => a.severity === 'stop').map(a => a.code)).toEqual(['d1_usage_stop', 'cpu_limit_termination']);
    expect(db.sqlite.prepare('SELECT scans_paused FROM operational_control').get()?.scans_paused).toBe(1);
  });
  it('counts recovery accounting and does not mutate while a recovery is active', async () => {
    const { db, repository } = await fixture();
    db.sqlite.prepare("INSERT INTO recovery_reservations VALUES('incident','month','2027-03',4000000,?)").run(NOW);
    db.sqlite.prepare("INSERT INTO recovery_reservations VALUES('incident','phase','development',800000,?)").run(NOW);
    db.sqlite.prepare("INSERT INTO recovery_evidence VALUES('incident','lost','lost-scan','unknown',?,NULL,'unreviewed')").run(NOW);
    db.sqlite.exec('UPDATE recovery_control SET active=1;');
    const before = db.sqlite.prepare('SELECT total_changes() AS n').get()?.n;
    const result = await runOperations(repository, NOW, usage({ databaseBytes: 350000000 }));
    expect(result).toMatchObject({ recoveryActive: true, deletedJobs: 0, unknownJobs: 1, monthlyReservedMicrousd: 4000000, developmentReservedMicrousd: 800000 });
    expect(db.sqlite.prepare('SELECT total_changes() AS n').get()?.n).toBe(before);
  });
});
