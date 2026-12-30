// Read-only capture. This CLI never imports usage or calls a Cloudflare write endpoint.
import { lstat, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { validateManifest } from '../infra/reconcile.mjs';
import { privatePath, writePrivateJSON } from '../gates/private-files.mjs';
import { readWorkerAnalytics } from './worker-analytics.mjs';
import { readQueueAnalytics } from './queue-analytics.mjs';
import { parseUsageObservation, USAGE_METRICS } from '../../src/worker/usage.ts';

const DAY = 86400;
const QUEUES = 'cloudflare_graphql_queues', WORKERS = 'cloudflare_graphql_workers';
const D1 = 'cloudflare_d1_database_inventory', INSIGHTS = 'cloudflare_d1_database_insights', LOGS = 'cloudflare_observability_usage';
const seconds = () => Math.floor(Date.now() / 1000);
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const integer = v => Number.isSafeInteger(v) && v >= 0;
const number = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;
const check = (condition, code) => { if (!condition) throw new Error(code); };
const unknown = (key, source = 'unavailable', reason = 'not_collected') => ({
  quality: 'unknown', source, scope: USAGE_METRICS[key], coverage: 'unknown', value: null,
  windowStart: null, windowEnd: null, observedAt: null, reason,
});
const known = (key, source, quality, coverage, value, start, end, observedAt) => ({
  quality, source, scope: USAGE_METRICS[key], coverage, value, windowStart: start,
  windowEnd: end, observedAt, reason: null,
});
function mark(metrics, keys, source, reason) {
  for (const key of keys) metrics[key] = unknown(key, source, reason);
}
function failureReason(error) {
  return error?.status === 401 || error?.status === 403 ? 'permission_denied' : 'unavailable';
}
async function verifyTarget(api, account, manifest, peer) {
  const state = validateManifest(manifest, manifest.environment, peer);
  check(state.ownership.workerCreated && state.database.id && state.queue.id, 'capture_target_unowned');
  const settings = await api.get(`${account}/workers/scripts/${state.workerName}/settings`);
  const bindings = settings?.bindings;
  check(Array.isArray(bindings) && bindings.every(b => object(b) && typeof b.name === 'string') &&
    new Set(bindings.map(b => b.name)).size === bindings.length, 'capture_binding_unavailable');
  const find = name => bindings.find(b => b.name === name);
  check(find('DB')?.type === 'd1' && find('DB').id === state.database.id &&
    find('JOBS')?.type === 'queue' && find('JOBS').queue_name === state.queue.name &&
    find('ENVIRONMENT')?.type === 'plain_text' && find('ENVIRONMENT').text === state.environment &&
    !bindings.some(b => (peer.database.id && b.type === 'd1' && b.id === peer.database.id) ||
      (b.type === 'queue' && b.queue_name === peer.queue.name)), 'capture_target_mismatch');
  // The Worker binding carries a name, not the durable Queue identity.
  // Verify the recorded Queue directly so a replacement under the same name
  // cannot be associated with the old ID in the private usage record.
  let queue;
  try { queue = await api.get(`${account}/queues/${state.queue.id}`); }
  catch { throw new Error('capture_queue_identity_unavailable'); }
  check(object(queue) && queue.queue_id === state.queue.id && queue.queue_name === state.queue.name,
    'capture_queue_identity_mismatch');
}
async function captureStorage(api, account, manifest, peer, metrics, now) {
  const keys = ['databaseBytes', 'accountDatabaseBytes'];
  const queried = now();
  let envelope;
  try {
    // Free accounts have a small database limit. Never silently sum a page or
    // chase a moving multi-page inventory. Require explicit completeness.
    envelope = await api.request('GET', `${account}/d1/database`, undefined, { page: 1, per_page: 50 });
  } catch (error) { mark(metrics, keys, D1, failureReason(error)); return; }
  const rows = envelope?.result, info = envelope?.result_info;
  if (!Array.isArray(rows) || !object(info) || !integer(info.total_count) ||
      info.total_count !== rows.length || rows.length > 50 ||
      (Object.hasOwn(info, 'count') && info.count !== rows.length) ||
      (Object.hasOwn(info, 'page') && info.page !== 1) ||
      (Object.hasOwn(info, 'total_pages') && info.total_pages !== 1) ||
      !rows.every(row => object(row) && typeof row.uuid === 'string' && row.uuid.length &&
        typeof row.name === 'string' && row.name.length) ||
      new Set(rows.map(row => row.uuid)).size !== rows.length) {
    mark(metrics, keys, D1, 'incomplete'); return;
  }
  // Exact identity is essential: do not let a renamed or missing database
  // masquerade as zero usage. Verify the recorded peer when present.
  const match = item => rows.find(row => row.uuid === item.database.id);
  const owned = match(manifest);
  check(owned?.name === manifest.database.name &&
    rows.filter(row => row.name === manifest.database.name).length === 1 &&
    (!peer.database.id || (match(peer)?.name === peer.database.name &&
      rows.filter(row => row.name === peer.database.name).length === 1)), 'capture_inventory_target_mismatch');
  if (integer(owned.file_size)) {
    metrics.databaseBytes = known('databaseBytes', D1, 'measured', 'complete', owned.file_size, queried, queried, now());
  } else metrics.databaseBytes = unknown('databaseBytes', D1, 'incomplete');
  const total = rows.every(row => integer(row.file_size)) ? rows.reduce((sum, row) => sum + row.file_size, 0) : NaN;
  // An invalid size for another service must not turn the owned DB into the
  // account total. An exact owned DB can still be reported independently.
  metrics.accountDatabaseBytes = integer(total)
    ? known('accountDatabaseBytes', D1, 'measured', 'complete', total, queried, queried, now())
    : unknown('accountDatabaseBytes', D1, 'incomplete');
}
async function captureD1Usage(api, account, manifest, peer, metrics, now) {
  const keys = ['d1RowsRead', 'd1RowsWritten', 'accountD1RowsRead', 'accountD1RowsWritten'];
  const end = now(), start = Math.floor(end / DAY) * DAY, limit = 100;
  if (end === start) { mark(metrics, keys, INSIGHTS, 'incomplete'); return; }
  const since = new Date(start * 1000).toISOString(), until = new Date(end * 1000).toISOString();
  let envelope;
  try {
    envelope = await api.request('GET', `${account}/d1/insights/databases`, undefined, {
      since, until, order_by: 'rows_read', limit,
    });
  } catch (error) { mark(metrics, keys, INSIGHTS, failureReason(error)); return; }
  const observed = now(), rows = envelope?.result, info = envelope?.result_info;
  const utc = (value, expected) => typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) &&
    Date.parse(value) === expected * 1000;
  const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
  // Insights is a top-N list, not pagination. A result at the cap may omit
  // billed databases (including deleted ones) and must not be treated as total.
  if (!Array.isArray(rows) || rows.length === 0 || rows.length >= limit ||
      !object(info) || info.count !== rows.length || info.order_by !== 'rows_read' ||
      !object(info.query_window) || !utc(info.query_window.from, start) || !utc(info.query_window.to, end) ||
      !rows.every((row, i) => object(row) && uuid(row.database_id) &&
        (row.database_name === null || (typeof row.database_name === 'string' && row.database_name.length > 0)) &&
        integer(row.queries) && integer(row.rows_read) && integer(row.rows_written) &&
        (i === 0 || rows[i - 1].rows_read >= row.rows_read)) ||
      new Set(rows.map(row => row.database_id.toLowerCase())).size !== rows.length) {
    mark(metrics, keys, INSIGHTS, 'incomplete'); return;
  }
  const owned = rows.find(row => row.database_id === manifest.database.id);
  const other = rows.find(row => row.database_id === peer.database.id);
  if ((owned && owned.database_name !== manifest.database.name) ||
      (other && other.database_name !== peer.database.name)) {
    mark(metrics, keys, INSIGHTS, 'incomplete'); return;
  }
  // Reported usage includes deletes, imports/exports and failed batches. Do
  // not filter by current inventory, or infer zero for an omitted database.
  // Even positive exact counters are partial because completed batches can
  // arrive late; they can still trigger the existing conservative stop rules.
  for (const [field, localKey, accountKey] of [
    ['rows_read', 'd1RowsRead', 'accountD1RowsRead'],
    ['rows_written', 'd1RowsWritten', 'accountD1RowsWritten'],
  ]) {
    metrics[localKey] = owned
      ? known(localKey, INSIGHTS, 'measured', 'partial', owned[field], start, end, observed)
      : unknown(localKey, INSIGHTS, 'incomplete');
    const total = rows.reduce((sum, row) => sum + row[field], 0);
    metrics[accountKey] = integer(total)
      ? known(accountKey, INSIGHTS, 'measured', 'partial', total, start, end, observed)
      : unknown(accountKey, INSIGHTS, 'incomplete');
  }
}
async function captureLogs(api, account, worker, metrics, now) {
  const keys = ['logBytes', 'accountLogBytes'];
  const end = now(), start = Math.floor(end / DAY) * DAY;
  if (end === start) { mark(metrics, keys, LOGS, 'incomplete'); return; }
  let result;
  try {
    result = (await api.request('GET', `${account}/workers/observability/usage`, undefined, {
      from: String(start * 1000), to: String(end * 1000), tz: 'UTC',
    })).result;
  } catch (error) { mark(metrics, keys, LOGS, failureReason(error)); return; }
  const observed = now(), rows = result?.breakdown;
  // API bins are UTC daily UTC timestamps; count/eventSize are ABR adjusted.
  // Do not treat a missing or empty result as zero ingestion. Duplicated bins,
  // ambiguous data shapes or a different day do not establish usable totals.
  const seen = new Set();
  if (!Array.isArray(rows) || !rows.length || !number(result?.events) || rows.length > 10000 ||
    !rows.every(row => {
      if (!object(row) || typeof row.bin !== 'string' || Date.parse(row.bin) !== start * 1000 ||
          typeof row.dataset !== 'string' || !row.dataset || typeof row.service !== 'string' || !row.service ||
          !number(row.count) || !number(row.eventSize)) return false;
      const key = JSON.stringify([start, row.dataset, row.service]);
      if (seen.has(key)) return false; seen.add(key); return true;
    })) { mark(metrics, keys, LOGS, 'incomplete'); return; }
  const count = rows.reduce((sum, row) => sum + row.count, 0);
  if (!number(count) || Math.abs(count - result.events) > Math.max(1e-6, count * 1e-12)) {
    mark(metrics, keys, LOGS, 'incomplete'); return;
  }
  // Positive/zero explicitly present rows are only partial estimates, never
  // proof of headroom or absence of throttling. All datasets contribute to
  // account logs; only the exact Worker in the Workers dataset belongs to it.
  for (const [key, selected] of [
    ['accountLogBytes', rows], ['logBytes', rows.filter(row => row.dataset === 'workers' && row.service === worker)],
  ]) {
    const total = selected.reduce((sum, row) => sum + row.eventSize, 0);
    metrics[key] = selected.length && number(total)
      ? known(key, LOGS, 'estimated', 'partial', total, start, end, observed)
      : unknown(key, LOGS, 'incomplete');
  }
}
async function workerIdentity(api, account, manifest) {
  const service = await api.get(`${account}/workers/services/${manifest.workerName}`);
  const script = service?.default_environment?.script;
  check(service?.id === manifest.workerName && script?.id === manifest.workerName &&
    typeof script.tag === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(script.tag) &&
    Array.isArray(script.tags) && script.tags.includes(manifest.ownership.marker), 'capture_worker_identity_mismatch');
  return script.tag;
}
export async function captureUsage({ api, accountId, manifest, peer, now = seconds, queueAnalytics, workerAnalytics }) {
  check(/^[a-f0-9]{32}$/i.test(accountId ?? ''), 'capture_account_invalid');
  validateManifest(peer, peer.environment);
  const account = '/accounts/' + accountId, start = now();
  await verifyTarget(api, account, manifest, peer);
  const metrics = Object.fromEntries(Object.keys(USAGE_METRICS).map(key => [key, unknown(key)]));
  await captureStorage(api, account, manifest, peer, metrics, now);
  await captureD1Usage(api, account, manifest, peer, metrics, now);
  await captureLogs(api, account, manifest.workerName, metrics, now);
  // Optional because the existing operations token may not have Analytics
  // read access; never expand permissions or silently substitute credentials.
  if (queueAnalytics !== undefined) {
    const result = await readQueueAnalytics({
      token: queueAnalytics.token, accountId, queueId: manifest.queue.id,
      now, fetcher: queueAnalytics.fetcher,
    });
    for (const [key, metric] of [['queueOperations', result.owned], ['accountQueueOperations', result.account]]) {
      metrics[key] = metric.value === null
        ? unknown(key, QUEUES, metric.reason)
        : known(key, QUEUES, 'estimated', 'partial', metric.value, result.start, result.end, result.observedAt);
    }
  }
  if (workerAnalytics !== undefined) {
    const keys = ['dynamicRequests', 'accountDynamicRequests'];
    let scriptTag;
    try { scriptTag = await workerIdentity(api, account, manifest); }
    catch (error) {
      if (error?.message === 'capture_worker_identity_mismatch') throw error;
      mark(metrics, keys, WORKERS, failureReason(error));
    }
    if (scriptTag !== undefined) {
      const result = await readWorkerAnalytics({token: workerAnalytics.token, accountId, workerName: manifest.workerName,
        scriptTag, now, fetcher: workerAnalytics.fetcher});
      // If identity drifts after the query, reject the capture, not only Worker rows.
      check(await workerIdentity(api, account, manifest) === scriptTag, 'capture_worker_identity_changed');
      for (const [key, metric] of [['dynamicRequests', result.owned], ['accountDynamicRequests', result.account]]) {
        metrics[key] = metric.value === null ? unknown(key, WORKERS, metric.reason) :
          known(key, WORKERS, 'estimated', 'partial', metric.value, result.start, result.end, result.observedAt);
      }
    }
  }
  await verifyTarget(api, account, manifest, peer);
  const capturedAt = now();
  check(integer(start) && integer(capturedAt) && capturedAt >= start && capturedAt - start <= 3600 &&
    Math.floor(start / DAY) === Math.floor(capturedAt / DAY), 'capture_window_changed');
  return parseUsageObservation({ version: 1, environment: manifest.environment, databaseId: manifest.database.id,
    workerName: manifest.workerName, queueId: manifest.queue.id, capturedAt, metrics }, capturedAt);
}
export function parseArguments(argv) {
  const args = {};
  check(argv[0] === 'capture', 'explicit_capture_required');
  for (let i = 1; i < argv.length; i++) {
    const key = argv[i];
    if (['--queue-analytics', '--worker-analytics'].includes(key)) {
      check(!Object.hasOwn(args, key), 'invalid_capture_arguments');
      args[key] = true; continue;
    }
    check(['--environment', '--manifest', '--out'].includes(key) && !Object.hasOwn(args, key) &&
      typeof argv[i + 1] === 'string' && argv[i + 1] && !argv[i + 1].startsWith('--'), 'invalid_capture_arguments');
    args[key] = argv[++i];
  }
  check(['staging', 'production'].includes(args['--environment']) && args['--out'], 'invalid_capture_arguments');
  return args;
}
export async function outputPath(path) {
  const target = await privatePath(path);
  check(((await lstat(dirname(target))).mode & 0o077) === 0, 'capture_private_directory_required');
  try { await lstat(target); }
  catch (error) { if (error.code === 'ENOENT') return target; throw error; }
  throw new Error('capture_output_exists');
}
export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArguments(argv), out = await outputPath(args['--out']);
  check(typeof env.CLOUDFLARE_API_TOKEN === 'string' && env.CLOUDFLARE_API_TOKEN.trim(), 'missing_protected_credentials');
  const file = resolve(args['--manifest'] ?? `infra/environments/${args['--environment']}.json`);
  const peerName = args['--environment'] === 'staging' ? 'production' : 'staging';
  const peer = validateManifest(JSON.parse(await readFile(resolve(dirname(file), peerName + '.json'), 'utf8')), peerName);
  const manifest = validateManifest(JSON.parse(await readFile(file, 'utf8')), args['--environment'], peer);
  const observation = await captureUsage({ api: new CloudflareAPI(env.CLOUDFLARE_API_TOKEN),
    accountId: env.CLOUDFLARE_ACCOUNT_ID, manifest, peer,
    ...(args['--queue-analytics'] ? { queueAnalytics: { token: env.CLOUDFLARE_API_TOKEN } } : {}),
    ...(args['--worker-analytics'] ? { workerAnalytics: { token: env.CLOUDFLARE_API_TOKEN } } : {}),
  });
  await writePrivateJSON(out, observation);
  console.log(JSON.stringify({ ok: true, operation: 'capture',
    knownMetrics: Object.values(observation.metrics).filter(metric => metric.quality !== 'unknown').length,
    unknownMetrics: Object.values(observation.metrics).filter(metric => metric.quality === 'unknown').length,
    // Fixed categories only; let the operator distinguish partial telemetry
    // from a missing permission without disclosing counters or identities.
    workerAnalytics: Object.fromEntries(['dynamicRequests', 'accountDynamicRequests'].map(key => {
      const metric = observation.metrics[key]; return [key, metric.reason ?? 'estimated_partial'];
    })),
    queueAnalytics: Object.fromEntries(['queueOperations', 'accountQueueOperations'].map(key => {
      const metric = observation.metrics[key]; return [key, metric.reason ?? 'estimated_partial'];
    })),
  }));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    // Never print a path, raw error message, account identity or response.
    console.error(JSON.stringify({ ok: false, code: 'usage_capture_failed_inspect_privately' })); process.exitCode = 1;
  });
}
