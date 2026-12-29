import { describe, expect, it } from 'vitest';
import { isLocalIdentity, validateEnvironment, type Env } from '../../src/worker/env';
const local = { ENVIRONMENT: 'local', LOCAL_IDENTITY: 'true', PROVIDER_MODE: 'fixture', SCANS_ENABLED: 'false' } as Env;
describe('environment isolation', () => {
  it('permits credential-free local fixtures on loopback only', () => {
    expect(() => validateEnvironment(local)).not.toThrow();
    expect(isLocalIdentity(new Request('http://127.0.0.1:5173'), local)).toBe(true);
    expect(isLocalIdentity(new Request('https://tallyman.niobium.co.nz'), local)).toBe(false);
  });
  it('rejects fixture and development identity in production', () => {
    expect(() => validateEnvironment({ ...local, ENVIRONMENT: 'production' })).toThrow('unsafe_production_settings');
  });
  it('rejects provider credentials in staging', () => {
    expect(() => validateEnvironment({ ...local, ENVIRONMENT: 'staging', LOCAL_IDENTITY: 'false', DATAFORSEO_LOGIN: 'synthetic' })).toThrow('unsafe_nonproduction_provider');
  });
  it('requires explicit authenticated settings outside local development', () => {
    expect(() => validateEnvironment({ ...local, ENVIRONMENT: 'staging', LOCAL_IDENTITY: 'false' })).toThrow('missing_access_settings');
  });
});
