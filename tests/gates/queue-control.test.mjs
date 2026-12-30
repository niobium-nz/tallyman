import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, lstat, chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { manifest } from '../release/helpers.mjs';
import { inspectFixtureQueue, setFixtureQueueDelivery, pauseFixtureQueue, argumentsFor } from '../../scripts/gates/queue-control.mjs';

// Entirely synthetic API. No test contacts Cloudflare or supplies real credentials.
function setup() {
  const state = manifest('staging'), accountId = '0'.repeat(32);
  const path = `/accounts/${accountId}/queues/${state.queue.id}`;
  const remote = { patches: [], reads: [], intent: null, result: null, controls: [{ scans_paused: 1, active: 0 }], cron: [],
    version: '00000000-0000-4000-8000-000000000001',
    idle: [{ enabled_businesses: 0, schedules: 0, unfinished_jobs: 0, unfinished_scans: 0, unreviewed_recovery: 0, production_enabled: 0 }],
    queue: { queue_id: state.queue.id, queue_name: state.queue.name, created_on: 'synthetic-created', modified_on: 'synthetic-before',
      settings: { delivery_paused: false, delivery_delay: 0, message_retention_period: 86400 },
      producers: [{ type: 'worker', script: state.workerName }], producers_total_count: 1, consumers_total_count: 1 },
    consumers: [{ consumer_id: 'synthetic-consumer', type: 'worker', script_name: state.workerName, dead_letter_queue: '',
      settings: { batch_size: 1, max_concurrency: 2, max_retries: 3, max_wait_time_ms: 1000, retry_delay: 60 } }],
    bindings: [{ name: 'DB', type: 'd1', id: state.database.id }, { name: 'JOBS', type: 'queue', queue_name: state.queue.name },
      ...Object.entries({ ENVIRONMENT: 'staging', PROVIDER_MODE: 'fixture', LOCAL_IDENTITY: 'false', SCANS_ENABLED: 'false' })
        .map(([name, text]) => ({ name, type: 'plain_text', text }))] };
  const api = {
    async get(url) {
      remote.reads.push(url); await remote.onRead?.(url);
      if (url === path) return structuredClone(remote.queue);
      if (url.endsWith('/settings')) return { bindings: structuredClone(remote.bindings) };
      if (url.endsWith('/versions?per_page=1')) return { items: [{ id: remote.latestVersion ?? remote.version }] };
      if (url.endsWith('/deployments?per_page=1')) return { deployments: [{ versions: [{ version_id: remote.version, percentage: 100 }] }] };
      if (url.includes('/versions/')) return { id: remote.version, resources: { bindings: structuredClone(remote.bindings) } };
      if (url.endsWith('/schedules')) return { schedules: structuredClone(remote.cron) };
      assert.fail(`Unexpected synthetic GET ${url}`);
    },
    async list(url) { assert.equal(url, `${path}/consumers`); return structuredClone(remote.consumers); },
    async write(method, url, body) {
      if (method === 'POST') {
        assert.equal(url, `/accounts/${accountId}/d1/database/${state.database.id}/query`);
        if (body.sql === 'SELECT o.scans_paused,r.active FROM operational_control o JOIN recovery_control r ON r.id=o.id WHERE o.id=1')
          return [{ success: true, results: structuredClone(remote.controls) }];
        assert.match(body.sql, /^SELECT\s*\(SELECT COUNT\(\*\) FROM businesses WHERE enabled<>0\)/);
        assert.match(body.sql, /FROM spending_phases WHERE id='production'/);
        assert.deepEqual(body.params, []);
        return [{ success: true, results: structuredClone(remote.idle) }];
      }
      assert.equal(method, 'PATCH'); assert.equal(url, path);
      assert.deepEqual(Object.keys(body), ['settings']); assert.deepEqual(Object.keys(body.settings), ['delivery_paused']);
      remote.patches.push(structuredClone(body));
      await remote.beforePatch?.();
      if (!remote.ignorePatch) remote.queue.settings.delivery_paused = body.settings.delivery_paused;
      remote.queue.modified_on = 'synthetic-after'; await remote.afterPatch?.();
      if (remote.ambiguous) throw new Error('synthetic response lost');
      return {};
    },
  };
  const options = { api, accountId, state,
    recordIntent: async value => { remote.intent = value; await remote.afterIntent?.(); },
    recordResult: async value => { remote.result = value; } };
  return { state, accountId, path, remote, api, options };
}
async function change(s, paused, extra = {}) {
  const { stableConfig } = await inspectFixtureQueue(s.options);
  return setFixtureQueueDelivery({ ...s.options, expected: stableConfig, paused, ...extra });
}
async function cliSetup(t) {
  const s = setup(), directory = await mkdtemp(join(tmpdir(), 'tallyman-queue-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manifestDir = join(directory, 'manifests'); await mkdir(manifestDir);
  for (const state of [s.state, manifest('production')]) await writeFile(join(manifestDir, `${state.environment}.json`), JSON.stringify(state));
  const outputDir = join(directory, 'private');
  return { ...s, directory, cli: { outputDir, manifestDir, api: s.api, env: { CLOUDFLARE_ACCOUNT_ID: s.accountId,
    CLOUDFLARE_API_TOKEN: 'synthetic-token', TALLYMAN_ACCESS_EMAILS: 'synthetic@example.com' } } };
}

test('pause and resume preserve all configuration, writing intent before exactly one PATCH each', async () => {
  const s = setup(); s.remote.queue.jurisdiction = 'eu'; s.remote.queue.settings.extra = { b: 2, a: 1 };
  const initial = await inspectFixtureQueue(s.options);
  s.remote.beforePatch = () => assert.equal(s.remote.intent.state, 'intent');
  const result = await change(s, true);
  assert.equal(result.currentPaused, true); assert.equal(result.changed, true); assert.deepEqual(s.remote.result, result);
  assert.deepEqual((await inspectFixtureQueue({ ...s.options, deliveryPaused: true })).stableConfig, initial.stableConfig);
  await change(s, false); assert.equal(s.remote.patches.length, 2); assert.equal(s.remote.result.currentPaused, false);
});
test('no-op still verifies ownership and produces private receipts without PATCH', async () => {
  const s = setup(); s.remote.queue.settings.delivery_paused = true;
  const result = await change(s, true);
  assert.equal(result.changed, false); assert.equal(s.remote.patches.length, 0);
  assert.equal(s.remote.intent.state, 'intent'); assert.equal(s.remote.result.state, 'configured');
  assert.equal(s.remote.reads.filter(path => path === s.path).length, 4);
});
test('canonical configuration accepts object key order and excludes only read-only timestamps', async () => {
  const s = setup(); s.remote.queue.consumers = structuredClone(s.remote.consumers);
  const snapshot = await inspectFixtureQueue(s.options);
  s.remote.consumers[0].settings = Object.fromEntries(Object.entries(s.remote.consumers[0].settings).reverse());
  s.remote.queue.consumers[0].created_on = 'synthetic';
  assert.deepEqual((await inspectFixtureQueue(s.options)).stableConfig, snapshot.stableConfig);
});
for (const [name, mutate] of [
  ['production', s => { s.options.state = manifest('production'); }],
  ['unowned Worker', s => { s.state.ownership.workerCreated = false; }],
  ['incomplete manifest', s => { s.state.queue.id = null; }],
  ['extra manifest field', s => { s.state.private = 'forbidden'; }],
  ['wrong account', s => { s.options.accountId = 'invalid'; }],
  ['wrong queue identity', s => { s.remote.queue.queue_id = 'another-queue'; }],
  ['wrong queue name', s => { s.remote.queue.queue_name = 'another-queue'; }],
  ['unknown pause', s => { delete s.remote.queue.settings.delivery_paused; }],
  ['nonzero delay', s => { s.remote.queue.settings.delivery_delay = 1; }],
  ['wrong retention', s => { s.remote.queue.settings.message_retention_period = 3600; }],
  ['unowned producer', s => { s.remote.queue.producers[0].script = 'other-worker'; }],
  ['additional producer', s => { s.remote.queue.producers.push({ type: 'worker', script: s.state.workerName }); }],
  ['incomplete producer inventory', s => { s.remote.queue.producers_total_count = 2; }],
  ['incomplete consumer inventory', s => { s.remote.queue.consumers_total_count = 2; }],
  ['additional consumer', s => { s.remote.consumers.push(structuredClone(s.remote.consumers[0])); }],
  ['wrong consumer Worker', s => { s.remote.consumers[0].script_name = 'other-worker'; }],
  ['pull consumer', s => { s.remote.consumers[0].type = 'http_pull'; }],
  ['missing consumer identity', s => { delete s.remote.consumers[0].consumer_id; }],
  ['dead letter Queue', s => { s.remote.consumers[0].dead_letter_queue = 'other-queue'; }],
  ['unknown dead letter setting', s => { s.remote.consumers[0].dead_letter_queue = null; }],
  ['batch size', s => { s.remote.consumers[0].settings.batch_size = 2; }],
  ['concurrency', s => { s.remote.consumers[0].settings.max_concurrency = null; }],
  ['retries', s => { s.remote.consumers[0].settings.max_retries = 4; }],
  ['wait', s => { s.remote.consumers[0].settings.max_wait_time_ms = 0; }],
  ['retry delay', s => { s.remote.consumers[0].settings.retry_delay = 0; }],
  ['conflicting embedded consumer', s => { s.remote.queue.consumers = [{ ...s.remote.consumers[0], consumer_id: 'another-consumer' }]; }],
]) test(`refuses ${name} without mutation`, async () => {
  const s = setup(); mutate(s);
  await assert.rejects(change(s, true)); assert.equal(s.remote.patches.length, 0); assert.equal(s.remote.result, null);
});
test('requires explicit expected configuration, boolean pause and private callbacks', async () => {
  for (const override of [{ expected: undefined }, { paused: 'true' }, { recordIntent: null }, { recordResult: null }]) {
    const s = setup(); await assert.rejects(change(s, true, override)); assert.equal(s.remote.patches.length, 0);
  }
});
test('rejects changed stable snapshot before writing intent', async () => {
  const s = setup(), { stableConfig } = await inspectFixtureQueue(s.options);
  s.remote.queue.jurisdiction = 'eu';
  await assert.rejects(setFixtureQueueDelivery({ ...s.options, paused: true, expected: stableConfig }), { code: 'fixture_queue_configuration_changed' });
  assert.equal(s.remote.intent, null); assert.equal(s.remote.patches.length, 0);
});
test('private intent failure prevents mutation', async () => {
  const s = setup(); await assert.rejects(change(s, true, { recordIntent: async () => { throw new Error('synthetic disk failure'); } }));
  assert.equal(s.remote.patches.length, 0); assert.equal(s.remote.result, null);
});
for (const drift of ['config', 'pause']) test(`rechecks ${drift} after awaited intent even for no-op`, async () => {
  const s = setup();
  s.remote.afterIntent = () => { if (drift === 'config') s.remote.queue.jurisdiction = 'eu'; else s.remote.queue.settings.delivery_paused = true; };
  await assert.rejects(change(s, false)); assert.equal(s.remote.patches.length, 0); assert.equal(s.remote.result, null);
});
for (const failure of ['ambiguous', 'ignored', 'drift', 'result']) test(`${failure} after PATCH is not retried or reported as success`, async () => {
  const s = setup(); if (failure === 'ambiguous') s.remote.ambiguous = true;
  if (failure === 'ignored') s.remote.ignorePatch = true;
  if (failure === 'drift') s.remote.afterPatch = () => { s.remote.queue.jurisdiction = 'eu'; };
  const extra = failure === 'result' ? { recordResult: async () => { throw new Error('synthetic receipt failure'); } } : {};
  await assert.rejects(change(s, true, extra)); assert.equal(s.remote.patches.length, 1); assert.equal(s.remote.result, null);
});

test('pause CLI uses actual version, private exclusive files and only aggregate output', async t => {
  const s = await cliSetup(t);
  s.remote.beforePatch = async () => assert.equal(JSON.parse(await readFile(join(s.cli.outputDir, 'intent.json'), 'utf8')).state, 'intent');
  assert.deepEqual(await pauseFixtureQueue(s.cli), { paused: true, quiescenceVerified: false });
  assert.equal(s.remote.patches.length, 1);
  assert.equal((await lstat(s.cli.outputDir)).mode & 0o777, 0o700);
  for (const name of ['intent.json', 'result.json']) {
    const path = join(s.cli.outputDir, name); assert.equal((await lstat(path)).mode & 0o777, 0o600);
    const record = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(record.workerVersion, s.remote.version); assert.equal(record.quiescenceVerified, false);
  }
  await assert.rejects(pauseFixtureQueue(s.cli), { code: 'fixture_queue_output_exists' }); assert.equal(s.remote.patches.length, 1);
});
for (const [name, mutate] of [
  ['live provider', s => { s.remote.bindings.find(b => b.name === 'PROVIDER_MODE').text = 'live'; }],
  ['local identity', s => { s.remote.bindings.find(b => b.name === 'LOCAL_IDENTITY').text = 'true'; }],
  ['Worker enabled', s => { s.remote.bindings.find(b => b.name === 'SCANS_ENABLED').text = 'true'; }],
  ['provider binding', s => { s.remote.bindings.push({ name: 'dataforseo_secret', type: 'secret_text' }); }],
  ['Worker recovery lock', s => { s.remote.bindings.push({ name: 'RECOVERY_LOCK', type: 'plain_text', text: 'incident' }); }],
  ['database enabled', s => { s.remote.controls[0].scans_paused = 0; }],
  ['database recovery', s => { s.remote.controls[0].active = 1; }],
  ['unknown database controls', s => { s.remote.controls = []; }],
  ['Cron installed', s => { s.remote.cron = [{ cron: '*/15 * * * *' }]; }],
  ['latest upload inactive', s => { s.remote.latestVersion = '00000000-0000-4000-8000-000000000002'; }],
]) test(`pause CLI refuses ${name}`, async t => {
  const s = await cliSetup(t); mutate(s); await assert.rejects(pauseFixtureQueue(s.cli)); assert.equal(s.remote.patches.length, 0);
});
test('pause CLI rejects public output permissions and shared resource manifests', async t => {
  const s = await cliSetup(t); await mkdir(s.cli.outputDir, { mode: 0o755 }); await chmod(s.cli.outputDir, 0o755);
  await assert.rejects(pauseFixtureQueue(s.cli), { code: 'private_output_directory_required' });
  await chmod(s.cli.outputDir, 0o700);
  const peer = manifest('production'); peer.queue.id = s.state.queue.id;
  await writeFile(join(s.cli.manifestDir, 'production.json'), JSON.stringify(peer));
  await assert.rejects(pauseFixtureQueue(s.cli), { code: 'cross_environment' }); assert.equal(s.remote.patches.length, 0);
});
test('pause CLI rechecks Worker after intent and refuses drift before Queue mutation', async t => {
  const s = await cliSetup(t); let settingsReads = 0;
  s.remote.onRead = path => { if (path.endsWith('/settings') && ++settingsReads === 2) s.remote.bindings.find(b => b.name === 'SCANS_ENABLED').text = 'true'; };
  await assert.rejects(pauseFixtureQueue(s.cli), { code: 'fixture_queue_worker_not_paused' });
  assert.equal(JSON.parse(await readFile(join(s.cli.outputDir, 'intent.json'), 'utf8')).state, 'intent');
  assert.equal(s.remote.patches.length, 0);
});
test('pause CLI never writes a success receipt when post-PATCH Worker or Cron verification fails', async t => {
  const s = await cliSetup(t); s.remote.afterPatch = () => { s.remote.cron = [{ cron: '*/15 * * * *' }]; };
  await assert.rejects(pauseFixtureQueue(s.cli), { code: 'fixture_queue_cron_present' });
  assert.equal(s.remote.patches.length, 1); assert.equal(s.remote.queue.settings.delivery_paused, true);
  await assert.rejects(lstat(join(s.cli.outputDir, 'result.json')), { code: 'ENOENT' });
});
test('only explicit staging pause apply arguments are accepted; no resume CLI', () => {
  const args = ['pause', '--apply', '--environment', 'staging', '--output-dir', '/private/output'];
  assert.equal(argumentsFor(args)['--apply'], true);
  for (const invalid of [[], ['resume', ...args.slice(1)], args.filter(x => x !== '--apply'),
    args.map(x => x === 'staging' ? 'production' : x), [...args, '--apply'], [...args, '--unknown'], args.slice(0, -1)]) {
    assert.throws(() => argumentsFor(invalid));
  }
});

test('verify equivalent consumer views without discarding raw snapshot or foreign fields', async () => {
  const s = setup(), row = s.remote.consumers[0];
  row.queue_id = s.state.queue.id; row.queue_name = s.state.queue.name;
  const embedded = { ...structuredClone(row), script: s.state.workerName };
  delete embedded.script_name; delete embedded.queue_id; delete embedded.queue_name; delete embedded.dead_letter_queue;
  s.remote.queue.consumers = [embedded];
  const snap = await inspectFixtureQueue(s.options);
  assert.equal(snap.stableConfig.consumers[0].queue_id, s.state.queue.id);
  assert.equal(snap.stableConfig.queue.consumers[0].script, s.state.workerName);
  embedded.script_name = 'foreign-worker';
  await assert.rejects(inspectFixtureQueue(s.options), { code: 'fixture_queue_consumer_mismatch' }); delete embedded.script_name;
  embedded.queue_id = 'foreign-queue';
  await assert.rejects(inspectFixtureQueue(s.options), { code: 'fixture_queue_consumer_mismatch' }); delete embedded.queue_id;
  embedded.unknown_policy = 'different';
  await assert.rejects(inspectFixtureQueue(s.options), { code: 'fixture_queue_consumer_inventory_changed' });
  assert.equal(s.remote.patches.length, 0);
});

test('unknown delivery pause is allowed only in an explicit observational Queue inspection',async()=>{
  const s=setup();delete s.remote.queue.settings.delivery_paused;
  const observed=await inspectFixtureQueue({...s.options,allowUnknownPause:true});
  assert.equal(observed.currentPaused,null);
  await assert.rejects(inspectFixtureQueue(s.options));
  await assert.rejects(setFixtureQueueDelivery({...s.options,paused:true,expected:observed.stableConfig}));
  assert.equal(s.remote.patches.length,0);
  await assert.rejects(inspectFixtureQueue({...s.options,allowUnknownPause:true,deliveryPaused:false}));
  s.remote.queue.settings.delivery_paused=null;
  await assert.rejects(inspectFixtureQueue({...s.options,allowUnknownPause:true}));
});

test('explicit staging pause initializes only omitted metadata, records null and requires independently verified true', async t => {
  const s = await cliSetup(t); delete s.remote.queue.settings.delivery_paused;
  const initial = await inspectFixtureQueue({ ...s.options, allowUnknownPause: true });
  assert.equal(initial.currentPaused, null);
  s.remote.beforePatch = async () => {
    const intent = JSON.parse(await readFile(join(s.cli.outputDir, 'intent.json'), 'utf8'));
    assert.equal(intent.beforePaused, null); assert.equal(intent.requestedPaused, true);
    assert.equal(intent.quiescenceVerified, false); assert.equal(intent.changed, true);
    assert.deepEqual(intent.stableConfig, initial.stableConfig);
  };
  assert.deepEqual(await pauseFixtureQueue(s.cli), { paused: true, quiescenceVerified: false });
  assert.deepEqual(s.remote.patches, [{ settings: { delivery_paused: true } }]);
  const result = JSON.parse(await readFile(join(s.cli.outputDir, 'result.json'), 'utf8'));
  assert.equal(result.beforePaused, null); assert.equal(result.currentPaused, true);
  assert.equal(result.quiescenceVerified, false);
  assert.deepEqual(result.stableConfig, initial.stableConfig);
  await assert.rejects(pauseFixtureQueue(s.cli), { code: 'fixture_queue_output_exists' });
  assert.equal(s.remote.patches.length, 1);
});
test('generic pause and resume cannot select omitted-state initialization by option', async () => {
  const s = setup(); delete s.remote.queue.settings.delivery_paused;
  const { stableConfig } = await inspectFixtureQueue({ ...s.options, allowUnknownPause: true });
  for (const paused of [true, false])
    await assert.rejects(setFixtureQueueDelivery({ ...s.options, paused, expected: stableConfig,
      allowUnknownPause: true, initializeUnknown: true }), { code: 'fixture_queue_ownership_mismatch' });
  assert.equal(s.remote.patches.length, 0); assert.equal(s.remote.intent, null);
});
for (const value of [null, 'false', 0, undefined]) test(`initial pause refuses explicitly malformed boolean ${String(value)}`, async t => {
  const s = await cliSetup(t); s.remote.queue.settings.delivery_paused = value;
  await assert.rejects(pauseFixtureQueue(s.cli), { code: 'fixture_queue_ownership_mismatch' });
  assert.equal(s.remote.patches.length, 0);
  await assert.rejects(lstat(join(s.cli.outputDir, 'intent.json')), { code: 'ENOENT' });
});
for (const field of ['enabled_businesses','schedules','unfinished_jobs','unfinished_scans','unreviewed_recovery','production_enabled'])
  test(`initial pause refuses non-idle ${field}`, async t => {
    const s = await cliSetup(t); delete s.remote.queue.settings.delivery_paused; s.remote.idle[0][field] = 1;
    await assert.rejects(pauseFixtureQueue(s.cli), { code: 'fixture_queue_initial_pause_not_idle' });
    assert.equal(s.remote.patches.length, 0);
  });
for (const changed of [true,false]) test(`initial pause refuses explicit ${changed} after private intent`, async t => {
  const s = await cliSetup(t); delete s.remote.queue.settings.delivery_paused;
  let count=0;
  s.remote.onRead = path => { if(path===s.path && ++count===3) s.remote.queue.settings.delivery_paused=changed; };
  await assert.rejects(pauseFixtureQueue(s.cli), { code: 'fixture_queue_pause_mismatch' });
  assert.equal(s.remote.patches.length,0);
  assert.equal(JSON.parse(await readFile(join(s.cli.outputDir,'intent.json'),'utf8')).beforePaused,null);
});
for (const failure of ['omitted','false','configuration','ambiguous','idle','worker']) test(`initial pause ${failure} readback never reports or retries success`, async t => {
  const s = await cliSetup(t); delete s.remote.queue.settings.delivery_paused;
  if (failure==='ambiguous') s.remote.ambiguous=true;
  s.remote.afterPatch=()=>{
    if(failure==='omitted') delete s.remote.queue.settings.delivery_paused;
    if(failure==='false') s.remote.queue.settings.delivery_paused=false;
    if(failure==='configuration') s.remote.queue.jurisdiction='eu';
    if(failure==='idle') s.remote.idle[0].unfinished_jobs=1;
    if(failure==='worker') s.remote.bindings.find(b=>b.name==='SCANS_ENABLED').text='true';
  };
  await assert.rejects(pauseFixtureQueue(s.cli));
  assert.equal(s.remote.patches.length,1);
  const intent=JSON.parse(await readFile(join(s.cli.outputDir,'intent.json'),'utf8'));
  assert.equal(intent.beforePaused,null);assert.equal(intent.quiescenceVerified,false);
  await assert.rejects(lstat(join(s.cli.outputDir,'result.json')),{code:'ENOENT'});
  await assert.rejects(pauseFixtureQueue(s.cli),{code:'fixture_queue_output_exists'});
  assert.equal(s.remote.patches.length,1);
});
test('omitted pause cannot start without private output or with unsafe Worker prelude', async t => {
  for (const failure of ['public','enabled','recovery','cron']) {
    const s=await cliSetup(t); delete s.remote.queue.settings.delivery_paused;
    if(failure==='public') await mkdir(s.cli.outputDir,{mode:0o755});
    if(failure==='enabled') s.remote.bindings.find(b=>b.name==='SCANS_ENABLED').text='true';
    if(failure==='recovery') s.remote.controls[0].active=1;
    if(failure==='cron') s.remote.cron=[{cron:'*/15 * * * *'}];
    await assert.rejects(pauseFixtureQueue(s.cli));
    assert.equal(s.remote.patches.length,0);
    await assert.rejects(lstat(join(s.cli.outputDir,'intent.json')),{code:'ENOENT'});
  }
});
test('omitted pause fails if exclusive result cannot be persisted, never overwrites or replays', async t => {
  const s=await cliSetup(t);delete s.remote.queue.settings.delivery_paused;
  s.remote.afterPatch=async()=>writeFile(join(s.cli.outputDir,'result.json'),'fiction-existing',{flag:'wx',mode:0o600});
  await assert.rejects(pauseFixtureQueue(s.cli),{code:'EEXIST'});
  assert.equal(await readFile(join(s.cli.outputDir,'result.json'),'utf8'),'fiction-existing');
  assert.equal(JSON.parse(await readFile(join(s.cli.outputDir,'intent.json'),'utf8')).beforePaused,null);
  await assert.rejects(pauseFixtureQueue(s.cli),{code:'fixture_queue_output_exists'});
  assert.equal(s.remote.patches.length,1);
});
