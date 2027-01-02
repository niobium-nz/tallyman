import { afterEach, describe, expect, it, vi } from 'vitest';
import { TallymanRepository } from '../../src/db/repository';
import { collectFixture, type ProviderJob } from '../../src/provider';
import { consumeBatch } from '../../src/worker/consumer';
import { DAILY_QUEUE_ENVELOPE, dispatchPending, recordExceptionalDeliveryOperations } from '../../src/worker/dispatcher';
import type { Env, JobMessage } from '../../src/worker/env';
import { runOperations } from '../../src/worker/operations';
import { maintainCollector } from '../../src/worker/maintenance';
import { nextWeeklySlot, OPERATIONS_CRON, runCron, runScheduled } from '../../src/worker/scheduler';
import { configFixture } from '../db/fixtures';
import { SqliteD1 } from '../db/sqlite-d1';

const NOW = Date.parse('2027-01-05T23:00:00Z') / 1000;
const instances: SqliteD1[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of instances.splice(0)) db.sqlite.close(); });

async function setup(points?: number) {
  const db = new SqliteD1(); instances.push(db);
  const repository = new TallymanRepository(db.asD1());
  const config = configFixture();
  if (points !== undefined) {
    config.keywords = ['fixture'];
    config.grid.excludedPointIndexes = Array.from({ length: 49 - points }, (_, i) => i + points);
  }
  await repository.importConfig(config, { id: 'fixture-config', revision: 1, sourceCommit: 'abcdef123456', createdAt: NOW - 10 });
  await repository.setBusinessEnabled(config.business.id, true, NOW - 5);
  await repository.setPaused(false, 'Synthetic test', NOW - 5);
  await repository.activateConfig({ businessId: config.business.id, configId: 'fixture-config', nextSlot: '2027-01-06', nextDueAt: NOW, now: NOW - 1 });
  const queued: JobMessage[] = [];
  const sendBatch = vi.fn(async (messages: Iterable<{ body: JobMessage }>) => {
    queued.push(...Array.from(messages, ({ body }) => body));
  });
  const env: Env = {
    DB: db.asD1(), JOBS: { sendBatch } as unknown as Queue<JobMessage>,
    ASSETS: { fetch: vi.fn() } as unknown as Fetcher,
    ENVIRONMENT: 'local', PROVIDER_MODE: 'fixture', LOCAL_IDENTITY: 'true',
    SCANS_ENABLED: 'true', APPLICATION_VERSION: 'collector-test',
  };
  return { db, repository, env, queued, sendBatch };
}

function delivery(body: JobMessage) {
  const message = { body, ack: vi.fn(), retry: vi.fn() };
  const batch = { messages: [message] } as unknown as MessageBatch<JobMessage>;
  return { message, batch };
}

describe('Auckland scheduling', () => {
  it('runs hourly retention without admitting due scans or publishing jobs', async () => {
    const { db, env, sendBatch } = await setup();
    await runCron(OPERATIONS_CRON, env, { now: NOW });
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM scans').get()?.n).toBe(0);
    expect(sendBatch).not.toHaveBeenCalled();
    expect(db.sqlite.prepare("SELECT event_type FROM audit_events WHERE id='operations-latest'").get()?.event_type).toBe('operation_observation');
    const before = db.sqlite.prepare('SELECT total_changes() AS n').get()?.n;
    await runCron(OPERATIONS_CRON, { ...env, SCANS_ENABLED: 'false', RECOVERY_LOCK: 'incident' }, { now: NOW + 3600 });
    expect(db.sqlite.prepare('SELECT total_changes() AS n').get()?.n).toBe(before);
  });

  it.each([
    ['2027-01-05T22:59:59Z', '2027-01-06', '2027-01-05T23:00:00Z'],
    ['2027-07-06T23:59:59Z', '2027-07-07', '2027-07-07T00:00:00Z'],
    ['2027-03-30T22:59:59Z', '2027-03-31', '2027-03-30T23:00:00Z'],
    ['2027-04-06T23:59:59Z', '2027-04-07', '2027-04-07T00:00:00Z'],
    ['2027-09-21T23:59:59Z', '2027-09-22', '2027-09-22T00:00:00Z'],
    ['2027-09-28T22:59:59Z', '2027-09-29', '2027-09-28T23:00:00Z'],
    ['2027-01-05T23:00:00Z', '2027-01-13', '2027-01-12T23:00:00Z'],
  ])('calculates the next unambiguous Wednesday noon after %s', (after, slot, expected) => {
    expect(nextWeeklySlot(Date.parse(after) / 1000)).toEqual({ slot, dueAt: Date.parse(expected) / 1000 });
  });

  it('admits one slot once, publishes no more than25, and keeps a singleton heartbeat', async () => {
    const { db, env } = await setup();
    const first = await runScheduled(env, { now: NOW });
    const repeated = await runScheduled(env, { now: NOW });
    expect(first).toEqual({ admission: 'admitted', published: 25 });
    expect(repeated.admission).toBe('none_due');
    expect(repeated.published).toBeLessThanOrEqual(25);
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM scans').get()?.n).toBe(1);
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM jobs').get()?.n).toBe(245);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='dispatcher_heartbeat'").get()?.n).toBe(1);
    expect(db.sqlite.prepare("SELECT subject_id FROM audit_events WHERE id='dispatcher-heartbeat'").get()?.subject_id).toBe('dispatcher');
  });

  it('skips a missed slot instead of backfilling and leaves the next slot in the future', async () => {
    const { db, env } = await setup();
    expect(await runScheduled(env, { now: NOW + 86400 })).toEqual({ admission: 'missed_schedule', published: 0 });
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM scans').get()?.n).toBe(0);
    expect(db.sqlite.prepare('SELECT next_slot FROM schedules').get()?.next_slot).toBe('2027-01-13');
    expect(db.sqlite.prepare("SELECT event_type FROM audit_events WHERE event_type='missed_schedule'").get()).toBeTruthy();
  });

  it('respects the hard stop and does not select the development budget for production cron', async () => {
    const { db, env } = await setup();
    expect(await runScheduled({ ...env, SCANS_ENABLED: 'false' }, { now: NOW })).toMatchObject({ admission: 'paused_or_ineligible', published: 0 });
    const production: Env = { ...env, ENVIRONMENT: 'production', PROVIDER_MODE: 'live', LOCAL_IDENTITY: 'false', ACCESS_ISSUER: 'https://fixture.cloudflareaccess.com', ACCESS_AUDIENCE: 'fixture-audience' };
    expect(await runScheduled(production, { now: NOW })).toMatchObject({ admission: 'spending_phase_disabled', published: 0 });
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM jobs').get()?.n).toBe(0);
  });
});

