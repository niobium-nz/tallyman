import { afterEach, describe, expect, it, vi } from 'vitest';
import { TallymanRepository } from '../../src/db/repository';
import { collectFixture, type ProviderJob } from '../../src/provider';
import { consumeBatch } from '../../src/worker/consumer';
import { stagingBenchmarkExpired, validateEnvironment, type Env, type JobMessage } from '../../src/worker/env';
import { OPERATIONS_CRON, runCron, runScheduled } from '../../src/worker/scheduler';
import { configFixture } from '../db/fixtures';
import { SqliteD1 } from '../db/sqlite-d1';

const NOW = Date.parse('2027-01-05T23:00:00Z') / 1000;
const databases: SqliteD1[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of databases.splice(0)) db.sqlite.close(); });

function staging(overrides: Partial<Env> = {}): Env {
  return { DB: { prepare: vi.fn(), batch: vi.fn() } as unknown as D1Database,
    JOBS: { sendBatch: vi.fn() } as unknown as Queue<JobMessage>, ASSETS: { fetch: vi.fn() } as unknown as Fetcher,
    ENVIRONMENT: 'staging', PROVIDER_MODE: 'fixture', LOCAL_IDENTITY: 'false', SCANS_ENABLED: 'true',
    STAGING_BENCHMARK_UNTIL: String(NOW + 600), APPLICATION_VERSION: 'fixture-version',
    ACCESS_ISSUER: 'https://fixture.cloudflareaccess.com', ACCESS_AUDIENCE: 'fixture-audience', ...overrides };
}
function delivery(body: JobMessage = { version: 1, jobId: 'fixture-job', scanId: 'fixture-scan' }) {
  const message = { body, ack: vi.fn(), retry: vi.fn() };
  return { message, batch: { messages: [message] } as unknown as MessageBatch<JobMessage> };
}
async function ready(points = 1) {
  const db = new SqliteD1(); databases.push(db);
  const repository = new TallymanRepository(db.asD1());
  const config = configFixture(); config.keywords = ['synthetic'];
  config.grid.excludedPointIndexes = Array.from({ length: 49 - points }, (_, index) => index + points);
  await repository.importConfig(config, { id: 'benchmark-config', revision: 1, sourceCommit: 'abcdef123456', createdAt: NOW - 10 });
  await repository.setBusinessEnabled(config.business.id, true, NOW - 5);
  await repository.setPaused(false, 'Synthetic benchmark', NOW - 5);
  await repository.activateConfig({ businessId: config.business.id, configId: 'benchmark-config', nextSlot: '2027-01-06', nextDueAt: NOW, now: NOW - 1 });
  const queued: JobMessage[] = [];
  const env = staging({ DB: db.asD1(), JOBS: { sendBatch: vi.fn(async (messages: Iterable<{ body: JobMessage }>) => {
    queued.push(...Array.from(messages, item => item.body));
  }) } as unknown as Queue<JobMessage> });
  return { db, repository, env, queued };
}

/** Advance the actual clock after a selected completed request, recording any later request starts. */
function expireAfterOperation(db: SqliteD1, expires: (sql: string, kind: string, calls: Array<{ sql: string; kind: string }>) => boolean,
  advanceClock: () => void) {
  const observed = { calls: [] as Array<{ sql: string; kind: string }>, expired: false, callsAfterExpiry: 0,
    expire() { observed.expired = true; advanceClock(); } };
  const invoke = async (sql: string, kind: string, operation: () => Promise<unknown>) => {
    if (observed.expired) observed.callsAfterExpiry++;
    observed.calls.push({ sql, kind });
    const result = await operation();
    if (!observed.expired && expires(sql, kind, observed.calls)) observed.expire();
    return result;
  };
  const prepare = db.prepare.bind(db), batch = db.batch.bind(db);
  vi.spyOn(db, 'prepare').mockImplementation(sql => {
    const statement = prepare(sql);
    for (const kind of ['first', 'all', 'run'] as const) {
      const operation = statement[kind];
      Object.defineProperty(statement, kind, { value: (...args: unknown[]) =>
        invoke(sql, kind, () => Reflect.apply(operation, statement, args)) });
    }
    return statement;
  });
  Object.defineProperty(db, 'batch', { value: (...args: unknown[]) =>
    invoke('BATCH', 'batch', () => Reflect.apply(batch, db, args)), configurable: true });
  return observed;
}

