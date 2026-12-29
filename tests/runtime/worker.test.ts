import { env } from 'cloudflare:workers';
import { applyD1Migrations, type D1Migration } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import worker from '../../src/worker';
import { TallymanRepository } from '../../src/db/repository';
import { configFixture } from '../db/fixtures';
import type { Env } from '../../src/worker/env';
const runtime = env as unknown as Env & { TEST_MIGRATIONS: D1Migration[] };
beforeAll(async () => { await applyD1Migrations(runtime.DB, runtime.TEST_MIGRATIONS); });
describe('actual local workerd and D1 bindings', () => {
  it('serves private paused status from migrated D1', async () => {
    const response = await worker.fetch(new Request('http://localhost/api/v1/status'), runtime);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await response.json()).toMatchObject({ service: 'paused', scansEnabled: false, schemaVersion: '2' });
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
