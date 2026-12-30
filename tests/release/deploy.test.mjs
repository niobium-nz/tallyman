import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { deriveEpochTargetDigest,EPOCH_CLAIM_ID,EPOCH_CLOSED_ID,EPOCH_CLAIM_TYPE,EPOCH_CLOSED_TYPE,EPOCH_SUBJECT } from '../../scripts/gates/epoch-guard.mjs';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { deployRelease, inspectDeployment, inspectReleaseQueue, deploymentCredentials, inspectUploadOrigin } from '../../scripts/release/deploy.mjs';
import { runCf } from '../../scripts/release/cli.mjs';
import { ReleaseError, readJSON } from '../../scripts/release/common.mjs';
import { fixture, applyMigrations, manifest, context } from './helpers.mjs';

async function setup(t, { fresh = false, failAt, active = [0], recovery = false, environment = "staging" } = {}) {
  const f = await fixture(t, { realMigrations: true, canonicalResources: true }), database = new DatabaseSync(':memory:'), events = [];
  if (environment === 'production') [f.state, f.peer] = [f.peer, f.state];
  t.after(() => database.close());
  database.exec('PRAGMA foreign_keys=ON');
  if (!fresh) { await applyMigrations(database, f.migrationsDir); database.exec('UPDATE operational_control SET scans_paused=0'); }
  if (recovery) database.exec('UPDATE recovery_control SET active=1');
  const origin = { source: 'wrangler', tag: 'private-tag' };
  const api = {
    async get(path) {
      if (path.includes('/workers/services/')) {
        assert.equal(path, `/accounts/${'0'.repeat(32)}/workers/services/${f.state.workerName}`);
        events.push('origin');
        return { id: f.state.workerName, default_environment: { script: { id: f.state.workerName,
          tag: origin.tag, tags: [f.state.ownership.marker], last_deployed_from: origin.source } } };
      }
      assert.ok(path.endsWith('/time_travel/bookmark')); events.push('bookmark'); return { bookmark: 'private-bookmark' };
    },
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
    assert.equal(options.queueAudit, true);
    return { queueConsumerId: 'owned-consumer', queueDeliveryPaused:null, hardOff: fresh, previousMaintenance: fresh, previousApplicationVersion: null, version: options?.after ? 'version-new' : 'version-old', secretNames: [] };
  };
  const smoke = async () => { events.push('smoke'); if (failAt === 'smoke') throw new ReleaseError('simulated_smoke_failure'); return { coverage: 'empty' }; };
  return { ...f, api, cli, inspect, smoke, wait: async () => events.push('wait'), now: () => 1800000000,
    origin, stagingGateHold: 'unclaimed-v1', accountId: '0'.repeat(32), clientId: 'synthetic-client', clientSecret: 'synthetic-secret', ownerEmail: 'synthetic@example.com', database, events };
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
  await assert.rejects(deployRelease(s), { code: failAt === 'd1' ? 'cloudflare_migration_cli_failed' : failAt === 'deploy' ? 'cloudflare_upload_cli_failed' : 'simulated_smoke_failure' });
  assert.equal(s.database.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  assert.equal(s.events.filter(event => event === 'd1').length, 1);
  assert.equal(s.events.filter(event => event === 'deploy').length, failAt === 'd1' ? 0 : 1);
  const record = await readJSON(s.privateFile);
  assert.equal(record.state, 'failed');
  assert.equal(record.lastAttemptedPhase, failAt === 'd1' ? 'migration' : 'upload');
});
for (const environment of ['staging', 'production']) for (const fresh of [true, false])
  test(`API-origin ${environment} ${fresh ? 'fresh' : 'existing'} refuses before D1 access or mutation`, async t => {
    const s = await setup(t, { fresh, environment });
    s.origin.source = 'api';
    await assert.rejects(deployRelease(s), { code: 'worker_upload_native_confirmation_required' });
    assert.deepEqual(s.events, ['inspect', 'origin']);
    if (!fresh) {
      assert.equal(s.database.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 0);
      assert.equal(s.database.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='release_record'").get().n, 0);
    }
    await assert.rejects(readJSON(s.privateFile), { code: 'unreadable_release_input' });
  });

test('upload origin requires exact service/script identity, tag and explicit metadata', async () => {
  const state = manifest('staging'), accountId = '0'.repeat(32);
  const valid = { id: state.workerName, default_environment: { script: { id: state.workerName,
    tag: 'private-tag', last_deployed_from: 'wrangler' } } };
  for (const alter of [
    v => { delete v.id; }, v => { v.id = 'wrong-service'; },
    v => { delete v.default_environment; }, v => { delete v.default_environment.script.id; },
    v => { v.default_environment.script.id = 'wrong-script'; },
    v => { delete v.default_environment.script.tag; }, v => { v.default_environment.script.tag = ''; },
    v => { delete v.default_environment.script.last_deployed_from; },
    v => { v.default_environment.script.last_deployed_from = null; },
  ]) {
    const value = structuredClone(valid); alter(value);
    await assert.rejects(inspectUploadOrigin({ get: async () => value }, accountId, state), { code: 'worker_upload_origin_unverified' });
  }
  await assert.rejects(inspectUploadOrigin({ get: async () => { throw new Error('private API metadata'); } }, accountId, state),
    { code: 'worker_upload_origin_unverified' });
  assert.deepEqual(await inspectUploadOrigin({ get: async path => {
    assert.equal(path, `/accounts/${accountId}/workers/services/${state.workerName}`); return valid;
  } }, accountId, state), { tag: 'private-tag', origin: 'wrangler' });
});

for (const boundary of [2, 3]) for (const [change, code] of [
  [{ source: 'api' }, 'worker_upload_native_confirmation_required'],
  [{ source: 'dash' }, 'worker_upload_origin_changed'],
  [{ tag: 'different-tag' }, 'worker_upload_origin_changed'],
  [{ source: undefined }, 'worker_upload_origin_unverified'],
]) test(`changed upload origin at boundary ${boundary} fails closed: ${code}`, async t => {
  const s = await setup(t); let reads = 0; const get = s.api.get;
  s.api.get = async path => {
    if (path.includes('/workers/services/') && ++reads === boundary) Object.assign(s.origin, change);
    return get(path);
  };
  await assert.rejects(deployRelease(s), { code });
  assert.equal(s.events.includes('deploy'), false);
  assert.equal(s.events.filter(value => value === 'd1').length, boundary === 2 ? 0 : 1);
  assert.equal(s.database.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  const record = await readJSON(s.privateFile);
  assert.equal(record.state, 'failed');
  assert.equal(record.lastAttemptedPhase, boundary === 2 ? null : 'migration');
});

test('version drift before migration refuses with existing pause but no CLI attempt', async t => {
  const s = await setup(t); const inspect = s.inspect; let reads = 0;
  s.inspect = async (...args) => {
    const result = await inspect(...args);
    if (++reads > 1) result.version = 'version-different';
    return result;
  };
  await assert.rejects(deployRelease(s), { code: 'worker_upload_origin_changed' });
  assert.equal(s.events.includes('d1'), false); assert.equal(s.events.includes('deploy'), false);
  assert.equal(s.database.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  assert.equal((await readJSON(s.privateFile)).lastAttemptedPhase, null);
});
for (const [command, phase] of [['d1', 'migration'], ['deploy', 'upload']])
  for (const suffix of ['timeout', 'output_limit'])
    test(`${phase} ${suffix} is categorized without printing remote details or replaying`, async t => {
      const s = await setup(t); const cli = s.cli;
      s.cli = async args => {
        if (args[0] === command) {
          s.events.push(command);
          throw new ReleaseError(`cloudflare_cli_${suffix}`);
        }
        return cli(args);
      };
      await assert.rejects(deployRelease(s), { code: `cloudflare_${phase}_cli_${suffix}` });
      assert.equal(s.events.filter(e => e === command).length, 1);
      const record = await readJSON(s.privateFile);
      assert.equal(record.lastAttemptedPhase, phase); assert.equal(record.state, 'failed');
      const row = s.database.prepare("SELECT details_json FROM audit_events WHERE event_type='release_record'").get();
      assert.equal(JSON.parse(row.details_json).lastAttemptedPhase, phase);
      assert.equal(JSON.parse(row.details_json).state, 'failed');
      assert.equal(s.database.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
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

function inspection(environment = 'staging') {
  const state = manifest(environment), peer = manifest(environment === 'staging' ? 'production' : 'staging');
  const settings = { bindings: [{ name: 'DB', type: 'd1', id: state.database.id }, { name: 'JOBS', type: 'queue', queue_name: state.queue.name },
    ...Object.entries({ SCANS_ENABLED: 'false', LOCAL_IDENTITY: 'false', ENVIRONMENT: environment, APPLICATION_VERSION: context.commit,
      PROVIDER_MODE: environment === 'production' ? 'live' : 'fixture', ACCESS_ISSUER: state.access.issuer, ACCESS_AUDIENCE: state.access.audience })
      .map(([name, text]) => ({ name, text, type: 'plain_text' }))] };
  const result = { subscriptions: [{ state: 'Provisioned', price: 0, rate_plan: { id: 'teams_free' } }],
    app: { domain: state.hostname, type: 'self_hosted', aud: state.access.audience },
    policy: { id: state.access.policyId, decision: 'allow', precedence: 1, include: [{ email: { email: 'synthetic@example.com' } }] },
    machine: { id: state.access.servicePolicyId, name: `${state.workerName}-machine`, decision: 'non_identity', precedence: 2,
      include: [{ service_token: { token_id: 'service-token-resource' } }], exclude: [], require: [] },
    token: { id: 'service-token-resource', client_id: 'synthetic-client', enabled: true, expires_at: '2099-01-01' },
    queue: { queue_id: state.queue.id, queue_name: state.queue.name, settings: { delivery_delay: 0, message_retention_period: 86400 },
      producers: [{type: 'worker', script: state.workerName}], producers_total_count: 1, consumers_total_count: 1 },
    consumers: [{consumer_id:'owned-consumer', type: 'worker', script:state.workerName,
      settings:{batch_size:1,max_wait_time_ms:1000,max_concurrency:2,max_retries:3,retry_delay:60}}],
    subdomain: { enabled: false, previews_enabled: false }, deployments: { deployments: [{ created_on: '2026-12-19', versions: [{ version_id: 'version-old', percentage: 100 }] }] }, settings };
  const api = {
    async list(path) {
      if (path.endsWith('/consumers')) return result.consumers;
      if (path.endsWith('/policies')) return [result.policy, result.machine];
      if (path.endsWith('/service_tokens')) return result.tokens ?? [result.token];
      assert.ok(path.endsWith('/workers/domains')); return [{ id: state.domain.id, hostname: state.hostname, service: state.workerName }];
    },
    async get(path) {
      if (path.endsWith(`/queues/${state.queue.id}`)) return result.queue;
      if (path.endsWith('/subscriptions')) return result.subscriptions;
      if (path.includes('/policies/')) return result.policy;
      if (path.includes('/access/apps/')) return result.app;
      if (path.endsWith('/settings')) return result.settings;
      if (path.endsWith('/subdomain')) return result.subdomain;
      if (path.endsWith('/deployments')) return result.deployments;
      if (path.endsWith('/versions/version-old')) return result.versionDetail ??
        { id: 'version-old', resources: { bindings: structuredClone(result.settings.bindings) } };
      if (path.endsWith('/schedules')) return { schedules: [] };
      assert.fail('unexpected inspection request');
    },
  };
  return { api, state, peer, result };
}
test('deployment inspection verifies manifest, Free, auth and paused metadata', async () => {
  const s = inspection(); assert.equal((await inspectDeployment(s.api, 'account', s.state, s.peer, { after: true, commit: context.commit, clientId: 'synthetic-client', ownerEmail: 'synthetic@example.com' })).hardOff, true);
});
test('release Queue ownership and all five settings are confirmed, independent of pause status', async () => {
  const s=inspection();
  for (const paused of [undefined,false,true]) {
    if (paused === undefined) delete s.result.queue.settings.delivery_paused;
    else s.result.queue.settings.delivery_paused=paused;
    assert.deepEqual(await inspectReleaseQueue(s.api,'account',s.state),{queueConsumerId:'owned-consumer',queueDeliveryPaused:paused??null});
  }
  const row=s.result.consumers[0];
  s.result.queue.consumers=[{...row,script_name:row.script}];
  delete s.result.queue.consumers[0].script;
  assert.deepEqual(await inspectReleaseQueue(s.api,'account',s.state),{queueConsumerId:'owned-consumer',queueDeliveryPaused:true});
  s.result.queue.consumers[0].script='foreign-worker';
  await assert.rejects(inspectReleaseQueue(s.api,'account',s.state),{code:'release_queue_consumer_mismatch'});
});
test('release Queue inspection stops on missing or mismatched settings, aliases or ownership', async () => {
  const fields={batch_size:1,max_wait_time_ms:1000,max_concurrency:2,max_retries:3,retry_delay:60};
  for (const [key,value] of Object.entries(fields)) for(const change of [undefined,value+1]) {
    const s=inspection(), settings=s.result.consumers[0].settings;
    if (change===undefined) delete settings[key]; else settings[key]=change;
    await assert.rejects(inspectDeployment(s.api,'account',s.state,s.peer,{clientId:'synthetic-client',ownerEmail:'synthetic@example.com',queueAudit:true}),{code:'release_queue_consumer_mismatch'});
  }
  for (const mutate of [
    s=>s.result.queue.queue_id=s.peer.queue.id, s=>s.result.queue.queue_name=s.peer.queue.name,
    s=>s.result.queue.producers.push(s.result.queue.producers[0]),
    s=>s.result.queue.producers[0].script=s.peer.workerName,
    s=>s.result.queue.producers[0].service=s.peer.workerName,
    s=>s.result.queue.consumers_total_count=2, s=>s.result.consumers.push(s.result.consumers[0]),
    s=>s.result.queue.settings.delivery_delay=5,s=>s.result.queue.settings.message_retention_period=1,
  ]) { const s=inspection(); mutate(s);await assert.rejects(inspectReleaseQueue(s.api,'account',s.state),{code:'release_queue_ownership_mismatch'}); }
  for (const mutate of [
    s=>s.result.consumers[0].script_name=s.peer.workerName,
    s=>s.result.consumers[0].dead_letter_queue='foreign-queue',
    s=>s.result.queue.consumers=[{...s.result.consumers[0],consumer_id:'different-consumer'}],
  ]) {const s=inspection(); mutate(s);await assert.rejects(inspectReleaseQueue(s.api,'account',s.state),{code:'release_queue_consumer_mismatch'});}
});
for (const boundary of [2,3,4]) test(`Queue consumer identity drift at release boundary ${boundary} blocks receipt`,async t=>{
  const s=await setup(t); const inspect=s.inspect;let count=0;
  s.inspect=async (...args)=>{const result=await inspect(...args);if (++count===boundary)result.queueConsumerId='different-consumer';return result;};
  await assert.rejects(deployRelease(s),{code:'release_queue_consumer_changed'});
  assert.equal(s.events.includes('deploy'),boundary===4);
  assert.equal(s.events.includes('smoke'),false);
  assert.equal(s.database.prepare('SELECT scans_paused FROM operational_control').get().scans_paused,1);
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

async function restorationSetup(t, options = {}) {
  const s = await setup(t, options);
  s.database.exec(`UPDATE operational_control SET scans_paused=1;
    UPDATE spending_phases SET cumulative_cap_microusd=900000 WHERE id='development';
    INSERT INTO businesses VALUES('synthetic-business','Synthetic stopped cohort',0);
    INSERT INTO configs VALUES('synthetic-config','synthetic-business',1,'{}','${s.context.commit}',1);
    INSERT INTO keywords VALUES('synthetic-keyword','synthetic-config','synthetic term','synthetic-series');
    INSERT INTO grid_points VALUES('synthetic-config',0,0,0,0,0),('synthetic-config',1,0,1,0,1);
    INSERT INTO monthly_budgets VALUES('2027-01',100000,'tight-policy');
    INSERT INTO scans VALUES('synthetic-scan','synthetic-business','synthetic-config','fixture:old',1799999100,'2027-01','development',2,2500,5000,'partial',1799999100,1800085500,1800000000);
    INSERT INTO jobs(id,scan_id,config_id,keyword_id,point_index) VALUES
      ('paid-job','synthetic-scan','synthetic-config','synthetic-keyword',0),
      ('unpaid-job','synthetic-scan','synthetic-config','synthetic-keyword',1);
    UPDATE jobs SET state='unknown',paid_attempts=1,started_at=1799913600 WHERE id='paid-job';
    UPDATE jobs SET state='cancelled',finished_at=1800000000 WHERE id='unpaid-job';
    INSERT INTO recovery_reservations VALUES('old-incident','phase','development',1000,1);
    INSERT INTO recovery_reservations VALUES('old-incident','month','2027-01',1000,1);
    INSERT INTO recovery_evidence(recovery_id,job_id,scan_id,prior_state,started_at) VALUES('old-incident','paid-job','synthetic-scan','unknown',1799913600);`);
  const original = { schemaVersion: 1, environment: 'staging', ...s.context, artifactDigest: s.release.artifactDigest,
    previousVersion: 'version-bootstrap', deployedVersion: 'version-original', bookmark: 'original-bookmark',
    outstanding: { requestStarted: 0, unknown: 0 }, state: 'passed', scansPaused: true, smokeCoverage: 'empty' };
  const restoration = { id: 'oversized-baseline', originalReleaseId: `release-${s.context.runId}-${s.context.runAttempt}-staging`,
    originalReleaseRecord: JSON.stringify(original) };
  s.database.prepare("INSERT INTO audit_events VALUES(?,'release_record','release',?,?)").run(restoration.originalReleaseId, 1799990000, restoration.originalReleaseRecord);
  const inspect = s.inspect;
  s.inspect = async (...args) => ({ ...await inspect(...args), hardOff: true });
  const mutations = [], write = s.api.write;
  s.api.write = async (method, path, body) => {
    if (!body.sql.startsWith('SELECT')) mutations.push(body.sql);
    return write(method, path, body);
  };
  return { ...s, restoration, original, mutations, journalId: `${restoration.originalReleaseId}-restore-${restoration.id}`,
    verifyRestoration: async ({ deployedVersion }) => { assert.equal(deployedVersion, 'version-new'); s.events.push('verify-restoration'); } };
}
function sourceRow(s) { return { ...s.database.prepare('SELECT * FROM audit_events WHERE id=?').get(s.restoration.originalReleaseId) }; }
function restorationRow(s) { return s.database.prepare('SELECT details_json FROM audit_events WHERE id=?').get(s.journalId)?.details_json; }
function ledger(s) {
  return JSON.stringify(['businesses', 'configs', 'keywords', 'grid_points', 'monthly_budgets', 'spending_phases', 'scans', 'jobs',
    'recovery_control', 'recovery_reservations', 'recovery_evidence', 'recovery_slots'].map(table => [table, s.database.prepare(`SELECT * FROM ${table}`).all()]));
}

test('staging restoration deploys identical artifact once without migration or bookmark and preserves original release and ledger', async t => {
  const s = await restorationSetup(t), original = sourceRow(s), before = ledger(s), receipt = await deployRelease(s);
  assert.equal(receipt.result, 'passed'); assert.equal(receipt.runId, s.context.runId); assert.equal(receipt.runAttempt, s.context.runAttempt);
  assert.equal(receipt.artifactDigest, s.release.artifactDigest); assert.equal(receipt.bytesDigest, s.release.bytesDigest);
  assert.equal(s.events.filter(event => event === 'deploy').length, 1); assert.equal(s.events.filter(event => event === 'smoke').length, 1);
  assert.ok(s.events.indexOf('verify-restoration') > s.events.indexOf('smoke'));
  for (const event of ['d1', 'bookmark', 'wait']) assert.equal(s.events.includes(event), false);
  assert.match(s.mutations[0], /^INSERT INTO audit_events/); assert.match(s.mutations[0], /staging_restoration_preconditions_failed/);
  assert.deepEqual(sourceRow(s), original); assert.equal(ledger(s), before);
  const record = JSON.parse(restorationRow(s));
  assert.equal(record.state, 'passed'); assert.equal(record.deployedVersion, 'version-new'); assert.equal(record.bookmark, null);
  assert.deepEqual(record.restoration, s.restoration); assert.equal(record.bytesDigest, s.release.bytesDigest);
  assert.deepEqual(await readJSON(s.privateFile), record);
  assert.equal(s.database.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
});

test('restoration input is closed, staging-only and tied to the canonical original source identity', async t => {
  const s = await restorationSetup(t);
  for (const restoration of [null, {}, { ...s.restoration, extra: true }, { ...s.restoration, id: 'UPPER' },
    { ...s.restoration, id: 'a'.repeat(33) }, { ...s.restoration, originalReleaseId: 'arbitrary-id' },
    { ...s.restoration, originalReleaseRecord: '{broken' },
    ...[{ state: 'failed' }, { scansPaused: false }, { environment: 'production' }, { artifactDigest: 'f'.repeat(64) },
      { bytesDigest: 'f'.repeat(64) }, { restoration: null }, { deployedVersion: 12345678 }, { runId: '999' }]
      .map(change => ({ ...s.restoration, originalReleaseRecord: JSON.stringify({ ...s.original, ...change }) }))]) {
    await assert.rejects(deployRelease({ ...s, restoration }));
  }
  await assert.rejects(deployRelease({ ...s, state: s.peer, peer: s.state }), { code: 'invalid_staging_restoration' });
  assert.deepEqual(s.mutations, []); assert.equal(restorationRow(s), undefined);
});

test('API-origin restoration refuses before claiming or modifying its release journal', async t => {
  const s = await restorationSetup(t), original = sourceRow(s), before = ledger(s);
  s.origin.source = 'api';
  await assert.rejects(deployRelease(s), { code: 'worker_upload_native_confirmation_required' });
  assert.deepEqual(s.mutations, []); assert.equal(restorationRow(s), undefined);
  assert.deepEqual(sourceRow(s), original); assert.equal(ledger(s), before);
});

test('restoration claim checks pause, phases, empty schedules, disabled businesses and no unfinished jobs atomically', async t => {
  for (const alter of [
    db => db.exec('UPDATE operational_control SET scans_paused=0'),
    db => db.exec("UPDATE spending_phases SET enabled=0 WHERE id='development'"),
    db => db.exec("UPDATE spending_phases SET enabled=1 WHERE id='production'"),
    db => db.exec('UPDATE businesses SET enabled=1'),
    db => db.exec("INSERT INTO schedules VALUES('synthetic-business','synthetic-config','Pacific/Auckland','2027-02-03',1800000900)"),
    ...['pending', 'claimed', 'request_started'].map(state => db => db.prepare(`UPDATE jobs SET state=?,paid_attempts=?,started_at=? WHERE id='unpaid-job'`)
      .run(state, state === 'request_started' ? 1 : 0, state === 'request_started' ? 1800000000 : null)),
  ]) {
    const s = await restorationSetup(t); alter(s.database); const original = sourceRow(s), before = ledger(s);
    await assert.rejects(deployRelease(s)); assert.equal(restorationRow(s), undefined);
    assert.equal(s.mutations.length, 1); assert.equal(s.events.includes('deploy'), false); assert.deepEqual(sourceRow(s), original); assert.equal(ledger(s), before);
  }
});

for (const failAt of ['deploy', 'smoke']) test(`restoration ${failAt} failure records only its own failed attempt and never retries`, async t => {
  const s = await restorationSetup(t, { failAt }), original = sourceRow(s), before = ledger(s);
  await assert.rejects(deployRelease(s), { code: failAt === 'deploy' ? 'cloudflare_upload_cli_failed' : 'simulated_smoke_failure' });
  assert.equal(JSON.parse(restorationRow(s)).state, 'failed'); assert.deepEqual(sourceRow(s), original); assert.equal(ledger(s), before);
  assert.equal(s.events.filter(event => event === 'deploy').length, 1); assert.equal(s.events.includes('d1'), false); assert.equal(s.events.includes('bookmark'), false);
  assert.equal(s.database.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
});

test('duplicate restoration IDs cannot overwrite a successful or failed attempt', async t => {
  for (const failAt of [undefined, 'smoke']) {
    const s = await restorationSetup(t, { failAt });
    if (failAt) await assert.rejects(deployRelease(s)); else await deployRelease(s);
    const previous = restorationRow(s), original = sourceRow(s), before = ledger(s), deployments = s.events.filter(event => event === 'deploy').length;
    await assert.rejects(deployRelease(s), /UNIQUE/);
    assert.equal(restorationRow(s), previous); assert.deepEqual(sourceRow(s), original); assert.equal(ledger(s), before);
    assert.equal(s.events.filter(event => event === 'deploy').length, deployments);
  }
});

test('restoration requires its final verifier before claiming and calls it after smoke while paused', async t => {
  const s = await restorationSetup(t);
  for (const verifyRestoration of [undefined, null, true, 'callback']) {
    await assert.rejects(deployRelease({ ...s, verifyRestoration }), { code: 'missing_staging_restoration_verifier' });
  }
  assert.deepEqual(s.events, []); assert.deepEqual(s.mutations, []);
  let verified = 0;
  await deployRelease({ ...s, verifyRestoration: async value => {
    verified++;
    assert.deepEqual(value, { deployedVersion: 'version-new' });
    assert.equal(JSON.parse(restorationRow(s)).state, 'deployed');
    assert.equal(s.events.filter(event => event === 'smoke').length, 1);
    assert.equal(s.events.at(-2), 'pause');
    assert.equal(s.database.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
  } });
  assert.equal(verified, 1); assert.equal(JSON.parse(restorationRow(s)).state, 'passed');
});

test('restoration invariant verification failure cannot leave an eligible passed journal', async t => {
  const s = await restorationSetup(t), original = sourceRow(s), before = ledger(s);
  await assert.rejects(deployRelease({ ...s, verifyRestoration: async () => {
    assert.equal(JSON.parse(restorationRow(s)).state, 'deployed');
    throw new ReleaseError('restoration_snapshot_changed');
  } }), { code: 'restoration_snapshot_changed' });
  assert.equal(JSON.parse(restorationRow(s)).state, 'failed'); assert.equal((await readJSON(s.privateFile)).state, 'failed');
  assert.deepEqual(sourceRow(s), original); assert.equal(ledger(s), before);
  assert.equal(s.events.filter(event => event === 'deploy').length, 1); assert.equal(s.events.filter(event => event === 'smoke').length, 1);
  assert.equal(s.database.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
});

test('restoration compares sealed artifact bytes and digest with its immutable source association before deploying', async t => {
  for (const field of ['artifactDigest', 'bytesDigest']) {
    const s = await restorationSetup(t), before = ledger(s);
    s.release[field] = 'f'.repeat(64);
    if (field === 'artifactDigest') {
      s.original.artifactDigest = s.release.artifactDigest;
      s.restoration.originalReleaseRecord = JSON.stringify(s.original);
      s.database.prepare('UPDATE audit_events SET details_json=? WHERE id=?').run(s.restoration.originalReleaseRecord, s.restoration.originalReleaseId);
    }
    const original = sourceRow(s);
    await assert.rejects(deployRelease(s), { code: 'staging_restoration_artifact_changed' });
    assert.equal(JSON.parse(restorationRow(s)).state, 'failed'); assert.equal(s.events.includes('deploy'), false);
    assert.deepEqual(sourceRow(s), original); assert.equal(ledger(s), before);
  }
});

test('ambiguous restoration claim is never retried, overwritten or followed by a deployment', async t => {
  const s = await restorationSetup(t), original = sourceRow(s), before = ledger(s), write = s.api.write;
  let claimed = false;
  s.api.write = async (method, path, body) => {
    const result = await write(method, path, body);
    if (!claimed && body.sql.startsWith('INSERT INTO audit_events')) { claimed = true; throw new ReleaseError('ambiguous_claim'); }
    return result;
  };
  await assert.rejects(deployRelease(s), { code: 'ambiguous_claim' });
  const prior = restorationRow(s);
  assert.equal(JSON.parse(prior).state, 'preparing'); assert.equal(s.mutations.length, 1);
  assert.equal(s.events.includes('pause'), false); assert.equal(s.events.includes('deploy'), false);
  await assert.rejects(deployRelease(s), /UNIQUE/);
  assert.equal(restorationRow(s), prior); assert.deepEqual(sourceRow(s), original); assert.equal(ledger(s), before);
  assert.equal(s.events.includes('pause'), false); assert.equal(s.events.includes('deploy'), false);
});

test('original source changes before or during claim cannot create a restoration journal', async t => {
  for (const duringClaim of [false, true]) {
    const s = await restorationSetup(t), before = ledger(s), changed = JSON.stringify({ ...s.original, state: 'failed' });
    const changeSource = () => s.database.prepare('UPDATE audit_events SET details_json=? WHERE id=?').run(changed, s.restoration.originalReleaseId);
    if (duringClaim) {
      const write = s.api.write;
      s.api.write = async (method, path, body) => { if (body.sql.startsWith('INSERT INTO audit_events')) changeSource(); return write(method, path, body); };
    } else changeSource();
    await assert.rejects(deployRelease(s));
    assert.equal(restorationRow(s), undefined); assert.equal(sourceRow(s).details_json, changed); assert.equal(ledger(s), before);
    assert.equal(s.events.includes('pause'), false); assert.equal(s.events.includes('deploy'), false);
    assert.equal(s.mutations.length, duringClaim ? 1 : 0);
  }
});

test('original source change after deployment stops journal completion without overwriting that source or ledger', async t => {
  const s = await restorationSetup(t), before = ledger(s), changed = JSON.stringify({ ...s.original, state: 'failed' }), cli = s.cli;
  s.cli = async args => {
    await cli(args);
    if (args[0] === 'deploy') s.database.prepare('UPDATE audit_events SET details_json=? WHERE id=?').run(changed, s.restoration.originalReleaseId);
  };
  await assert.rejects(deployRelease(s), { code: 'staging_restoration_journal_changed' });
  assert.equal(JSON.parse(restorationRow(s)).state, 'prepared'); assert.equal(sourceRow(s).details_json, changed); assert.equal(ledger(s), before);
  assert.equal(s.events.filter(event => event === 'deploy').length, 1); assert.equal(s.events.includes('smoke'), false);
  assert.equal(s.database.prepare('SELECT scans_paused FROM operational_control').get().scans_paused, 1);
});

test('restoration journal compare-and-swap preserves unexpected own-row changes', async t => {
  const s = await restorationSetup(t), original = sourceRow(s), before = ledger(s), cli = s.cli;
  let changed;
  s.cli = async args => {
    await cli(args);
    if (args[0] === 'deploy') {
      changed = JSON.stringify({ ...JSON.parse(restorationRow(s)), state: 'failed', externalReview: true });
      s.database.prepare('UPDATE audit_events SET details_json=? WHERE id=?').run(changed, s.journalId);
    }
  };
  await assert.rejects(deployRelease(s), { code: 'staging_restoration_journal_changed' });
  assert.equal(restorationRow(s), changed); assert.deepEqual(sourceRow(s), original); assert.equal(ledger(s), before);
  assert.equal(s.events.filter(event => event === 'deploy').length, 1); assert.equal(s.events.includes('smoke'), false);
});

test('ambiguous final restoration persistence is not downgraded or replayed', async t => {
  const s = await restorationSetup(t), original = sourceRow(s), before = ledger(s), write = s.api.write;
  let passedWrites = 0;
  s.api.write = async (method, path, body) => {
    const result = await write(method, path, body);
    if (body.sql.startsWith('UPDATE audit_events') && JSON.parse(body.params[1]).state === 'passed') {
      passedWrites++; throw new ReleaseError('ambiguous_final_persistence');
    }
    return result;
  };
  await assert.rejects(deployRelease(s), { code: 'ambiguous_final_persistence' });
  const prior = restorationRow(s);
  assert.equal(JSON.parse(prior).state, 'passed'); assert.equal(passedWrites, 1);
  await assert.rejects(deployRelease(s), /UNIQUE/);
  assert.equal(restorationRow(s), prior); assert.deepEqual(sourceRow(s), original); assert.equal(ledger(s), before);
  assert.equal(s.events.filter(event => event === 'deploy').length, 1); assert.equal(s.events.filter(event => event === 'verify-restoration').length, 1);
});

test('release, fixture and calibration inspection share the current-subscription check', async () => {
  const s = inspection();
  for (const [state, code] of [['Cancelled', 'access_enrollment_required'], ['Expired', 'access_enrollment_required'],
    ['Failed', 'free_plan_unverified'], ['AwaitingPayment', 'free_plan_unverified'], ['Trial', 'free_plan_unverified']]) {
    s.result.subscriptions[0].state = state;
    await assert.rejects(inspectDeployment(s.api, 'account', s.state, s.peer), { code });
  }
  s.result.subscriptions = [];
  await assert.rejects(inspectDeployment(s.api, 'account', s.state, s.peer), { code: 'access_enrollment_required' });
});

test('release accepts precisely mirrored full-host Access destinations while retaining audience and policy checks', async () => {
  const s = inspection(), host = s.state.hostname, options = {clientId:'synthetic-client', ownerEmail:'synthetic@example.com'};
  const app = s.result.app; app.self_hosted_domains = [host]; app.destinations = [{ type:'public', uri:host }];
  await inspectDeployment(s.api, 'account', s.state, s.peer, options);
  for (const bad of [null, {}, [{type:'public',uri:host,other:true}], [{type:'public',uri:host+'/api'}], [null]]) {
    app.destinations = bad; await assert.rejects(inspectDeployment(s.api, 'account', s.state, s.peer, options), {code:'access_application_mismatch'});
  }
  app.destinations = [{type:'public',uri:host}]; app.self_hosted_domains = [host, 'other.example.test'];
  await assert.rejects(inspectDeployment(s.api,'account',s.state,s.peer,options), {code:'access_application_mismatch'});
  app.self_hosted_domains = [host]; app.aud = 'other-audience';
  await assert.rejects(inspectDeployment(s.api,'account',s.state,s.peer,options), {code:'access_application_mismatch'});
});

test('previous application version is an exact private plain-text binding of the active version and current settings', async () => {
  const options = { clientId: 'synthetic-client', ownerEmail: 'synthetic@example.com', previousVersionAudit: true };
  const s = inspection();
  const inspect = () => inspectDeployment(s.api, 'account', s.state, s.peer, options);
  assert.equal((await inspect()).previousApplicationVersion, context.commit);
  const previous = s.result.settings.bindings.find(b => b.name === 'APPLICATION_VERSION');
  previous.text = 'bootstrap';
  assert.equal((await inspect()).previousApplicationVersion, null);
  previous.text = 'b'.repeat(40);
  s.result.versionDetail = { id: 'version-old', resources: { bindings: structuredClone(s.result.settings.bindings) } };
  s.result.versionDetail.resources.bindings.find(b => b.name === 'APPLICATION_VERSION').text = 'c'.repeat(40);
  await assert.rejects(inspect(), { code: 'previous_application_version_unverified' });
  s.result.versionDetail.id = 'another-version';
  await assert.rejects(inspect(), { code: 'previous_application_version_unverified' });
});
test('release passes only the private verified pre-upload SHA to smoke, not the public receipt', async t => {
  const s = await setup(t);
  const inspect = s.inspect, previousApplicationVersion = 'b'.repeat(40);
  s.inspect = async (...args) => ({ ...await inspect(...args), previousApplicationVersion: args[4].after ? null : previousApplicationVersion });
  s.smoke = async args => {
    assert.equal(args.previousApplicationVersion, previousApplicationVersion);
    return { coverage: 'empty' };
  };
  const receipt = await deployRelease(s);
  assert.equal(JSON.stringify(receipt).includes(previousApplicationVersion), false);
});

test('maintenance retry is privately scoped to exactly five hard-off bootstrap bindings in current and active snapshot', async () => {
  const options = { clientId: 'synthetic-client', ownerEmail: 'synthetic@example.com', previousVersionAudit: true };
  const s = inspection();
  const inspect = () => inspectDeployment(s.api, 'account', s.state, s.peer, options);
  assert.equal((await inspect()).previousMaintenance, false);
  s.result.settings.bindings = s.result.settings.bindings.filter(b =>
    ['DB', 'JOBS', 'SCANS_ENABLED', 'ENVIRONMENT', 'PROVIDER_MODE'].includes(b.name));
  assert.equal((await inspect()).previousMaintenance, true);
  s.result.versionDetail = { id: 'version-old', resources: { bindings: structuredClone(s.result.settings.bindings) } };
  s.result.versionDetail.resources.bindings.find(b => b.name === 'SCANS_ENABLED').text = 'true';
  assert.equal((await inspect()).previousMaintenance, false);
  delete s.result.versionDetail;
  s.result.settings.bindings.push({ name: 'UNEXPECTED', type: 'plain_text', text: 'fiction' });
  assert.equal((await inspect()).previousMaintenance, false);
});
for (const boundary of [2, 3]) test(`previous app or bootstrap source drift at pre-upload boundary ${boundary} blocks upload`, async t => {
  const s = await setup(t);
  const inspect = s.inspect;
  let n = 0;
  s.inspect = async (...args) => {
    const result = await inspect(...args);
    return { ...result, previousApplicationVersion: ++n === boundary ? 'c'.repeat(40) : 'b'.repeat(40),
      previousMaintenance: false };
  };
  await assert.rejects(deployRelease(s), { code: 'previous_application_version_unverified' });
  assert.equal(s.events.includes('deploy'), false);
  assert.equal(s.events.includes('smoke'), false);
});

test('release exact production monitoring pair; missing monitor ID, arbitrary second token and staging monitor rejected', async () => {
  const s=inspection('production'), monitor={id:'monitor-fiction',client_id:'monitor.access.test',name:'tallyman-production-monitor',enabled:true,expires_at:'2099-01-01'};
  const options={clientId:'synthetic-client',ownerEmail:'synthetic@example.com',monitoringClientId:monitor.client_id};
  s.result.tokens=[s.result.token,monitor];
  s.result.machine.include.push({service_token:{token_id:monitor.id}});s.result.machine.include.reverse();
  assert.equal((await inspectDeployment(s.api,'account',s.state,s.peer,options)).hardOff,true);
  await assert.rejects(inspectDeployment(s.api,'account',s.state,s.peer,{...options,monitoringClientId:undefined}),{code:'access_machine_policy_mismatch'});
  s.result.machine.include[0].service_token.token_id='foreign-fiction';
  await assert.rejects(inspectDeployment(s.api,'account',s.state,s.peer,options),{code:'access_machine_policy_mismatch'});
  const stage=inspection();
  await assert.rejects(inspectDeployment(stage.api,'account',stage.state,stage.peer,options),{code:'access_machine_policy_mismatch'});
});

function insertEpochPair(s, { closed = true } = {}) {
  const targetDigest = deriveEpochTargetDigest({ environment:'staging',accountId:s.accountId,workerName:s.state.workerName,
    workerTag:s.origin.tag,ownershipMarker:s.state.ownership.marker,databaseId:s.state.database.id,queueId:s.state.queue.id });
  const claim={schemaVersion:1,state:'claimed',targetDigest,sourceCommit:s.context.commit,releaseRunId:s.context.runId,
    releaseRunAttempt:s.context.runAttempt,artifactDigest:s.release.artifactDigest,bytesDigest:s.release.bytesDigest,
    privateIntentDigest:'a'.repeat(64),createdAt:1799990000};
  const raw=JSON.stringify(claim), insert=s.database.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)');
  insert.run(EPOCH_CLAIM_ID,EPOCH_CLAIM_TYPE,EPOCH_SUBJECT,claim.createdAt,raw);
  if(closed) {
    const receipt={schemaVersion:1,state:'closed',targetDigest,sourceCommit:claim.sourceCommit,releaseRunId:claim.releaseRunId,
      releaseRunAttempt:claim.releaseRunAttempt,artifactDigest:claim.artifactDigest,bytesDigest:claim.bytesDigest,
      claimDigest:createHash('sha256').update(raw).digest('hex'),privateClosureIntentDigest:'b'.repeat(64),
      restorationReceiptDigest:'c'.repeat(64),quiescenceReceiptDigest:'d'.repeat(64),ledgerReceiptDigest:'e'.repeat(64),createdAt:1799991000};
    insert.run(EPOCH_CLOSED_ID,EPOCH_CLOSED_TYPE,EPOCH_SUBJECT,receipt.createdAt,JSON.stringify(receipt));
  }
}
test('held, absent and malformed staging epoch metadata stop before even read-only Cloudflare access; production unaffected', async t=>{
  for(const hold of ['held-v1',undefined,'','unclaimed-v1\n','clear']){
    const s=await setup(t); await assert.rejects(deployRelease({...s,stagingGateHold:hold}),
      {code:hold==='held-v1'?'epoch_held':'epoch_hold_unverified'});
    assert.deepEqual(s.events,[]);
    assert.equal(s.database.prepare('SELECT scans_paused FROM operational_control').get().scans_paused,0);
  }
  const p=await setup(t,{environment:'production'});
  assert.equal((await deployRelease({...p,stagingGateHold:'held-v1'})).result,'passed');
});
test('ordinary staging unclaimed with D1 marker or closed after rewind refuses before pause/journal/migration', async t=>{
  for(const [hold,marker,code] of [['unclaimed-v1',true,'epoch_unclaimed_conflict'],['closed-v1',false,'epoch_closed_pair_missing']]){
    const s=await setup(t); if(marker)insertEpochPair(s,{closed:false});
    await assert.rejects(deployRelease({...s,stagingGateHold:hold}),{code});
    assert.ok(!s.events.includes('pause')&&!s.events.includes('d1')&&!s.events.includes('deploy'));
    assert.equal(s.database.prepare("SELECT COUNT(*) n FROM audit_events WHERE event_type='release_record'").get().n,0);
  }
  const s=await setup(t);insertEpochPair(s);
  assert.equal((await deployRelease({...s,stagingGateHold:'closed-v1'})).result,'passed');
});
test('established missing audit table and bootstrap without exact maintenance shape fail before pause', async t=>{
  const s=await setup(t);s.database.exec('DROP TABLE audit_events');
  await assert.rejects(deployRelease(s),{code:'epoch_audit_table_unverified'});
  assert.ok(!s.events.includes('pause'));
  const f=await setup(t,{fresh:true});const inspect=f.inspect;
  f.inspect=async(...args)=>({...await inspect(...args),previousMaintenance:false});
  await assert.rejects(deployRelease(f),{code:'epoch_audit_table_unverified'});
  assert.ok(!f.events.includes('d1'));
});
test('epoch row drift at pre-migration and upload fences stops subsequent CLI phase',async t=>{
  for(const boundary of [2,3]){
    const s=await setup(t);insertEpochPair(s);let reads=0;
    const get=s.api.get;
    s.api.get=async path=>{
      if(path.includes('/workers/services/')&&++reads===boundary)
        s.database.prepare('DELETE FROM audit_events WHERE id=?').run(EPOCH_CLOSED_ID);
      return get(path);
    };
    await assert.rejects(deployRelease({...s,stagingGateHold:'closed-v1'}),{code:'epoch_closed_pair_missing'});
    assert.equal(s.events.includes('deploy'),false);
    assert.equal(s.events.includes('d1'),boundary===3);
  }
});
test('legacy staging restoration requires explicit unclaimed with no epoch rows; held/closed never generic escape',async t=>{
  for(const hold of ['held-v1','closed-v1']){
    const s=await restorationSetup(t);
    await assert.rejects(deployRelease({...s,stagingGateHold:hold}),{code:hold==='held-v1'?'epoch_held':'epoch_restoration_not_admitted'});
    assert.deepEqual(s.mutations,[]);
  }
  const s=await restorationSetup(t);insertEpochPair(s,{closed:false});
  await assert.rejects(deployRelease(s),{code:'epoch_unclaimed_conflict'});
  assert.deepEqual(s.mutations,[]);
});

test('fresh maintenance bootstrap with unexpected schema objects refuses before any mutation',async t=>{
  for(const sql of ['CREATE TABLE orphan(id INTEGER)','CREATE VIEW orphan AS SELECT 1 AS id',
    'CREATE TABLE orphan(id INTEGER); CREATE INDEX orphan_index ON orphan(id)',
    'CREATE TABLE orphan(id INTEGER); CREATE TRIGGER orphan_trigger AFTER INSERT ON orphan BEGIN SELECT 1; END']){
    const f=await setup(t,{fresh:true});f.database.exec(sql);
    await assert.rejects(deployRelease(f),{code:'epoch_audit_table_unverified'});
    assert.ok(!f.events.includes('pause')&&!f.events.includes('bookmark')&&!f.events.includes('d1')&&!f.events.includes('deploy'));
  }
});

test('established staging audit with missing core table refuses before effects',async t=>{
  for(const name of ['jobs','operational_control','recovery_control']){
    const s=await setup(t);s.database.exec('DROP TABLE '+name);
    await assert.rejects(deployRelease(s),{code:'epoch_schema_unverified'});assert.ok(!s.events.includes('pause')&&!s.events.includes('d1')&&!s.events.includes('deploy'));
  }
});
test('release Queue inspection rejects malformed explicit pause state',async()=>{
  for(const value of [null,0,'false',undefined]){
    const s=inspection();s.result.queue.settings.delivery_paused=value;await assert.rejects(inspectReleaseQueue(s.api,'account',s.state),{code:'release_queue_pause_unverified'});
  }
});
for(const boundary of [2,3,4])test('Queue pause drift across release boundary '+boundary+' fails closed',async t=>{
  const s=await setup(t),inspect=s.inspect;let reads=0;
  s.inspect=async(...args)=>({...await inspect(...args),queueDeliveryPaused:++reads===boundary?false:true});
  await assert.rejects(deployRelease(s),{code:'release_queue_pause_changed'});assert.equal(s.events.includes('deploy'),boundary===4);assert.equal(s.events.includes('smoke'),false);
});

test('durable restoration record callback cannot be attached to ordinary staging or production release',async t=>{
 for(const environment of ['staging','production']){
  const s=await setup(t,{environment});
  await assert.rejects(deployRelease({...s,durableRestorationRecord:async()=>assert.fail('callback forbidden')}),{code:'invalid_durable_restoration_record_callback'});
  assert.deepEqual(s.events,[]);
 }
});

test('stage logging inspection requires explicit persisted redacted unsampled native readback without sinks',async()=>{
 const options={after:true,commit:context.commit,clientId:'synthetic-client',ownerEmail:'synthetic@example.com',requireStagingInvocationLogging:true};
 const s=inspection(),native={enabled:true,head_sampling_rate:1,redact_query_string:true,issues:{enabled:false},logs:{enabled:true,head_sampling_rate:1,invocation_logs:true,persist:true,destinations:[]},traces:{enabled:false,destinations:[]}};
 await assert.rejects(inspectDeployment(s.api,'account',s.state,s.peer,options),{code:'staging_invocation_logging_unverified'});
 Object.assign(s.result.settings,{observability:native,logpush:false});assert.ok((await inspectDeployment(s.api,'account',s.state,s.peer,options)).hardOff);
 for(const alter of [v=>v.observability.logs.persist=false,v=>v.observability.logs.head_sampling_rate=.5,v=>v.observability.redact_query_string=false,v=>v.observability.logs.destinations=['fictional'],v=>v.tail_consumers=['fictional'],v=>delete v.observability.traces.destinations,v=>v.logpush=true]){
  const x=inspection();Object.assign(x.result.settings,{observability:structuredClone(native),logpush:false});alter(x.result.settings);await assert.rejects(inspectDeployment(x.api,'account',x.state,x.peer,options));
 }
 const x=inspection();x.result.settings.logpush=true;await assert.rejects(inspectDeployment(x.api,'account',x.state,x.peer,{...options,after:false,requireStagingInvocationLogging:false,requireNoExternalStagingLogSinks:true}),{code:'staging_external_log_sink_unverified'});
});
