import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { smokeReadOnly } from '../../scripts/release/smoke.mjs';
import { fixture } from './helpers.mjs';
import { sealArtifact } from '../../scripts/release/artifact.mjs';

async function setup(t, { business = false, grid = false, mutate, invalidAsset } = {}) {
  const f = await fixture(t), calls = [];
  if (invalidAsset) {
    // Seal genuinely different bytes in the local fixture before smoke.
    const path = join(f.sourceDir, 'workers/default/assets', invalidAsset === '/' ? 'index.html' : invalidAsset);
    await writeFile(path, Buffer.concat([await readFile(path), Buffer.from([0xff])]));
    f.artifactDir = join(f.root, 'invalid-byte-artifact');
    f.release = await sealArtifact({ sourceDir: f.sourceDir, artifactDir: f.artifactDir,
      migrationsDir: f.migrationsDir, lockfile: f.lockfile, context: f.context });
  }
  const fetcher = async (url, options) => {
    calls.push({ url, options });
    assert.equal(new URL(url).origin, `https://${f.state.hostname}`);
    assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'manual');
    const path = new URL(url).pathname;
    let response;
    if (!options.headers['CF-Access-Client-Id']) response = new Response(null, { status: 302, headers: { location: `${f.state.access.issuer}/cdn-cgi/access/login/host` } });
    else if (path === '/' || path.startsWith('/assets/')) {
      response = new Response(await readFile(join(f.artifactDir, 'build/workers/default/assets', path === '/' ? 'index.html' : path)),
        { headers: { 'content-type': path === '/' ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : 'text/css' } });
    } else if (path === '/api/v1/status') response = Response.json({ applicationVersion: f.release.commit,
      schemaVersion: f.release.schemaVersionExpected, scansEnabled: false, service: 'paused', unknownJobs: 0, staleBusinesses: 0 });
    else if (path === '/api/v1/businesses') response = Response.json({ businesses: business ? [{ id: 'synthetic-business', activeConfigId: 'config-new' }] : [] });
    else if (path.endsWith('/keywords')) response = Response.json({ keywords: [{ id: 'keyword-synthetic' }] });
    else if (path.endsWith('/scans')) response = Response.json({ scans: grid ? [{ id: 'scan-synthetic', configId: 'config-old' }] : [] });
    else if (path.endsWith('/grid')) response = Response.json({ scan: { id: 'scan-synthetic' }, points: [{ state: 'unknown', rank: null, rankScore: null }] });
    else response = Response.json({ error: 'not_found' }, { status: 404 });
    return mutate ? mutate({ response, path, options }) : response;
  };
  return { ...f, clientId: 'synthetic-client', clientSecret: 'synthetic-secret', previousMaintenance: true, fetcher, calls };
}
test('empty bootstrap smoke authenticates HTML, hashed assets and read APIs without paid work', async t => {
  const s = await setup(t);
  assert.deepEqual(await smokeReadOnly(s), { coverage: 'empty', anonymousDenied: true, assetsVerified: true, privateReadsPassed: true });
  assert.ok(s.calls.length >= 9);
  assert.equal(s.calls.every(call => call.options.method === 'GET'), true);
  assert.equal(s.calls.slice(0, 3).every(call => !call.options.headers['CF-Access-Client-Secret']), true);
});
test('existing grid uses historical config and never maps unknown to 21', async t => {
  const s = await setup(t, { business: true, grid: true });
  assert.equal((await smokeReadOnly(s)).coverage, 'grid');
  assert.ok(s.calls.some(call => call.url.endsWith('/keywords?configId=config-old')));
  const broken = await setup(t, { business: true, grid: true, mutate: ({ response, path }) => path.endsWith('/grid') ?
    Response.json({ scan: { id: 'scan-synthetic' }, points: [{ state: 'unknown', rank: null, rankScore: 21 }] }) : response });
  await assert.rejects(smokeReadOnly(broken), { code: 'smoke_grid_invalid' });
});
test('selectors without measurements are reported honestly', async t => {
  const s = await setup(t, { business: true }); assert.equal((await smokeReadOnly(s)).coverage, 'selectors');
});
test('missing credentials stop before HTTP; unexpected access redirect cannot receive credentials', async t => {
  const s = await setup(t);
  await assert.rejects(smokeReadOnly({ ...s, clientSecret: '' }), { code: 'missing_access_smoke_credentials' }); assert.equal(s.calls.length, 0);
  const redirected = await setup(t, { mutate: ({ response, options }) => !options.headers['CF-Access-Client-Id'] ?
    new Response(null, { status: 302, headers: { location: 'https://other.example/login' } }) : response });
  await assert.rejects(smokeReadOnly(redirected), { code: 'anonymous_access_not_protected' });
  assert.equal(redirected.calls.length, 1);
});
test('authenticated challenge, altered asset, enabled scans and stale version all fail', async t => {
  for (const [mutate, code] of [
    [({ response, options }) => options.headers['CF-Access-Client-Id'] ? new Response(null, { status: 302 }) : response, 'authenticated_asset_failed'],
    [({ response, path, options }) => path === '/' && options.headers['CF-Access-Client-Id'] ? new Response('old HTML', { headers: { 'content-type': 'text/html' } }) : response, 'deployed_asset_mismatch'],
    [({ response, path, options }) => path === '/api/v1/status' && options.headers['CF-Access-Client-Id'] ? Response.json({ applicationVersion: 'old', schemaVersion: '1', service: 'paused', scansEnabled: false }) : response, 'deployed_status_mismatch'],
    [({ response, path, options }) => path === '/api/v1/status' && options.headers['CF-Access-Client-Id'] ? Response.json({ service: 'healthy', scansEnabled: true }) : response, 'deployed_status_mismatch'],
  ]) {
    const s = await setup(t, { mutate }); await assert.rejects(smokeReadOnly(s), { code });
  }
});
test('bounded response rejects oversized authenticated assets', async t => {
  const s = await setup(t, { mutate: ({ response, path, options }) => path === '/' && options.headers['CF-Access-Client-Id'] ?
    new Response('x'.repeat(1024 ** 2 + 1), { headers: { 'content-type': 'text/html' } }) : response });
  await assert.rejects(smokeReadOnly(s), { code: 'smoke_response_limit' });
});