describe('bounded durable queue delivery', () => {
  it('acknowledges a restored daily-cap stop without retrying or calling the provider', async () => {
    const { db, env, queued } = await setup(1);
    await runScheduled(env, { now: NOW });
    const insert = db.sqlite.prepare("INSERT INTO recovery_evidence VALUES('incident',?,?,'unknown',?,NULL,'reviewed_unknown')");
    for (let index = 0; index < 245; index++) insert.run(`lost-job-${index}`, 'lost-scan', NOW - 1);
    const collect = vi.fn();
    const event = delivery(queued[0]!);
    await consumeBatch(event.batch, env, { now: () => NOW, collect });
    expect(collect).not.toHaveBeenCalled();
    expect(event.message.ack).toHaveBeenCalledOnce();
    expect(event.message.retry).not.toHaveBeenCalled();
    expect(db.sqlite.prepare('SELECT SUM(paid_attempts) AS n FROM jobs').get()?.n).toBe(0);
  });

  it('freezes background database writes while external recovery is locked', async () => {
    const { db, env } = await setup(1);
    const recovering = { ...env, SCANS_ENABLED: 'false', RECOVERY_LOCK: 'incident:checkpoint' };
    const before = db.sqlite.prepare('SELECT COUNT(*) AS n FROM audit_events').get()?.n;
    expect(await runScheduled(recovering, { now: NOW })).toEqual({ admission: 'recovery_locked', published: 0 });
    const event = delivery({ version: 1, jobId: 'fixture-job', scanId: 'fixture-scan' });
    await consumeBatch(event.batch, recovering);
    expect(event.message.ack).toHaveBeenCalledOnce();
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM audit_events').get()?.n).toBe(before);
  });
  it.each(['due', 'missed', 'duplicate'] as const)('preserves schedule and accounting when recovery starts after reading the %s slot', async (kind) => {
    const { db, env, repository, sendBatch } = await setup(1);
    if (kind === 'duplicate') {
      await runScheduled(env, { now: NOW, repository });
      db.sqlite.prepare("UPDATE schedules SET next_slot='2027-01-06',next_due_at=?").run(NOW);
      sendBatch.mockClear();
    }
    const snapshot = () => ({
      schedules: db.sqlite.prepare('SELECT * FROM schedules').all(),
      scans: db.sqlite.prepare('SELECT * FROM scans').all(),
      jobs: db.sqlite.prepare('SELECT * FROM jobs').all(),
      budgets: db.sqlite.prepare('SELECT * FROM monthly_budgets').all(),
      phases: db.sqlite.prepare('SELECT * FROM spending_phases ORDER BY id').all(),
      audit: db.sqlite.prepare("SELECT * FROM audit_events WHERE id<>'dispatcher-heartbeat' ORDER BY id").all(),
    });
    const before = snapshot(); const prepare = db.prepare.bind(db);
    let activated = false;
    vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql);
      if (sql.includes('FROM schedules q JOIN businesses')) {
        const first = statement.first.bind(statement);
        statement.first = async <T>(column?: string): Promise<T | null> => {
          const due = column === undefined ? await first<T>() : await first<T>(column);
          expect(due).not.toBeNull();
          db.sqlite.exec('UPDATE recovery_control SET active=1; UPDATE operational_control SET scans_paused=1;');
          activated = true;
          return due;
        };
      }
      return statement;
    });
    expect(await runScheduled(env, { now: NOW + (kind === 'missed' ? 86400 : 0), repository }))
      .toEqual({ admission: 'recovery_locked', published: 0 });
    expect(activated).toBe(true);
    expect(snapshot()).toEqual(before);
    expect(sendBatch).not.toHaveBeenCalled();
  });
  it('serializes concurrent publication intents and permits at most three repair copies', async () => {
    const { db, env, repository, queued } = await setup(1);
    await runScheduled({ ...env, JOBS: { sendBatch: vi.fn() } as unknown as Queue<JobMessage> }, { now: NOW });
    // One initial publication was deliberately lost; repair at the one-hour threshold.
    const counts = await Promise.all([dispatchPending(repository, env, NOW + 3600), dispatchPending(repository, env, NOW + 3600)]);
    expect(counts.reduce((sum, n) => sum + n, 0)).toBe(1);
    expect(await dispatchPending(repository, env, NOW + 7200)).toBe(1);
    expect(await dispatchPending(repository, env, NOW + 10800)).toBe(1);
    expect(await dispatchPending(repository, env, NOW + 14400)).toBe(0);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='queue_publication'").get()?.n).toBe(4);
    expect(queued).toHaveLength(3);
  });

  it('retains a publication reservation after an ambiguous send and suppresses paid duplicates', async () => {
    const { db, env, repository, queued, sendBatch } = await setup(1);
    sendBatch.mockImplementationOnce(async (messages) => {
      queued.push(...Array.from(messages, ({ body }) => body)); throw new Error('Synthetic send acknowledgement lost');
    });
    await expect(runScheduled(env, { now: NOW })).rejects.toThrow('acknowledgement lost');
    expect(db.sqlite.prepare('SELECT last_enqueued_at FROM jobs').get()?.last_enqueued_at).toBeNull();
    expect(await dispatchPending(repository, env, NOW + 900)).toBe(1);
    const collect = vi.fn((input: ProviderJob) => collectFixture(input));
    for (const body of queued) await consumeBatch(delivery(body).batch, env, { now: () => NOW + 900, repository, collect });
    expect(collect).toHaveBeenCalledOnce();
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='queue_publication'").get()?.n).toBe(2);
  });

  it('bounded Queue quota/rate-limit deferral retains counted reservations and pending work, with no work if D1 cannot reserve', async () => {
    const { db, env, repository, sendBatch, queued } = await setup(1);
    sendBatch.mockRejectedValue(new Error('Fictional Queue daily quota / HTTP 429'));
    await expect(runScheduled(env,{now:NOW})).rejects.toThrow('Fictional Queue');
    const row=db.sqlite.prepare('SELECT id,paid_attempts,state,last_enqueued_at FROM jobs').get()!;
    expect(row).toMatchObject({paid_attempts:0,state:'pending',last_enqueued_at:null});
    const publicationCount=()=>db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='queue_publication'").get()?.n;
    expect(publicationCount()).toBe(1);expect(sendBatch).toHaveBeenCalledTimes(1);expect(queued).toHaveLength(0);
    expect(await dispatchPending(repository,env,NOW+1)).toBe(0);
    const original=repository.db.prepare.bind(repository.db);
    const unavailable=vi.spyOn(repository.db,'prepare').mockImplementation(sql=>{
      if(sql.includes("'queue_publication',j.id"))throw new Error('Fictional D1 write quota');return original(sql);
    });
    await expect(dispatchPending(repository,env,NOW+900)).rejects.toThrow('Fictional D1 write quota');
    expect(publicationCount()).toBe(1);expect(sendBatch).toHaveBeenCalledTimes(1);unavailable.mockRestore();
    for (const time of [NOW+900,NOW+1800,NOW+2700]) await expect(dispatchPending(repository,env,time)).rejects.toThrow('Fictional Queue');
    expect(publicationCount()).toBe(4);expect(sendBatch).toHaveBeenCalledTimes(4);
    expect(await dispatchPending(repository,env,NOW+3600)).toBe(0);
    expect(sendBatch).toHaveBeenCalledTimes(4);expect((await repository.getJob(String(row.id)))?.state).toBe('pending');
    expect((await repository.getJob(String(row.id)))?.paid_attempts).toBe(0);
  });
  it('bounded exceptional received-message estimates share dispatch, delivery and operations cap without raw identifiers',async()=>{
    const {db,env,repository,sendBatch}=await setup(1);
    const invalid=delivery({version:9,jobId:'invalid-private-looking-fixture',scanId:'invalid'} as unknown as JobMessage);
    const extras=Array.from({length:2},()=>delivery({version:1,jobId:'extra-fixture',scanId:'extra'}));
    const collect=vi.fn((input:ProviderJob)=>collectFixture(input));
    await consumeBatch({messages:[invalid.message,...extras.map(x=>x.message)]} as unknown as MessageBatch<JobMessage>,env,{now:()=>NOW,repository,collect});
    expect(invalid.message.ack).toHaveBeenCalledOnce();for(const e of extras)expect(e.message.retry).toHaveBeenCalledWith({delaySeconds:60});
    expect(collect).not.toHaveBeenCalled();
    const rows=db.sqlite.prepare("SELECT subject_id,details_json FROM audit_events WHERE event_type='queue_unreserved_delivery' ORDER BY details_json").all();
    expect(rows).toHaveLength(2);expect(rows.every(r=>r.subject_id==='queue-accounting')).toBe(true);
    expect(rows.map(r=>JSON.parse(String(r.details_json)))).toEqual(expect.arrayContaining([
      {estimatedOps:8,receivedMessages:2,reason:'extra_batch'},{estimatedOps:4,receivedMessages:1,reason:'invalid_message'}]));
    expect(JSON.stringify(rows)).not.toContain('invalid-private-looking-fixture');expect(JSON.stringify(rows)).not.toContain('extra-fixture');
    for(const n of [0,-1,1.5,101,Infinity,NaN])expect(await recordExceptionalDeliveryOperations(repository,n,'extra_batch',NOW)).toBe(false);
    expect(await recordExceptionalDeliveryOperations(repository,1,'invalid_message',0)).toBe(false);
    // Put the existing estimate below the configured cap except for the
    // recorded exceptional operations; both normal reservations must see it.
    db.sqlite.prepare("INSERT INTO audit_events VALUES('known-estimate','queue_delivery','fixture',?,?)")
      .run(NOW,JSON.stringify({estimatedOps:DAILY_QUEUE_ENVELOPE-11}));
    expect(await runScheduled(env,{now:NOW})).toMatchObject({published:0});expect(sendBatch).not.toHaveBeenCalled();
    const job=db.sqlite.prepare('SELECT id,scan_id FROM jobs').get()!;
    const one=delivery({version:1,jobId:String(job.id),scanId:String(job.scan_id)});
    await consumeBatch(one.batch,env,{now:()=>NOW,repository,collect});
    expect(one.message.ack).toHaveBeenCalledOnce();expect(collect).not.toHaveBeenCalled();
    expect((await repository.getJob(String(job.id)))?.state).toBe('pending');
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='queue_unreserved_delivery'").get()?.n).toBe(3);
    const result=await runOperations(repository,NOW);
    expect(result.queueOperations).toBe(DAILY_QUEUE_ENVELOPE+5);expect(result.paused).toBe(true);
    expect(result.alerts).toContainEqual({code:'queue_usage_stop',severity:'stop'});
  });
  it('unconfirmed exceptional debit preserves extra deferral and poison ack, no paid work or replay',async()=>{
    const {db,env,repository,queued}=await setup(1);await runScheduled(env,{now:NOW});
    const original=repository.db.prepare.bind(repository.db),log=vi.spyOn(console,'log').mockImplementation(()=>{});
    let attempted=0;
    vi.spyOn(repository.db,'prepare').mockImplementation(sql=>{
      if(sql.includes("'queue_unreserved_delivery','queue-accounting'")){attempted++;throw Error('Fictional accounting unavailable');}return original(sql);
    });
    const first=delivery(queued[0]!),extra=delivery(queued[0]!),collect=vi.fn((input:ProviderJob)=>collectFixture(input));
    await consumeBatch({messages:[first.message,extra.message]} as unknown as MessageBatch<JobMessage>,env,{now:()=>NOW,repository,collect});
    expect(first.message.ack).toHaveBeenCalledOnce();expect(first.message.retry).not.toHaveBeenCalled();expect(extra.message.retry).toHaveBeenCalledWith({delaySeconds:60});
    expect(attempted).toBe(1);expect(collect).not.toHaveBeenCalled();
    const invalid=delivery({version:9,jobId:'never-retain',scanId:'x'} as unknown as JobMessage);
    await consumeBatch(invalid.batch,env,{now:()=>NOW,repository,collect});expect(invalid.message.ack).toHaveBeenCalledOnce();expect(invalid.message.retry).not.toHaveBeenCalled();
    expect(attempted).toBe(2);expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='queue_unreserved_delivery'").get()?.n).toBe(0);
    expect((await repository.getJob(queued[0]!.jobId))?.state).toBe('pending');
    expect(db.sqlite.prepare('SELECT SUM(paid_attempts) AS n FROM jobs').get()?.n).toBe(0);log.mockRestore();
  });
  it('unconfirmed exceptional acknowledgement after a fictional committed debit never debits twice or admits the first job',async()=>{
    const {db,env,repository,queued}=await setup(1);await runScheduled(env,{now:NOW});
    const original=repository.db.prepare.bind(repository.db);let attempted=0;
    vi.spyOn(repository.db,'prepare').mockImplementation(sql=>{
      const statement=original(sql);
      if(sql.includes("'queue_unreserved_delivery','queue-accounting'")){
        attempted++;const run=statement.run.bind(statement);
        Object.defineProperty(statement,'run',{value:async()=>{const result=await run();return {...result,success:false};}});
      }
      return statement;
    });
    const first=delivery(queued[0]!),extra=delivery(queued[0]!),collect=vi.fn((input:ProviderJob)=>collectFixture(input));
    await consumeBatch({messages:[first.message,extra.message]} as unknown as MessageBatch<JobMessage>,env,{now:()=>NOW,repository,collect});
    expect(first.message.ack).toHaveBeenCalledOnce();expect(first.message.retry).not.toHaveBeenCalled();
    expect(extra.message.retry).toHaveBeenCalledWith({delaySeconds:60});expect(attempted).toBe(1);expect(collect).not.toHaveBeenCalled();
    const rows=db.sqlite.prepare("SELECT details_json FROM audit_events WHERE event_type='queue_unreserved_delivery'").all();
    expect(rows.map(r=>JSON.parse(String(r.details_json)))).toEqual([{estimatedOps:4,receivedMessages:1,reason:'extra_batch'}]);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='queue_delivery'").get()?.n).toBe(0);
    expect((await repository.getJob(queued[0]!.jobId))?.state).toBe('pending');
  });
  it.each(['failed','malformed'] as const)('unconfirmed normal %s acknowledgement can hide accepted debit and cannot create a second debit or provider call',async(kind)=>{
    const {db,env,repository,queued}=await setup(1);await runScheduled(env,{now:NOW});
    const original=repository.db.prepare.bind(repository.db);
    vi.spyOn(repository.db,'prepare').mockImplementation(sql=>{
      const statement=original(sql);
      if(sql.includes("SELECT ?,'queue_delivery',")){
        const run=statement.run.bind(statement);
        Object.defineProperty(statement,'run',{value:async()=>{const result=await run();return kind==='failed'?{...result,success:false}:{...result,meta:{...result.meta,changes:2}};}});
      }
      return statement;
    });
    const first=delivery(queued[0]!),collect=vi.fn((input:ProviderJob)=>collectFixture(input));
    await consumeBatch(first.batch,env,{now:()=>NOW,repository,collect});
    expect(first.message.retry).toHaveBeenCalledWith({delaySeconds:120});expect(first.message.ack).not.toHaveBeenCalled();expect(collect).not.toHaveBeenCalled();
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='queue_delivery'").get()?.n).toBe(1);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='queue_unreserved_delivery'").get()?.n).toBe(0);
    expect((await repository.getJob(queued[0]!.jobId))?.state).toBe('pending');
  });
  it('local active recovery barrier and impossible batch size never admit new accounting or paid work',async()=>{
    const {db,env,repository,queued}=await setup(1);await runScheduled(env,{now:NOW});
    db.sqlite.exec('UPDATE recovery_control SET active=1');
    const first=delivery(queued[0]!),collect=vi.fn((input:ProviderJob)=>collectFixture(input));
    await consumeBatch(first.batch,env,{now:()=>NOW,repository,collect});expect(first.message.ack).toHaveBeenCalledOnce();
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type IN ('queue_delivery','queue_unreserved_delivery')").get()?.n).toBe(0);
    expect(await recordExceptionalDeliveryOperations(repository,1,'invalid_message',NOW)).toBe(false);
    const messages=Array.from({length:101},()=>delivery(queued[0]!).message);
    await consumeBatch({messages} as unknown as MessageBatch<JobMessage>,env,{now:()=>NOW,repository,collect});
    expect(messages[0]!.retry).toHaveBeenCalledWith({delaySeconds:120});expect(messages.slice(1).every(m=>m.retry.mock.calls.length===0&&m.ack.mock.calls.length===0)).toBe(true);
    expect(collect).not.toHaveBeenCalled();expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type IN ('queue_delivery','queue_unreserved_delivery')").get()?.n).toBe(0);
  });
  it('stops publication and new provider work at the conservative daily queue envelope', async () => {
    const { db, env, repository } = await setup(1);
    db.sqlite.prepare("INSERT INTO audit_events VALUES('exhausted','queue_delivery','fixture',?,?)")
      .run(NOW, JSON.stringify({ estimatedOps: DAILY_QUEUE_ENVELOPE }));
    expect(await runScheduled(env, { now: NOW })).toMatchObject({ published: 0 });
    const row = db.sqlite.prepare('SELECT id,scan_id FROM jobs').get()!;
    const collect = vi.fn((input: ProviderJob) => collectFixture(input));
    const event = delivery({ version: 1, jobId: String(row.id), scanId: String(row.scan_id) });
    await consumeBatch(event.batch, env, { now: () => NOW, repository, collect });
    expect(collect).not.toHaveBeenCalled(); expect(event.message.ack).toHaveBeenCalledOnce();
    expect((await repository.getJob(String(row.id)))?.state).toBe('pending');
  });
});

