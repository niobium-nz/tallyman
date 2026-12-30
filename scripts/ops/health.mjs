import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Read-only Access service-token probe. Prints only generic failure categories in CI. */
export async function checkHealth(env = process.env, fetcher = fetch, now = Date.now(), expectedPausedRelease) {
  const environment = env.TALLYMAN_ENVIRONMENT;
  if (!['staging', 'production'].includes(environment) || !env.ACCESS_SERVICE_TOKEN_ID || !env.ACCESS_SERVICE_TOKEN_SECRET) throw new Error('health_configuration_missing');
  const hostname = environment === 'production' ? 'tallyman.niobium.co.nz' : 'staging.tallyman.niobium.co.nz';
  const response = await fetcher(`https://${hostname}/api/v1/status`, { redirect: 'manual', signal: AbortSignal.timeout(10000),
    headers: { 'CF-Access-Client-Id': env.ACCESS_SERVICE_TOKEN_ID, 'CF-Access-Client-Secret': env.ACCESS_SERVICE_TOKEN_SECRET, Accept: 'application/json' } });
  if (response.status !== 200 || !response.headers.get('Content-Type')?.includes('application/json') || !response.body) throw new Error('health_endpoint_unavailable');
  const reader = response.body.getReader(); const chunks = []; let size = 0;
  for (;;) {
    const { value, done } = await reader.read(); if (done) break;
    size += value.byteLength; if (size > 16384) { await reader.cancel(); throw new Error('health_response_invalid'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const status = JSON.parse(new TextDecoder().decode(bytes));
  if (!['healthy', 'degraded', 'paused'].includes(status.service) || typeof status.scansEnabled !== 'boolean' || typeof status.checkedAt !== 'string'
      || !Number.isFinite(Date.parse(status.checkedAt)) || Math.abs(now - Date.parse(status.checkedAt)) > 300000
      || !['unknownJobs', 'staleBusinesses', 'unfinishedScans'].every(key => Number.isSafeInteger(status[key]) && status[key] >= 0)) throw new Error('health_response_invalid');
  if (expectedPausedRelease !== undefined && (status.service !== 'paused' || status.scansEnabled !== false ||
      status.applicationVersion !== expectedPausedRelease.commit || status.schemaVersion !== expectedPausedRelease.schemaVersion))
    throw new Error('health_paused_release_mismatch');
  const alerts = [];
  if (status.service === 'paused' && env.TALLYMAN_RELEASED === 'true') alerts.push('collection_paused');
  if (status.service === 'degraded') alerts.push('service_degraded');
  if (status.unknownJobs > 0) alerts.push('unknown_paid_outcome');
  if (status.staleBusinesses > 0) alerts.push('stale_scan');
  if (status.scansEnabled === true && (typeof status.lastDispatcherAt !== 'string' || !Number.isFinite(Date.parse(status.lastDispatcherAt)) || now - Date.parse(status.lastDispatcherAt) > 3600000 || Date.parse(status.lastDispatcherAt) > now + 60000)) alerts.push('dispatcher_stale');
  return { ok: alerts.length === 0, alerts };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  checkHealth().then((result) => {
    console.log(JSON.stringify(result)); process.exitCode = result.ok ? 0 : 1;
  }).catch(() => { console.error(JSON.stringify({ ok: false, alerts: ['health_check_unavailable'] })); process.exitCode = 1; });
}
