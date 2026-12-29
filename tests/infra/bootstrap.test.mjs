import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CloudflareAPI, credentials, InfraError } from '../../scripts/infra/cloudflare.mjs';
import { emptyManifest, reconcile, validateManifest } from '../../scripts/infra/reconcile.mjs';
import { argumentsFor, verifyReady } from '../../scripts/infra/bootstrap.mjs';

const config = { accountId: 'a'.repeat(32), zoneId: 'b'.repeat(32), token: 'synthetic-secret', email: 'owner@example.test' };
const prefix = `/accounts/${config.accountId}`;
const copy = value => structuredClone(value);

class SyntheticAPI {
  constructor() {
    this.calls = []; this.subscriptions = []; this.databases = []; this.queues = []; this.scripts = [];
    this.domains = []; this.apps = []; this.idps = []; this.users = []; this.records = []; this.routes = []; this.org = null;
    this.settings = {}; this.subdomains = {}; this.policies = {}; this.consumers = {}; this.schedules = {};
  }
  async optional(path) { try { return await this.get(path); } catch (e) { if (e.status === 404) return null; throw e; } }
  async list(path) { const result = await this.get(path); assert.ok(Array.isArray(result)); return result; }
  async get(path) {
    if (path === `/zones/${config.zoneId}`) return { name: 'niobium.co.nz', status: 'active', account: { id: config.accountId } };
    if (path === `/zones/${config.zoneId}/dns_records`) return copy(this.records);
    if (path === `/zones/${config.zoneId}/workers/routes`) return copy(this.routes);
    const p = path.slice(prefix.length);
    const map = { '/subscriptions': this.subscriptions, '/d1/database': this.databases, '/queues': this.queues, '/workers/scripts': this.scripts,
      '/workers/domains': this.domains, '/access/apps': this.apps, '/access/identity_providers': this.idps, '/access/users': this.users };
    if (Object.hasOwn(map, p)) return copy(map[p]);
    if (p === '/access/organizations') { if (!this.org) throw new InfraError('not_found', 'Not found', 404); return copy(this.org); }
    let m;
    if ((m = p.match(/^\/workers\/scripts\/([^/]+)\/(settings|subdomain|schedules)$/))) {
      const collection = { settings: this.settings, subdomain: this.subdomains, schedules: this.schedules }[m[2]];
      return copy(collection[m[1]] ?? (m[2] === 'schedules' ? { schedules: [] } : null));
    }
    if ((m = p.match(/^\/access\/apps\/([^/]+)\/policies$/))) return copy(this.policies[m[1]] ?? []);
    if ((m = p.match(/^\/queues\/([^/]+)\/consumers$/))) return copy(this.consumers[m[1]] ?? []);
    if ((m = p.match(/^\/queues\/([^/]+)$/))) return copy(this.queues.find(q => q.queue_id === m[1]));
    assert.fail(`Unhandled synthetic GET ${p}`);
  }
  async write(method, path, body) {
    const p = path.slice(prefix.length); this.calls.push({ method, path: p, body });
    const next = (kind, count) => `${kind}-id-${String(count + 1).padStart(8, '0')}`;
    if (p === '/subscriptions') { assert.deepEqual(body, { rate_plan: { id: 'teams_free' } }); this.subscriptions.push({ ...copy(body), price: 0, state: 'active' }); return {}; }
    if (p === '/access/organizations') { this.org = { auth_domain: 'synthetic.cloudflareaccess.com', ...body }; return copy(this.org); }
    if (p === '/access/identity_providers') { const value = { ...body, id: next('idp', this.idps.length) }; this.idps.push(value); return copy(value); }
    if (p === '/access/apps' && method === 'POST') { const value = { ...body, id: next('app', this.apps.length), aud: next('audience', this.apps.length) }; this.apps.push(value); return copy(value); }
    let m;
    if ((m = p.match(/^\/access\/apps\/([^/]+)$/)) && method === 'PUT') { const i = this.apps.findIndex(app => app.id === m[1]); this.apps[i] = { ...this.apps[i], ...body }; return copy(this.apps[i]); }
    if ((m = p.match(/^\/access\/apps\/([^/]+)\/policies(?:\/([^/]+))?$/))) {
      const policies = this.policies[m[1]] ??= [];
      if (method === 'POST') { const value = { ...copy(body), id: next('policy', policies.length) }; policies.push(value); return copy(value); }
      const i = policies.findIndex(policy => policy.id === m[2]); policies[i] = { ...copy(body), id: m[2] }; return copy(policies[i]);
    }
    if (p === '/d1/database') { const value = { name: body.name, uuid: next('database', this.databases.length), file_size: 0 }; this.databases.push(value); return copy(value); }
    if (p === '/queues') { const value = { ...copy(body), queue_id: next('queue', this.queues.length), producers: [] }; this.queues.push(value); return copy(value); }
    if ((m = p.match(/^\/queues\/([^/]+)$/))) { Object.assign(this.queues.find(q => q.queue_id === m[1]).settings, body.settings); return {}; }
    if ((m = p.match(/^\/queues\/([^/]+)\/consumers(?:\/([^/]+))?$/))) {
      const values = this.consumers[m[1]] ??= [];
      if (method === 'POST') { values.push({ ...copy(body), consumer_id: next('consumer', values.length) }); return copy(values.at(-1)); }
      values[0] = { ...copy(body), consumer_id: m[2] }; return copy(values[0]);
    }
    if ((m = p.match(/^\/workers\/scripts\/([^/]+)$/))) {
      assert.ok(body instanceof FormData); this.settings[m[1]] = JSON.parse(await body.get('metadata').text());
      this.scripts.push({ id: m[1] }); this.subdomains[m[1]] = { enabled: true, previews_enabled: true }; return {};
    }
    if ((m = p.match(/^\/workers\/scripts\/([^/]+)\/subdomain$/))) { this.subdomains[m[1]] = copy(body); return {}; }
    if (p === '/workers/domains') {
      let value = this.domains.find(d => d.hostname === body.hostname);
      if (value) Object.assign(value, body);
      else { value = { ...body, id: next('domain', this.domains.length), cert_id: next('cert', this.domains.length) }; this.domains.push(value); }
      return copy(value);
    }
    assert.fail(`Unhandled synthetic ${method} ${p}`);
  }
}

