import { afterEach, describe, expect, it } from 'vitest';
import { TallymanRepository } from '../../src/db/repository';
import { configFixture } from './fixtures';
import { SqliteD1 } from './sqlite-d1';

const NOW = Math.floor(Date.parse('2027-01-05T23:00:00Z') / 1000);
const databases: SqliteD1[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.sqlite.close(); });
async function setup() {
  const db = new SqliteD1(); databases.push(db);
  const repository = new TallymanRepository(db.asD1());
  await repository.importConfig(configFixture(), { id: 'config', revision: 1, sourceCommit: 'abcdef123456', createdAt: NOW - 2 });
  await repository.setBusinessEnabled('fixture-business', true, NOW - 1);
  await repository.setPaused(false, 'Synthetic recovery test', NOW - 1);
  await repository.activateConfig({ businessId: 'fixture-business', configId: 'config', nextSlot: '2027-01-06', nextDueAt: NOW, now: NOW - 1 });
  await repository.admitScan({ id: 'scan', businessId: 'fixture-business', configId: 'config', phase: 'development', now: NOW,
    scheduledAt: NOW, scheduleSlot: '2027-01-06', hardEnabled: true,
    mode: { kind: 'scheduled', nextSlot: '2027-01-13', nextDueAt: NOW + 604800 } });
  const ids = db.sqlite.prepare('SELECT id FROM jobs ORDER BY id').all().map(row => String(row.id));
  return { db, repository, ids };
}
function audit(db: SqliteD1) { return db.sqlite.prepare("SELECT * FROM audit_events WHERE event_type='claim_recovered' ORDER BY subject_id").all(); }
function accounting(db: SqliteD1) {
  return { scans: db.sqlite.prepare('SELECT * FROM scans').all(), months: db.sqlite.prepare('SELECT * FROM monthly_budgets').all(),
    phases: db.sqlite.prepare('SELECT * FROM spending_phases ORDER BY id').all() };
}

