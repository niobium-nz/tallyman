import { env } from 'cloudflare:workers';
import { applyD1Migrations, type D1Migration } from 'cloudflare:test';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import worker from '../../src/worker';
import { TallymanRepository } from '../../src/db/repository';
import { configFixture } from '../db/fixtures';
import type { Env, JobMessage } from '../../src/worker/env';
const runtime = env as unknown as Env & { TEST_MIGRATIONS: D1Migration[] };
beforeAll(async () => { await applyD1Migrations(runtime.DB, runtime.TEST_MIGRATIONS); });
describe('actual local workerd and D1 bindings', () => {
  it('serves private paused status from migrated D1', async () => {
    const response = await worker.fetch(new Request('http://localhost/api/v1/status'), runtime);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await response.json()).toMatchObject({ service: 'paused', scansEnabled: false, schemaVersion: '3' });
  });
  it('imports immutable configuration atomically and reads it without spending', async () => {
    const repository = new TallymanRepository(runtime.DB);
    const config = configFixture();
    await repository.importConfig(config, { id: 'runtime-config', revision: 1, sourceCommit: 'abcdef123456', createdAt: 1 });
    const response = await worker.fetch(new Request('http://localhost/api/v1/businesses'), runtime);
    expect(response.status).toBe(200);
    const value = await response.json() as { businesses: { id: string }[] };
    expect(value.businesses.some(b => b.id === config.business.id)).toBe(true);
    expect(await runtime.DB.prepare('SELECT COUNT(*) AS count FROM scans').first('count')).toBe(0);
    await expect(runtime.DB.prepare('UPDATE configs SET revision=2 WHERE id=?').bind('runtime-config').run()).rejects.toThrow();
  });
});

it('local workerd invokes staging-only Queue diagnostic with invented ack/retry stubs, no real Queue',async()=>{
 const stage={...runtime,ENVIRONMENT:'staging',PROVIDER_MODE:'fixture',LOCAL_IDENTITY:'false',SCANS_ENABLED:'false',
  ACCESS_ISSUER:'https://fixture.cloudflareaccess.com',ACCESS_AUDIENCE:'fixture',RECOVERY_LOCK:'fictional'} as Env;
 const first={ack:vi.fn(),retry:vi.fn(),body:{version:1,jobId:'fictional',scanId:'fictional'}}, second={ack:vi.fn(),retry:vi.fn(),body:first.body};
 const log=vi.spyOn(console,'log').mockImplementation(()=>{});
 try{
  await worker.queue({messages:[first,second]} as unknown as MessageBatch<JobMessage>,stage);
  expect(first.ack).toHaveBeenCalledOnce();expect(second.ack).toHaveBeenCalledOnce();expect(first.retry).not.toHaveBeenCalled();
  const rows=log.mock.calls.map(c=>JSON.parse(String(c[0])));
  expect(rows).toHaveLength(2);
  expect(rows[1]).toMatchObject({event:'tallyman_queue_api_observation',handlerResult:'returned',receivedMessages:2,ackAttempted:2,ackReturned:2,ackWithoutReturn:0,remoteReceipt:'not_observed',nativeOutcome:'not_evaluated'});
 }finally{log.mockRestore();}
});
