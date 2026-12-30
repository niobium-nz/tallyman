import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from 'jose';
import { authenticate } from '../../src/worker/auth';
import worker from '../../src/worker/index';
import { FetchObservation } from '../../src/worker/fetch-workload';
import type { Env } from '../../src/worker/env';
const issuer = 'https://fixture-team.cloudflareaccess.com';
const env = { ENVIRONMENT: 'production', PROVIDER_MODE: 'live', LOCAL_IDENTITY: 'false', ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: 'fixture-audience' } as Env;
let privateKey: CryptoKey;
let key: JWTVerifyGetKey;
let jwks: {keys: object[]};
beforeAll(async () => {
  const pair = await generateKeyPair('RS256'); privateKey = pair.privateKey;
  const set = { keys: [{ ...await exportJWK(pair.publicKey), kid: 'fixture-key', alg: 'RS256', use: 'sig' }] };
  key = createLocalJWKSet(set); jwks = set;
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

describe('staging JWKS categorical observation using only invented fetch stub', () => {
  const stage = (id: string) => ({...env, ENVIRONMENT: 'staging', PROVIDER_MODE: 'fixture', ACCESS_ISSUER: 'https://'+id+'.cloudflareaccess.com'}) as Env;
  it('observes HTTP response once, then no retrieval observed with cached key; production and test-key untouched', async () => {
    const fixture = stage('invented-stage-one'), assertion = request(await token({ issuer: fixture.ACCESS_ISSUER }));
    const stub = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe(fixture.ACCESS_ISSUER+'/cdn-cgi/access/certs');
      expect(init.method).toBe('GET'); expect(init.redirect).toBe('manual');expect(init.signal).toBeInstanceOf(AbortSignal);
      return Response.json(jwks);
    });
    vi.stubGlobal('fetch',stub);
    try {
      const first = new FetchObservation(true), second = new FetchObservation(false), injected = new FetchObservation(false);
      expect(await authenticate(assertion,fixture,undefined,first)).toBe(true);expect(first.remoteJwks).toBe('response_200_observed');
      expect(await authenticate(assertion,fixture,undefined,second)).toBe(true);expect(second.remoteJwks).toBe('not_observed');
      expect(stub).toHaveBeenCalledTimes(1);
      expect(await authenticate(assertion,fixture,key,injected)).toBe(true);expect(injected.remoteJwks).toBe('not_instrumented');
      const prod = new FetchObservation(false);
      stub.mockImplementationOnce(async () => Response.json(jwks));
      expect(await authenticate(request(await token()),env,undefined,prod)).toBe(true);expect(prod.remoteJwks).toBe('not_instrumented');
      expect(stub).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllGlobals(); }
  });
  it('does not treat HTTP error or transport failure as retrieval proof', async () => {
    const fixture = stage('invented-stage-error'), assertion = request(await token({ issuer: fixture.ACCESS_ISSUER }));
    const stub = vi.fn().mockRejectedValueOnce(new Error('invented')).mockResolvedValueOnce(new Response('invented',{status:503})).mockResolvedValueOnce(Response.json(jwks));
    vi.stubGlobal('fetch',stub);
    try {
      for(let i=0;i<2;i++){
        const result = new FetchObservation(false);expect(await authenticate(assertion,fixture,undefined,result)).toBe(false);expect(result.remoteJwks).toBe('attempted_without_200');
      }
      const result = new FetchObservation(false);expect(await authenticate(assertion,fixture,undefined,result)).toBe(true);expect(result.remoteJwks).toBe('response_200_observed');
    } finally { vi.unstubAllGlobals(); }
  });
  it('overlapping authentications never assign shared JWKS result to either request', async () => {
    const fixture = stage('invented-stage-concurrent'), assertion = request(await token({ issuer: fixture.ACCESS_ISSUER }));
    let started!:()=>void, release!:()=>void;
    const observed = new Promise<void>(r=>{started=r;}), wait = new Promise<void>(r=>{release=r;});
    const stub = vi.fn(async ()=>{started();await wait;return Response.json(jwks);});
    vi.stubGlobal('fetch',stub);
    try {
      const a = new FetchObservation(true), b = new FetchObservation(false);
      const first = authenticate(assertion,fixture,undefined,a); await observed;
      const second = authenticate(assertion,fixture,undefined,b); release();
      expect(await Promise.all([first,second])).toEqual([true,true]);expect([a.remoteJwks,b.remoteJwks]).toEqual(['ambiguous_concurrent','ambiguous_concurrent']);
    } finally { vi.unstubAllGlobals(); }
  });
  it('pinned JOSE Worker branch can start two concurrent independent fetches, neither qualifies attribution', async () => {
    const fixture = stage('invented-worker-overlap'), assertion = request(await token({ issuer: fixture.ACCESS_ISSUER }));
    const deferred = () => {let resolve!:()=>void;const promise=new Promise<void>(r=>{resolve=r;});return {promise,resolve};};
    const started = [deferred(),deferred()], released = [deferred(),deferred()];
    let calls=0;
    const stub=vi.fn(async()=>{
      const n=calls++;if(n>1)throw new Error('unexpected fictional request');
      started[n]!.resolve();await released[n]!.promise;return Response.json(jwks);
    });
    // JOSE 6.3.1 detects the Worker runtime via WebSocketPair and clears
    // pendingFetch before reload, unlike Node's single-flight path.
    vi.stubGlobal('WebSocketPair',class FictionalWebSocketPair {});
    vi.stubGlobal('fetch',stub);
    try {
      const a=new FetchObservation(true),b=new FetchObservation(false);
      const first=authenticate(assertion,fixture,undefined,a);await started[0]!.promise;
      const second=authenticate(assertion,fixture,undefined,b);await started[1]!.promise;
      expect(calls).toBe(2);
      // Resolve the newer fetch first; the older response must not produce
      // attributable evidence even after the second authentication exits.
      released[1]!.resolve();expect(await second).toBe(true);expect(b.remoteJwks).toBe('ambiguous_concurrent');
      released[0]!.resolve();expect(await first).toBe(true);expect(a.remoteJwks).toBe('ambiguous_concurrent');
      expect([a.remoteJwks,b.remoteJwks]).not.toContain('response_200_observed');
    } finally {
      for(const r of released)r.resolve();
      vi.unstubAllGlobals();
    }
  });

});

