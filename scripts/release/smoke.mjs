import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { check } from './common.mjs';

const MAINTENANCE = Buffer.from('Deployment pending', 'utf8');
const PROPAGATION_DELAYS_MS = [2000, 4000, 8000, 16000, 30000];

async function boundedBytes(response, limit = 1024 ** 2) {
  check(Number(response.headers.get('content-length') ?? 0) <= limit, 'smoke_response_limit');
  check(response.body, 'smoke_empty_response');
  const reader = response.body.getReader(), chunks = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      check(length <= limit, 'smoke_response_limit');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks);
}
async function boundedText(response) { return (await boundedBytes(response)).toString('utf8'); }

// The sole retryable response is the byte-exact denying first-upload placeholder.
// Other failures, including an oversized candidate, never enter the wait path.
async function maintenanceResponse(response) {
  const mime = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  const noStore = response.headers.get('cache-control')?.split(',').some(value => value.trim().toLowerCase() === 'no-store');
  if (response.status !== 503 || mime !== 'text/plain' || !noStore) {
    await response.body?.cancel().catch(() => {});
    return false;
  }
  const advertised = response.headers.get('content-length');
  if (advertised !== null && advertised !== String(MAINTENANCE.length)) {
    await response.body?.cancel().catch(() => {});
    return false;
  }
  try { return (await boundedBytes(response, MAINTENANCE.length)).equals(MAINTENANCE); }
  catch { return false; }
}
function previousPausedStatus(status, previousApplicationVersion, release) {
  const nonnegative = value => Number.isSafeInteger(value) && value >= 0;
  const utc = value => typeof value === 'string' && /Z$/.test(value) && Number.isFinite(Date.parse(value));
  return status && typeof status === 'object' && !Array.isArray(status) && Object.keys(status).length === 9 &&
    status.applicationVersion === previousApplicationVersion && status.schemaVersion === release.schemaVersionExpected &&
    status.scansEnabled === false && status.service === 'paused' &&
    nonnegative(status.unknownJobs) && nonnegative(status.staleBusinesses) && nonnegative(status.unfinishedScans) &&
    utc(status.checkedAt) && (status.lastDispatcherAt === null || utc(status.lastDispatcherAt));
}
export async function smokeReadOnly({ state, release, artifactDir, clientId, clientSecret, previousApplicationVersion = null, previousMaintenance = false,
  fetcher = fetch, wait = sleep }) {
  check(typeof clientId === 'string' && clientId.trim() && typeof clientSecret === 'string' && clientSecret.trim(), 'missing_access_smoke_credentials');
  const origin = `https://${state.hostname}`;
  const request = async (path, authenticated) => {
    check(path.startsWith('/') && !path.startsWith('//') && new URL(path, origin).origin === origin, 'invalid_smoke_path');
    try { return await fetcher(`${origin}${path}`, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(15000),
      headers: authenticated ? { 'CF-Access-Client-Id': clientId, 'CF-Access-Client-Secret': clientSecret } : {} }); }
    catch { check(false, 'smoke_transport_failed'); }
  };
  const localHTML = await readFile(join(artifactDir, 'build/workers/default/assets/index.html'));
  const assetPaths = [...localHTML.toString('utf8').matchAll(/(?:src|href)="(\/assets\/[^"?#]+\.(?:js|css))"/g)].map(match => match[1]);
  check(assetPaths.length > 0 && assetPaths.length <= 10, 'smoke_asset_inventory');
  const anonymousFence = async () => {
    for (const path of ['/', '/api/v1/status', assetPaths[0]]) {
      const response = await request(path, false);
      // An edge Access challenge is stronger evidence than a Worker-only 401.
      let destination;
      try { destination = new URL(response.headers.get('location')); } catch { /* denied below */ }
      check([302, 303, 307].includes(response.status) && destination?.origin === state.access.issuer &&
        destination.pathname.startsWith('/cdn-cgi/access/'), 'anonymous_access_not_protected');
      await response.body?.cancel();
    }
  };
  // Only a pre-upload, exact SHA binding can explain a previous paused app.
  const knownPrevious = typeof previousApplicationVersion === 'string' &&
    /^[a-f0-9]{40}$/.test(previousApplicationVersion) && previousApplicationVersion !== release.commit;
  const knownMaintenance = previousMaintenance === true && previousApplicationVersion === null;
  const statusStale = async () => {
    const response = await request('/api/v1/status', true);
    if (response.status !== 200 || !response.headers.get('content-type')?.includes('application/json')) {
      check(knownMaintenance && await maintenanceResponse(response), 'authenticated_api_failed');
      return true;
    }
    let status;
    try { status = JSON.parse(await boundedText(response)); } catch { check(false, 'smoke_json_invalid'); }
    if (knownPrevious && previousPausedStatus(status, previousApplicationVersion, release)) return true;
    check(status?.applicationVersion === release.commit && status.schemaVersion === release.schemaVersionExpected &&
      status.scansEnabled === false && status.service === 'paused' && Number.isInteger(status.unknownJobs) &&
      Number.isInteger(status.staleBusinesses), 'deployed_status_mismatch');
    return false;
  };
  const verifyApp = async () => {
    // On upgrades, establish the target app before inspecting assets. A known
    // paused prior app may have different sealed asset bytes; no asset mismatch
    // itself is ever retryable.
    if (knownPrevious && await statusStale()) return false;
    const html = await request('/', true);
    if (html.status !== 200 || !html.headers.get('content-type')?.includes('text/html')) {
      check(knownMaintenance && await maintenanceResponse(html), 'authenticated_asset_failed');
      return false;
    }
    check((await boundedBytes(html)).equals(localHTML), 'deployed_asset_mismatch');
    for (const path of assetPaths) {
      const response = await request(path, true);
      check(response.status === 200 && (path.endsWith('.css') ? response.headers.get('content-type')?.includes('text/css') :
        /(?:text|application)\/javascript/.test(response.headers.get('content-type') ?? '')), 'authenticated_asset_failed');
      const actual = await boundedBytes(response);
      const expected = await readFile(join(artifactDir, 'build/workers/default/assets', path));
      check(actual.equals(expected), 'deployed_asset_mismatch');
    }
    // A second status read after sealed assets is still mandatory.
    return !await statusStale();
  };
  for (let attempt = 0; ; attempt++) {
    await anonymousFence();
    if (await verifyApp()) break;
    check(attempt < PROPAGATION_DELAYS_MS.length, 'maintenance_propagation_timeout');
    await wait(PROPAGATION_DELAYS_MS[attempt]);
  }
  const json = async path => {
    const response = await request(path, true);
    check(response.status === 200 && response.headers.get('content-type')?.includes('application/json'), 'authenticated_api_failed');
    try { return JSON.parse(await boundedText(response)); } catch { check(false, 'smoke_json_invalid'); }
  };
  const missing = await request('/api/v1/release-smoke-missing', true);
  check(missing.status === 404 && missing.headers.get('content-type')?.includes('application/json'), 'api_spa_fallback');
  await missing.body?.cancel();
  const businesses = await json('/api/v1/businesses');
  check(Array.isArray(businesses.businesses) && businesses.businesses.length <= 20, 'smoke_selector_invalid');
  let coverage = 'empty';
  const business = businesses.businesses.find(item => item.activeConfigId);
  if (business) {
    const businessId = encodeURIComponent(business.id);
    const keywords = await json(`/api/v1/businesses/${businessId}/keywords`);
    const scans = await json(`/api/v1/businesses/${businessId}/scans?limit=50`);
    check(Array.isArray(keywords.keywords) && keywords.keywords.length > 0 && Array.isArray(scans.scans), 'smoke_selector_invalid');
    coverage = 'selectors';
    const candidates = [...scans.scans];
    if (business.lastCompleteScanId && !candidates.some(scan => scan.id === business.lastCompleteScanId) && scans.nextCursor) {
      const older = await json(`/api/v1/businesses/${businessId}/scans?limit=50&cursor=${encodeURIComponent(scans.nextCursor)}`);
      check(Array.isArray(older.scans) && older.scans.length <= 50, 'smoke_selector_invalid');
      candidates.push(...older.scans);
    }
    const latestComplete = business.lastCompleteScanId ? candidates.find(scan => scan.id === business.lastCompleteScanId) : null;
    check(!business.lastCompleteScanId || latestComplete, 'smoke_latest_complete_unavailable');
    const selected = [...new Map([scans.scans[0], latestComplete].filter(Boolean).map(scan => [scan.id, scan])).values()];
    for (const scan of selected) {
      // Fetch the selected scan's own keywords: its config may differ from the active one.
      const scanKeywords = await json(`/api/v1/businesses/${businessId}/keywords?configId=${encodeURIComponent(scan.configId)}`);
      const keyword = scanKeywords.keywords?.[0];
      check(keyword, 'smoke_selector_invalid');
      const grid = await json(`/api/v1/scans/${encodeURIComponent(scan.id)}/grid?keywordId=${encodeURIComponent(keyword.id)}`);
      check(grid.scan?.id === scan.id && Array.isArray(grid.points) && grid.points.length > 0 && grid.points.length <= 81 &&
        grid.points.every(point => point.state === 'succeeded' || (point.rank === null && point.rankScore === null)), 'smoke_grid_invalid');
      coverage = 'grid';
    }
  }
  return { coverage, anonymousDenied: true, assetsVerified: true, privateReadsPassed: true };
}