describe('consumer paid-intent boundary', () => {
  it('allows one provider call under concurrent duplicate delivery and later terminal replay', async () => {
    const { db, env, repository, queued } = await setup(1); await runScheduled(env, { now: NOW });
    const collect = vi.fn((input: ProviderJob) => collectFixture(input));
    const a = delivery(queued[0]!); const b = delivery(queued[0]!);
    await Promise.all([consumeBatch(a.batch, env, { now: () => NOW, repository, collect }), consumeBatch(b.batch, env, { now: () => NOW, repository, collect })]);
    await consumeBatch(delivery(queued[0]!).batch, env, { now: () => NOW + 1, repository, collect });
    expect(collect).toHaveBeenCalledOnce();
    expect(db.sqlite.prepare('SELECT paid_attempts,state FROM jobs').get()).toMatchObject({ paid_attempts: 1, state: 'succeeded' });
    expect(db.sqlite.prepare('SELECT reserved_microusd FROM scans').get()?.reserved_microusd).toBe(2500);
  });

  it('D1 quota failure before delivery reservation or durable intent never submits; bounded retry preserves pending/unspent work', async () => {
    for(const boundary of ['delivery_reservation','intent'] as const){
      const {db,env,repository,queued}=await setup(1);await runScheduled(env,{now:NOW});
      const original=repository.db.prepare.bind(repository.db),collect=vi.fn((input:ProviderJob)=>collectFixture(input));
      if(boundary==='delivery_reservation') vi.spyOn(repository.db,'prepare').mockImplementation(sql=>{
        if(sql.includes("'queue_delivery',"))throw new Error('Fictional D1 quota');return original(sql);
      });
      else vi.spyOn(repository,'startPaidAttempt').mockRejectedValueOnce(new Error('Fictional D1 rate limit'));
      const first=delivery(queued[0]!);await consumeBatch(first.batch,env,{now:()=>NOW,repository,collect});
      expect(collect).not.toHaveBeenCalled();expect(first.message.ack).not.toHaveBeenCalled();expect(first.message.retry).toHaveBeenCalledTimes(1);
      expect(first.message.retry).toHaveBeenCalledWith({delaySeconds:120});
      expect(db.sqlite.prepare('SELECT paid_attempts FROM jobs').get()?.paid_attempts).toBe(0);
      vi.restoreAllMocks();await maintainCollector(repository,NOW+121);
      expect((await repository.getJob(queued[0]!.jobId))?.state).toBe('pending');
      await consumeBatch(delivery(queued[0]!).batch,env,{now:()=>NOW+121,repository,collect});
      expect(collect).toHaveBeenCalledTimes(1);
    }
  });
  it('never dispatches after an ambiguous paid-intent commit acknowledgement', async () => {
    const { env, repository, queued } = await setup(1); await runScheduled(env, { now: NOW });
    const original = repository.startPaidAttempt.bind(repository);
    vi.spyOn(repository, 'startPaidAttempt').mockImplementationOnce(async (...args) => { await original(...args); throw new Error('Lost commit acknowledgement'); });
    const collect = vi.fn((input: ProviderJob) => collectFixture(input));
    const first = delivery(queued[0]!);
    await consumeBatch(first.batch, env, { now: () => NOW, repository, collect });
    expect(first.message.retry).toHaveBeenCalledOnce(); expect(collect).not.toHaveBeenCalled();
    await maintainCollector(repository, NOW + 121);
    await consumeBatch(delivery(queued[0]!).batch, env, { now: () => NOW + 121, repository, collect });
    expect((await repository.getJob(queued[0]!.jobId))?.state).toBe('unknown');
    expect(collect).not.toHaveBeenCalled();
  });

  it('recovers an unspent claim after a crash before intent', async () => {
    const { env, repository, queued } = await setup(1); await runScheduled(env, { now: NOW });
    vi.spyOn(repository, 'loadJobInput').mockRejectedValueOnce(new Error('Synthetic read unavailable'));
    const collect = vi.fn((input: ProviderJob) => collectFixture(input));
    await consumeBatch(delivery(queued[0]!).batch, env, { now: () => NOW, repository, collect });
    expect(collect).not.toHaveBeenCalled();
    await maintainCollector(repository, NOW + 61);
    await consumeBatch(delivery(queued[0]!).batch, env, { now: () => NOW + 61, repository, collect });
    expect(collect).toHaveBeenCalledOnce();
  });

  it('retains unknown state after losing a paid result and does not retry the provider', async () => {
    const { env, repository, queued } = await setup(1); await runScheduled(env, { now: NOW });
    vi.spyOn(repository, 'recordOutcome').mockRejectedValueOnce(new Error('Result persistence unavailable'));
    const collect = vi.fn((input: ProviderJob) => collectFixture(input));
    await consumeBatch(delivery(queued[0]!).batch, env, { now: () => NOW, repository, collect });
    await consumeBatch(delivery(queued[0]!).batch, env, { now: () => NOW + 1, repository, collect });
    await maintainCollector(repository, NOW + 121);
    await consumeBatch(delivery(queued[0]!).batch, env, { now: () => NOW + 121, repository, collect });
    expect(collect).toHaveBeenCalledOnce();
    expect((await repository.getJob(queued[0]!.jobId))?.state).toBe('unknown');
  });

  it('does not replay after a successful result commits but queue acknowledgement fails', async () => {
    const { env, repository, queued } = await setup(1); await runScheduled(env, { now: NOW });
    const collect = vi.fn((input: ProviderJob) => collectFixture(input));
    const first = delivery(queued[0]!); first.message.ack.mockImplementationOnce(() => { throw new Error('Synthetic ack failure'); });
    await consumeBatch(first.batch, env, { now: () => NOW, repository, collect });
    const replay = delivery(queued[0]!); await consumeBatch(replay.batch, env, { now: () => NOW + 1, repository, collect });
    expect(collect).toHaveBeenCalledOnce(); expect(replay.message.ack).toHaveBeenCalledOnce();
  });

  it('observes a pause inserted between claim and paid intent', async () => {
    const { env, repository, queued } = await setup(1); await runScheduled(env, { now: NOW });
    const original = repository.startPaidAttempt.bind(repository);
    vi.spyOn(repository, 'startPaidAttempt').mockImplementationOnce(async (...args) => {
      await repository.setPaused(true, 'Synthetic concurrent pause', NOW); return original(...args);
    });
    const collect = vi.fn((input: ProviderJob) => collectFixture(input));
    await consumeBatch(delivery(queued[0]!).batch, env, { now: () => NOW, repository, collect });
    expect(collect).not.toHaveBeenCalled(); expect((await repository.getJob(queued[0]!.jobId))?.paid_attempts).toBe(0);
  });

  it('atomically pauses on provider budget errors and leaves the next job unspent', async () => {
    const { db, env, repository, queued } = await setup(2); await runScheduled(env, { now: NOW });
    const collect = vi.fn((input: ProviderJob) => collectFixture(input, 'provider_error'));
    await consumeBatch(delivery(queued[0]!).batch, env, { now: () => NOW, repository, collect });
    await consumeBatch(delivery(queued[1]!).batch, env, { now: () => NOW, repository, collect });
    expect(collect).toHaveBeenCalledOnce();
    expect(db.sqlite.prepare('SELECT scans_paused,reason FROM operational_control').get()).toMatchObject({ scans_paused: 1, reason: 'provider_budget' });
    expect((await repository.getJob(queued[1]!.jobId))?.paid_attempts).toBe(0);
  });

  it('rejects unknown/mismatched messages and limits a drifted queue batch to one provider operation', async () => {
    const { env, repository, queued } = await setup(2); await runScheduled(env, { now: NOW });
    const collect = vi.fn((input: ProviderJob) => collectFixture(input));
    await consumeBatch(delivery({ ...queued[0]!, scanId: 'wrong-scan' }).batch, env, { now: () => NOW, repository, collect });
    await consumeBatch(delivery({ version: 1, jobId: 'missing', scanId: 'missing' }).batch, env, { now: () => NOW, repository, collect });
    expect(collect).not.toHaveBeenCalled();
    const first = delivery(queued[0]!); const extra = delivery(queued[1]!);
    await consumeBatch({ messages: [first.message, extra.message] } as unknown as MessageBatch<JobMessage>, env, { now: () => NOW, repository, collect });
    expect(collect).toHaveBeenCalledOnce(); expect(extra.message.retry).toHaveBeenCalledOnce();
  });
});