const maintenance = (body = 'Deployment pending', headers = {}, status = 503) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'private, no-store', ...headers } });
const isAuth = options => !!options.headers['CF-Access-Client-Id'];
const oldCommit = 'b'.repeat(40);
const priorStatus = ( schemaVersion, extra = {}) => Response.json({
  applicationVersion: oldCommit, schemaVersion, scansEnabled: false, service: 'paused',
  unknownJobs: 0, staleBusinesses: 0, unfinishedScans: 0, lastDispatcherAt: null,
  checkedAt: '2026-12-30T08:21:44Z', ...extra,
});
const delays = [2000, 4000, 8000, 16000, 30000];

test('only exact maintenance root progresses after full anonymous fence and sealed checks', async t => {
  let count = 0;
  const waited = [];
  const s = await setup(t, { mutate: ({ response, path, options }) =>
    path === '/' && isAuth(options) && count++ < 2 ? maintenance() : response });
  const result = await smokeReadOnly({ ...s, wait: async delay => waited.push(delay) });
  assert.equal(result.privateReadsPassed, true);
  assert.deepEqual(waited, delays.slice(0, 2));
  assert.equal(count, 3);
  const prefix = s.calls.slice(0, 12);
  for (let n = 0; n < 3; n++) {
    const group = prefix.slice(n * 4, n * 4 + 4);
    assert.deepEqual(group.map(c => isAuth(c.options)), [false, false, false, true]);
    assert.deepEqual(group.map(c => new URL(c.url).pathname), ['/', '/api/v1/status',
      new URL(s.calls[2].url).pathname, '/']);
  }
});
test('six exact maintenance attempts exhaust finite 60s wait without any other authenticated read', async t => {
  const waited = [];
  const s = await setup(t, { mutate: ({ response, path, options }) =>
    path === '/' && isAuth(options) ? maintenance() : response });
  await assert.rejects(smokeReadOnly({ ...s, wait: async delay => waited.push(delay) }), { code: 'maintenance_propagation_timeout' });
  assert.deepEqual(waited, delays);
  assert.equal(waited.reduce((sum, delay) => sum + delay, 0), 60000);
  assert.equal(s.calls.length, 24);
  assert.equal(s.calls.filter(c => isAuth(c.options)).length, 6);
  assert.ok(s.calls.filter(c => isAuth(c.options)).every(c => new URL(c.url).pathname === '/'));
});
test('no maintenance retry for denial, unrelated errors, wrong MIME/header or nonmatching, malformed or oversized bytes', async t => {
  for (const replacement of [
    () => maintenance(undefined, {}, 401), () => maintenance(undefined, {}, 302),
    () => Response.json({ error: { code: 'configuration_unavailable' } }, { status: 503 }),
    () => maintenance('Deployment pending', { 'content-type': 'text/html' }),
    () => maintenance('Deployment pending', { 'cache-control': 'no-cache' }),
    () => maintenance('Deployment pending', { 'cache-control': 'x-no-store' }),
    () => maintenance('deployment pending'), () => maintenance('Deployment pending\n'),
    () => maintenance('Deployment pendin'), () => maintenance('x'.repeat(20000)),
    () => maintenance(new Uint8Array([0xff, 0xfe])),
    () => maintenance('Deployment pending', { 'content-length': '19' }),
    () => maintenance('Deployment pending', { 'content-length': 'garbage' }),
  ]) {
    const s = await setup(t, { mutate: ({ response, path, options }) =>
      path === '/' && isAuth(options) ? replacement() : response });
    await assert.rejects(smokeReadOnly({ ...s, wait: async () => assert.fail('unexpected wait') }), { code: 'authenticated_asset_failed' });
    assert.equal(s.calls.length, 4);
  }
});
test('after a valid maintenance response, anonymous fence drift stops before sending credentials again', async t => {
  for (const drift of ['/', '/api/v1/status', '/assets/']) {
    let afterWait = false;
    const s = await setup(t, { mutate: ({ response, path, options }) => {
      if (path === '/' && isAuth(options)) return maintenance();
      if (afterWait && !isAuth(options) && (drift === '/assets/' ? path.startsWith(drift) : path === drift))
        return new Response(null, { status: 200 });
      return response;
    } });
    await assert.rejects(smokeReadOnly({ ...s, wait: async () => { afterWait = true; } }), { code: 'anonymous_access_not_protected' });
    assert.equal(s.calls.filter(c => isAuth(c.options)).length, 1);
  }
});
test('transport failure, mismatched target HTML or subsequent asset failure never retries', async t => {
  for (const [mutation, expected] of [
    [({ response, path, options }) => { if (path === '/' && isAuth(options)) throw new Error('synthetic timeout'); return response; }, 'smoke_transport_failed'],
    [({ response, path, options }) => path === '/' && isAuth(options) ? new Response('wrong html', { headers: { 'content-type': 'text/html' } }) : response, 'deployed_asset_mismatch'],
    [({ response, path, options }) => path.startsWith('/assets/') && isAuth(options) ? maintenance() : response, 'authenticated_asset_failed'],
  ]) {
    const s = await setup(t, { mutate: mutation });
    await assert.rejects(smokeReadOnly({ ...s, wait: async () => assert.fail('unexpected wait') }), { code: expected });
  }
});
test('known previous paused application is a pre-asset barrier, then target status and sealed checks pass', async t => {
  let attempts = 0;
  const waited = [];
  let schema;
  const s = await setup(t, { mutate: ({ response, path, options }) => path === '/api/v1/status' && isAuth(options) &&
    attempts++ < 2 ? priorStatus(schema) : response });
  schema = s.release.schemaVersionExpected;
  assert.notEqual(s.release.commit, oldCommit);
  assert.equal((await smokeReadOnly({ ...s, previousApplicationVersion: oldCommit, wait: async delay => waited.push(delay) })).privateReadsPassed, true);
  assert.deepEqual(waited, [2000, 4000]);
  assert.deepEqual(s.calls.filter(c => isAuth(c.options)).slice(0, 4).map(c => new URL(c.url).pathname),
    ['/api/v1/status', '/api/v1/status', '/api/v1/status', '/']);
  assert.ok(s.calls.filter(c => isAuth(c.options) && c.url.endsWith('/api/v1/status')).length >= 4);
});
test('current target with known previous binding passes without waiting', async t => {
  const s = await setup(t);
  assert.equal((await smokeReadOnly({ ...s, previousApplicationVersion: oldCommit, wait: async () => assert.fail('unexpected wait') })).privateReadsPassed, true);
});
test('prior status requires exact known SHA and fully valid paused envelope; unknown or unsafe status never retries', async t => {
  for (const [version, extra] of [
    [oldCommit, { applicationVersion: 'c'.repeat(40) }], [oldCommit, { scansEnabled: true }],
    [oldCommit, { service: 'healthy' }], [oldCommit, { schemaVersion: '2' }],
    [oldCommit, { unfinishedScans: undefined }], [oldCommit, { unknownJobs: -1 }],
    [oldCommit, { checkedAt: 'not-utc' }], [oldCommit, { unrelated: true }],
    [null, {}], ['invalid', {}],
  ]) {
    let schema;
    const s = await setup(t, { mutate: ({ response, path, options }) =>
      path === '/api/v1/status' && isAuth(options) ? priorStatus(schema, extra) : response });
    schema = s.release.schemaVersionExpected;
    await assert.rejects(smokeReadOnly({ ...s, previousApplicationVersion: version,
      wait: async () => assert.fail('unexpected wait') }), { code: 'deployed_status_mismatch' });
  }
});
test('late exact prior version uses the same finite budget and repeats fence, target asset and final status checks', async t => {
  let schema, statusReads = 0, rootReads = 0;
  const waited = [];
  const s = await setup(t, { mutate: ({ response, path, options }) => {
    if (!isAuth(options)) return response;
    if (path === '/api/v1/status') {
      statusReads++;
      if ([2, 3].includes(statusReads)) return priorStatus(schema);
    }
    if (path === '/') rootReads++;
    return response;
  } });
  schema = s.release.schemaVersionExpected;
  assert.equal((await smokeReadOnly({ ...s, previousApplicationVersion: oldCommit,
    wait: async delay => waited.push(delay) })).privateReadsPassed, true);
  assert.deepEqual(waited, [2000, 4000]);
  assert.equal(rootReads, 2);
  assert.equal(s.calls.filter(c => !isAuth(c.options)).length, 9);
});
test('known prior application cannot exceed shared cap', async t => {
  let schema, statusReads = 0;
  const waited = [];
  const s = await setup(t, { mutate: ({ response, path, options }) =>
    path === '/api/v1/status' && isAuth(options) ? (++statusReads, priorStatus(schema)) : response });
  schema = s.release.schemaVersionExpected;
  await assert.rejects(smokeReadOnly({ ...s, previousApplicationVersion: oldCommit,
    wait: async delay => waited.push(delay) }), { code: 'maintenance_propagation_timeout' });
  assert.deepEqual(waited, delays);
  assert.equal(s.calls.length, 24);
  assert.equal(statusReads, 6);
  assert.ok(s.calls.filter(c => isAuth(c.options)).every(c => new URL(c.url).pathname === '/api/v1/status'));
});

