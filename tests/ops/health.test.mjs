import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkHealth } from '../../scripts/ops/health.mjs';
const NOW = Date.parse('2027-01-06T12:00:00Z');
const env = { TALLYMAN_ENVIRONMENT: 'production', ACCESS_SERVICE_TOKEN_ID: 'synthetic-client', ACCESS_SERVICE_TOKEN_SECRET: 'synthetic-secret' };
const healthy = { service: 'healthy', scansEnabled: true, checkedAt: new Date(NOW).toISOString(), lastDispatcherAt: new Date(NOW - 10000).toISOString(), unknownJobs: 0, staleBusinesses: 0, unfinishedScans: 0 };
const json = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
test('health uses only the fixed private status route and returns generic aggregates', async () => {
  const result = await checkHealth(env, async (url, options) => {
    assert.equal(url, 'https://tallyman.niobium.co.nz/api/v1/status'); assert.equal(options.redirect, 'manual');
    assert.equal(options.headers['CF-Access-Client-Secret'], 'synthetic-secret'); return json(healthy);
  }, NOW);
  assert.deepEqual(result, { ok: true, alerts: [] }); assert.ok(!JSON.stringify(result).includes('synthetic-secret'));
});
test('health distinguishes paused rollout from an unexpected pause after release', async () => {
  const paused = { ...healthy, service: 'paused', scansEnabled: false, lastDispatcherAt: null };
  assert.equal((await checkHealth(env, async () => json(paused), NOW)).ok, true);
  assert.deepEqual((await checkHealth({ ...env, TALLYMAN_RELEASED: 'true' }, async () => json(paused), NOW)).alerts, ['collection_paused']);
  const result = await checkHealth(env, async () => json({ ...healthy, service: 'degraded', unknownJobs: 1, staleBusinesses: 1, lastDispatcherAt: new Date(NOW - 3600001).toISOString() }), NOW);
  assert.deepEqual(result.alerts, ['service_degraded', 'unknown_paid_outcome', 'stale_scan', 'dispatcher_stale']);
});
test('health fails closed for login redirects, stale payloads, invalid heartbeat and oversized bodies', async () => {
  await assert.rejects(checkHealth(env, async () => new Response(null, { status: 302, headers: { Location: 'https://login.invalid' } }), NOW), /health_endpoint_unavailable/);
  await assert.rejects(checkHealth(env, async () => json({ ...healthy, checkedAt: new Date(NOW - 300001).toISOString() }), NOW), /health_response_invalid/);
  assert.equal((await checkHealth(env, async () => json({ ...healthy, lastDispatcherAt: 'bad-date' }), NOW)).ok, false);
  await assert.rejects(checkHealth(env, async () => json({ ...healthy, padding: 'x'.repeat(16384) }), NOW), /health_response_invalid/);
  await assert.rejects(checkHealth({ ...env, TALLYMAN_ENVIRONMENT: 'unexpected-host' }, async () => { throw new Error('must not fetch'); }, NOW), /health_configuration_missing/);
});
