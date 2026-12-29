import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { deployRelease, inspectDeployment, deploymentCredentials } from '../../scripts/release/deploy.mjs';
import { runCf } from '../../scripts/release/cli.mjs';
import { ReleaseError, readJSON } from '../../scripts/release/common.mjs';
import { fixture, applyMigrations, manifest, context } from './helpers.mjs';

async function setup(t, { fresh = false, failAt, active = [0], recovery = false } = {}) {
  const f = await fixture(t, { realMigrations: true }), database = new DatabaseSync(':memory:'), events = [];
  t.after(() => database.close());
  database.exec('PRAGMA foreign_keys=ON');
  if (!fresh) { await applyMigrations(database, f.migrationsDir); database.exec('UPDATE operational_control SET scans_paused=0'); }
  if (recovery) database.exec('UPDATE recovery_control SET active=1');
  const api = {
    async get(path) { assert.ok(path.endsWith('/time_travel/bookmark')); events.push('bookmark'); return { bookmark: 'private-bookmark' }; },
    async write(method, path, body) {
      assert.equal(method, 'POST'); assert.ok(path.endsWith('/query'));
      events.push(body.sql.startsWith('UPDATE operational_control') ? 'pause' : 'query');
      const results = body.sql.startsWith('SELECT SUM(CASE') ? [{ active: active.length > 1 ? active.shift() : active[0], unknown: 2 }] : database.prepare(body.sql).all(...body.params);
      return [{ success: true, results }];
    },
  };
  const cli = async args => {
    events.push(args[0]);
    if (!fresh) assert.equal(database.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
    if (args[0] === failAt) throw new ReleaseError('simulated_cli_failure');
    if (args[0] === 'd1' && fresh) await applyMigrations(database, f.migrationsDir);
    if (args[0] === 'deploy') assert.deepEqual(args, ['deploy', '--prebuilt', '--provision=false', '--mode', 'fixture']);
  };
  const inspect = async (_api, _account, _state, _peer, options) => {
    events.push(options?.after ? 'readback' : 'inspect');
    return { hardOff: fresh, version: options?.after ? 'version-new' : 'version-old', secretNames: [] };
  };
  const smoke = async () => { events.push('smoke'); if (failAt === 'smoke') throw new ReleaseError('simulated_smoke_failure'); return { coverage: 'empty' }; };
  return { ...f, api, cli, inspect, smoke, wait: async () => events.push('wait'), now: () => 1800000000,
    accountId: '0'.repeat(32), clientId: 'synthetic-client', clientSecret: 'synthetic-secret', ownerEmail: 'synthetic@example.com', database, events };
}
test('existing database pauses before migration and retains private rollback evidence', async t => {
  const s = await setup(t, { active: [1, 0] }), receipt = await deployRelease(s);
  assert.equal(receipt.result, 'passed'); assert.equal(receipt.scansPaused, true);
  assert.ok(s.events.indexOf('pause') < s.events.indexOf('d1'));
  assert.ok(s.events.indexOf('bookmark') < s.events.indexOf('d1'));
  assert.ok(s.events.indexOf('d1') < s.events.indexOf('deploy'));
  assert.ok(s.events.indexOf('deploy') < s.events.indexOf('smoke'));
  assert.equal(s.events.filter(value => value === 'wait').length, 1);
  assert.equal(s.database.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  const record = await readJSON(s.privateFile);
  assert.equal(record.previousVersion, 'version-old'); assert.equal(record.bookmark, 'private-bookmark'); assert.equal(record.state, 'passed');
  assert.equal(JSON.parse(s.database.prepare("SELECT details_json FROM audit_events WHERE event_type='release_record'").get().details_json).deployedVersion, 'version-new');
  assert.equal(JSON.stringify(receipt).includes('private-bookmark'), false); assert.equal(JSON.stringify(receipt).includes('version-old'), false);
});
test('fresh D1 applies migrations behind hard-off Worker and keeps default pause', async t => {
  const s = await setup(t, { fresh: true });
  assert.equal((await deployRelease(s)).result, 'passed');
  assert.equal(s.database.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
});
for (const failAt of ['d1', 'deploy', 'smoke']) test(`${failAt} failure remains paused without replay or restore`, async t => {
  const s = await setup(t, { failAt });
  await assert.rejects(deployRelease(s), /simulated/);
  assert.equal(s.database.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  assert.equal(s.events.filter(event => event === 'd1').length, 1);
  assert.equal(s.events.filter(event => event === 'deploy').length, failAt === 'd1' ? 0 : 1);
  assert.equal((await readJSON(s.privateFile)).state, 'failed');
});
test('unsettled provider requests stop before migration with bounded waits', async t => {
  const s = await setup(t, { active: [1] });
  await assert.rejects(deployRelease(s), { code: 'provider_request_still_active' });
  assert.equal(s.events.filter(event => event === 'wait').length, 3); assert.equal(s.events.includes('d1'), false);
  assert.equal(s.database.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
});
test('recovery barrier and missing smoke credentials stop before mutation', async t => {
  const s = await setup(t, { recovery: true });
  await assert.rejects(deployRelease(s), { code: 'recovery_in_progress' }); assert.equal(s.events.includes('pause'), false);
  s.events.length = 0;
  await assert.rejects(deployRelease({ ...s, clientId: '' }), { code: 'missing_access_smoke_credentials' }); assert.equal(s.events.length, 0);
});

function inspection() {
  const state = manifest('staging'), peer = manifest('production');
  const settings = { bindings: [{ name: 'DB', type: 'd1', id: state.database.id }, { name: 'JOBS', type: 'queue', queue_name: state.queue.name },
    ...Object.entries({ SCANS_ENABLED: 'false', LOCAL_IDENTITY: 'false', ENVIRONMENT: 'staging', APPLICATION_VERSION: context.commit,
      PROVIDER_MODE: 'fixture', ACCESS_ISSUER: state.access.issuer, ACCESS_AUDIENCE: state.access.audience })
      .map(([name, text]) => ({ name, text, type: 'plain_text' }))] };
  const result = { subscriptions: [{ state: 'active', price: 0, rate_plan: { id: 'teams_free' } }],
    app: { domain: state.hostname, type: 'self_hosted', aud: state.access.audience },
    policy: { id: state.access.policyId, decision: 'allow', precedence: 1, include: [{ email: { email: 'synthetic@example.com' } }] },
    machine: { id: state.access.servicePolicyId, name: `${state.workerName}-machine`, decision: 'non_identity', precedence: 2,
      include: [{ service_token: { token_id: 'service-token-resource' } }], exclude: [], require: [] },
    token: { id: 'service-token-resource', client_id: 'synthetic-client', enabled: true, expires_at: '2099-01-01' },
    subdomain: { enabled: false, previews_enabled: false }, deployments: { deployments: [{ created_on: '2026-12-19', versions: [{ version_id: 'version-old', percentage: 100 }] }] }, settings };
  const api = {
    async list(path) {
      if (path.endsWith('/policies')) return [result.policy, result.machine];
      if (path.endsWith('/service_tokens')) return [result.token];
      assert.ok(path.endsWith('/workers/domains')); return [{ id: state.domain.id, hostname: state.hostname, service: state.workerName }];
    },
    async get(path) {
      if (path.endsWith('/subscriptions')) return result.subscriptions;
      if (path.includes('/policies/')) return result.policy;
      if (path.includes('/access/apps/')) return result.app;
      if (path.endsWith('/settings')) return result.settings;
      if (path.endsWith('/subdomain')) return result.subdomain;
      if (path.endsWith('/deployments')) return result.deployments;
      if (path.endsWith('/schedules')) return { schedules: [] };
      assert.fail('unexpected inspection request');
    },
  };
  return { api, state, peer, result };
}
test('deployment inspection verifies manifest, Free, auth and paused metadata', async () => {
  const s = inspection(); assert.equal((await inspectDeployment(s.api, 'account', s.state, s.peer, { after: true, commit: context.commit, clientId: 'synthetic-client', ownerEmail: 'synthetic@example.com' })).hardOff, true);
});
test('external recovery lock cannot be removed by release', async () => {
  const s = inspection(), options = { clientId: 'synthetic-client', ownerEmail: 'synthetic@example.com' };
  await inspectDeployment(s.api, 'account', s.state, s.peer, options);
  const binding = { name: 'RECOVERY_LOCK', type: 'plain_text', text: 'incident:digest' };
  s.result.settings.bindings.push(binding);
  for (const value of ['incident:digest', 'incident:preparing', ' ', undefined]) {
    binding.text = value;
    await assert.rejects(inspectDeployment(s.api, 'account', s.state, s.peer, options), { code: 'recovery_lock_active' });
  }
  for (const value of ['', 'clear']) {
    binding.text = value;
    await inspectDeployment(s.api, 'account', s.state, s.peer, options);
  }
  binding.type = 'secret_text';
  await assert.rejects(inspectDeployment(s.api, 'account', s.state, s.peer, options), { code: 'recovery_lock_active' });
});
test('owner identity is parsed privately as one exact email and policy drift is rejected', async () => {
  const base = { CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32), CLOUDFLARE_API_TOKEN: 'synthetic-token' };
  assert.equal(deploymentCredentials({ ...base, TALLYMAN_ACCESS_EMAILS: ' Synthetic@Example.com ' }).ownerEmail, 'synthetic@example.com');
  for (const value of ['', undefined, '*@example.com', 'one@example.com,two@example.com', 'one@example.com\ntwo@example.com', 'example.com']) {
    assert.throws(() => deploymentCredentials({ ...base, TALLYMAN_ACCESS_EMAILS: value }), { code: 'invalid_owner_identity' });
  }
  const s = inspection(), options = { clientId: 'synthetic-client', ownerEmail: 'synthetic@example.com' };
  s.result.policy.include[0].email.email = 'different@example.com';
  await assert.rejects(inspectDeployment(s.api, 'account', s.state, s.peer, options), { code: 'access_owner_policy_mismatch' });
  s.result.policy.include = [{ email: { email: 'synthetic@example.com' }, everyone: {} }];
  await assert.rejects(inspectDeployment(s.api, 'account', s.state, s.peer, options), { code: 'access_owner_policy_mismatch' });
});
test('cross-environment bindings, paid plan, previews and traffic splits fail', async () => {
  for (const [mutate, code] of [
    [s => { s.result.settings.bindings[0].id = s.peer.database.id; }, 'deployment_binding_mismatch'],
    [s => { s.result.subdomain.previews_enabled = true; }, 'unprotected_worker_hostname'],
    [s => { s.result.subscriptions[0].rate_plan.id = 'workers_paid'; }, 'paid_plan'],
    [s => { s.result.deployments.deployments[0].versions[0].percentage = 50; }, 'worker_traffic_split'],
    [s => { s.result.token.expires_at = '2000-01-01'; }, 'access_service_token_inactive'],
    [s => { s.result.machine.decision = 'bypass'; }, 'access_machine_policy_mismatch'],
  ]) { const s = inspection(); mutate(s); await assert.rejects(inspectDeployment(s.api, 'account', s.state, s.peer, { clientId: 'synthetic-client', ownerEmail: 'synthetic@example.com' }), { code }); }
});
test('CLI captures all output, uses no shell and excludes unrelated secrets', async () => {
  let observed;
  const spawnProcess = (binary, args, options) => {
    observed = { binary, args, options };
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
    queueMicrotask(() => { child.stdout.write('PRIVATE_ACCOUNT'); child.stderr.write('PRIVATE_TOKEN'); child.emit('close', 1); });
    return child;
  };
  await assert.rejects(runCf(['deploy', '--prebuilt'], { spawnProcess, env: { PATH: '/bin', HOME: '/example',
    CLOUDFLARE_API_TOKEN: 'deploy-token', CLOUDFLARE_ACCOUNT_ID: 'account', DATAFORSEO_PASSWORD: 'provider-secret',
    ACCESS_SERVICE_TOKEN_SECRET: 'access-secret', GH_TOKEN: 'github-secret', TALLYMAN_ACCESS_EMAILS: 'synthetic@example.com' } }), { code: 'cloudflare_cli_failed' });
  assert.equal(observed.options.shell, false); assert.equal(observed.options.stdio[0], 'ignore');
  assert.equal(observed.options.env.DATAFORSEO_PASSWORD, undefined); assert.equal(observed.options.env.GH_TOKEN, undefined);
  assert.equal(observed.options.env.ACCESS_SERVICE_TOKEN_SECRET, undefined); assert.equal(observed.options.env.CLOUDFLARE_API_TOKEN, 'deploy-token');
  assert.equal(observed.options.env.TALLYMAN_ACCESS_EMAILS, undefined);
});
