import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { TallymanRepository, type AdmissionInput } from '../../src/db/repository';
import { claimJobStatement } from '../../src/db/claim';
import { configFixture } from './fixtures';
import { SqliteD1 } from './sqlite-d1';

const NOW = Math.floor(Date.parse('2027-01-05T23:00:00Z') / 1000);
const instances: SqliteD1[] = [];
function database(migrate = true): SqliteD1 { const value = new SqliteD1(':memory:', migrate); instances.push(value); return value; }
afterEach(() => { for (const value of instances.splice(0)) value.sqlite.close(); });
const metadata = { id: 'config-one', revision: 1, sourceCommit: 'abcdef123456', createdAt: NOW - 10 };
function scheduled(overrides: Partial<AdmissionInput> = {}): AdmissionInput {
  return { id: 'scan-one', businessId: 'fixture-business', configId: 'config-one', phase: 'development', now: NOW,
    scheduledAt: NOW, scheduleSlot: '2027-01-06', hardEnabled: true,
    mode: { kind: 'scheduled', nextSlot: '2027-01-13', nextDueAt: NOW + 604800 }, ...overrides };
}
async function ready(db: SqliteD1, small = false): Promise<TallymanRepository> {
  const repository = new TallymanRepository(db.asD1());
  const config = configFixture();
  if (small) { config.keywords = ['fixture']; config.grid.excludedPointIndexes = Array.from({ length: 46 }, (_v, n) => n + 3); }
  await repository.importConfig(config, metadata);
  await repository.setBusinessEnabled('fixture-business', true, NOW - 5);
  await repository.setPaused(false, 'Synthetic tests', NOW - 5);
  return repository;
}
async function activate(repository: TallymanRepository, slot = '2027-01-06', due = NOW): Promise<void> {
  await repository.activateConfig({ businessId: 'fixture-business', configId: 'config-one', nextSlot: slot, nextDueAt: due, now: due - 1 });
}