test('maintenance retry is not enabled for a known app or unknown prior source; a known bootstrap can retry late status', async t => {
  let n = 0;
  for (const args of [{ previousApplicationVersion: oldCommit }, { previousMaintenance: false }]) {
    const s = await setup(t, { mutate: ({ response, path, options }) =>
      isAuth(options) && path === '/api/v1/status' && args.previousApplicationVersion ? maintenance() :
      isAuth(options) && path === '/' ? maintenance() : response });
    await assert.rejects(smokeReadOnly({ ...s, ...args, wait: async () => assert.fail('unexpected wait') }),
      { code: args.previousApplicationVersion ? 'authenticated_api_failed' : 'authenticated_asset_failed' });
  }
  const s = await setup(t, { mutate: ({ response, path, options }) =>
    isAuth(options) && path === '/api/v1/status' && n++ === 0 ? maintenance() : response });
  const waited = [];
  assert.equal((await smokeReadOnly({ ...s, wait: async delay => waited.push(delay) })).privateReadsPassed, true);
  assert.deepEqual(waited, [2000]);
  assert.equal(s.calls.filter(c => !isAuth(c.options)).length, 6);
});

for (const path of ['/', '/assets/site-a.js', '/assets/site-a.css'])
  test(`sealed ${path} compares raw bytes, not equal UTF-8 replacement characters`, async t => {
    const equal = await setup(t, { invalidAsset: path });
    assert.equal((await smokeReadOnly(equal)).assetsVerified, true);
    const different = await setup(t, { invalidAsset: path, mutate: async ({ response, path: actualPath, options }) => {
      if (!isAuth(options) || path !== actualPath) return response;
      const expected = Buffer.from(await response.arrayBuffer()), changed = Buffer.from(expected);
      assert.equal(expected.at(-1), 0xff);
      changed[changed.length - 1] = 0xfe;
      assert.notDeepEqual(changed, expected);
      assert.equal(changed.toString('utf8'), expected.toString('utf8'));
      return new Response(changed, { status: 200, headers: response.headers });
    } });
    await assert.rejects(smokeReadOnly({ ...different, wait: async () => assert.fail('unexpected wait') }), { code: 'deployed_asset_mismatch' });
  });