describe('staging benchmark expiry', () => {
  it.each([undefined, '', ' ', '01', '0', '-1', '1.5', '1e9', 'NaN', 'Infinity', '9007199254740992', '8640000000001'])
    ('rejects a missing or malformed enabled staging deadline %s before database/provider work', async (until) => {
      const env = staging({ STAGING_BENCHMARK_UNTIL: until });
      const event = delivery(), collect = vi.fn();
      expect(() => validateEnvironment(env)).toThrow('invalid_benchmark_deadline');
      await expect(runScheduled(env)).rejects.toThrow('invalid_benchmark_deadline');
      await expect(consumeBatch(event.batch, env, { collect })).rejects.toThrow('invalid_benchmark_deadline');
      expect(env.DB.prepare).not.toHaveBeenCalled(); expect(env.DB.batch).not.toHaveBeenCalled();
      expect(env.JOBS.sendBatch).not.toHaveBeenCalled(); expect(collect).not.toHaveBeenCalled();
    });

  it('allows absent deadlines only for paused staging and rejects the binding outside staging', () => {
    expect(() => validateEnvironment(staging({ SCANS_ENABLED: 'false', STAGING_BENCHMARK_UNTIL: undefined }))).not.toThrow();
    expect(() => validateEnvironment(staging({ SCANS_ENABLED: 'false', STAGING_BENCHMARK_UNTIL: 'bad' }))).toThrow('invalid_benchmark_deadline');
    for (const until of ['', String(NOW + 600)]) {
      expect(() => validateEnvironment(staging({ ENVIRONMENT: 'production', PROVIDER_MODE: 'live', STAGING_BENCHMARK_UNTIL: until })))
        .toThrow('unsafe_benchmark_settings');
      expect(() => validateEnvironment(staging({ ENVIRONMENT: 'local', STAGING_BENCHMARK_UNTIL: until })))
        .toThrow('unsafe_benchmark_settings');
    }
    expect(() => validateEnvironment(staging({ ENVIRONMENT: 'production', PROVIDER_MODE: 'live', STAGING_BENCHMARK_UNTIL: undefined }))).not.toThrow();
    expect(() => validateEnvironment(staging({ ENVIRONMENT: 'local', LOCAL_IDENTITY: 'true', STAGING_BENCHMARK_UNTIL: undefined }))).not.toThrow();
  });

  it.each([NOW - 1, NOW])('does no database/provider work at or after deadline %i, regardless of injected job clocks', async (deadline) => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
    const env = staging({ STAGING_BENCHMARK_UNTIL: String(deadline) }), event = delivery(), collect = vi.fn();
    const extra = delivery();
    const batch = { messages: [event.message, extra.message] } as unknown as MessageBatch<JobMessage>;
    expect(stagingBenchmarkExpired(env)).toBe(true);
    expect(await runScheduled(env, { now: NOW - 100 })).toEqual({ admission: 'benchmark_expired', published: 0 });
    await runCron('*/15 * * * *', env, { now: NOW - 100 });
    await runCron(OPERATIONS_CRON, { ...env, SCANS_ENABLED: 'false' }, { now: NOW - 100 });
    await consumeBatch(batch, env, { now: () => NOW - 100, collect });
    expect(env.DB.prepare).not.toHaveBeenCalled(); expect(env.DB.batch).not.toHaveBeenCalled();
    expect(env.JOBS.sendBatch).not.toHaveBeenCalled(); expect(collect).not.toHaveBeenCalled();
    expect(event.message.ack).toHaveBeenCalledOnce(); expect(extra.message.ack).toHaveBeenCalledOnce();
    expect(event.message.retry).not.toHaveBeenCalled(); expect(extra.message.retry).not.toHaveBeenCalled();
  });

  it('exceptional debit expiry acknowledges only unhandled messages, no new database/provider work',async()=>{
    for(const boundary of ['after_debit','after_first_extra'] as const){
      const actual=vi.spyOn(Date,'now').mockReturnValue(NOW*1000);
      const {db,repository,env,queued}=await ready();await runScheduled(env,{now:NOW});
      const a=delivery(queued[0]!),b=delivery(queued[0]!),c=delivery(queued[0]!);
      const observed=expireAfterOperation(db,(sql,kind)=>boundary==='after_debit'&&kind==='run'&&sql.includes("'queue_unreserved_delivery'"),
        ()=>actual.mockReturnValue((NOW+600)*1000));
      if(boundary==='after_first_extra')b.message.retry.mockImplementation(()=>observed.expire());
      const collect=vi.fn();await consumeBatch({messages:[a.message,b.message,c.message]} as unknown as MessageBatch<JobMessage>,env,{now:()=>NOW,repository,collect});
      expect(a.message.ack).toHaveBeenCalledOnce();expect(c.message.ack).toHaveBeenCalledOnce();expect(c.message.retry).not.toHaveBeenCalled();
      if(boundary==='after_debit'){expect(b.message.ack).toHaveBeenCalledOnce();expect(b.message.retry).not.toHaveBeenCalled();}
      else{expect(b.message.retry).toHaveBeenCalledOnce();expect(b.message.ack).not.toHaveBeenCalled();}
      expect(observed.callsAfterExpiry).toBe(0);expect(collect).not.toHaveBeenCalled();
      expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='queue_unreserved_delivery'").get()?.n).toBe(1);
      expect(db.sqlite.prepare('SELECT SUM(paid_attempts) AS n FROM jobs').get()?.n).toBe(0);
      vi.restoreAllMocks();
    }
  });
  it('runs real scheduled, queue and paused operations work inside a valid window', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
    const { db, repository, env, queued } = await ready();
    const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network forbidden'));
    expect(stagingBenchmarkExpired(env)).toBe(false);
    expect(await runScheduled(env, { now: NOW, repository })).toEqual({ admission: 'admitted', published: 1 });
    const collect = vi.fn((job: ProviderJob) => collectFixture(job));
    await consumeBatch(delivery(queued[0]!).batch, env, { now: () => NOW, repository, collect });
    expect(collect).toHaveBeenCalledOnce(); expect(network).not.toHaveBeenCalled();
    expect(db.sqlite.prepare('SELECT state,paid_attempts FROM jobs').get()).toMatchObject({ state: 'succeeded', paid_attempts: 1 });
    await runCron(OPERATIONS_CRON, { ...env, SCANS_ENABLED: 'false' }, { now: NOW, repository });
    expect(db.sqlite.prepare("SELECT id FROM audit_events WHERE id='operations-latest'").get()).toBeTruthy();
  });

  it('stops before paid intent when the actual deadline passes during an input read', async () => {
    const wallClock = vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
    const { db, repository, env, queued } = await ready(); await runScheduled(env, { now: NOW, repository });
    const prepare = vi.spyOn(db, 'prepare'), load = repository.loadJobInput.bind(repository), intent = vi.spyOn(repository, 'startPaidAttempt');
    let readsAtExpiry = 0;
    vi.spyOn(repository, 'loadJobInput').mockImplementationOnce(async id => {
      const input = await load(id); readsAtExpiry = prepare.mock.calls.length;
      wallClock.mockReturnValue((NOW + 600) * 1000); return input;
    });
    const event = delivery(queued[0]!), collect = vi.fn();
    await consumeBatch(event.batch, env, { now: () => NOW, repository, collect });
    expect(prepare).toHaveBeenCalledTimes(readsAtExpiry); expect(intent).not.toHaveBeenCalled(); expect(collect).not.toHaveBeenCalled();
    expect(event.message.ack).toHaveBeenCalledOnce();
    expect(db.sqlite.prepare('SELECT state,paid_attempts FROM jobs').get()).toMatchObject({ state: 'claimed', paid_attempts: 0 });
  });

  it('retains an irreversible intent without new database work when a fixture finishes after expiry', async () => {
    const wallClock = vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
    const { db, repository, env, queued } = await ready(); await runScheduled(env, { now: NOW, repository });
    const prepare = vi.spyOn(db, 'prepare'), outcome = vi.spyOn(repository, 'recordOutcome');
    let readsAtExpiry = 0;
    const collect = vi.fn(async (job: ProviderJob) => {
      const result = await collectFixture(job); readsAtExpiry = prepare.mock.calls.length;
      wallClock.mockReturnValue((NOW + 600) * 1000); return result;
    });
    await consumeBatch(delivery(queued[0]!).batch, env, { now: () => NOW, repository, collect });
    expect(prepare).toHaveBeenCalledTimes(readsAtExpiry); expect(outcome).not.toHaveBeenCalled();
    expect(db.sqlite.prepare('SELECT state,paid_attempts,started_at FROM jobs').get())
      .toMatchObject({ state: 'request_started', paid_attempts: 1, started_at: NOW });
    expect(db.sqlite.prepare('SELECT reserved_microusd FROM scans').get()?.reserved_microusd).toBe(2500);
  });

  it.each(['candidate_read', 'first_publication', 'last_publication', 'queue_send'])
    ('starts no subsequent dispatch operation when expiry crosses %s', async stopAt => {
      const wallClock = vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
      const { db, repository, env } = await ready(2); await runScheduled(env, { now: NOW, repository });
      vi.mocked(env.JOBS.sendBatch).mockClear();
      const observed = expireAfterOperation(db, (sql, kind, calls) => {
        if (stopAt === 'candidate_read') return kind === 'all' && sql.startsWith('SELECT j.id,j.scan_id FROM jobs');
        const publication = kind === 'run' && sql.includes("SELECT ?,'queue_publication',j.id");
        const count = calls.filter(call => call.kind === 'run' && call.sql.includes("SELECT ?,'queue_publication',j.id")).length;
        return publication && (stopAt === 'first_publication' || (stopAt === 'last_publication' && count === 2));
      }, () => wallClock.mockReturnValue((NOW + 600) * 1000));
      if (stopAt === 'queue_send') {
        const send = vi.mocked(env.JOBS.sendBatch).getMockImplementation()!;
        vi.mocked(env.JOBS.sendBatch).mockImplementationOnce(async (...args) => {
          const result = await send(...args); observed.expire(); return result;
        });
      }
      // The accounting clock makes the existing unspent messages eligible for repair;
      // the independent wall clock still starts inside the benchmark window.
      expect(await runScheduled(env, { now: NOW + 3600, repository })).toEqual({ admission: 'benchmark_expired', published: 0 });
      expect(observed.expired).toBe(true); expect(observed.callsAfterExpiry).toBe(0);
      expect(env.JOBS.sendBatch).toHaveBeenCalledTimes(stopAt === 'queue_send' ? 1 : 0);
      const held = stopAt === 'candidate_read' ? 0 : stopAt === 'first_publication' ? 1 : 2;
      expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='queue_publication' AND json_extract(details_json,'$.status')='intent'").get()?.n).toBe(held);
      expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM jobs WHERE paid_attempts=0 AND last_enqueued_at=?').get(NOW)?.n).toBe(2);
    });

  it.each(['claim_recovery', 'expired_scan_read', 'deadline_batch', 'terminal_scan_read'])
    ('stops collector maintenance after expiry crosses %s', async stopAt => {
      const wallClock = vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
      const { db, repository, env } = await ready(); await runScheduled(env, { now: NOW, repository });
      vi.mocked(env.JOBS.sendBatch).mockClear();
      if (stopAt === 'terminal_scan_read') db.sqlite.prepare("UPDATE jobs SET state='cancelled',finished_at=?").run(NOW);
      const observed = expireAfterOperation(db, (sql, kind, calls) => {
        const batches = calls.filter(call => call.kind === 'batch').length;
        if (stopAt === 'claim_recovery') return kind === 'batch' && batches === 1;
        if (stopAt === 'expired_scan_read') return kind === 'first' && sql.includes('AND deadline_at<=?');
        if (stopAt === 'deadline_batch') return kind === 'batch' && batches === 2;
        return kind === 'first' && sql.startsWith('SELECT s.id FROM scans s WHERE');
      }, () => wallClock.mockReturnValue((NOW + 600) * 1000));
      expect(await runScheduled(env, { now: NOW + (stopAt === 'terminal_scan_read' ? 1 : 86400), repository }))
        .toEqual({ admission: 'benchmark_expired', published: 0 });
      expect(observed.expired).toBe(true); expect(observed.callsAfterExpiry).toBe(0);
      expect(env.JOBS.sendBatch).not.toHaveBeenCalled();
      expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM scan_summaries').get()?.n).toBe(0);
      expect(db.sqlite.prepare('SELECT reserved_microusd FROM scans').get()?.reserved_microusd).toBe(2500);
    });

  it.each(['control_read', 'usage_read'])('stops operations-only work after expiry crosses %s', async stopAt => {
    const wallClock = vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
    const { db, repository, env } = await ready();
    const before = db.sqlite.prepare('SELECT total_changes() AS n').get()?.n;
    const observed = expireAfterOperation(db, (sql, kind) => stopAt === 'control_read'
      ? kind === 'first' && sql.startsWith('SELECT c.scans_paused,r.active,')
      : kind === 'all' && sql.startsWith('SELECT id,details_json FROM audit_events'),
    () => wallClock.mockReturnValue((NOW + 600) * 1000));
    await runCron(OPERATIONS_CRON, { ...env, SCANS_ENABLED: 'false' }, { now: NOW, repository });
    expect(observed.expired).toBe(true); expect(observed.callsAfterExpiry).toBe(0);
    expect(observed.calls.some(call => call.kind === 'batch')).toBe(false);
    expect(db.sqlite.prepare('SELECT total_changes() AS n').get()?.n).toBe(before);
  });

  it.each(['lookup', 'committed_batch'])('stops admission after expiry crosses its %s', async stopAt => {
    const wallClock = vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
    const { db, repository, env } = await ready();
    const observed = expireAfterOperation(db, (sql, kind, calls) => stopAt === 'lookup'
      ? kind === 'first' && sql.startsWith('SELECT * FROM scans WHERE business_id=')
      : kind === 'batch' && calls.filter(call => call.kind === 'batch').length === 2,
    () => wallClock.mockReturnValue((NOW + 600) * 1000));
    expect(await runScheduled(env, { now: NOW, repository })).toEqual({ admission: 'benchmark_expired', published: 0 });
    expect(observed.expired).toBe(true); expect(observed.callsAfterExpiry).toBe(0);
    expect(env.JOBS.sendBatch).not.toHaveBeenCalled();
    // A request committed before expiry stays accounted even when its readback is suppressed.
    expect(db.sqlite.prepare('SELECT COALESCE(SUM(reserved_microusd),0) AS n FROM scans').get()?.n)
      .toBe(stopAt === 'committed_batch' ? 2500 : 0);
  });

  it('acknowledges when expiry occurs during the unsuccessful result readback, without retrying', async () => {
    const wallClock = vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
    const { db, repository, env, queued } = await ready(); await runScheduled(env, { now: NOW, repository });
    vi.spyOn(repository, 'recordOutcome').mockResolvedValueOnce(false);
    const observed = expireAfterOperation(db, (sql, kind, calls) => kind === 'first' && sql === 'SELECT * FROM jobs WHERE id=?'
      && calls.filter(call => call.kind === 'first' && call.sql === sql).length === 2,
    () => wallClock.mockReturnValue((NOW + 600) * 1000));
    const event = delivery(queued[0]!), collect = vi.fn((job: ProviderJob) => collectFixture(job));
    await consumeBatch(event.batch, env, { now: () => NOW, repository, collect });
    expect(observed.expired).toBe(true); expect(observed.callsAfterExpiry).toBe(0);
    expect(event.message.ack).toHaveBeenCalledOnce(); expect(event.message.retry).not.toHaveBeenCalled();
    expect(collect).toHaveBeenCalledOnce();
    expect(db.sqlite.prepare('SELECT state,paid_attempts FROM jobs').get()).toMatchObject({ state: 'request_started', paid_attempts: 1 });
  });
});
