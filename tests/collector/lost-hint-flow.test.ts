import { afterEach, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import worker from '../../src/worker';
import { TallymanRepository } from '../../src/db/repository';
import { dispatchPending } from '../../src/worker/dispatcher';
import { LOST_HINT_ARM_EVENT, lostHintArmId, parseLostHintArm } from '../../src/db/lost-hint';
import type { Env, JobMessage } from '../../src/worker/env';
import { SqliteD1 } from '../db/sqlite-d1';
interface FixtureBatch {
  statements: { sql: string; params: (string | number | null)[] }[];
  approvalId: string; scanIds: string[];
  expected: { jobs: number; reservedMicrousd: number };
}
const fixtureModule = await import(pathToFileURL(resolve('scripts/gates/fixture.mjs')).href) as {
  buildFixtureBatch(input: { runId: string; stage: 'oversized'; scheduledAt: number; sourceCommit: string; now: number }): Promise<FixtureBatch>;
};
const NOW = Date.parse('2027-01-06T00:00:00Z') / 1000, COMMIT = 'a'.repeat(40);
const databases: SqliteD1[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of databases.splice(0)) db.sqlite.close(); });

it('republishes a discarded hint after one hour with 100 actual fixture outcomes and unchanged reservations', async () => {
  const db = new SqliteD1(); databases.push(db);
  const repository = new TallymanRepository(db.asD1());
  const batch = await fixtureModule.buildFixtureBatch({ runId: 'loss-flow', stage: 'oversized', scheduledAt: NOW, sourceCommit: COMMIT, now: NOW - 10 });
  await db.batch(batch.statements.map(statement => db.prepare(statement.sql).bind(...statement.params)));
  expect(batch.expected).toMatchObject({ jobs: 100, reservedMicrousd: 250000 });
  // Operator preflight has separate SQL tests. Exercise its approved durable
  // marker through recovery, publication, consumer and actual fixture transport.
  db.sqlite.exec('UPDATE businesses SET enabled=1; UPDATE operational_control SET scans_paused=0');
  let clock = NOW;
  vi.spyOn(Date, 'now').mockImplementation(() => clock * 1000);
  const outbound = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Live network forbidden'));
  const logged: Record<string, unknown>[] = [];
  vi.spyOn(console, 'log').mockImplementation((value: unknown) => { logged.push(JSON.parse(String(value))); });
  const queued: JobMessage[] = [];
  const env: Env = { DB: db.asD1(), JOBS: { sendBatch: async (messages: Iterable<{ body: JobMessage }>) => {
    queued.push(...Array.from(messages, value => value.body));
  } } as unknown as Queue<JobMessage>, ASSETS: { fetch: vi.fn() } as unknown as Fetcher,
  ENVIRONMENT: 'staging', PROVIDER_MODE: 'fixture', FIXTURE_SCENARIO: 'oversized', LOCAL_IDENTITY: 'false',
  SCANS_ENABLED: 'true', APPLICATION_VERSION: COMMIT, STAGING_BENCHMARK_UNTIL: String(NOW + 26 * 3600),
  ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com', ACCESS_AUDIENCE: 'synthetic-audience' };
  const jobIds = db.sqlite.prepare('SELECT id FROM jobs ORDER BY id LIMIT 25').all().map(row => String(row.id));
  for (const id of jobIds) expect(await repository.claimJob(id, crypto.randomUUID(), NOW)).not.toBeNull();
  clock = NOW + 60;
  expect(await repository.recoverExpiredClaims(clock)).toEqual({ unpaidRecovered: 25, paidUnknown: 0 });
  for (let tick = 1; tick <= 4; tick++) {
    clock = NOW + tick * 900;
    expect(await dispatchPending(repository, env, clock)).toBe(25);
  }
  expect(queued).toHaveLength(100);
  const original = queued.find(message => message.jobId === jobIds[0])!;
  expect(original.version).toBe(2);
  if (original.version !== 2) throw new Error('Publication attribution is required');
  const published = db.sqlite.prepare('SELECT created_at FROM audit_events WHERE id=?').get(original.publicationId)!;
  clock++;
  const arm = parseLostHintArm({ schemaVersion: 1, runId: 'loss-flow', stage: 'oversized',
    preparedApprovalId: batch.approvalId, activationApprovalId: `${batch.approvalId}-activated`,
    profileJournalId: 'staging-fixture-profile-loss-flow-oversized', commit: COMMIT,
    artifactDigest: 'b'.repeat(64), bytesDigest: 'c'.repeat(64),
    sourceVersion: '00000000-0000-4000-8000-000000000001', activatedVersion: '00000000-0000-4000-8000-000000000003',
    fixtureScenario: 'oversized', jobId: original.jobId, scanId: original.scanId, publicationId: original.publicationId,
    publishedAt: Number(published.created_at), armedAt: clock, until: Math.min(Number(env.STAGING_BENCHMARK_UNTIL), NOW + 86400) });
  const armId = lostHintArmId(batch.approvalId);
  db.sqlite.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)').run(armId, LOST_HINT_ARM_EVENT,
    batch.approvalId, clock, JSON.stringify(arm));
  const deliver = async (body: JobMessage) => {
    const message = { id: crypto.randomUUID(), body, ack: vi.fn(), retry: vi.fn() };
    const count = logged.length;
    await worker.queue({ messages: [message] } as unknown as MessageBatch<JobMessage>, env);
    expect(message.ack).toHaveBeenCalledOnce(); expect(message.retry).not.toHaveBeenCalled();
    expect(logged).toHaveLength(count + 2);
    expect(logged.at(-1)).toMatchObject({event:'tallyman_queue_api_observation',handler:'queue',handlerResult:'returned',receivedMessages:1,ackAttempted:1,ackReturned:1,retryAttempted:0});
    return logged.at(-2)!;
  };
  expect(await deliver(original)).toMatchObject({ kind: 'loss_probe_ack', providerCalls: 0, outcomeSaved: false });
  expect(await repository.getJob(original.jobId)).toMatchObject({ state: 'pending', paid_attempts: 0, claim_token: null, started_at: null });
  expect(await deliver(original)).toMatchObject({ kind: 'suppressed_original_ack', providerCalls: 0 });
  for (const message of queued.filter(message => message.jobId !== original.jobId)) {
    expect(await deliver(message)).toMatchObject({ kind: 'provider_result', providerCalls: 1,
      outcomeSaved: true, resultState: 'unknown', errorCode: 'response_too_large' });
  }
  expect(db.sqlite.prepare('SELECT SUM(paid_attempts) AS count FROM jobs').get()!.count).toBe(99);
  clock = arm.publishedAt + 3599;
  expect(await dispatchPending(repository, env, clock)).toBe(0);
  clock++;
  expect(await dispatchPending(repository, env, clock)).toBe(1);
  const repaired = queued.at(-1)!;
  expect(repaired).toMatchObject({ version: 2, jobId: original.jobId, scanId: original.scanId });
  expect(repaired.version === 2 && repaired.publicationId).not.toBe(original.publicationId);
  expect(await deliver(original)).toMatchObject({ kind: 'suppressed_original_ack', providerCalls: 0 });
  expect(await deliver(repaired)).toMatchObject({ kind: 'provider_result', providerCalls: 1,
    outcomeSaved: true, resultState: 'unknown', errorCode: 'response_too_large' });
  expect(await deliver(original)).toMatchObject({ kind: 'suppressed_original_ack', providerCalls: 0 });
  expect(await deliver(repaired)).toMatchObject({ kind: 'terminal_ack', providerCalls: 0 });
  expect(logged.filter(event=>event.event==='tallyman_queue_workload')).toHaveLength(105);
  expect(logged.filter(event=>event.event==='tallyman_queue_api_observation')).toHaveLength(105);
  const full = logged.filter(event => event.kind === 'provider_result');
  expect(full).toHaveLength(100); expect(new Set(full.map(event => event.jobId)).size).toBe(100);
  expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM jobs WHERE paid_attempts=1 AND state='unknown' AND error_code='response_too_large'").get()!.count).toBe(100);
  expect(db.sqlite.prepare('SELECT SUM(reserved_microusd) AS held FROM scans').get()!.held).toBe(250000);
  expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE event_type='queue_publication'").get()!.count).toBe(101);
  expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE event_type='queue_delivery'").get()!.count).toBe(105);
  expect(outbound).not.toHaveBeenCalled();
});

