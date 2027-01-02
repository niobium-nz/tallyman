import { afterEach, describe, expect, it } from 'vitest';
import { TallymanRepository } from '../../src/db/repository';
import { runOperations, type UsageObservation } from '../../src/worker/operations';
import { CPU_RECORD_ID, nextCpuSignal, USAGE_METRICS, type UsageMetricName, type UsageSource } from '../../src/worker/usage';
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
function usage(change: Partial<Record<UsageMetricName | 'observedAt', number>> = {}): UsageObservation {
  const at = change.observedAt ?? NOW;
  const metrics = Object.fromEntries(Object.entries(USAGE_METRICS).map(([name, scope]) => [name,
    { quality: 'unknown', source: 'unavailable', scope, coverage: 'unknown', value: null, windowStart: null, windowEnd: null, observedAt: null, reason: 'not_collected' }])) as UsageObservation['metrics'];
  const known: [UsageMetricName, UsageSource, number][] = [
    ['d1RowsRead', 'cloudflare_d1_database_insights', 100], ['d1RowsWritten', 'cloudflare_d1_database_insights', 10],
    ['databaseBytes', 'cloudflare_d1_database_inventory', 10000], ['dynamicRequests', 'cloudflare_graphql_workers', 50],
    ['logBytes', 'cloudflare_observability_usage', 100], ['cpuLimitTerminations', 'cloudflare_workers_logs', 0], ['queueOperations', 'cloudflare_graphql_queues', 0],
  ];
  for (const [name, source, value] of known) metrics[name] = {
    quality: source.startsWith('cloudflare_graphql') || source === 'cloudflare_observability_usage' ? 'estimated' : 'measured',
    source, scope: USAGE_METRICS[name], coverage: 'complete', value: change[name] ?? value,
    windowStart: name === 'databaseBytes' ? at : Math.floor(at / 86400) * 86400, windowEnd: at, observedAt: at, reason: null,
  };
  return { version: 1, capturedAt: at, environment: 'staging', databaseId: 'synthetic-database', workerName: 'tallyman-staging', queueId: 'synthetic-queue', metrics };
}

