import { createRemoteJWKSet, customFetch, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { isLocalIdentity, type Env } from './env';
import { observesFetch, type AuthObservation } from './fetch-workload';
const keys = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
// Separate staging fixture cache; never wrap the production or local JOSE fetch.
type Attempt = { attempted: boolean; response200: boolean; ambiguous: boolean };
type StageKey = { key: ReturnType<typeof createRemoteJWKSet>; active: Set<Attempt>; pending: number };
const stagingKeys = new Map<string, StageKey>();
const options = { timeoutDuration: 3000, cooldownDuration: 30000, cacheMaxAge: 600000 };
function stagingKey(issuer: string): StageKey {
  const existing = stagingKeys.get(issuer);
  if (existing) return existing;
  const active = new Set<Attempt>();
  // JOSE supplies the original URL, GET headers, manual redirect and timeout
  // signal. Forward unchanged; never inspect body, token, URL or key material.
  const state: StageKey = {
    active, pending: 0,
    key: createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer), {
      ...options,
      [customFetch]: async (url, init) => {
        const single = active.size === 1 ? [...active][0] : undefined;
        if (single) single.attempted = true;
        else for (const a of active) a.ambiguous = true;
        state.pending++;
        try {
          const response = await fetch(url, init);
          if (single && response.status === 200) single.response200 = true;
          return response;
        } finally { state.pending--; }
      },
    }),
  };
  if (stagingKeys.size >= 2) stagingKeys.clear();
  stagingKeys.set(issuer, state);
  return state;
}
export async function authenticate(request: Request, env: Env, testKey?: JWTVerifyGetKey, observation?: AuthObservation): Promise<boolean> {
  if (isLocalIdentity(request, env)) return true;
  if (!env.ACCESS_ISSUER || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/u.test(env.ACCESS_ISSUER) || !env.ACCESS_AUDIENCE) return false;
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token || token.length > 16384) return false;
  let stage: StageKey | undefined, attempt: Attempt | undefined;
  try {
    if (!testKey && observesFetch(env)) {
      stage = stagingKey(env.ACCESS_ISSUER);
      attempt = { attempted: false, response200: false, ambiguous: stage.active.size > 0 || stage.pending > 0 };
      if (attempt.ambiguous) for (const a of stage.active) a.ambiguous = true;
      stage.active.add(attempt);
    }
    let key = testKey ?? stage?.key ?? keys.get(env.ACCESS_ISSUER);
    if (!key) {
      key = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', env.ACCESS_ISSUER), options);
      if (keys.size >= 2) keys.clear();
      keys.set(env.ACCESS_ISSUER, key as ReturnType<typeof createRemoteJWKSet>);
    }
    const { payload } = await jwtVerify(token, key, {
      issuer: env.ACCESS_ISSUER, audience: env.ACCESS_AUDIENCE, algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'sub', 'type'], clockTolerance: 5,
    });
    if (payload.type !== 'app') return false;
    // Cloudflare service-token assertions intentionally have an empty sub.
    // The fixed application audience's exact-token policy grants machine access.
    return typeof payload.sub === 'string' && (payload.sub.length > 0 ||
      typeof payload.common_name === 'string' && /^[A-Za-z0-9_-]{1,240}\.access$/.test(payload.common_name));
  } catch { return false; }
  finally {
    if (stage && attempt) {
      stage.active.delete(attempt);
      try {
        if (observation) observation.remoteJwks = attempt.ambiguous ? 'ambiguous_concurrent' :
          attempt.response200 ? 'response_200_observed' : attempt.attempted ? 'attempted_without_200' : 'not_observed';
      } catch { /* Observation must never change authentication. */ }
    }
  }
}
