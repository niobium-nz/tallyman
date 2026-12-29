import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { isLocalIdentity, type Env } from './env';
const keys = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
export async function authenticate(request: Request, env: Env, testKey?: JWTVerifyGetKey): Promise<boolean> {
  if (isLocalIdentity(request, env)) return true;
  if (!env.ACCESS_ISSUER || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/u.test(env.ACCESS_ISSUER) || !env.ACCESS_AUDIENCE) return false;
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token || token.length > 16384) return false;
  try {
    let key = testKey ?? keys.get(env.ACCESS_ISSUER);
    if (!key) {
      key = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', env.ACCESS_ISSUER), { timeoutDuration: 3000, cooldownDuration: 30000, cacheMaxAge: 600000 });
      if (keys.size >= 2) keys.clear();
      keys.set(env.ACCESS_ISSUER, key as ReturnType<typeof createRemoteJWKSet>);
    }
    const { payload } = await jwtVerify(token, key, {
      issuer: env.ACCESS_ISSUER, audience: env.ACCESS_AUDIENCE, algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'sub'], clockTolerance: 5,
    });
    return typeof payload.sub === 'string' && payload.sub.length > 0;
  } catch { return false; }
}