describe('atomic unpaid claim recovery evidence', () => {
  it('audits a genuine 60-second lease exactly once, using its original token and actual recovery time', async () => {
    const { db, repository, ids } = await setup(), id = ids[0]!;
    const before = accounting(db);
    expect(await repository.claimJob(id, 'original-owner', NOW)).toMatchObject({ state: 'claimed', lease_until: NOW + 60 });
    expect(await repository.recoverExpiredClaims(NOW + 59)).toEqual({ unpaidRecovered: 0, paidUnknown: 0 });
    expect(audit(db)).toEqual([]);
    expect(await repository.recoverExpiredClaims(NOW + 60)).toEqual({ unpaidRecovered: 1, paidUnknown: 0 });
    expect(await repository.getJob(id)).toMatchObject({ state: 'pending', claim_token: null, lease_until: null, paid_attempts: 0 });
    expect(audit(db)).toEqual([{ id: `claim-recovered:${id}:original-owner`, event_type: 'claim_recovered', subject_id: id,
      created_at: NOW + 60, details_json: JSON.stringify({ schemaVersion: 1, claimToken: 'original-owner', leaseUntil: NOW + 60, recoveredAt: NOW + 60 }) }]);
    expect(await repository.recoverExpiredClaims(NOW + 61)).toEqual({ unpaidRecovered: 0, paidUnknown: 0 });
    expect(audit(db)).toHaveLength(1); expect(accounting(db)).toEqual(before);
  });
  it('recovers and audits only the first 25 expired unpaid leases ordered by lease and ID', async () => {
    const { db, repository, ids } = await setup(), selected = ids.slice(0, 30), before = accounting(db);
    for (const [index, id] of [...selected].reverse().entries()) await repository.claimJob(id, `owner-${index}`, NOW + (index < 5 ? 1 : 0));
    const first = db.sqlite.prepare("SELECT id FROM jobs WHERE state='claimed' ORDER BY lease_until,id LIMIT 25").all().map(row => String(row.id));
    expect(await repository.recoverExpiredClaims(NOW + 61)).toEqual({ unpaidRecovered: 25, paidUnknown: 0 });
    expect(audit(db).map(row => row.subject_id)).toEqual([...first].sort());
    expect(db.sqlite.prepare("SELECT COUNT(*) n FROM jobs WHERE state='claimed'").get()?.n).toBe(5);
    expect(await repository.recoverExpiredClaims(NOW + 62, 2)).toEqual({ unpaidRecovered: 2, paidUnknown: 0 });
    expect(await repository.recoverExpiredClaims(NOW + 63)).toEqual({ unpaidRecovered: 3, paidUnknown: 0 });
    expect(audit(db)).toHaveLength(30); expect(accounting(db)).toEqual(before);
  });
  it('paid intent expiry retains its token and evidence, emits no unpaid audit, and cannot be replayed', async () => {
    const { db, repository, ids } = await setup(), unpaid = ids[0]!, paid = ids[1]!;
    await repository.claimJob(unpaid, 'unpaid-owner', NOW); await repository.claimJob(paid, 'paid-owner', NOW);
    await repository.startPaidAttempt(paid, 'paid-owner', NOW, true);
    const started = await repository.getJob(paid), before = accounting(db);
    expect(await repository.recoverExpiredClaims(NOW + 121)).toEqual({ unpaidRecovered: 1, paidUnknown: 1 });
    expect(await repository.getJob(paid)).toEqual({ ...started, state: 'unknown', finished_at: NOW + 121, error_code: 'stale_paid_intent' });
    expect(audit(db).map(row => row.subject_id)).toEqual([unpaid]);
    expect(await repository.claimJob(paid, 'replay-owner', NOW + 122)).toBeNull();
    expect(await repository.startPaidAttempt(paid, 'paid-owner', NOW + 122, true)).toBeNull();
    expect(await repository.recoverExpiredClaims(NOW + 123)).toEqual({ unpaidRecovered: 0, paidUnknown: 0 });
    expect(accounting(db)).toEqual(before);
  });
  it('an insert-only audit collision rolls back every unpaid and paid transition without replacing proof', async () => {
    const { db, repository, ids } = await setup();
    for (const [index, id] of ids.slice(0, 3).entries()) await repository.claimJob(id, `owner-${index}`, NOW);
    await repository.startPaidAttempt(ids[2]!, 'owner-2', NOW, true);
    db.sqlite.prepare("INSERT INTO audit_events VALUES(?,'claim_recovered',?,?,'{}')")
      .run(`claim-recovered:${ids[1]}:owner-1`, ids[1]!, NOW);
    const jobs = db.sqlite.prepare('SELECT * FROM jobs ORDER BY id').all(), before = audit(db), budgets = accounting(db);
    await expect(repository.recoverExpiredClaims(NOW + 121)).rejects.toThrow(/UNIQUE/);
    expect(db.sqlite.prepare('SELECT * FROM jobs ORDER BY id').all()).toEqual(jobs);
    expect(audit(db)).toEqual(before); expect(accounting(db)).toEqual(budgets);
  });
  it('a later paid update failure rolls back earlier audit inserts and unpaid resets', async () => {
    const { db, repository, ids } = await setup();
    await repository.claimJob(ids[0]!, 'unpaid-owner', NOW); await repository.claimJob(ids[1]!, 'paid-owner', NOW);
    await repository.startPaidAttempt(ids[1]!, 'paid-owner', NOW, true);
    const before = db.sqlite.prepare('SELECT * FROM jobs ORDER BY id').all();
    db.sqlite.exec("CREATE TRIGGER fail_paid_recovery BEFORE UPDATE OF state ON jobs WHEN NEW.state='unknown' BEGIN SELECT RAISE(ABORT,'fixture_failure'); END");
    await expect(repository.recoverExpiredClaims(NOW + 121)).rejects.toThrow(/fixture_failure/);
    expect(audit(db)).toEqual([]); expect(db.sqlite.prepare('SELECT * FROM jobs ORDER BY id').all()).toEqual(before);
  });
  it('recovery activation immediately before the batch freezes updates and new audit evidence', async () => {
    const { db, repository, ids } = await setup();
    await repository.claimJob(ids[0]!, 'unpaid-owner', NOW); await repository.claimJob(ids[1]!, 'paid-owner', NOW);
    await repository.startPaidAttempt(ids[1]!, 'paid-owner', NOW, true);
    const before = db.sqlite.prepare('SELECT * FROM jobs ORDER BY id').all(), budgets = accounting(db), batch = db.batch.bind(db);
    db.batch = async statements => { db.sqlite.exec('UPDATE recovery_control SET active=1'); return batch(statements); };
    expect(await repository.recoverExpiredClaims(NOW + 121)).toEqual({ unpaidRecovered: 0, paidUnknown: 0 });
    expect(audit(db)).toEqual([]); expect(db.sqlite.prepare('SELECT * FROM jobs ORDER BY id').all()).toEqual(before);
    expect(accounting(db)).toEqual(budgets);
  });
  it('reusing an already recovered claim token cannot silently overwrite or manufacture a second proof', async () => {
    const { db, repository, ids } = await setup(), id = ids[0]!;
    await repository.claimJob(id, 'same-owner', NOW); await repository.recoverExpiredClaims(NOW + 60);
    await repository.claimJob(id, 'same-owner', NOW + 61);
    const before = audit(db);
    await expect(repository.recoverExpiredClaims(NOW + 121)).rejects.toThrow(/UNIQUE/);
    expect(audit(db)).toEqual(before);
    expect(await repository.getJob(id)).toMatchObject({ state: 'claimed', claim_token: 'same-owner', lease_until: NOW + 121 });
  });
});