describe('D1 repository SQL against SQLite', () => {
  it('migrates both fresh and previous-schema databases without losing existing state', () => {
    const fresh = database();
    expect(fresh.sqlite.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
    expect(fresh.sqlite.prepare('SELECT scans_paused FROM operational_control').get()?.scans_paused).toBe(1);
    const upgrade = database(false);
    upgrade.sqlite.exec(readFileSync('migrations/0001_initial.sql', 'utf8'));
    upgrade.sqlite.exec("INSERT INTO businesses(id,name) VALUES ('existing','Preserved history owner')");
    upgrade.sqlite.exec(readFileSync('migrations/0002_accounting_guards.sql', 'utf8'));
    expect(upgrade.sqlite.prepare("SELECT name FROM businesses WHERE id='existing'").get()?.name).toBe('Preserved history owner');
    expect(upgrade.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
  it('imports an immutable revision idempotently without enabling business or collection', async () => {
    const db = database(); const repository = new TallymanRepository(db.asD1());
    const imported = await repository.importConfig(configFixture(), metadata);
    await repository.importConfig(configFixture(), metadata);
    expect(imported.expectedJobs).toBe(245);
    expect(db.sqlite.prepare('SELECT count(*) AS n FROM configs').get()?.n).toBe(1);
    expect(db.sqlite.prepare('SELECT count(*) AS n FROM grid_points').get()?.n).toBe(49);
    expect(db.sqlite.prepare('SELECT enabled FROM businesses').get()?.enabled).toBe(0);
    expect(() => db.sqlite.exec("UPDATE configs SET revision=2")).toThrow(/config_immutable/);
    expect(() => db.sqlite.exec('DELETE FROM grid_points')).toThrow(/point_immutable/);
    const changed = configFixture(); changed.search.zoom = 18;
    await expect(repository.importConfig(changed, metadata)).rejects.toThrow(/config_id_conflict/);
  });
  it('admits exactly 245 jobs atomically; duplicate delivery never reserves again', async () => {
    const db = database(); const repository = await ready(db); await activate(repository);
    const [a, b] = await Promise.all([repository.admitScan(scheduled()), repository.admitScan(scheduled({ id: 'scan-racer' }))]);
    expect([a.admitted, b.admitted].filter(Boolean)).toHaveLength(1);
    expect(db.sqlite.prepare('SELECT count(*) AS n FROM scans').get()?.n).toBe(1);
    expect(db.sqlite.prepare('SELECT count(*) AS n FROM jobs').get()?.n).toBe(245);
    expect(db.sqlite.prepare('SELECT reserved_microusd FROM scans').get()?.reserved_microusd).toBe(612500);
    expect(db.sqlite.prepare('SELECT next_slot FROM schedules').get()?.next_slot).toBe('2027-01-13');
    expect(db.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
  it('lets only one competing business reserve the final monthly allocation', async () => {
    const db = database(); const repository = await ready(db); await activate(repository);
    const other = configFixture(); other.business.id = 'second-business';
    await repository.importConfig(other, { ...metadata, id: 'config-two' });
    await repository.setBusinessEnabled('second-business', true, NOW);
    await repository.activateConfig({ businessId: 'second-business', configId: 'config-two', nextSlot: '2027-01-06', nextDueAt: NOW, now: NOW - 1 });
    db.sqlite.exec("INSERT INTO monthly_budgets VALUES('2027-01',612500,'last-allocation')");
    const results = await Promise.all([repository.admitScan(scheduled()), repository.admitScan(scheduled({ id: 'other-scan', businessId: 'second-business', configId: 'config-two' }))]);
    expect(results.filter((result) => result.admitted)).toHaveLength(1);
    expect(db.sqlite.prepare('SELECT sum(reserved_microusd) AS n FROM scans').get()?.n).toBe(612500);
    expect(db.sqlite.prepare('SELECT count(*) AS n FROM jobs').get()?.n).toBe(245);
  });
  it('keeps cumulative development allowance across months, new repositories, and approval IDs', async () => {
    const db = database(); const repository = await ready(db); await activate(repository);
    expect((await repository.admitScan(scheduled())).admitted).toBe(true);
    const february = Math.floor(Date.parse('2027-02-02T23:00:00Z') / 1000);
    const restarted = new TallymanRepository(db.asD1()); await activate(restarted, '2027-02-03', february);
    const rejected = await restarted.admitScan(scheduled({ id: 'scan-february', now: february, scheduledAt: february,
      scheduleSlot: '2027-02-03', mode: { kind: 'scheduled', nextSlot: '2027-02-10', nextDueAt: february + 604800 } }));
    expect(rejected).toEqual({ admitted: false, reason: 'phase_budget_exceeded' });
    expect(db.sqlite.prepare('SELECT sum(reserved_microusd) AS n FROM scans').get()?.n).toBe(612500);
    expect(db.sqlite.prepare("SELECT count(*) AS n FROM monthly_budgets WHERE month='2027-02'").get()?.n).toBe(0);
    expect(() => db.sqlite.exec('DELETE FROM scans')).toThrow(/scan_accounting_permanent/);
    expect(() => db.sqlite.exec("UPDATE spending_phases SET cumulative_cap_microusd=2000000 WHERE id='development'")).toThrow(/development_ceiling_exceeded/);
  });
  it('refuses production until release and does not raise the application ceiling to provider allowance', async () => {
    const db = database(); const repository = await ready(db); await activate(repository);
    expect(await repository.admitScan(scheduled({ phase: 'production' }))).toEqual({ admitted: false, reason: 'spending_phase_disabled' });
    expect(db.sqlite.prepare('SELECT count(*) AS n FROM jobs').get()?.n).toBe(0);
    expect(() => db.sqlite.exec("INSERT INTO monthly_budgets VALUES('2027-01',20000000,'bad')")).toThrow(/application_monthly_ceiling_exceeded/);
  });
  it('enforces monthly budget atomically and preserves the earlier tighter policy', async () => {
    const db = database(); const repository = await ready(db); await activate(repository);
    db.sqlite.exec("INSERT INTO monthly_budgets VALUES('2027-01',612499,'approved-lower-policy')");
    expect(await repository.admitScan(scheduled())).toEqual({ admitted: false, reason: 'monthly_budget_exceeded' });
    expect(db.sqlite.prepare('SELECT count(*) AS n FROM jobs').get()?.n).toBe(0);
    expect(db.sqlite.prepare('SELECT cap_microusd FROM monthly_budgets').get()?.cap_microusd).toBe(612499);
    expect(db.sqlite.prepare('SELECT next_slot FROM schedules').get()?.next_slot).toBe('2027-01-06');
  });
  it('checks durable pause and hard stop before admission and paid intent', async () => {
    const db = database(); const repository = await ready(db); await activate(repository);
    expect((await repository.admitScan(scheduled({ hardEnabled: false }))).admitted).toBe(false);
    await repository.setPaused(true, 'Pause test', NOW);
    expect((await repository.admitScan(scheduled())).admitted).toBe(false);
    await repository.setPaused(false, 'Resume test', NOW);
    await repository.admitScan(scheduled());
    const id = String(db.sqlite.prepare('SELECT id FROM jobs LIMIT 1').get()?.id);
    expect(await repository.claimJob(id, 'claim-one', NOW)).not.toBeNull();
    await repository.setPaused(true, 'Pause before intent', NOW);
    expect(await repository.startPaidAttempt(id, 'claim-one', NOW, true)).toBeNull();
    expect((await repository.getJob(id))?.paid_attempts).toBe(0);
  });
  it.each([false, true])('keeps admission and budget policies frozen when recovery starts before its batch (existing month: %s)', async (existingMonth) => {
    const db = database(); const repository = await ready(db);
    const config = configFixture();
    config.limits.monthlyBudgetMicrousd = 2_000_000;
    config.limits.developmentPhaseBudgetMicrousd = 750_000;
    await repository.importConfig(config, { ...metadata, id: 'lower-policy', revision: 2 });
    await repository.activateConfig({ businessId: 'fixture-business', configId: 'lower-policy', nextSlot: '2027-01-06', nextDueAt: NOW, now: NOW - 1 });
    if (existingMonth) db.sqlite.exec("INSERT INTO monthly_budgets VALUES('2027-01',5000000,'checkpoint-policy')");
    const snapshot = () => ({
      budgets: db.sqlite.prepare('SELECT * FROM monthly_budgets').all(),
      phases: db.sqlite.prepare('SELECT * FROM spending_phases ORDER BY id').all(),
      schedules: db.sqlite.prepare('SELECT * FROM schedules').all(),
      scans: db.sqlite.prepare('SELECT * FROM scans').all(),
      jobs: db.sqlite.prepare('SELECT * FROM jobs').all(),
    });
    const before = snapshot(); const batch = db.batch.bind(db);
    let batches = 0;
    db.batch = async (statements) => {
      batches++;
      // The admission read has completed. Its policy writes must observe this barrier too.
      db.sqlite.exec('UPDATE recovery_control SET active=1; UPDATE operational_control SET scans_paused=1;');
      return batch(statements);
    };
    expect(await repository.admitScan(scheduled({ configId: 'lower-policy' })))
      .toEqual({ admitted: false, reason: 'paused_or_ineligible' });
    expect(batches).toBe(1);
    expect(snapshot()).toEqual(before);
  });
  it('freezes expired claims and late results if recovery begins before their write batch', async () => {
    const db = database(); const repository = await ready(db, true);
    await repository.admitScan(scheduled({ scheduleSlot: 'manual:recovery', mode: { kind: 'calibration', approvalId: 'recovery', budgetMonth: '2027-01' } }));
    const ids = db.sqlite.prepare('SELECT id FROM jobs ORDER BY point_index').all().map(row => String(row.id));
    await repository.claimJob(ids[0]!, 'unspent-owner', NOW);
    await repository.claimJob(ids[1]!, 'paid-owner', NOW);
    await repository.startPaidAttempt(ids[1]!, 'paid-owner', NOW, true);
    const before = db.sqlite.prepare('SELECT * FROM jobs ORDER BY id').all();
    const batch = db.batch.bind(db);
    db.batch = async (statements) => {
      db.sqlite.exec('UPDATE recovery_control SET active=1');
      return batch(statements);
    };
    await repository.recoverExpiredClaims(NOW + 121);
    expect(await repository.claimJob(ids[2]!, 'new-owner', NOW + 121)).toBeNull();
    expect(await repository.startPaidAttempt(ids[0]!, 'unspent-owner', NOW + 1, true)).toBeNull();
    expect(await repository.recordOutcome(ids[1]!, 'paid-owner', {
      state: 'failed', errorCode: 'provider_error', pauseReason: 'provider_budget', providerCostMicrousd: 3000,
    }, NOW + 122)).toBe(false);
    expect(db.sqlite.prepare('SELECT * FROM jobs ORDER BY id').all()).toEqual(before);
    expect(db.sqlite.prepare('SELECT scans_paused FROM operational_control').get()?.scans_paused).toBe(0);
    expect(db.sqlite.prepare('SELECT reserved_microusd FROM scans').get()?.reserved_microusd).toBe(7500);
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM scan_summaries').get()?.n).toBe(0);
  });
  it.each([false, true])('freezes finalization and existing summaries when recovery starts before commit (existing summary: %s)', async (existingSummary) => {
    const db = database(); const repository = await ready(db, true);
    await repository.admitScan(scheduled({ scheduleSlot: 'manual:finalize', mode: { kind: 'calibration', approvalId: 'finalize', budgetMonth: '2027-01' } }));
    db.sqlite.prepare("UPDATE jobs SET state='cancelled',finished_at=?,error_code='fixture_cancelled'").run(NOW + 1);
    if (existingSummary) await repository.finalizeScan('scan-one', NOW + 1);
    const snapshot = () => ({
      scan: db.sqlite.prepare('SELECT * FROM scans').all(),
      summaries: db.sqlite.prepare('SELECT * FROM scan_summaries').all(),
    });
    const before = snapshot(); const batch = db.batch.bind(db);
    db.batch = async (statements) => {
      db.sqlite.exec('UPDATE recovery_control SET active=1');
      return batch(statements);
    };
    await repository.finalizeScan('scan-one', NOW + 2);
    expect(snapshot()).toEqual(before);
  });
  it('reserves dispatch authority once and preserves unknown evidence through lease expiry', async () => {
    const db = database(); const repository = await ready(db); await activate(repository); await repository.admitScan(scheduled());
    const id = String(db.sqlite.prepare('SELECT id FROM jobs LIMIT 1').get()?.id);
    const claims = await Promise.all([repository.claimJob(id, 'claim-a', NOW), repository.claimJob(id, 'claim-b', NOW)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await repository.startPaidAttempt(id, 'claim-b', NOW, true)).toBeNull();
    expect(await repository.startPaidAttempt(id, 'claim-a', NOW, true)).not.toBeNull();
    expect(await repository.startPaidAttempt(id, 'claim-a', NOW, true)).toBeNull();
    await repository.recoverExpiredClaims(NOW + 121);
    expect((await repository.getJob(id))?.state).toBe('unknown');
    expect(() => db.sqlite.exec(`UPDATE jobs SET state='pending' WHERE id='${id}'`)).toThrow(/paid_replay_forbidden/);
    expect(() => db.sqlite.exec(`DELETE FROM jobs WHERE id='${id}'`)).toThrow(/paid_evidence_retained/);
    expect(await repository.recordOutcome(id, 'claim-a', { state: 'succeeded', outcome: 'not_found', observedAt: NOW, providerTaskId: 'fixture-task', providerCostMicrousd: 2000 }, NOW + 122)).toBe(true);
    const job = await repository.getJob(id);
    expect(job).toMatchObject({ state: 'succeeded', outcome: 'not_found', rank: null, paid_attempts: 1 });
    expect(await repository.recordOutcome(id, 'claim-a', { state: 'succeeded', outcome: 'ranked', rank: 1, observedAt: NOW, providerTaskId: 'conflicting-task' }, NOW + 123)).toBe(false);
    expect((await repository.getJob(id))?.outcome).toBe('not_found');
  });
  it('reclaims unspent leases but rejects an obsolete owner after reassignment', async () => {
    const db = database(); const repository = await ready(db); await activate(repository); await repository.admitScan(scheduled());
    const id = String(db.sqlite.prepare('SELECT id FROM jobs LIMIT 1').get()?.id);
    await repository.claimJob(id, 'old-owner', NOW); await repository.recoverExpiredClaims(NOW + 61);
    await repository.claimJob(id, 'new-owner', NOW + 61);
    expect(await repository.startPaidAttempt(id, 'old-owner', NOW + 61, true)).toBeNull();
    expect(await repository.startPaidAttempt(id, 'new-owner', NOW + 61, true)).not.toBeNull();
  });
  it('recovers exactly 25 shared unpaid claims at their natural 60-second boundary without changing reservations', async () => {
    const db = database(); const repository = await ready(db); await activate(repository); await repository.admitScan(scheduled());
    await repository.setPaused(true, 'Prepare unpaid claim recovery', NOW);
    db.sqlite.exec('UPDATE businesses SET enabled=0');
    const ids = db.sqlite.prepare('SELECT id FROM jobs ORDER BY id LIMIT 25').all().map(row => String(row.id));
    const scans = db.sqlite.prepare('SELECT * FROM scans').all(), phases = db.sqlite.prepare('SELECT * FROM spending_phases').all();
    for (const [index, id] of ids.entries()) {
      if (index % 2 === 0) {
        const statement = claimJobStatement({ id, token: `owner-${index}`, now: NOW });
        expect(db.sqlite.prepare(statement.sql).all(...statement.params)).toHaveLength(1);
      } else expect(await repository.claimJob(id, `owner-${index}`, NOW)).not.toBeNull();
    }
    expect(db.sqlite.prepare("SELECT count(*) n FROM jobs WHERE state='claimed' AND paid_attempts=0 AND lease_until=?").get(NOW + 60)?.n).toBe(25);
    await repository.recoverExpiredClaims(NOW + 59);
    expect(db.sqlite.prepare("SELECT count(*) n FROM jobs WHERE state='claimed'").get()?.n).toBe(25);
    await repository.recoverExpiredClaims(NOW + 60);
    expect(db.sqlite.prepare("SELECT count(*) n FROM jobs WHERE state='pending' AND claim_token IS NULL AND lease_until IS NULL AND paid_attempts=0").get()?.n).toBe(245);
    expect(db.sqlite.prepare('SELECT * FROM scans').all()).toEqual(scans);
    expect(db.sqlite.prepare('SELECT * FROM spending_phases').all()).toEqual(phases);
    expect(db.sqlite.prepare('SELECT scans_paused FROM operational_control').get()?.scans_paused).toBe(1);
  });
  it('uses calibration approval IDs idempotently within the ordinary budget and refuses expanded scope', async () => {
    const db = database(); const repository = await ready(db, true);
    const calibration: AdmissionInput = { ...scheduled(), scheduleSlot: 'manual:approval-one', mode: { kind: 'calibration', approvalId: 'approval-one', budgetMonth: '2027-01' } };
    expect((await repository.admitScan(calibration)).admitted).toBe(true);
    expect((await repository.admitScan({ ...calibration, id: 'different-id' })).admitted).toBe(false);
    expect(db.sqlite.prepare('SELECT reserved_microusd FROM scans').get()?.reserved_microusd).toBe(7500);
    expect(db.sqlite.prepare('SELECT count(*) AS n FROM jobs').get()?.n).toBe(3);
  });
  it('shares the cumulative development ceiling across distinct calibration approval IDs', async () => {
    const db = database(); const repository = await ready(db, true);
    db.sqlite.exec("UPDATE spending_phases SET cumulative_cap_microusd=7500 WHERE id='development'");
    const one: AdmissionInput = { ...scheduled(), scheduleSlot: 'manual:approval-one', mode: { kind: 'calibration', approvalId: 'approval-one', budgetMonth: '2027-01' } };
    expect((await repository.admitScan(one)).admitted).toBe(true);
    const two: AdmissionInput = { ...one, id: 'scan-two', scheduleSlot: 'manual:approval-two', mode: { kind: 'calibration', approvalId: 'approval-two', budgetMonth: '2027-01' } };
    expect(await new TallymanRepository(db.asD1()).admitScan(two)).toEqual({ admitted: false, reason: 'phase_budget_exceeded' });
    expect(db.sqlite.prepare('SELECT count(*) AS n FROM jobs').get()?.n).toBe(3);
  });
  it('pauses collection when a recorded provider cost exceeds its reservation', async () => {
    const db = database(); const repository = await ready(db); await activate(repository); await repository.admitScan(scheduled());
    const id = String(db.sqlite.prepare('SELECT id FROM jobs LIMIT 1').get()?.id);
    await repository.claimJob(id, 'owner', NOW); await repository.startPaidAttempt(id, 'owner', NOW, true);
    await repository.recordOutcome(id, 'owner', { state: 'failed', errorCode: 'provider_error', providerCostMicrousd: 3000 }, NOW + 1);
    expect(db.sqlite.prepare('SELECT scans_paused FROM operational_control').get()?.scans_paused).toBe(1);
    expect(db.sqlite.prepare('SELECT reserved_microusd FROM scans').get()?.reserved_microusd).toBe(612500);
  });
  it('enforces the 245 paid-attempt UTC-day cap across businesses in the same write transaction', async () => {
    const db = database(); const repository = await ready(db); await activate(repository);
    db.sqlite.exec("UPDATE spending_phases SET enabled=1 WHERE id='production'");
    await repository.admitScan(scheduled({ phase: 'production' }));
    const ids = db.sqlite.prepare('SELECT id FROM jobs ORDER BY id').all().map((row) => String(row.id));
    for (const [index, id] of ids.entries()) {
      await repository.claimJob(id, `owner-${index}`, NOW);
      expect(await repository.startPaidAttempt(id, `owner-${index}`, NOW, true)).not.toBeNull();
    }
    const second = configFixture(); second.business.id = 'second-business'; second.keywords = ['fixture'];
    second.grid.excludedPointIndexes = Array.from({ length: 46 }, (_v, n) => n + 3);
    await repository.importConfig(second, { ...metadata, id: 'config-two' });
    await repository.setBusinessEnabled('second-business', true, NOW);
    await repository.activateConfig({ businessId: 'second-business', configId: 'config-two', nextSlot: '2027-01-06', nextDueAt: NOW, now: NOW - 1 });
    await repository.admitScan(scheduled({ id: 'second-scan', businessId: 'second-business', configId: 'config-two', phase: 'production' }));
    const id = String(db.sqlite.prepare("SELECT id FROM jobs WHERE scan_id='second-scan' LIMIT 1").get()?.id);
    await repository.claimJob(id, 'second-owner', NOW);
    expect(await repository.startPaidAttempt(id, 'second-owner', NOW, true)).toBeNull();
    expect(() => db.sqlite.prepare("UPDATE jobs SET state='request_started',paid_attempts=1,started_at=? WHERE id=?").run(NOW, id)).toThrow(/daily_attempt_ceiling_exceeded/);
    expect(db.sqlite.prepare('SELECT count(*) AS n FROM jobs WHERE paid_attempts=1').get()?.n).toBe(245);
  });
  it('atomically finalizes partial results and reconciles a late result without double counting', async () => {
    const db = database(); const repository = await ready(db, true);
    const input: AdmissionInput = { ...scheduled(), scheduleSlot: 'manual:quality', mode: { kind: 'calibration', approvalId: 'quality', budgetMonth: '2027-01' } };
    await repository.admitScan(input);
    const ids = db.sqlite.prepare('SELECT id FROM jobs ORDER BY point_index').all().map((row) => String(row.id));
    for (const id of ids) { await repository.claimJob(id, 'owner', NOW); await repository.startPaidAttempt(id, 'owner', NOW, true); }
    await repository.recordOutcome(ids[0]!, 'owner', { state: 'succeeded', outcome: 'ranked', rank: 3, observedAt: NOW, providerTaskId: 'ranked' }, NOW + 1);
    await repository.recordOutcome(ids[1]!, 'owner', { state: 'succeeded', outcome: 'not_found', observedAt: NOW, providerTaskId: 'absent' }, NOW + 1);
    await repository.recordOutcome(ids[2]!, 'owner', { state: 'unknown', errorCode: 'timeout' }, NOW + 1);
    expect((await repository.getScan('scan-one'))?.state).toBe('partial');
    expect(db.sqlite.prepare('SELECT expected_count,measured_count,rank_score_sum FROM scan_summaries').get()).toEqual({ expected_count: 3, measured_count: 2, rank_score_sum: 24 });
    await repository.recordOutcome(ids[2]!, 'owner', { state: 'succeeded', outcome: 'ranked', rank: 1, observedAt: NOW, providerTaskId: 'late-existing-result' }, NOW + 2);
    await repository.finalizeScan('scan-one', NOW + 2);
    expect((await repository.getScan('scan-one'))?.state).toBe('complete');
    expect(db.sqlite.prepare('SELECT measured_count,rank_score_sum,top3_count,top10_count FROM scan_summaries').get()).toEqual({ measured_count: 3, rank_score_sum: 25, top3_count: 2, top10_count: 2 });
  });
  it('refuses wrong local slot/month boundaries and expired scan admission', async () => {
    const db = database(); const repository = await ready(db); await activate(repository);
    await expect(repository.admitScan(scheduled({ scheduleSlot: '2027-02-06' }))).rejects.toThrow(/slot_time_mismatch/);
    expect((await repository.admitScan(scheduled({ now: NOW + 86400 }))).admitted).toBe(false);
    await expect(repository.activateConfig({ businessId: 'fixture-business', configId: 'config-one', nextSlot: '2027-01-06', nextDueAt: NOW, now: NOW })).rejects.toThrow(/future/);
  });
  it('commits a provider credential failure and operational pause together, but rejects a stale owner', async () => {
    const db = database(); const repository = await ready(db); await activate(repository); await repository.admitScan(scheduled());
    const id = String(db.sqlite.prepare('SELECT id FROM jobs LIMIT 1').get()?.id);
    await repository.claimJob(id, 'owner', NOW); await repository.startPaidAttempt(id, 'owner', NOW, true);
    expect(await repository.recordOutcome(id, 'stale-owner', { state: 'failed', errorCode: 'invalid_credentials', pauseReason: 'provider_credentials' }, NOW + 1)).toBe(false);
    expect(db.sqlite.prepare('SELECT scans_paused FROM operational_control').get()?.scans_paused).toBe(0);
    expect(await repository.recordOutcome(id, 'owner', { state: 'failed', errorCode: 'invalid_credentials', pauseReason: 'provider_credentials' }, NOW + 1)).toBe(true);
    expect((await repository.getJob(id))?.state).toBe('failed');
    expect(db.sqlite.prepare('SELECT scans_paused,reason FROM operational_control').get()).toEqual({ scans_paused: 1, reason: 'provider_credentials' });
    await expect(repository.recordOutcome(id, 'owner', { state: 'failed', errorCode: 'invalid_credentials', pauseReason: 'unsafe message with secret' }, NOW + 1)).rejects.toThrow(/invalid_pause_category/);
  });
  it('rolls back the outcome if the same-batch pause cannot be persisted', async () => {
    const db = database(); const repository = await ready(db); await activate(repository); await repository.admitScan(scheduled());
    const id = String(db.sqlite.prepare('SELECT id FROM jobs LIMIT 1').get()?.id);
    await repository.claimJob(id, 'owner', NOW); await repository.startPaidAttempt(id, 'owner', NOW, true);
    db.sqlite.exec("CREATE TRIGGER fixture_pause_failure BEFORE UPDATE ON operational_control BEGIN SELECT RAISE(ABORT,'fixture_failure'); END");
    await expect(repository.recordOutcome(id, 'owner', { state: 'failed', errorCode: 'payment_required', pauseReason: 'provider_budget' }, NOW + 1)).rejects.toThrow(/fixture_failure/);
    expect((await repository.getJob(id))?.state).toBe('request_started');
  });
  it('uses intended indexed dispatch, attempt counting and history query paths', () => {
    const db = database();
    const plan = (sql: string): string => JSON.stringify(db.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all());
    expect(plan("SELECT id FROM jobs WHERE state='pending' AND last_enqueued_at<1 ORDER BY last_enqueued_at,id LIMIT 25")).toContain('jobs_dispatch');
    expect(plan('SELECT count(*) FROM jobs WHERE started_at>=1 AND started_at<86400')).toContain('jobs_started');
    expect(plan("SELECT id FROM scans WHERE business_id='fixture' ORDER BY scheduled_at DESC,id LIMIT 20")).toContain('scans_history');
  });
});