async function fixture(environment = 'staging') {
  const api = new SyntheticAPI(); const state = emptyManifest(environment); const checkpoints = [];
  const run = (mode = 'apply', overrides = {}) => reconcile({ api, state, config, mode, ready: async () => {}, save: async s => checkpoints.push(s), ...overrides });
  return { api, state, checkpoints, run };
}

test('requires explicit environment/mode and exactly one private identity', () => {
  assert.throws(() => argumentsFor([]), /exactly one/);
  assert.throws(() => argumentsFor(['--plan', '--apply', '--environment', 'staging']), /exactly one/);
  assert.throws(() => argumentsFor(['--plan', '--environment', 'local']), /staging or production/);
  assert.throws(() => credentials({}), /Missing protected/);
  for (const value of ['*.example.test', 'a@a.test,b@b.test', 'a@a.test;b@b.test', '*@a.test', '@a.test', '["owner@example.test"]', 'owner@example..test']) {
    assert.throws(() => credentials({ CLOUDFLARE_ACCOUNT_ID: config.accountId, CLOUDFLARE_ZONE_ID: config.zoneId, CLOUDFLARE_API_TOKEN: config.token, TALLYMAN_ACCESS_EMAILS: value }), /exactly one/);
  }
});

test('plan inventories and reports without any write or manifest checkpoint', async () => {
  const { api, state, checkpoints, run } = await fixture(); const before = copy(state);
  const report = await run('plan');
  assert.ok(report.actions.includes('enroll Free Access'));
  assert.ok(report.actions.includes('create paused denying Worker'));
  assert.equal(api.calls.length, 0); assert.equal(checkpoints.length, 0); assert.deepEqual(state, before);
  assert.ok(!JSON.stringify(report).includes(config.email)); assert.ok(!JSON.stringify(report).includes(config.accountId));
});