it('permits an unarmed delivery to finish before the publisher records its pending-only enqueue timestamp', async () => {
  const db = new SqliteD1(); databases.push(db);
  const repository = new TallymanRepository(db.asD1());
  const batch = await fixtureModule.buildFixtureBatch({ runId: 'publication-race', stage: 'oversized', scheduledAt: NOW, sourceCommit: COMMIT, now: NOW - 10 });
  await db.batch(batch.statements.map(statement => db.prepare(statement.sql).bind(...statement.params)));
  db.sqlite.exec('UPDATE businesses SET enabled=1; UPDATE operational_control SET scans_paused=0');
  vi.spyOn(Date, 'now').mockReturnValue((NOW + 900) * 1000);
  const outbound = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Live network forbidden'));
  const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
  let delivered: JobMessage | undefined;
  const env = { DB: db.asD1(), ASSETS: { fetch: vi.fn() }, ENVIRONMENT: 'staging', PROVIDER_MODE: 'fixture',
    FIXTURE_SCENARIO: 'oversized', LOCAL_IDENTITY: 'false', SCANS_ENABLED: 'true', APPLICATION_VERSION: COMMIT,
    STAGING_BENCHMARK_UNTIL: String(NOW + 26 * 3600), ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
    ACCESS_AUDIENCE: 'synthetic-audience' } as unknown as Env;
  env.JOBS = { sendBatch: async (messages: Iterable<{ body: JobMessage }>) => {
    delivered = Array.from(messages)[0]!.body;
    const message = { body: delivered, ack: vi.fn(), retry: vi.fn() };
    await worker.queue({ messages: [message] } as unknown as MessageBatch<JobMessage>, env);
    expect(message.ack).toHaveBeenCalledOnce(); expect(message.retry).not.toHaveBeenCalled();
  } } as unknown as Queue<JobMessage>;
  expect(await dispatchPending(repository, env, NOW + 900)).toBe(25);
  expect(delivered?.version).toBe(2);
  if (!delivered || delivered.version !== 2) throw new Error('A real published envelope is required');
  expect(await repository.getJob(delivered.jobId)).toMatchObject({ paid_attempts: 1, state: 'unknown',
    error_code: 'response_too_large', last_enqueued_at: null });
  const publication = db.sqlite.prepare('SELECT details_json FROM audit_events WHERE id=?').get(delivered.publicationId)!;
  expect(JSON.parse(String(publication.details_json))).toEqual({ estimatedOps: 3, status: 'published' });
  expect(JSON.parse(String(logs.mock.calls[0]![0]))).toMatchObject({ kind: 'provider_result', providerCalls: 1, outcomeSaved: true });
  expect(outbound).not.toHaveBeenCalled();
});
