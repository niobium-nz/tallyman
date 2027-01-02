import { describe, expect, it, vi } from 'vitest';
import { observeScheduledTick } from '../../src/worker/scheduled-tick';
import type { Env } from '../../src/worker/env';

const env = { ENVIRONMENT: 'staging', PROVIDER_MODE: 'fixture', LOCAL_IDENTITY: 'false' } as Env;
const scheduledTime = 1_800_000_000_000;
describe('staging quarter-hour schedule observation', () => {
  it('records only the supplied intended tick as a fixed private diagnostic', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      observeScheduledTick(env, { cron: '*/15 * * * *', scheduledTime });
      expect(log).toHaveBeenCalledTimes(1);
      expect(JSON.parse(log.mock.calls[0]![0])).toEqual({
        event: 'tallyman_scheduled_tick', schemaVersion: 1, cron: 'quarter_hour', scheduledTimeMs: scheduledTime,
      });
    } finally { log.mockRestore(); }
  });
  it('does not log other environments, triggers or invalid timestamps', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const e of [{ ...env, ENVIRONMENT: 'local' }, { ...env, ENVIRONMENT: 'production' },
        { ...env, PROVIDER_MODE: 'live' }, { ...env, LOCAL_IDENTITY: 'true' }] as Env[])
        observeScheduledTick(e, { cron: '*/15 * * * *', scheduledTime });
      observeScheduledTick(env, { cron: '45 * * * *', scheduledTime });
      for (const t of [0, scheduledTime + 1, NaN, Infinity, -scheduledTime])
        observeScheduledTick(env, { cron: '*/15 * * * *', scheduledTime: t });
      expect(log).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });
  it('does not change execution when diagnostic logging fails', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => { throw new Error('fictional log failure'); });
    try { expect(() => observeScheduledTick(env, { cron: '*/15 * * * *', scheduledTime })).not.toThrow(); }
    finally { log.mockRestore(); }
  });
});
