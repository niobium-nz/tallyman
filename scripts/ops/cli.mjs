import { readFile, writeFile, mkdir, stat, realpath } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { validateManifest } from '../infra/reconcile.mjs';
import { RemoteOperations, OperationError, validateCheckpoint } from './control.mjs';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const mutating = new Set(['pause', 'resume', 'recovery-prepare', 'recovery-restore', 'recovery-inspect', 'recovery-barrier', 'recovery-complete']);
function parse(argv) {
  const [command, ...rest] = argv;
  if (![...mutating, 'status', 'unknown', 'retention-preview'].includes(command)) throw new OperationError('choose_explicit_operation');
  const options = {};
  const booleans = new Set(['apply', 'checkpoint-retained', 'quiescence-verified', 'reviewed', 'acknowledge-alerts']);
  const values = new Set(['environment', 'manifest', 'reason', 'phase', 'approval-id', 'checkpoint', 'timestamp', 'out', 'cursor']);
  for (let n = 0; n < rest.length; n++) {
    const key = rest[n]?.replace(/^--/, '');
    if (!rest[n]?.startsWith('--') || Object.hasOwn(options, key) || (!booleans.has(key) && !values.has(key))) throw new OperationError('invalid_cli_arguments');
    options[key] = booleans.has(key) ? true : rest[++n];
    if (options[key] === undefined || (typeof options[key] === 'string' && options[key].startsWith('--'))) throw new OperationError('missing_cli_argument');
  }
  if (!['staging', 'production'].includes(options.environment)) throw new OperationError('explicit_environment_required');
  if (mutating.has(command) && !options.apply) throw new OperationError('apply_flag_required');
  return { command, options };
}
async function privatePath(value) {
  if (typeof value !== 'string' || !value) throw new OperationError('private_file_path_required');
  const path = resolve(value);
  if (path === root || path.startsWith(`${root}${sep}`)) throw new OperationError('private_file_must_be_outside_checkout');
  return path;
}
async function loadPrivate(value) {
  const path = await privatePath(await realpath(await privatePath(value))); const info = await stat(path);
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 10_000_000) throw new OperationError('private_file_permissions_or_size');
  return JSON.parse(await readFile(path, 'utf8'));
}
async function savePrivate(value, content) {
  const path = await privatePath(value);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await privatePath(await realpath(dirname(path)));
  await writeFile(path, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
}
export async function main(argv = process.argv.slice(2), env = process.env) {
  const { command, options } = parse(argv);
  if (!env.CLOUDFLARE_API_TOKEN || !/^[a-f0-9]{32}$/i.test(env.CLOUDFLARE_ACCOUNT_ID ?? '')) throw new OperationError('missing_protected_credentials');
  const manifestPath = resolve(options.manifest ?? `infra/environments/${options.environment}.json`);
  const manifest = validateManifest(JSON.parse(await readFile(manifestPath, 'utf8')), options.environment);
  const api = new CloudflareAPI(env.CLOUDFLARE_API_TOKEN);
  const operator = new RemoteOperations({ api, accountId: env.CLOUDFLARE_ACCOUNT_ID, manifest });
  let result;
  if (command === 'status') {
    const value = await operator.status();
    result = { paused: value.scans_paused === 1, recoveryActive: value.recovery_active === 1,
      unknownJobs: value.unknown_jobs, unreviewedRecoveryJobs: value.unreviewed_recovery_jobs, overdueScans: value.overdue_scans };
  } else if (command === 'unknown') {
    const rows = await operator.unknownPage(options.cursor ?? '');
    if (options.out) await savePrivate(options.out, { records: rows, nextCursor: rows.length === 100 ? rows.at(-1).id : null });
    result = { unknownJobsInPage: rows.length, privateReviewWritten: Boolean(options.out), mayHaveMore: rows.length === 100 };
  } else if (command === 'retention-preview') {
    result = await operator.retentionPreview();
  } else if (command === 'pause') {
    await operator.pause(options.reason ?? 'owner_pause'); result = { collectionPaused: true };
  } else if (command === 'resume') {
    await operator.resume({ phase: options.phase, approvalId: options['approval-id'], acknowledgeAlerts: options['acknowledge-alerts'] }); result = { resumed: true };
  } else if (command === 'recovery-prepare') {
    await privatePath(options.checkpoint); // Validate destination before changing controls.
    const checkpoint = await operator.prepareRecovery(); await savePrivate(options.checkpoint, checkpoint);
    result = { collectionPaused: true, privateCheckpointWritten: true, requiresDurableCopy: true };
  } else {
    const checkpoint = await loadPrivate(options.checkpoint); validateCheckpoint(checkpoint, manifest);
    if (command === 'recovery-restore') result = await operator.restore(checkpoint, { timestamp: options.timestamp,
      checkpointRetained: options['checkpoint-retained'], quiescenceVerified: options['quiescence-verified'] });
    if (command === 'recovery-inspect') {
      const inspected = await operator.inspectRecovery(checkpoint);
      result = { collectionPaused: true, integrityOk: inspected.integrity.length === 1 && Object.values(inspected.integrity[0])[0] === 'ok',
        foreignKeyIssues: inspected.foreignKeys.length, recoveryTables: inspected.schema.length };
    }
    if (command === 'recovery-barrier') result = await operator.applyRecoveryBarrier(checkpoint);
    if (command === 'recovery-complete') result = await operator.completeRecovery(checkpoint, options.reviewed);
  }
  console.log(JSON.stringify({ ok: true, operation: command, ...result }));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    // Avoid printing paths, SQL, identities, API bodies, exception stacks or credentials.
    console.error(JSON.stringify({ ok: false, code: error instanceof OperationError ? error.code : 'operation_failed_inspect_privately' }));
    process.exitCode = 1;
  });
}
