import { describe, expect, it, vi } from 'vitest';
import { categorize, FetchObservation, markHandledEvent, observesFetch } from '../../src/worker/fetch-workload';
import type { Env } from '../../src/worker/env';
import { readApi } from '../../src/worker/api';

const staging = { ENVIRONMENT: 'staging', PROVIDER_MODE: 'fixture', LOCAL_IDENTITY: 'false' } as Env;
describe('fixture read-only workload', () => {
  it('selects only staging fixture events', () => {
    expect(observesFetch(staging)).toBe(true);
    for (const env of [{ ENVIRONMENT: 'local' }, { ENVIRONMENT: 'production' }, { PROVIDER_MODE: 'live' }, { LOCAL_IDENTITY: 'true' }])
      expect(observesFetch({ ...staging, ...env } as Env)).toBe(false);
    expect(markHandledEvent({ ...staging, ENVIRONMENT: 'local' })).toBe(false);
    expect(markHandledEvent(staging)).toBe(true);
    expect(markHandledEvent(staging)).toBe(false);
  });
  it('categorizes without retaining path identifiers', () => {
    expect(categorize('/api/v1/scans/imaginary-secret/grid')).toBe('grid');
    expect(categorize('/api/v1/businesses/fictional/scans')).toBe('history');
    expect(categorize('/assets/fictional.js')).toBe('asset');
  });
  it('preserves unknown or invalid metadata without inventing zeroes', () => {
    const evidence = new FetchObservation(true);
    evidence.beginStatement();
    evidence.recordMetadata({ rows_read: 81, rows_written: 0 });
    expect(evidence.d1RowsRead).toBe(81);
    evidence.beginStatement();
    evidence.recordMetadata(undefined);
    evidence.recordMetadata({ rows_read: 1, rows_written: 0 });
    expect([evidence.d1Statements, evidence.d1RowsRead, evidence.d1RowsWritten]).toEqual([2, null, null]);
  });
  it('preserves exact response and projects only known fields', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const observation = new FetchObservation(false);
      Object.assign(observation, { untrusted: 'fictional-secret' });
      const response = new Response('fixture');
      expect(observation.finish(response)).toBe(response);
      expect(log.mock.calls[0]?.[0]).not.toContain('fictional-secret');
    } finally { log.mockRestore(); }
  });
  it('does not qualify unsuccessful numeric D1 metadata even after a later success', async () => {
    const all = vi.fn()
      .mockResolvedValueOnce({ success: false, results: [], meta: { rows_read: 81, rows_written: 0 } })
      .mockResolvedValueOnce({ success: true, results: [], meta: { rows_read: 7, rows_written: 0 } });
    const DB = { prepare: () => ({ bind: () => ({ all }) }) };
    const env = { ...staging, DB } as unknown as Env;
    const observation = new FetchObservation(false);
    for (let i = 0; i < 2; i++) {
      const response = await readApi(new Request('https://fixture.invalid/api/v1/businesses'), env, Date.now(), observation);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ businesses: [] });
      expect(observation.d1RowsRead).toBeNull();
      expect(observation.d1RowsWritten).toBeNull();
    }
    expect(observation.d1Statements).toBe(2);
    expect(all).toHaveBeenCalledTimes(2);
  });
  it('collects actual returned synthetic D1 metadata only in fixture mode', async () => {
    const result = { success: true, results: [], meta: { rows_read: 7, rows_written: 0 } };
    const all = vi.fn(async () => result);
    const prepare = vi.fn(() => ({ bind: () => ({ all }) }));
    for (const env of [staging, { ...staging, ENVIRONMENT: 'local' } as Env]) {
      const observer = new FetchObservation(false);
      const response = await readApi(new Request('https://fixture.invalid/api/v1/businesses'), { ...env, DB: { prepare } } as unknown as Env, Date.now(), observer);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ businesses: [] });
      expect(observer.d1RowsRead).toBe(env.ENVIRONMENT === 'staging' ? 7 : 0);
    }
    expect(all).toHaveBeenCalledTimes(2);
  });
});
