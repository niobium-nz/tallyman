import { beforeAll, describe, expect, it } from 'vitest';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from 'jose';
import { authenticate } from '../../src/worker/auth';
import type { Env } from '../../src/worker/env';
const issuer = 'https://fixture-team.cloudflareaccess.com';
const env = { ENVIRONMENT: 'production', PROVIDER_MODE: 'live', LOCAL_IDENTITY: 'false', ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: 'fixture-audience' } as Env;
let privateKey: CryptoKey;
let key: JWTVerifyGetKey;
beforeAll(async () => {
  const pair = await generateKeyPair('RS256'); privateKey = pair.privateKey;
  key = createLocalJWKSet({ keys: [{ ...await exportJWK(pair.publicKey), kid: 'fixture-key', alg: 'RS256', use: 'sig' }] });
});
async function token(overrides: { issuer?: string; audience?: string; expiration?: number } = {}) {
  return new SignJWT({ type: 'app' }).setProtectedHeader({ alg: 'RS256', kid: 'fixture-key' }).setSubject('synthetic-user')
    .setIssuer(overrides.issuer ?? issuer).setAudience(overrides.audience ?? 'fixture-audience')
    .setIssuedAt().setExpirationTime(overrides.expiration ?? Math.floor(Date.now() / 1000) + 300).sign(privateKey);
}
const request = (jwt: string) => new Request('https://tallyman.niobium.co.nz/api/v1/status', { headers: { 'Cf-Access-Jwt-Assertion': jwt } });
describe('maintained Access JWT verification', () => {
  it('accepts the documented service assertion with an empty subject', async () => {
    const jwt = await new SignJWT({ type: 'app', common_name: 'synthetic-client.access' }).setProtectedHeader({ alg: 'RS256', kid: 'fixture-key' })
      .setSubject('').setIssuer(issuer).setAudience('fixture-audience').setIssuedAt().setExpirationTime('5m').sign(privateKey);
    expect(await authenticate(request(jwt), env, key)).toBe(true);
  });
  it('accepts a valid fixed-issuer and fixed-audience assertion', async () => {
    expect(await authenticate(request(await token()), env, key)).toBe(true);
  });
  it.each([{ issuer: 'https://different.cloudflareaccess.com' }, { audience: 'different' }, { expiration: 1 }])('denies incompatible or expired assertions: %j', async overrides => {
    expect(await authenticate(request(await token(overrides)), env, key)).toBe(false);
  });
  it('denies missing assertions even with an identity header', async () => {
    expect(await authenticate(new Request('https://tallyman.niobium.co.nz', { headers: { 'Cf-Access-Authenticated-User-Email': 'synthetic@example.invalid' } }), env, key)).toBe(false);
  });
  it('fails closed on key-service errors and accepts recovery', async () => {
    const req = request(await token());
    expect(await authenticate(req, env, async () => { throw new Error('unavailable'); })).toBe(false);
    expect(await authenticate(req, env, key)).toBe(true);
  });
  it('denies invalid or unbounded assertions without using key lookup', async () => {
    expect(await authenticate(request('x'.repeat(20000)), env, key)).toBe(false);
    expect(await authenticate(request('invalid'), env, key)).toBe(false);
  });
});
