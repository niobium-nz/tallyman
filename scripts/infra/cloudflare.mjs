// Intentionally dependency-free: this privileged tool runs only in trusted Node jobs.
export class InfraError extends Error {
  constructor(code, message, status) { super(message); this.name = 'InfraError'; this.code = code; this.status = status; }
}

export function fail(code, message) { throw new InfraError(code, message); }

// Fixed labels identify missing permissions without exposing paths or resource IDs.
export function endpointCategory(path) {
  const categories = [
    [/^\/zones\/[^/]+$/, 'zone details'], [/\/subscriptions$/, 'account subscriptions'],
    [/\/d1\/database(?:\/|$)/, 'D1 databases'], [/\/queues(?:\/|$)/, 'Queues'],
    [/\/workers\/scripts(?:\/|$)/, 'Workers scripts'], [/\/workers\/domains$/, 'Workers custom domains'],
    [/\/workers\/routes$/, 'Workers routes'], [/\/dns_records$/, 'DNS records'],
    [/\/access\/organizations$/, 'Access organization'], [/\/access\/apps\/[^/]+\/policies(?:\/|$)/, 'Access policies'],
    [/\/access\/apps(?:\/|$)/, 'Access applications'], [/\/access\/identity_providers$/, 'Access identity providers'],
    [/\/access\/users$/, 'Access user seats'], [/\/access\/service_tokens(?:\/|$)/, 'Access service token inventory'],
  ];
  return categories.find(([pattern]) => pattern.test(path))?.[1] ?? 'unclassified Cloudflare endpoint';
}

export function credentials(env, environment) {
  for (const name of ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_ZONE_ID', 'CLOUDFLARE_API_TOKEN', 'TALLYMAN_ACCESS_EMAILS']) {
    if (!env[name]?.trim()) fail('missing_input', `Missing protected environment value: ${name}.`);
  }
  if (![env.CLOUDFLARE_ACCOUNT_ID, env.CLOUDFLARE_ZONE_ID].every(v => /^[a-f0-9]{32}$/i.test(v))) {
    fail('invalid_input', 'Cloudflare account and zone identifiers must be 32 hexadecimal characters.');
  }
  const email = env.TALLYMAN_ACCESS_EMAILS.trim().toLowerCase();
  if (email.length > 254 || !/^[a-z0-9.!#$%&'+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(email) ||
      email.startsWith('.') || email.includes('..') || email.includes('.@')) {
    fail('invalid_input', 'TALLYMAN_ACCESS_EMAILS must contain exactly one individual email address.');
  }
  const serviceTokenClientId = env.ACCESS_SERVICE_TOKEN_ID?.trim() || null;
  if (serviceTokenClientId && !/^[a-zA-Z0-9._-]{8,253}$/.test(serviceTokenClientId)) {
    fail('invalid_input', 'ACCESS_SERVICE_TOKEN_ID must be one protected Access service token client ID.');
  }
  const monitoringClientId = env.MONITORING_ACCESS_SERVICE_TOKEN_ID?.trim() || null;
  if (monitoringClientId && (environment !== 'production' || !serviceTokenClientId ||
      !/^[a-zA-Z0-9._-]{8,253}$/.test(monitoringClientId) || monitoringClientId === serviceTokenClientId))
    fail('invalid_input', 'Monitoring identity must be a distinct protected production-only client ID.');
  return { accountId: env.CLOUDFLARE_ACCOUNT_ID, zoneId: env.CLOUDFLARE_ZONE_ID, token: env.CLOUDFLARE_API_TOKEN, email, serviceTokenClientId,
    ...(monitoringClientId ? { monitoringClientId } : {}),
    ...(environment === 'staging' ? { stagingGateHold: env.TALLYMAN_STAGING_GATE_HOLD } : {}) };
}

export class CloudflareAPI {
  constructor(token, fetcher = fetch) { this.token = token; this.fetcher = fetcher; }
  async request(method, path, body, query = {}) {
    const category = endpointCategory(path);
    const url = new URL(`https://api.cloudflare.com/client/v4${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    const multipart = body instanceof FormData;
    let response;
    try {
      response = await this.fetcher(url, { method, redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: { Authorization: `Bearer ${this.token}`, ...(body && !multipart ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: multipart ? body : JSON.stringify(body) } : {}) });
    } catch {
      // A failed mutation is ambiguous. Never automatically replay POST/PUT/PATCH.
      fail('transport_error', `Cloudflare request for ${category} did not complete. Inspect remote state before retrying; no mutation was replayed.`);
    }
    let envelope;
    try { envelope = await response.json(); } catch { fail('invalid_response', 'Cloudflare returned an unreadable response.'); }
    if (!response.ok || envelope.success !== true) {
      // Do not print API messages, request paths, bodies or stack traces: they can contain identities.
      const codes = (envelope.errors ?? []).map(e => Number(e.code)).filter(Number.isSafeInteger).join(',');
      throw new InfraError('cloudflare_error', `Cloudflare request for ${category} failed (HTTP ${response.status}${codes ? `; codes ${codes}` : ''}). Check the protected token permissions and account prerequisites.`, response.status);
    }
    return envelope;
  }
  async get(path) {
    const envelope = await this.request('GET', path);
    if (path.endsWith('/subscriptions') && Object.hasOwn(envelope, 'result_info')) {
      // List Subscriptions declares no pagination inputs. Never authorize from
      // a truncated page, or guess that an omitted page contains no paid tier.
      const info = envelope.result_info, n = Array.isArray(envelope.result) ? envelope.result.length : -1;
      if (!info || n < 0 || info.total_count !== n || (info.page !== undefined && info.page !== 1) ||
        (info.count !== undefined && info.count !== n) ||
        (info.total_pages !== undefined && info.total_pages !== 1 && !(info.total_pages === 0 && n === 0)))
        fail('free_plan_unverified', 'The subscription inventory does not establish a complete result.');
    }
    return envelope.result;
  }
  async optional(path) {
    try { return await this.get(path); } catch (error) { if (error.status === 404) return null; throw error; }
  }
  async write(method, path, body) { return (await this.request(method, path, body)).result; }
  async list(path, query = {}) {
    // These inventories are complete arrays; their APIs do not accept page/per_page.
    if (/\/workers\/(scripts|domains)$|\/queues\/[^/]+\/consumers$|\/workers\/routes$/.test(path)) {
      const envelope = await this.request('GET', path, undefined, query);
      if (!Array.isArray(envelope.result)) fail('invalid_response', 'Cloudflare list response was not an array.');
      return envelope.result;
    }
    const result = [];
    for (let page = 1; page <= 1000; page++) {
      const envelope = await this.request('GET', path, undefined, { ...query, page, per_page: 50 });
      if (!Array.isArray(envelope.result)) fail('invalid_response', 'Cloudflare list response was not an array.');
      result.push(...envelope.result);
      const info = envelope.result_info;
      if ((info?.total_pages !== undefined && page >= info.total_pages) ||
          (info?.total_count !== undefined && result.length >= info.total_count) ||
          (!info?.total_pages && !info?.total_count && envelope.result.length < 50)) return result;
    }
    fail('pagination_limit', 'Cloudflare inventory exceeded the bounded pagination limit.');
  }
}
