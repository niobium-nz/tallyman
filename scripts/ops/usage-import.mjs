// Owner-only bridge for manually captured Cloudflare evidence. No dataset adapters.
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { validateManifest } from '../infra/reconcile.mjs';
import { OperationError, RemoteOperations } from './control.mjs';
import { assessUsage, CPU_RECORD_ID, nextCpuSignal, parseCpuSignal, parseUsageObservation, sameUsageTarget,
  USAGE_MAX_BYTES, USAGE_RECORD_ID } from '../../src/worker/usage.ts';
const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const check = (condition, code) => { if (!condition) throw new OperationError(code); };
const target = manifest => ({ environment: manifest.environment, databaseId: manifest.database.id, workerName: manifest.workerName, queueId: manifest.queue.id });
async function ready(operator) {
  const manifest = validateManifest(operator.manifest, operator.manifest.environment);
  check(manifest.ownership.workerCreated && manifest.database.id && manifest.queue.id, 'usage_target_unowned');
  check(await operator.recoveryLock() === 'clear', 'recovery_lock_active');
  const settings = await operator.bindings();
  const queue = settings.bindings.find(binding => binding.name === 'JOBS');
  check(queue?.type === 'queue' && queue.queue_name === manifest.queue.name, 'usage_target_mismatch');
  const status = await operator.status(); check(status.recovery_active === 0, 'recovery_active');
  return { manifest, status };
}
async function records(operator) {
  const rows = await operator.query('SELECT id,details_json FROM audit_events WHERE id IN (?,?)', [USAGE_RECORD_ID, CPU_RECORD_ID]);
  check(rows.every(row => typeof row.details_json === 'string' && row.details_json.length <= USAGE_MAX_BYTES), 'usage_record_invalid');
  return { latest: rows.find(row => row.id === USAGE_RECORD_ID)?.details_json, cpu: rows.find(row => row.id === CPU_RECORD_ID)?.details_json };
}
function upsert(id, kind, json, before, now) {
  return { sql: `INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
    SELECT ?,?,'usage',?,? WHERE EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0)
    ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at,details_json=excluded.details_json
    WHERE audit_events.details_json=? AND EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0) RETURNING id`,
  params: [id, kind, now, json, before ?? ''] };
}
export async function importUsage(operator, value) {
  const now = operator.now(); const observation = parseUsageObservation(value, now);
  check(sameUsageTarget(observation, target(operator.manifest)), 'usage_target_mismatch');
  await ready(operator);
  const before = await records(operator), json = JSON.stringify(observation);
  if (before.latest) {
    const previous = parseUsageObservation(JSON.parse(before.latest), now);
    check(sameUsageTarget(previous, observation), 'usage_target_mismatch');
    check(observation.capturedAt > previous.capturedAt || (observation.capturedAt === previous.capturedAt && before.latest === json), 'usage_capture_out_of_order');
  }
  const previousCpu = before.cpu ? parseCpuSignal(JSON.parse(before.cpu), now) : undefined;
  check(!previousCpu || sameUsageTarget(previousCpu, observation), 'usage_target_mismatch');
  const signal = nextCpuSignal(observation, previousCpu, now);
  const stop = assessUsage(observation, signal, now).find(alert => alert.severity === 'stop');
  // Stop both controls before recording any positive signal. A CAS conflict or
  // lost D1 response must never leave a newly stored stop signal running.
  if (stop) await operator.pause(stop.code);
  const batch = [upsert(USAGE_RECORD_ID, 'usage_observation', json, before.latest, now)];
  if (signal && JSON.stringify(signal) !== before.cpu) batch.push(upsert(CPU_RECORD_ID, 'usage_cpu_signal', JSON.stringify(signal), before.cpu, now));
  if (stop) batch.push({ sql: `UPDATE operational_control SET scans_paused=1,reason=?,updated_at=? WHERE id=1
    AND EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0)
    AND EXISTS(SELECT 1 FROM audit_events WHERE id=? AND details_json=?) RETURNING id`, params: [stop.code, now, USAGE_RECORD_ID, json] });
  const written = await operator.batch(batch);
  check(written.every(result => result.results?.length === 1), 'usage_concurrent_change_review_required');
  const after = await operator.status();
  return { imported: true, collectionPaused: after.scans_paused === 1, cpuReviewRequired: signal?.reviewedAt === null };
}
export async function clearCpuSignal(operator, { reviewed, approvalId }) {
  check(reviewed === true && typeof approvalId === 'string' && /^[A-Za-z0-9:_-]{1,160}$/.test(approvalId), 'explicit_cpu_review_required');
  const { manifest } = await ready(operator);
  await operator.pause('cpu_signal_review'); // Clearing a signal never resumes either switch.
  const before = await records(operator), now = operator.now(); check(before.cpu, 'cpu_signal_missing');
  const signal = parseCpuSignal(JSON.parse(before.cpu), now);
  check(sameUsageTarget(signal, target(manifest)), 'usage_target_mismatch');
  if (signal.reviewedAt !== null) return { cpuReviewed: true, collectionPaused: true };
  check((await operator.query('SELECT id FROM audit_events WHERE id=?', [`usage-cpu-review:${approvalId}`])).length === 0, 'cpu_review_id_already_used');
  const reviewedSignal = { ...signal, reviewedAt: now, approvalId }, json = JSON.stringify(reviewedSignal);
  const written = await operator.batch([
    upsert(CPU_RECORD_ID, 'usage_cpu_signal', json, before.cpu, now),
    { sql: `INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
      SELECT ?,'usage_cpu_reviewed',?,?,? WHERE EXISTS(SELECT 1 FROM audit_events WHERE id=? AND details_json=?)
      ON CONFLICT(id) DO NOTHING RETURNING id`, params: [`usage-cpu-review:${approvalId}`, approvalId, now,
      JSON.stringify({ windowStart: signal.metric.windowStart, windowEnd: signal.metric.windowEnd, observedAt: signal.metric.observedAt, value: signal.metric.value }), CPU_RECORD_ID, json] },
  ]);
  check(written.every(result => result.results?.length === 1), 'cpu_review_concurrent_change');
  return { cpuReviewed: true, collectionPaused: true };
}
export function parseArguments(argv) {
  const [command, ...rest] = argv; check(['import', 'clear-cpu'].includes(command), 'explicit_usage_command_required');
  const args = {};
  for (let index = 0; index < rest.length; index++) {
    const key = rest[index];
    check(['--apply', '--reviewed', '--environment', '--manifest', '--file', '--approval-id'].includes(key) && !Object.hasOwn(args, key), 'invalid_usage_arguments');
    args[key] = ['--apply', '--reviewed'].includes(key) ? true : rest[++index];
    check(args[key] !== undefined && (typeof args[key] !== 'string' || !args[key].startsWith('--')), 'invalid_usage_arguments');
  }
  check(args['--apply'] === true && ['staging', 'production'].includes(args['--environment']), 'explicit_usage_apply_required');
  check(command === 'import' ? args['--file'] && !args['--reviewed'] && !args['--approval-id'] : args['--reviewed'] === true && args['--approval-id'] && !args['--file'], 'invalid_usage_arguments');
  return { command, args };
}
export async function loadPrivateUsage(file) {
  const resolved = await realpath(resolve(file));
  check(resolved !== root && !resolved.startsWith(`${root}${sep}`), 'usage_private_file_required');
  const info = await stat(resolved);
  check(info.isFile() && (info.mode & 0o077) === 0 && info.size <= USAGE_MAX_BYTES, 'usage_private_file_invalid');
  return JSON.parse(await readFile(resolved, 'utf8'));
}
export async function main(argv = process.argv.slice(2), env = process.env) {
  const { command, args } = parseArguments(argv);
  check(typeof env.CLOUDFLARE_API_TOKEN === 'string' && env.CLOUDFLARE_API_TOKEN.trim() && /^[a-f0-9]{32}$/i.test(env.CLOUDFLARE_ACCOUNT_ID ?? ''), 'missing_protected_credentials');
  const file = resolve(args['--manifest'] ?? `infra/environments/${args['--environment']}.json`);
  const peerName = args['--environment'] === 'staging' ? 'production' : 'staging';
  const peer = validateManifest(JSON.parse(await readFile(resolve(dirname(file), `${peerName}.json`), 'utf8')), peerName);
  const manifest = validateManifest(JSON.parse(await readFile(file, 'utf8')), args['--environment'], peer);
  const operator = new RemoteOperations({ api: new CloudflareAPI(env.CLOUDFLARE_API_TOKEN), accountId: env.CLOUDFLARE_ACCOUNT_ID, manifest });
  const result = command === 'import' ? await importUsage(operator, await loadPrivateUsage(args['--file'])) :
    await clearCpuSignal(operator, { reviewed: args['--reviewed'], approvalId: args['--approval-id'] });
  console.log(JSON.stringify({ ok: true, operation: command, ...result }));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(JSON.stringify({ ok: false, code: error instanceof OperationError ? error.code : 'usage_import_failed_inspect_privately' }));
    process.exitCode = 1;
  });
}