test('bootstrap protects hostname before attachment, pauses spending, and rerun makes no mutations', async () => {
  const { api, state, checkpoints, run } = await fixture();
  await run();
  assert.ok(checkpoints.length >= 6);
  assert.ok(api.calls.findIndex(c => /\/policies$/.test(c.path)) < api.calls.findIndex(c => c.path === '/workers/domains'));
  assert.equal(api.settings[state.workerName].bindings.find(b => b.name === 'SCANS_ENABLED').text, 'false');
  assert.ok(!api.settings[state.workerName].bindings.some(b => b.name.startsWith('DATAFORSEO_')));
  assert.equal(api.queues[0].settings.message_retention_period, 86400);
  assert.deepEqual(api.consumers[state.queue.id][0].settings, { batch_size: 1, max_concurrency: 2, max_retries: 3, max_wait_time_ms: 1000, retry_delay: 60 });
  assert.ok(!api.calls.some(c => c.path.includes('schedules') || c.path.includes('dns_records')));
  const count = api.calls.length; const report = await run();
  assert.deepEqual(report.actions, []); assert.equal(api.calls.length, count);
  const serialized = JSON.stringify(state);
  for (const secret of [config.accountId, config.zoneId, config.email, config.token]) assert.ok(!serialized.includes(secret));
});

test('separate environments get different databases, queues and Access audiences', async () => {
  const { api, state, run } = await fixture(); await run();
  const production = emptyManifest('production');
  await reconcile({ api, config, state: production, peer: state, mode: 'apply', ready: async () => {} });
  assert.notEqual(production.database.id, state.database.id); assert.notEqual(production.queue.id, state.queue.id);
  assert.notEqual(production.access.audience, state.access.audience);
  assert.equal(api.subscriptions.length, 1); assert.equal(api.idps.length, 1);
});

test('unowned database, DNS, domain or overlapping Access app stops before all writes', async () => {
  const cases = [
    f => f.api.databases.push({ name: f.state.database.name, uuid: 'unknown-id-123', file_size: 0 }),
    f => f.api.records.push({ type: 'CNAME', name: f.state.hostname, content: 'unrelated.example.test' }),
    f => f.api.routes.push({ pattern: '*niobium.co.nz/api/*', script: 'unrelated-worker' }),
    f => f.api.domains.push({ id: 'domain-id-other', hostname: f.state.hostname, service: 'unrelated', zone_id: config.zoneId }),
    f => { f.api.org = { auth_domain: 'synthetic.cloudflareaccess.com' }; f.api.apps.push({ id: 'application-other', name: 'other', domain: `${f.state.hostname}/api`, type: 'self_hosted' }); },
  ];
  for (const alter of cases) { const f = await fixture(); alter(f); await assert.rejects(f.run(), error => /conflict/.test(error.code)); assert.equal(f.api.calls.length, 0); }
});

test('paid plans and exhausted free capacity stop before mutation', async () => {
  for (const alter of [
    api => api.subscriptions.push({ rate_plan: { id: 'workers_paid', public_name: 'Workers Paid' }, price: 5 }),
    api => api.subscriptions.push({ rate_plan: { id: 'teams_standard' }, price: 7 }),
    api => { api.databases = Array.from({ length: 10 }, (_, i) => ({ name: `other-${i}`, uuid: `database-other-${i}`, file_size: 0 })); },
    api => { api.org = { auth_domain: 'synthetic.cloudflareaccess.com' }; api.users = Array.from({ length: 50 }, (_, i) => ({ email: `person${i}@example.test`, access_seat: true })); },
  ]) { const f = await fixture(); alter(f.api); await assert.rejects(f.run(), e => ['paid_plan', 'capacity'].includes(e.code)); assert.equal(f.api.calls.length, 0); }
});

test('existing owned drift reconciles only approved settings', async () => {
  const f = await fixture(); await f.run(); f.api.calls = [];
  f.api.subdomains[f.state.workerName].enabled = true;
  f.api.consumers[f.state.queue.id][0].settings.max_concurrency = 20;
  f.api.policies[f.state.access.applicationId][0].include = [{ email: { email: 'stale@example.test' } }];
  await f.run();
  assert.equal(f.api.calls.length, 3);
  assert.equal(f.api.consumers[f.state.queue.id][0].settings.max_concurrency, 2);
  assert.deepEqual(f.api.policies[f.state.access.applicationId][0].include, [{ email: { email: config.email } }]);
});