describe('collector completion and recovery', () => {
  it('preserves jobs and deadline audit if recovery starts after selecting an expired scan', async () => {
    const { db, env, repository, queued } = await setup(3); await runScheduled(env, { now: NOW });
    // Both leases are still live when the scan deadline is reached.
    await repository.claimJob(queued[0]!.jobId, 'unspent-owner', NOW + 86390);
    await repository.claimJob(queued[1]!.jobId, 'paid-owner', NOW + 86390);
    await repository.startPaidAttempt(queued[1]!.jobId, 'paid-owner', NOW + 86390, true);
    const snapshot = () => ({
      jobs: db.sqlite.prepare('SELECT * FROM jobs ORDER BY id').all(),
      scans: db.sqlite.prepare('SELECT * FROM scans').all(),
      summaries: db.sqlite.prepare('SELECT * FROM scan_summaries').all(),
      audit: db.sqlite.prepare('SELECT * FROM audit_events ORDER BY id').all(),
    });
    const before = snapshot(); const batch = db.batch.bind(db);
    let batches = 0;
    db.batch = async (statements) => {
      batches++;
      if (batches === 2) db.sqlite.exec('UPDATE recovery_control SET active=1');
      return batch(statements);
    };
    await maintainCollector(repository, NOW + 86400);
    expect(batches).toBe(2);
    expect(snapshot()).toEqual(before);
  });
  it('expires a scan into partial/unknown results and keeps reservations and paid evidence', async () => {
    const { db, env, repository, queued } = await setup(3); await runScheduled(env, { now: NOW });
    const job = queued[0]!;
    await repository.claimJob(job.jobId, 'synthetic-owner', NOW);
    await repository.startPaidAttempt(job.jobId, 'synthetic-owner', NOW, true);
    await maintainCollector(repository, NOW + 86400);
    expect((await repository.getJob(job.jobId))?.state).toBe('unknown');
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state='cancelled'").get()?.n).toBe(2);
    expect(db.sqlite.prepare('SELECT state,reserved_microusd FROM scans').get()).toMatchObject({ state: 'partial', reserved_microusd: 7500 });
    expect(db.sqlite.prepare('SELECT measured_count,rank_score_sum FROM scan_summaries').get()).toMatchObject({ measured_count: 0, rank_score_sum: 0 });
    await repository.recordOutcome(job.jobId, 'synthetic-owner', { state: 'succeeded', outcome: 'ranked', rank: 3, observedAt: NOW, providerTaskId: 'synthetic-late-task' }, NOW + 86401);
    expect(db.sqlite.prepare('SELECT measured_count,rank_score_sum FROM scan_summaries').get()).toMatchObject({ measured_count: 1, rank_score_sum: 3 });
  });

  it('keeps a restored pending slot inert behind the environment hard stop', async () => {
    const { env, repository, queued } = await setup(1); await runScheduled(env, { now: NOW });
    const collect = vi.fn((input: ProviderJob) => collectFixture(input));
    await consumeBatch(delivery(queued[0]!).batch, { ...env, SCANS_ENABLED: 'false' }, { now: () => NOW, repository, collect });
    expect(collect).not.toHaveBeenCalled();
    expect((await repository.getJob(queued[0]!.jobId))?.state).toBe('pending');
    // Owner recovery cancels affected slots before removing the independent hard stop.
    await repository.db.prepare("UPDATE jobs SET state='cancelled',finished_at=?,error_code='restore_barrier' WHERE id=? AND paid_attempts=0")
      .bind(NOW, queued[0]!.jobId).run();
    await consumeBatch(delivery(queued[0]!).batch, env, { now: () => NOW, repository, collect });
    expect(collect).not.toHaveBeenCalled();
  });

  it('completes a full synthetic245-job scan with bounded ticks and exact summaries', async () => {
    const { db, env, repository, queued } = await setup();
    const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Live network forbidden'));
    for (let tick = 0; tick < 10; tick++) {
      const now = NOW + tick * 900;
      const result = await runScheduled(env, { now, repository });
      expect(result.published).toBeLessThanOrEqual(25);
      for (const body of queued.splice(0)) await consumeBatch(delivery(body).batch, env, { now: () => now, repository });
    }
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM jobs WHERE state='succeeded' AND paid_attempts=1").get()?.n).toBe(245);
    expect(db.sqlite.prepare('SELECT state,reserved_microusd FROM scans').get()).toMatchObject({ state: 'complete', reserved_microusd: 612500 });
    expect(db.sqlite.prepare('SELECT SUM(provider_cost_microusd) AS n FROM jobs').get()?.n).toBe(490000);
    const summaries = db.sqlite.prepare('SELECT expected_count,measured_count,rank_score_sum,top3_count,top10_count FROM scan_summaries').all();
    expect(summaries).toHaveLength(5);
    for (const summary of summaries) expect(summary).toMatchObject({ expected_count: 49, measured_count: 49, rank_score_sum: 343, top3_count: 0, top10_count: 49 });
    expect(network).not.toHaveBeenCalled();
    expect(db.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  }, 20000);
});