describe('bounded operational maintenance', () => {
  it('includes exceptional estimates in current operations and retires only old aggregate rows',async()=>{
    const {db,repository}=await fixture(),insert=db.sqlite.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)');
    const details=JSON.stringify({estimatedOps:4,receivedMessages:1,reason:'invalid_message'});
    insert.run('old-exceptional','queue_unreserved_delivery','queue-accounting',NOW-91*86400,details);
    insert.run('current-exceptional','queue_unreserved_delivery','queue-accounting',NOW,details);
    const result=await runOperations(repository,NOW);
    expect(result.queueOperations).toBe(4);
    expect(db.sqlite.prepare("SELECT id FROM audit_events WHERE event_type='queue_unreserved_delivery' ORDER BY id").all().map(x=>x.id)).toEqual(['current-exceptional']);
  });
  it('retains verbose claim audits through 90 days and protects active/unknown evidence beyond the cutoff', async () => {
    const { db, repository, ids } = await fixture();
    db.sqlite.prepare("UPDATE jobs SET state='pending' WHERE id=?").run(ids[0]!);
    db.sqlite.prepare("UPDATE jobs SET state='claimed',claim_token='active',lease_until=? WHERE id=?").run(OLD + 60, ids[1]!);
    db.sqlite.prepare("UPDATE jobs SET state='request_started',paid_attempts=1,started_at=? WHERE id=?").run(OLD, ids[2]!);
    db.sqlite.prepare("UPDATE jobs SET state='unknown',paid_attempts=1,started_at=? WHERE id=?").run(OLD, ids[3]!);
    const insert = db.sqlite.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)');
    for (const days of [89, 90, 91]) {
      insert.run(`terminal-claim-${days}`, 'claim_recovered', ids[4]!, NOW - days * 86400, '{}');
      insert.run(`terminal-delivery-${days}`, 'queue_delivery', 'removed-job', NOW - days * 86400, '{}');
    }
    for (let index = 0; index < 4; index++) insert.run(`protected-claim-${index}`, 'claim_recovered', ids[index]!, NOW - 91 * 86400, '{}');
    insert.run('administrative-recovery', 'recovery_completed', 'incident', OLD, '{}');
    insert.run('administrative-config', 'configuration_imported', 'configuration', OLD, '{}');
    const summary = await runOperations(repository, NOW, usage());
    expect(summary.deletedAuditEvents).toBe(2);
    expect(db.sqlite.prepare("SELECT id FROM audit_events WHERE id LIKE 'terminal-%' ORDER BY id").all().map(row => row.id))
      .toEqual(['terminal-claim-89', 'terminal-claim-90', 'terminal-delivery-89', 'terminal-delivery-90']);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE id LIKE 'protected-claim-%'").get()!.n).toBe(4);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE id LIKE 'administrative-%'").get()!.n).toBe(2);
  });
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
    expect(first.deletedJobs).toBe(25); expect(first.deletedAuditEvents).toBe(100);
    expect(first.unknownJobs).toBe(1); expect(first.alerts.map(a => a.code)).toContain('unknown_paid_outcome');
    for (let batch = 0; batch < 9; batch++) {
      const result = await runOperations(repository, NOW, usage());
      expect(result.deletedJobs).toBeLessThanOrEqual(25); expect(result.deletedSummaries).toBeLessThanOrEqual(25);
    }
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
  it.each([0, 1])('guards every mutation when recovery starts after reads, reporting its actual pause %i', async (paused) => {
    const { db, repository } = await fixture();
    db.sqlite.exec(`INSERT INTO scan_summaries SELECT 'old',id,49,0,0,0,0,1730000000 FROM keywords;
      DELETE FROM jobs WHERE keyword_id=(SELECT id FROM keywords ORDER BY id LIMIT 1);
      INSERT INTO audit_events VALUES('expired-delivery','queue_delivery','removed',1730000000,'{}');
      INSERT INTO audit_events VALUES('operations-latest','operation_observation','operations',1730000000,'{"prior":true}');`);
    if (paused) {
      const previous = nextCpuSignal(usage({ cpuLimitTerminations: 1 }), undefined, NOW)!;
      db.sqlite.prepare("INSERT INTO audit_events VALUES(?,'usage_cpu_signal','usage',?,?)")
        .run(CPU_RECORD_ID, NOW, JSON.stringify({ ...previous, reviewedAt: NOW, approvalId: 'prior-review' }));
    }
    const snapshot = () => ({
      jobs: db.sqlite.prepare('SELECT * FROM jobs ORDER BY id').all(),
      summaries: db.sqlite.prepare('SELECT * FROM scan_summaries ORDER BY scan_id,keyword_id').all(),
      audit: db.sqlite.prepare('SELECT * FROM audit_events ORDER BY id').all(),
    });
    const before = snapshot();
    const changesBefore = Number(db.sqlite.prepare('SELECT total_changes() AS n').get()?.n);
    const batch = db.batch.bind(db);
    let writesStarted = 0;
    db.batch = async (statements) => {
      writesStarted++;
      // Both initial reads have completed; no operation write may precede this batch.
      expect(db.sqlite.prepare('SELECT total_changes() AS n').get()?.n).toBe(changesBefore);
      db.sqlite.exec('UPDATE recovery_control SET active=1');
      db.sqlite.prepare("UPDATE operational_control SET scans_paused=?,reason='incident',updated_at=? WHERE id=1").run(paused, NOW);
      return batch(statements);
    };
    const result = await runOperations(repository, NOW, usage({ cpuLimitTerminations: 2 }));
    expect(writesStarted).toBe(1);
    expect(result).toMatchObject({ recoveryActive: true, paused: paused === 1,
      deletedJobs: 0, deletedSummaries: 0, deletedAuditEvents: 0 });
    expect(result.alerts).toContainEqual({ code: 'cpu_limit_termination', severity: 'stop' });
    expect(snapshot()).toEqual(before); // Covers CPU insert/CAS, pause audit, retention and latest audit.
    expect(db.sqlite.prepare('SELECT total_changes() AS n').get()?.n).toBe(changesBefore + 2);
    expect(db.sqlite.prepare('SELECT reason FROM operational_control WHERE id=1').get()?.reason).toBe('incident');
  });
});
