import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { deriveEpochTargetDigest, EPOCH_CLAIM_ID, EPOCH_CLOSED_ID, EPOCH_CLAIM_TYPE, EPOCH_CLOSED_TYPE, EPOCH_SUBJECT, EPOCH_ROWS_SQL, EPOCH_ROWS_PARAMS } from '../../scripts/gates/epoch-guard.mjs';
import assert from 'node:assert/strict';
import { CloudflareAPI, credentials, endpointCategory, InfraError } from '../../scripts/infra/cloudflare.mjs';
import { emptyManifest, reconcile, validateManifest } from '../../scripts/infra/reconcile.mjs';
import { argumentsFor, verifyReady } from '../../scripts/infra/bootstrap.mjs';

const config = { accountId: 'a'.repeat(32), zoneId: 'b'.repeat(32), token: 'synthetic-secret', email: 'owner@example.test', stagingGateHold: 'unclaimed-v1' };
const prefix = `/accounts/${config.accountId}`;
const copy = value => structuredClone(value);

class SyntheticAPI {
  constructor() {
    this.calls = []; this.reads = []; this.epochReads = []; this.epochTables = []; this.epochRows = []; this.userTables = []; this.subscriptions = [{ state: 'Provisioned', price: 0, rate_plan: { id: 'teams_free' } }]; this.databases = []; this.queues = []; this.scripts = [];
    this.domains = []; this.apps = []; this.idps = []; this.users = []; this.records = []; this.routes = []; this.org = null; this.serviceTokens = [];
    this.settings = {}; this.subdomains = {}; this.policies = {}; this.consumers = {}; this.schedules = {};
  }
  async optional(path) { try { return await this.get(path); } catch (e) { if (e.status === 404) return null; throw e; } }
  async list(path) { const result = await this.get(path); assert.ok(Array.isArray(result)); return result; }
  async get(path) {
    this.reads.push(path);
    if (path === `/zones/${config.zoneId}`) return { name: 'niobium.co.nz', status: 'active', account: { id: config.accountId } };
    if (path === `/zones/${config.zoneId}/dns_records`) return copy(this.records);
    if (path === `/zones/${config.zoneId}/workers/routes`) return copy(this.routes);
    const p = path.slice(prefix.length);
    const map = { '/subscriptions': this.subscriptions, '/d1/database': this.databases, '/queues': this.queues, '/workers/scripts': this.scripts,
      '/workers/domains': this.domains, '/access/apps': this.apps, '/access/identity_providers': this.idps, '/access/users': this.users, '/access/service_tokens': this.serviceTokens };
    if (Object.hasOwn(map, p)) return copy(map[p]);
    if (p === '/access/organizations') { if (!this.org) throw new InfraError('not_found', 'Not found', 404); return copy(this.org); }
    let m;
    if ((m=p.match(/^\/workers\/services\/([^/]+)$/))) {
      const row=this.scripts.find(item=>item.id===m[1]);
      return row?{id:row.id,default_environment:{script:{id:row.id,tag:row.tag,tags:this.settings[row.id].tags}}}:null;
    }
    if ((m = p.match(/^\/workers\/scripts\/([^/]+)\/deployments$/))) {
      return copy(this.activeDeployments ?? {deployments:[{created_on:'2026-12-30T00:00:00Z',versions:[{version_id:'synthetic-version',percentage:100}]}]});
    }
    if ((m = p.match(/^\/workers\/scripts\/([^/]+)\/versions\/([^/]+)$/))) {
      return copy(this.activeVersionDetail ?? {id:m[2],resources:{bindings:this.settings[m[1]].bindings}});
    }
    if ((m = p.match(/^\/workers\/scripts\/([^/]+)\/(settings|subdomain|schedules)$/))) {
      const collection = { settings: this.settings, subdomain: this.subdomains, schedules: this.schedules }[m[2]];
      return copy(collection[m[1]] ?? (m[2] === 'schedules' ? { schedules: [] } : null));
    }
    if ((m = p.match(/^\/access\/apps\/([^/]+)\/policies$/))) return copy(this.policies[m[1]] ?? []);
    if ((m = p.match(/^\/queues\/([^/]+)\/consumers$/))) return copy(this.consumers[m[1]] ?? []);
    if ((m = p.match(/^\/queues\/([^/]+)$/))) return copy(this.queues.find(q => q.queue_id === m[1]));
    assert.fail(`Unhandled synthetic GET ${p}`);
  }
  async request(method,path,body) {
    assert.equal(method,'POST');
    assert.ok(this.databases.some(d=>path===prefix+'/d1/database/'+d.uuid+'/query'));
    this.epochReads.push(copy(body));
    let rows;
    if (body.sql === EPOCH_ROWS_SQL) {assert.deepEqual(body.params,[...EPOCH_ROWS_PARAMS]);rows=this.epochRows;}
    else if (body.sql.includes("name IN ('operational_control','audit_events','jobs','recovery_control')")) {assert.deepEqual(body.params,[]);rows=this.epochTables;}
    else if (body.sql.includes("name<>'_cf_KV'")) {assert.deepEqual(body.params,[]);rows=this.userTables;}
    else assert.fail('unexpected synthetic epoch query');
    return {success:true,result:[{success:true,results:copy(rows)}]};
  }
  async write(method, path, body) {
    const p = path.slice(prefix.length); this.calls.push({ method, path: p, body });
    const next = (kind, count) => `${kind}-id-${String(count + 1).padStart(8, '0')}`;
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
    if (p === '/d1/database') { const value = { name: body.name, uuid: '00000000-0000-4000-8000-'+String(this.databases.length+1).padStart(12,'0'), file_size: 0 }; this.databases.push(value); return copy(value); }
    if (p === '/queues') { const value = { ...copy(body), queue_id: 'c'.repeat(24)+String(this.queues.length+1).padStart(8,'0'), producers: [] }; this.queues.push(value); return copy(value); }
    if ((m = p.match(/^\/queues\/([^/]+)$/))) { Object.assign(this.queues.find(q => q.queue_id === m[1]).settings, body.settings); return {}; }
    if ((m = p.match(/^\/queues\/([^/]+)\/consumers(?:\/([^/]+))?$/))) {
      const values = this.consumers[m[1]] ??= [];
      if (method === 'POST') { values.push({ ...copy(body), consumer_id: next('consumer', values.length) }); return copy(values.at(-1)); }
      values[0] = { ...copy(body), consumer_id: m[2] }; return copy(values[0]);
    }
    if ((m = p.match(/^\/workers\/scripts\/([^/]+)$/))) {
      assert.ok(body instanceof FormData); this.settings[m[1]] = JSON.parse(await body.get('metadata').text());
      this.scripts.push({ id: m[1],tag:'synthetic_service_'+(this.scripts.length+1) }); this.subdomains[m[1]] = { enabled: true, previews_enabled: true }; return {};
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
  const run = (mode = 'apply', overrides = {}) => reconcile({ api, state, config, mode, ready: async () => {}, verifyMonitoring: async () => {}, save: async s => checkpoints.push(s), ...overrides });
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
  assert.ok(!report.actions.includes('enroll Free Access'));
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
    api => api.subscriptions.push({ state: 'Paid', rate_plan: { id: 'workers_paid', public_name: 'Workers Paid' }, price: 5 }),
    api => api.subscriptions.push({ state: 'Paid', rate_plan: { id: 'teams_standard' }, price: 7 }),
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

test('an active or unreadable external recovery lock blocks plan and apply before mutation', async () => {
  for (const environment of ['staging', 'production']) {
    for (const binding of [
      { name: 'RECOVERY_LOCK', type: 'plain_text', text: 'synthetic-incident-lock' },
      { name: 'RECOVERY_LOCK', type: 'plain_text', text: ' ' },
      { name: 'RECOVERY_LOCK', type: 'secret_text' },
    ]) {
      const f = await fixture(environment); await f.run();
      f.api.settings[f.state.workerName].bindings.push(binding);
      // Add otherwise repairable drift to prove the guard prevents reconciliation.
      f.api.subdomains[f.state.workerName].enabled = true;
      f.api.calls = []; const checkpoints = f.checkpoints.length;
      for (const mode of ['plan', 'apply']) {
        await assert.rejects(f.run(mode), error => error.code === 'recovery_locked' && !error.message.includes('synthetic-incident-lock'));
      }
      assert.equal(f.api.calls.length, 0); assert.equal(f.checkpoints.length, checkpoints);
    }
  }
});

test('an absent, empty or explicitly clear recovery lock permits an idempotent apply', async () => {
  const f = await fixture(); await f.run(); f.api.calls = [];
  // This recovery-lock case represents a schema-bearing deployed target.
  f.api.epochTables=['operational_control','audit_events','jobs','recovery_control'].map(name=>({name}));
  await f.run();
  f.api.settings[f.state.workerName].bindings.push({ name: 'RECOVERY_LOCK', type: 'plain_text', text: '' });
  const report = await f.run();
  assert.deepEqual(report.actions, []); assert.equal(f.api.calls.length, 0);
  f.api.settings[f.state.workerName].bindings.at(-1).text = 'clear';
  assert.deepEqual((await f.run()).actions, []); assert.equal(f.api.calls.length, 0);
});

const machineConfig = { ...config, serviceTokenClientId: 'synthetic-machine.access.example.test' };
const machineToken = { id: 'service-token-synthetic', client_id: machineConfig.serviceTokenClientId, enabled: true, expires_at: '2099-01-01T00:00:00Z' };

test('machine policy uses only the exact existing token and remains idempotent without exposing its identity', async () => {
  const f = await fixture(); f.api.serviceTokens = [copy(machineToken), { ...machineToken, id: 'other-token-synthetic', client_id: 'other.access.example.test' }];
  const report = await f.run('apply', { config: machineConfig });
  const policies = f.api.policies[f.state.access.applicationId];
  assert.equal(policies.length, 2);
  assert.deepEqual(policies[1], { id: f.state.access.servicePolicyId, name: `${f.state.workerName}-machine`, decision: 'non_identity', precedence: 2,
    include: [{ service_token: { token_id: machineToken.id } }], exclude: [], require: [] });
  assert.ok(!f.api.calls.some(call => call.path.includes('/access/service_tokens')));
  for (const privateValue of [machineToken.id, machineToken.client_id, config.email]) {
    assert.ok(!JSON.stringify(f.state).includes(privateValue)); assert.ok(!JSON.stringify(report).includes(privateValue));
  }
  f.api.calls = []; assert.deepEqual((await f.run('apply', { config: machineConfig })).actions, []);
  assert.equal(f.api.calls.length, 0);
  // Updating app settings must preserve both attached, owned policies.
  f.api.apps[0].session_duration = '24h'; await f.run('apply', { config: machineConfig });
  assert.deepEqual(f.api.calls[0].body.policies, [{ id: f.state.access.policyId, precedence: 1 }, { id: f.state.access.servicePolicyId, precedence: 2 }]);
});

test('machine configuration cannot silently disappear, admit another token or adopt an unrecorded policy', async () => {
  const f = await fixture(); f.api.serviceTokens = [copy(machineToken)]; await f.run('apply', { config: machineConfig }); f.api.calls = [];
  await assert.rejects(f.run(), error => error.code === 'missing_service_token'); assert.equal(f.api.calls.length, 0);
  f.api.policies[f.state.access.applicationId].push({ id: 'unrecorded-policy', decision: 'non_identity', include: [{ any_valid_service_token: {} }] });
  await assert.rejects(f.run('apply', { config: machineConfig }), error => error.code === 'access_conflict'); assert.equal(f.api.calls.length, 0);
});

test('missing, ambiguous, disabled, expired or leaked service token stops before mutation', async () => {
  for (const tokens of [[], [copy(machineToken), copy(machineToken)], [{ ...machineToken, enabled: false }], [{ ...machineToken, enabled: undefined }],
    [{ ...machineToken, expires_at: '2000-01-01T00:00:00Z' }], [{ ...machineToken, leak_reported_at: '2026-01-01T00:00:00Z' }]]) {
    const f = await fixture(); f.api.serviceTokens = tokens;
    await assert.rejects(f.run('apply', { config: machineConfig }), error => /^service_token_/.test(error.code)); assert.equal(f.api.calls.length, 0);
  }
});

test('machine policy drift narrows to exact token and failed readback prevents hostname attachment', async () => {
  const f = await fixture(); f.api.serviceTokens = [copy(machineToken)]; await f.run('apply', { config: machineConfig }); f.api.calls = [];
  f.api.policies[f.state.access.applicationId][1].include = [{ any_valid_service_token: {} }];
  await f.run('apply', { config: machineConfig }); assert.equal(f.api.calls.length, 1);
  assert.deepEqual(f.api.calls[0].body.include, [{ service_token: { token_id: machineToken.id } }]);
  const broken = await fixture(); broken.api.serviceTokens = [copy(machineToken)];
  const write = broken.api.write.bind(broken.api);
  broken.api.write = async (method, path, body) => {
    const result = await write(method, path, body);
    if (body?.decision === 'non_identity') broken.api.policies[broken.state.access.applicationId].at(-1).include = [{ any_valid_service_token: {} }];
    return result;
  };
  await assert.rejects(broken.run('apply', { config: machineConfig }), error => error.code === 'readback_failed'); assert.equal(broken.api.domains.length, 0);
});

test('legacy v1 manifest loads without inventing a machine policy and rejects duplicate policy identity', () => {
  const state = emptyManifest('staging'); delete state.access.servicePolicyId;
  assert.equal(validateManifest(state, 'staging').access.servicePolicyId, null);
  state.access.applicationId = 'application-synthetic'; state.access.policyId = state.access.servicePolicyId = 'policy-synthetic';
  assert.throws(() => validateManifest(state, 'staging'), error => error.code === 'invalid_manifest');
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

test('permission failures identify only a fixed endpoint category without private IDs, paths or API messages', async () => {
  const cases = [
    [`/zones/${config.zoneId}`, 'zone details'], [`${prefix}/subscriptions`, 'account subscriptions'],
    [`${prefix}/workers/scripts/private-worker/settings`, 'Workers scripts'],
    [`${prefix}/access/apps/private-app/policies`, 'Access policies'],
    [`${prefix}/access/service_tokens`, 'Access service token inventory'],
  ];
  const rejected = new CloudflareAPI(config.token, async () => new Response(JSON.stringify({ success: false,
    errors: [{ code: 10000, message: `${config.email} ${config.token}` }] }), { status: 403 }));
  for (const [path, category] of cases) {
    assert.equal(endpointCategory(path), category);
    await assert.rejects(rejected.get(path), error => {
      assert.ok(error.message.includes(category)); assert.ok(error.message.includes('HTTP 403; codes 10000'));
      for (const value of [config.accountId, config.zoneId, config.email, config.token, path, 'private-worker', 'private-app']) assert.ok(!error.message.includes(value));
      return true;
    });
  }
  assert.equal(endpointCategory('/private-sensitive-path'), 'unclassified Cloudflare endpoint');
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

test('plan and apply require verified Free Access before later inventory, writes or checkpoints', async () => {
  for (const mode of ['plan', 'apply']) {
    for (const [rows, code] of [
      [[], 'access_enrollment_required'],
      [[{ state: 'Cancelled', price: 0, rate_plan: { id: 'teams_free' } }], 'access_enrollment_required'],
      [[{ state: 'Failed', price: 0, rate_plan: { id: 'teams_free' } }], 'free_plan_unverified'],
      [[{ state: 'Paid', rate_plan: { id: 'teams_free' } }], 'free_plan_unverified'],
    ]) {
      const f = await fixture(); f.api.subscriptions = rows;
      f.api.org = { auth_domain: 'synthetic.cloudflareaccess.com' };
      f.api.list = () => assert.fail('must stop before resource inventory');
      await assert.rejects(f.run(mode), { code });
      assert.equal(f.api.calls.length, 0); assert.equal(f.checkpoints.length, 0);
    }
  }
});

test('a subscription result must not be a single page of a larger inventory', async () => {
  const get = info => new CloudflareAPI(config.token, async () => new Response(JSON.stringify({
    success: true, result: [{ state: 'Provisioned', price: 0, rate_plan: { id: 'teams_free' } }], result_info: info,
  }))).get(`${prefix}/subscriptions`);
  for (const info of [{ total_count: 2 }, { total_count: 1, page: 2 }, { total_count: 1, count: 0 }, { total_pages: 2, total_count: 1 }, {}, null])
    await assert.rejects(get(info), { code: 'free_plan_unverified' });
  assert.equal((await get({ total_count: 1, count: 1, page: 1 })).length, 1);
});

test('readback accepts the owned Worker under script without recreating or editing the consumer', async () => {
  const f = await fixture(); await f.run();
  const row = f.api.consumers[f.state.queue.id][0];
  row.script = row.script_name; delete row.script_name;
  Object.assign(row, { queue_id: f.state.queue.id, queue_name: f.state.queue.name });
  f.api.calls = [];
  assert.deepEqual((await f.run('plan')).actions, []);
  assert.deepEqual((await f.run()).actions, []); assert.equal(f.api.calls.length, 0);
  for (const change of [{script_name:'other-worker'}, {script_name:null}, {script:'other-worker'},
    {queue_id:'other-queue'}, {queue_name:'other-name'}, {consumer_id:''}, {type:'http_pull'}]) {
    const saved = structuredClone(row);
    Object.assign(row, change); await assert.rejects(f.run(), { code: 'queue_conflict' }); assert.equal(f.api.calls.length, 0);
    for (const key of Object.keys(row)) delete row[key]; Object.assign(row, saved);
  }
});

test('bootstrap rejects contradictory direct Queue and embedded consumer inventory before any mutation', async () => {
  const f = await fixture(); await f.run();
  const row = f.api.consumers[f.state.queue.id][0], queue = f.api.queues[0];
  row.queue_id = f.state.queue.id; row.queue_name = f.state.queue.name; row.script = row.script_name; delete row.script_name;
  const summary = { type: 'worker', script: row.script, consumer_id: row.consumer_id, settings: structuredClone(row.settings) };
  queue.consumers = [structuredClone(summary)]; queue.consumers_total_count = 1; f.api.calls = [];
  assert.deepEqual((await f.run('plan')).actions, []);
  for (const changed of [{ script: 'other-worker' }, { consumer_id: 'other-consumer' }, { queue_name: 'other-queue' },
    { settings: { ...row.settings, max_retries: 0 } }, { extra_policy: 'unexpected' }]) {
    queue.consumers = [{ ...summary, ...changed }];
    await assert.rejects(f.run(), { code: 'queue_conflict' }); assert.equal(f.api.calls.length, 0);
  }
  queue.consumers = []; await assert.rejects(f.run(), { code: 'queue_conflict' });
  queue.consumers = [summary]; queue.consumers_total_count = 2; await assert.rejects(f.run(), { code: 'queue_conflict' });
  queue.consumers_total_count = 1;
  const get = f.api.get.bind(f.api); f.api.get = async path => path.endsWith('/queues/' + f.state.queue.id) ?
    { ...await get(path), queue_name: 'other-queue' } : get(path);
  await assert.rejects(f.run(), { code: 'queue_conflict' }); assert.equal(f.api.calls.length, 0);
});

test('mirrored exact public Access destination is an idempotent readback, never a policy edit', async () => {
  const f = await fixture(); await f.run(); const app = f.api.apps[0]; f.api.calls = [];
  const host = f.state.hostname; app.self_hosted_domains = [host]; app.destinations = [{ uri: host, type: 'public' }];
  assert.deepEqual((await f.run('plan')).actions, []); assert.deepEqual((await f.run()).actions, []); assert.equal(f.api.calls.length, 0);
  for (const dest of [[{ type: 'public', uri: host, overrides: [] }], [{ type: 'public', uri: host + '/' }],
    [{ type: 'public', uri: 'different.example.test' }], [{ type: 'worker', uri: host }],
    [{ type: 'public', uri: host }, { type: 'public', uri: host }]]) {
    app.destinations = dest; await assert.rejects(f.run(), { code: 'access_conflict' }); assert.equal(f.api.calls.length, 0);
  }
});

test('production monitoring exact singleton-to-pair enrollment only, reverse order no-op, missing or foreign identity refuses', async () => {
  const f = await fixture('production');
  const monitor = { ...machineToken, id: 'monitor-synthetic', client_id: 'monitor.access.example.test', name: 'tallyman-production-monitor' };
  const pair = { ...machineConfig, monitoringClientId: monitor.client_id };
  f.api.serviceTokens = [copy(machineToken), monitor];
  await f.run('apply', { config: machineConfig });
  f.api.calls = [];
  const knownMachine = f.api.policies[f.state.access.applicationId][1];
  assert.deepEqual((await f.run('plan', { config: pair })).actions, ['reconcile exact-token Service Auth policy']);
  assert.equal(f.api.calls.length, 0);
  const beforeCheckpoints = f.checkpoints.length;
  let readinessCalls = 0;
  await f.run('apply', { config: pair, ready: async () => { readinessCalls++; } });
  assert.equal(f.checkpoints.length, beforeCheckpoints);
  assert.equal(readinessCalls, 1);
  assert.equal(f.api.calls.length, 1);
  assert.deepEqual(f.api.calls[0].body.include, [{ service_token: { token_id: machineToken.id } }, { service_token: { token_id: monitor.id } }]);
  f.api.calls = [];
  const policy = f.api.policies[f.state.access.applicationId][1];
  policy.include.reverse();
  assert.deepEqual((await f.run('apply', { config: pair })).actions, []);
  await assert.rejects(f.run('apply', { config: machineConfig }), { code: 'access_conflict' });
  policy.include = [{ service_token: { token_id: machineToken.id } }, { service_token: { token_id: 'foreign-resource' } }];
  await assert.rejects(f.run('apply', { config: pair }), { code: 'access_conflict' });
  assert.equal(f.api.calls.length, 0);
  assert.equal(knownMachine.id, f.state.access.servicePolicyId);
});
test('production monitor enrollment cannot fix simultaneous unrelated drift or initialize a new policy', async () => {
  const f = await fixture('production');
  const monitor = { ...machineToken, id: 'monitor-synthetic', client_id: 'monitor.access.example.test', name: 'tallyman-production-monitor' };
  const pair = { ...machineConfig, monitoringClientId: monitor.client_id };
  f.api.serviceTokens = [copy(machineToken), monitor];
  await assert.rejects(f.run('apply', { config: pair }), { code: 'access_conflict' });
  assert.equal(f.api.calls.length, 0);
  await f.run('apply', { config: machineConfig });
  f.api.calls = []; f.api.apps[0].session_duration = '24h';
  await assert.rejects(f.run('apply', { config: pair }), { code: 'access_conflict' });
  assert.equal(f.api.calls.length, 0);
});

test('enrollment rechecks singleton immediately before PUT and refuses unrelated post-write drift without replay', async () => {
  const monitor = { ...machineToken, id:'monitor-synthetic',client_id:'monitor.access.example.test',name:'tallyman-production-monitor' };
  const pair={...machineConfig,monitoringClientId:monitor.client_id};
  for(const afterWrite of [false,true]){
    const f=await fixture('production');f.api.serviceTokens=[copy(machineToken),monitor];
    await f.run('apply',{config:machineConfig});f.api.calls=[];
    const checkpoints=f.checkpoints.length;
    if(afterWrite){
      const write=f.api.write.bind(f.api);
      f.api.write=async(...args)=>{const result=await write(...args);f.api.apps[0].session_duration='24h';return result;};
    }else{
      const list=f.api.list.bind(f.api);let count=0;
      f.api.list=async(...args)=>{if(args[0].endsWith('/access/apps')&&++count===2)f.api.apps[0].session_duration='24h';return list(...args);};
    }
    await assert.rejects(f.run('apply',{config:pair,ready:async()=>assert.fail('unexpected readiness')}));
    assert.equal(f.api.calls.length,afterWrite?1:0);
    assert.equal(f.checkpoints.length,checkpoints);
  }
});

test('enrollment cannot mutate without immediate exact protected context recheck',async()=>{
  const f=await fixture('production');
  const monitor={...machineToken,id:'monitor-synthetic',client_id:'monitor.access.example.test',name:'tallyman-production-monitor'};
  f.api.serviceTokens=[copy(machineToken),monitor];await f.run('apply',{config:machineConfig});f.api.calls=[];
  const config={...machineConfig,monitoringClientId:monitor.client_id};
  await assert.rejects(f.run('apply',{config,verifyMonitoring:undefined}),{code:'missing_monitoring_context'});
  await assert.rejects(f.run('apply',{config,verifyMonitoring:async()=>{throw new Error('source changed');}}),/source changed/);
  assert.equal(f.api.calls.length,0);
});


const establishedTables = ['operational_control','audit_events','jobs','recovery_control'].map(name=>({name}));
test('staging infrastructure held or unverified external metadata refuses before any read/write/checkpoint', async () => {
  for (const value of [undefined,'held-v1','wrong','unclaimed-v1\n']) {
    const f=await fixture();
    await assert.rejects(f.run('apply',{config:{...config,stagingGateHold:value}}),
      {code:value==='held-v1'?'epoch_held':'epoch_hold_unverified'});
    assert.equal(f.api.reads.length,0); assert.equal(f.api.calls.length,0);assert.equal(f.checkpoints.length,0);
    const plan=await f.run('plan',{config:{...config,stagingGateHold:value}});
    assert.equal(plan.plan,'not evaluated');
    assert.equal(plan.epochHold,value==='held-v1'?'held':'unverified');
    assert.equal(f.api.calls.length,0);
  }
});

test('established staging exact empty epoch admits read-only plan and ordinary apply', async () => {
  const f=await fixture();await f.run();f.api.epochTables=copy(establishedTables);
  f.api.epochRows=[];f.api.epochReads=[];f.api.calls=[];
  const plan=await f.run('plan');assert.deepEqual(plan.actions,[]);
  assert.ok(f.api.epochReads.some(r=>r.sql===EPOCH_ROWS_SQL));assert.equal(f.api.calls.length,0);
  f.api.epochReads=[];const applied=await f.run('apply');
  assert.deepEqual(applied.actions,[]);assert.ok(f.api.epochReads.some(r=>r.sql===EPOCH_ROWS_SQL));
  assert.equal(f.api.calls.length,0);
});

test('ordinary unclaimed infrastructure refuses existing epoch marker before mutation/checkpoint', async () => {
  const f=await fixture();await f.run();f.api.epochTables=copy(establishedTables);
  f.api.epochRows=[{id:EPOCH_CLAIM_ID}];f.api.calls=[];const checkpoints=f.checkpoints.length;
  await assert.rejects(f.run('apply'),{code:'epoch_unclaimed_conflict'});
  assert.equal(f.api.calls.length,0);assert.equal(f.checkpoints.length,checkpoints);
});

test('closed infrastructure requires the exact linked immutable claim and closure; rewind refuses', async () => {
  const f=await fixture();await f.run();f.api.epochTables=copy(establishedTables);f.api.calls=[];
  const targetDigest=deriveEpochTargetDigest({environment:'staging',accountId:config.accountId,workerName:f.state.workerName,
    workerTag:f.api.scripts[0].tag,ownershipMarker:f.state.ownership.marker,databaseId:f.state.database.id,queueId:f.state.queue.id});
  const common={schemaVersion:1,targetDigest,sourceCommit:'1'.repeat(40),releaseRunId:'101',releaseRunAttempt:'1',
    artifactDigest:'2'.repeat(64),bytesDigest:'3'.repeat(64)};
  const claim=JSON.stringify({...common,state:'claimed',privateIntentDigest:'4'.repeat(64),createdAt:1});
  const closed=JSON.stringify({...common,state:'closed',claimDigest:createHash('sha256').update(claim).digest('hex'),privateClosureIntentDigest:'5'.repeat(64),
    restorationReceiptDigest:'6'.repeat(64),quiescenceReceiptDigest:'7'.repeat(64),ledgerReceiptDigest:'8'.repeat(64),createdAt:2});
  f.api.epochRows=[
    {id:EPOCH_CLAIM_ID,event_type:EPOCH_CLAIM_TYPE,subject_id:EPOCH_SUBJECT,created_at:1,details_json:claim},
    {id:EPOCH_CLOSED_ID,event_type:EPOCH_CLOSED_TYPE,subject_id:EPOCH_SUBJECT,created_at:2,details_json:closed}
  ];
  assert.deepEqual((await f.run('apply',{config:{...config,stagingGateHold:'closed-v1'}})).actions,[]);
  f.api.epochRows.pop();const checkpoints=f.checkpoints.length;
  await assert.rejects(f.run('apply',{config:{...config,stagingGateHold:'closed-v1'}}),{code:'epoch_closed_pair_missing'});
  assert.equal(f.api.calls.length,0);assert.equal(f.checkpoints.length,checkpoints);
});

test('missing audit on established nonmaintenance target and any application table refuses', async () => {
  for (const change of [f=>f.api.settings[f.state.workerName].bindings.push({name:'APPLICATION_VERSION',type:'plain_text',text:'1'.repeat(40)}),
    f=>{f.api.userTables=[{name:'unverified_table'}];}]) {
    const f=await fixture();await f.run();change(f);f.api.calls=[];const checkpoints=f.checkpoints.length;
    await assert.rejects(f.run('apply'),{code:'epoch_audit_table_unverified'});
    assert.equal(f.api.calls.length,0);assert.equal(f.checkpoints.length,checkpoints);
  }
});

test('production infrastructure does not consume staging hold or D1 epoch reads', async () => {
  const f=await fixture('production');
  await f.run('apply',{config:{...config,stagingGateHold:undefined}});
  assert.equal(f.api.epochReads.length,0);
});


test('staging fixed epoch SELECT denial refuses before any ordinary effect', async () => {
  const f=await fixture();await f.run();f.api.epochTables=copy(establishedTables);
  const original=f.api.request.bind(f.api);f.api.request=async(method,path,body)=>{
    if(body.sql===EPOCH_ROWS_SQL)throw new Error('fictional denial');return original(method,path,body);
  };
  f.api.calls=[];const checkpoints=f.checkpoints.length;
  await assert.rejects(f.run('apply'),{code:'epoch_rows_unavailable'});
  assert.equal(f.api.calls.length,0);assert.equal(f.checkpoints.length,checkpoints);
});

test('closed hold never turns missing audit schema into fresh bootstrap', async () => {
  const f=await fixture();await f.run();f.api.calls=[];const checkpoints=f.checkpoints.length;
  await assert.rejects(f.run('apply',{config:{...config,stagingGateHold:'closed-v1'}}),{code:'epoch_audit_table_unverified'});
  assert.equal(f.api.calls.length,0);assert.equal(f.checkpoints.length,checkpoints);
});

test('staging infrastructure workflow gates epoch metadata before protected cloud apply and checkpoints', async () => {
  const yaml=await readFile(new URL('../../.github/workflows/infrastructure.yml',import.meta.url),'utf8');
  const preflight=yaml.indexOf('id: epoch-hold'), cloud=yaml.indexOf('CLOUDFLARE_API_TOKEN:');
  assert.ok(preflight>0&&cloud>preflight);
  assert.match(yaml,/if: inputs.apply && inputs.environment == 'staging'/);
  assert.match(yaml,/steps.epoch-hold.outcome == 'success'/);
  assert.match(yaml,/TALLYMAN_STAGING_GATE_HOLD: \$\{\{ inputs.environment == 'staging' && secrets.TALLYMAN_STAGING_GATE_HOLD \|\| '' \}\}/);
});

test('existing pre-schema Worker requires exact sole active 100% maintenance version, not only current settings', async () => {
  for (const change of [
    f=>{f.api.activeVersionDetail={id:'synthetic-version',resources:{bindings:[...copy(f.api.settings[f.state.workerName].bindings),{name:'APPLICATION_VERSION',type:'plain_text',text:'1'.repeat(40)}]}};},
    f=>{f.api.activeVersionDetail={id:'wrong-version',resources:{bindings:copy(f.api.settings[f.state.workerName].bindings)}};},
    f=>{f.api.activeDeployments={deployments:[{created_on:'2026-12-30T00:00:00Z',versions:[{version_id:'synthetic-version',percentage:50},{version_id:'other-version',percentage:50}]}]};},
    f=>{f.api.activeDeployments={deployments:[{created_on:'2026-12-30T00:00:00Z',versions:[{version_id:'synthetic-version',percentage:100}]},{created_on:'2026-12-30T00:00:00Z',versions:[{version_id:'other-version',percentage:100}]}]};},
  ]) {
    const f=await fixture();await f.run();change(f);f.api.calls=[];const checkpoints=f.checkpoints.length;
    await assert.rejects(f.run('apply'),{code:'epoch_audit_table_unverified'});
    assert.equal(f.api.calls.length,0);assert.equal(f.checkpoints.length,checkpoints);
  }
});
test('workflow persists/uploads only after actual local changed ownership manifest and clean baseline', async () => {
  const yaml=await readFile(new URL('../../.github/workflows/infrastructure.yml',import.meta.url),'utf8');
  const pre=yaml.indexOf('id: manifest-baseline'), effect=yaml.indexOf('name: Reconcile approved Free infrastructure');
  const detector=yaml.indexOf('id: manifest-checkpoint'), persist=yaml.indexOf('name: Persist ownership checkpoints');
  assert.ok(pre>0&&effect>pre&&detector>effect&&persist>detector);
  assert.match(yaml,/steps.manifest-baseline.outcome == 'success'/);
  assert.equal((yaml.match(/git status --porcelain --untracked-files=all -- infra\/environments\/staging\.json infra\/environments\/production\.json/g)||[]).length,2);
  assert.match(yaml,/echo "changed=true" >> "\$GITHUB_OUTPUT"; else echo "changed=false" >> "\$GITHUB_OUTPUT"/);
  assert.equal((yaml.match(/steps.manifest-checkpoint.outputs.changed == 'true'/g)||[]).length,2);
  assert.doesNotMatch(yaml,/echo "\$changed"/);
});

// The actual Cloudflare application inventory mirrors the full policies array.
// Only the existing machine entry's include and its updated timestamp change.
async function mirroredMonitorFixture(transform = (_, entries) => entries, referenceOnly = false) {
  const f = await fixture('production');
  const monitor = { ...machineToken, id:'monitor-synthetic', client_id:'monitor.access.example.test', name:'tallyman-production-monitor' };
  const pair = { ...machineConfig, monitoringClientId:monitor.client_id };
  f.api.serviceTokens = [copy(machineToken), monitor];
  await f.run('apply',{config:machineConfig});
  f.api.calls=[];
  const list = f.api.list.bind(f.api);
  f.api.list=async(path)=>{
    const result=await list(path);
    if(!path.endsWith('/access/apps')) return result;
    return result.map(app=>{
      const policies=copy(f.api.policies[app.id]);
      const after=policies.find(p=>p.id===f.state.access.servicePolicyId).include.length===2;
      const mirror=policies.map(p=>referenceOnly ? {id:p.id,precedence:p.precedence}:
        {...p,updated_at:p.id===f.state.access.servicePolicyId&&after?'new-fictional-time':'old-fictional-time'});
      return {...app,policies:transform(after,mirror)};
    });
  };
  return {f,pair,monitor};
}
test('actual mirrored policy include and update timestamp admit only exact singleton-to-pair result', async () => {
  const {f,pair,monitor}=await mirroredMonitorFixture();
  const checkpoints=f.checkpoints.length;
  let readiness=0;
  assert.deepEqual((await f.run('plan',{config:pair})).actions,['reconcile exact-token Service Auth policy']);
  assert.equal(f.api.calls.length,0);
  const report=await f.run('apply',{config:pair,ready:async()=>{readiness++;}});
  assert.deepEqual(report.actions,['reconcile exact-token Service Auth policy']);
  assert.equal(f.api.calls.length,1);
  assert.deepEqual(f.api.calls[0].body.include,[{service_token:{token_id:machineToken.id}},{service_token:{token_id:monitor.id}}]);
  assert.equal(f.checkpoints.length,checkpoints);assert.equal(readiness,1);
  f.api.calls=[];
  assert.deepEqual((await f.run('plan',{config:pair})).actions,[]);
  assert.equal(f.api.calls.length,0);
});
test('reference-only unchanged application policy mirror remains compatible', async () => {
  const {f,pair}=await mirroredMonitorFixture(undefined,true);
  assert.deepEqual((await f.run('apply',{config:pair})).actions,['reconcile exact-token Service Auth policy']);
  assert.equal(f.api.calls.length,1);
});
test('malformed preflight mirror stops before the sole PUT', async () => {
  for(const transform of [
    (_,p)=>[...p,{id:'foreign'}],
    (_,p)=>[p[0],p[0]],
    (_,p)=>[p[0],{...p[1],include:[{service_token:{token_id:'foreign'}}]}],
    (_,p)=>[{...p[0],include:[{email:{email:'other@example.test'}}]},p[1]],
    (_,p)=>[{id:p[0].id,precedence:1,extra:'not-a-reference'},p[1]],
    (_,p)=>[p[0],{id:p[1].id,precedence:2,extra:'not-a-reference'}],
  ]){
    const {f,pair}=await mirroredMonitorFixture(transform);
    await assert.rejects(f.run('apply',{config:pair,ready:async()=>assert.fail('unexpected readiness')}),{code:'access_conflict'});
    assert.equal(f.api.calls.length,0);
  }
});
test('mirrored owner/foreign policy, non-include machine drift or changed shape after PUT refuses without replay', async () => {
  for(const transform of [
    (after,p)=>after?[{...p[0],include:[{email:{email:'changed@example.test'}}]},p[1]]:p,
    (after,p)=>after?[p[0],{...p[1],session_duration:'1h'}]:p,
    (after,p)=>after?[p[0],{...p[1],include:[{service_token:{token_id:machineToken.id}},{service_token:{token_id:'foreign'}}]}]:p,
    (after,p)=>after?[p[0],p[1],{id:'foreign'}]:p,
    (after,p)=>after?p.map(v=>({id:v.id,precedence:v.precedence})):p,
    (after,p)=>after?p.slice().reverse():p,
  ]){
    const {f,pair}=await mirroredMonitorFixture(transform);
    const checkpoints=f.checkpoints.length;
    await assert.rejects(f.run('apply',{config:pair,ready:async()=>assert.fail('unexpected readiness')}),{code:'readback_failed'});
    assert.equal(f.api.calls.length,1);assert.equal(f.checkpoints.length,checkpoints);
  }
});

test('retention repair preserves explicit paused/false or omitted queue delivery state',async()=>{
  for(const paused of [true,false,undefined]){
    const f=await fixture();await f.run();f.api.queues[0].settings.message_retention_period=1;
    if(paused!==undefined)f.api.queues[0].settings.delivery_paused=paused;
    const count=f.api.calls.length;await f.run();assert.equal(f.api.queues[0].settings.delivery_paused,paused);
    assert.deepEqual(f.api.calls.slice(count).filter(c=>c.method==='PATCH').map(c=>c.body),[{settings:{message_retention_period:86400,delivery_delay:0}}]);
  }
});
test('retention repair stops immediately if native readback altered queue pause',async()=>{
  const f=await fixture();await f.run();f.api.queues[0].settings.message_retention_period=1;f.api.queues[0].settings.delivery_paused=true;
  const write=f.api.write.bind(f.api);f.api.write=async(...args)=>{const result=await write(...args);if(args[0]==='PATCH')f.api.queues[0].settings.delivery_paused=false;return result;};
  await assert.rejects(f.run(),{code:'readback_failed'});
});
