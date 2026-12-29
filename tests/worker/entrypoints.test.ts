import { describe, expect, it, vi } from 'vitest';
import worker from '../../src/worker';
import type { Env, JobMessage } from '../../src/worker/env';
import { SqliteD1 } from '../db/sqlite-d1';
const env = { DB: new SqliteD1().asD1(), ENVIRONMENT: 'local', PROVIDER_MODE: 'fixture', LOCAL_IDENTITY: 'true', SCANS_ENABLED: 'false', APPLICATION_VERSION: 'test', ASSETS: { fetch: vi.fn(async () => new Response('<html>fixture</html>')) } } as unknown as Env;
describe('foundation Worker', () => {
  it('serves a paused synthetic status without outbound network access', async () => {
    const outbound = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
    try {
      const response = await worker.fetch(new Request('http://localhost/api/v1/status'), env);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ service: 'paused', scansEnabled: false });
      await worker.scheduled({} as ScheduledController, env);
      const retry = vi.fn();
      const ack = vi.fn();
      await worker.queue({ messages: [{ retry, ack, body: { version: 1, jobId: 'missing-job', scanId: 'missing-scan' } }] } as unknown as MessageBatch<JobMessage>, env);
      expect(ack).toHaveBeenCalledOnce();
      expect(retry).not.toHaveBeenCalled();
      expect(outbound).not.toHaveBeenCalled();
    } finally { outbound.mockRestore(); }
  });
  it('denies remote requests before asset access and returns JSON for unknown API', async () => {
    const denied = await worker.fetch(new Request('https://tallyman.niobium.co.nz/'), env);
    expect(denied.status).toBe(401);
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
    const response = await worker.fetch(new Request('http://localhost/api/unknown'), env);
    expect(response.status).toBe(404);
    expect(response.headers.get('Content-Type')).toContain('application/json');
  });
});