it('staging actual handler logs only categorical successful auth and preserves denying response without log', async () => {
  const stage = {...env, ENVIRONMENT:'staging', PROVIDER_MODE:'fixture', SCANS_ENABLED:'false', ACCESS_ISSUER:'https://invented-handler.cloudflareaccess.com'} as Env;
  const fixture = {...stage, ASSETS:{fetch: async()=>new Response('fixture asset')}} as unknown as Env;
  const stub = vi.fn(async()=>Response.json(jwks)), log = vi.spyOn(console,'log').mockImplementation(()=>{});
  vi.stubGlobal('fetch',stub);
  try {
    const denial=await worker.fetch(new Request('https://fixture.invalid/private'),fixture);
    expect(denial.status).toBe(401);expect(log).not.toHaveBeenCalled();expect(stub).not.toHaveBeenCalled();
    const jwt = await token({issuer:stage.ACCESS_ISSUER});
    const response=await worker.fetch(new Request('https://fixture.invalid/private',{headers:{'Cf-Access-Jwt-Assertion':jwt}}),fixture);
    expect(response.status).toBe(200);expect(await response.text()).toBe('fixture asset');expect(log).toHaveBeenCalledTimes(1);
    const emitted=String(log.mock.calls[0]?.[0]);expect(JSON.parse(emitted).remoteJwks).toBe('response_200_observed');
    for(const forbidden of [jwt,stage.ACCESS_ISSUER,'fixture asset','/private','fixture-key'])expect(emitted).not.toContain(forbidden);
  } finally {vi.unstubAllGlobals();log.mockRestore();}
});