test('cross-environment binding, provider secrets and unknown policies stop without mutation', async () => {
  for (const alter of [
    f => { f.api.settings[f.state.workerName].bindings[0].id = 'production-database'; },
    f => { f.api.settings[f.state.workerName].bindings.push({ name: 'DATAFORSEO_PASSWORD', type: 'secret_text' }); },
    f => { f.api.policies[f.state.access.applicationId].push({ id: 'unknown-policy', decision: 'bypass' }); },
    f => { f.api.consumers[f.state.queue.id].push({ type: 'worker', script_name: 'other' }); },
    f => { f.api.schedules[f.state.workerName] = { schedules: [{ cron: '* * * * *' }] }; },
  ]) { const f = await fixture(); await f.run(); f.api.calls = []; alter(f); await assert.rejects(f.run()); assert.equal(f.api.calls.length, 0); }
});

test('manifest rejects private extras and cross-environment identifiers', () => {
  const state = emptyManifest('staging');
  assert.throws(() => validateManifest({ ...state, accountId: config.accountId }, 'staging'), /schema/);
  const peer = emptyManifest('production'); state.database.id = peer.database.id = 'shared-database';
  assert.throws(() => validateManifest(state, 'staging', peer), /isolated/);
});

test('ambiguous failed mutations are never retried and API error text stays redacted', async () => {
  let requests = 0;
  const transport = new CloudflareAPI(config.token, async () => { requests++; throw new Error(config.email); });
  await assert.rejects(transport.write('POST', '/synthetic', {}), e => !e.message.includes(config.email) && e.code === 'transport_error');
  assert.equal(requests, 1);
  const rejected = new CloudflareAPI(config.token, async () => new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: `${config.email} ${config.token}` }] }), { status: 403 }));
  await assert.rejects(rejected.get('/synthetic'), e => e.status === 403 && !e.message.includes(config.email) && !e.message.includes(config.token));
});

test('403 organization inventory is not treated as missing or permitted enrollment', async () => {
  const f = await fixture();
  f.api.optional = async () => { throw new InfraError('cloudflare_error', 'Permission denied', 403); };
  await assert.rejects(f.run(), e => e.status === 403); assert.equal(f.api.calls.length, 0);
});

test('readiness requires managed certificate, DNS, TLS-valid Access redirects on frontend/API/assets', async () => {
  const state = emptyManifest('staging'); state.access.issuer = 'https://synthetic.cloudflareaccess.com';
  const paths = [];
  const opts = { resolver: async () => ['192.0.2.1'], attempts: 1, fetcher: async url => { paths.push(new URL(url).pathname); return new Response(null, { status: 302, headers: { location: `${state.access.issuer}/cdn-cgi/access/login/test` } }); } };
  await verifyReady(state, { domain: { cert_id: 'synthetic-certificate' } }, opts);
  assert.deepEqual(paths, ['/', '/api/v1/health', '/assets/access-check.js']);
  await assert.rejects(verifyReady(state, { domain: {} }, opts), e => e.code === 'certificate_pending');
  await assert.rejects(verifyReady(state, { domain: { cert_id: 'synthetic-certificate' } }, { ...opts, fetcher: async () => new Response('unprotected', { status: 200 }) }), e => e.code === 'readiness_pending');
  await assert.rejects(verifyReady(state, { domain: { cert_id: 'synthetic-certificate' } }, { ...opts, fetcher: async () => { throw new Error('TLS validation failed'); } }), e => e.code === 'readiness_pending');
});

test('paginated inventories do not silently use only the first page', async () => {
  let calls = 0;
  const api = new CloudflareAPI(config.token, async url => {
    calls++; const page = Number(url.searchParams.get('page'));
    return new Response(JSON.stringify({ success: true, result: [{ id: page }], result_info: { total_pages: 2 } }));
  });
  assert.deepEqual(await api.list('/synthetic'), [{ id: 1 }, { id: 2 }]); assert.equal(calls, 2);
});

test('unpaginated Workers inventories are fetched once even when they exceed 50 resources', async () => {
  let calls = 0;
  const items = Array.from({ length: 60 }, (_, id) => ({ id }));
  const api = new CloudflareAPI(config.token, async url => {
    calls++; assert.equal(url.searchParams.has('page'), false);
    return new Response(JSON.stringify({ success: true, result: items }));
  });
  assert.deepEqual(await api.list(`${prefix}/workers/scripts`), items); assert.equal(calls, 1);
});
