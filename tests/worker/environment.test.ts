import { describe, expect, it } from 'vitest';
import { isLocalIdentity, validateEnvironment, type Env } from '../../src/worker/env';
const local = { ENVIRONMENT: 'local', LOCAL_IDENTITY: 'true', PROVIDER_MODE: 'fixture', SCANS_ENABLED: 'false' } as Env;
describe('environment isolation', () => {
  it('prevents collection while the external recovery lock is active', () => {
    expect(() => validateEnvironment({ ...local, SCANS_ENABLED: 'true', RECOVERY_LOCK: 'fixture-incident:fixture-digest' })).toThrow('recovery_lock_active');
    expect(() => validateEnvironment({ ...local, SCANS_ENABLED: 'true', RECOVERY_LOCK: 'clear' })).not.toThrow();
  });
  it('permits credential-free local fixtures on loopback only', () => {
    expect(() => validateEnvironment(local)).not.toThrow();
    expect(isLocalIdentity(new Request('http://127.0.0.1:5173'), local)).toBe(true);
    expect(isLocalIdentity(new Request('https://tallyman.niobium.co.nz'), local)).toBe(false);
  });
  it('rejects fixture and development identity in production', () => {
    expect(() => validateEnvironment({ ...local, ENVIRONMENT: 'production' })).toThrow('unsafe_production_settings');
  });
  it('rejects fixture benchmark profiles in production', () => {
    expect(() => validateEnvironment({ ...local, ENVIRONMENT: 'production', LOCAL_IDENTITY: 'false', PROVIDER_MODE: 'live', FIXTURE_SCENARIO: 'near_limit' })).toThrow('unsafe_fixture_settings');
  });
  it('rejects provider credentials in staging', () => {
    expect(() => validateEnvironment({ ...local, ENVIRONMENT: 'staging', LOCAL_IDENTITY: 'false', DATAFORSEO_LOGIN: 'synthetic' })).toThrow('unsafe_nonproduction_provider');
    expect(() => validateEnvironment({ ...local, ENVIRONMENT: 'staging', LOCAL_IDENTITY: 'false', DATAFORSEO_APIKEY_BASE64: btoa('fixture:fixture') })).toThrow('unsafe_nonproduction_provider');
  });
  it('requires explicit authenticated settings outside local development', () => {
    expect(() => validateEnvironment({ ...local, ENVIRONMENT: 'staging', LOCAL_IDENTITY: 'false' })).toThrow('missing_access_settings');
  });
});

it('never permits sandbox integration secrets in Worker bindings', () => {
  expect(() => validateEnvironment({ ...local, DATAFORSEO_SANDBOX_APIKEY_BASE64: 'synthetic' })).toThrow('unsafe_sandbox_worker_credential');
});
