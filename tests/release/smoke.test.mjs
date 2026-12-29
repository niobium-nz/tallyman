import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { smokeReadOnly } from '../../scripts/release/smoke.mjs';
import { fixture } from './helpers.mjs';

async function setup(t, { business = false, grid = false, mutate } = {}) {
  const f = await fixture(t), calls = [];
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
  return { ...f, clientId: 'synthetic-client', clientSecret: 'synthetic-secret', fetcher, calls };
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
