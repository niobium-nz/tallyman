import { ownedConsumer, comparableConsumer } from '../infra/queue-consumer.mjs';
// Owned staging Queue metadata only. Delivery pause does not establish quiescence.
import { join, resolve } from 'node:path';
import { lstat } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CloudflareAPI } from '../infra/cloudflare.mjs';
import { validateManifest } from '../infra/reconcile.mjs';
import { loadManifests } from '../release/artifact.mjs';
import { deploymentCredentials } from '../release/deploy.mjs';
import { RemoteOperations } from '../ops/control.mjs';
import { verifyInheritanceSource } from '../ops/worker-version.mjs';
import { gateError, privatePath, writePrivateJSON } from './private-files.mjs';
import { isInitialQueuePauseJournal } from './initial-pause-journal.mjs';
import { initialPauseContext } from '../release/protection.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const check = (value, code) => { if (!value) gateError(code); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const SETTINGS = Object.freeze({ batch_size: 1, max_concurrency: 2, max_retries: 3, max_wait_time_ms: 1000, retry_delay: 60 });
function canonical(value, depth = 0) {
  check(depth <= 12, 'fixture_queue_invalid_metadata');
  if (Array.isArray(value)) return value.map(item => canonical(item, depth + 1));
  if (object(value)) return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => [key, canonical(item, depth + 1)]));
  check(value === null || typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value)), 'fixture_queue_invalid_metadata');
  return value;
}
const same = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
// Only documented, read-only timestamps may change during the PATCH.
const configuration = value => Object.fromEntries(Object.entries(value)
  .filter(([key]) => !['created_on', 'modified_on'].includes(key)));
function ownedState(state, accountId) {
  check(typeof accountId === 'string' && /^[a-f0-9]{32}$/i.test(accountId), 'fixture_queue_invalid_account');
  check(state?.environment === 'staging', 'fixture_queue_staging_required');
  const owned = structuredClone(state);
  validateManifest(owned, 'staging');
  check(owned.ownership.workerCreated && owned.database.id && owned.queue.id && owned.domain.id &&
    owned.access.applicationId && owned.access.policyId && owned.access.servicePolicyId &&
    owned.access.audience && owned.access.issuer, 'fixture_queue_incomplete_ownership');
  return owned;
}
function validateConsumer(consumer, state) {
  check(ownedConsumer(consumer, state) && object(consumer.settings) &&
    Object.entries(SETTINGS).every(([key, value]) => consumer.settings[key] === value), 'fixture_queue_consumer_mismatch');
}

/** Private canonical snapshot. No backlog or in-flight work is inspected. */
export async function inspectFixtureQueue({ api, accountId, state, deliveryPaused, allowUnknownPause = false }) {
  const owned = ownedState(state, accountId);
  check((deliveryPaused === undefined || typeof deliveryPaused === 'boolean') &&
    typeof allowUnknownPause === 'boolean' && (!allowUnknownPause || deliveryPaused === undefined), 'fixture_queue_invalid_pause');
  const path = `/accounts/${accountId}/queues/${owned.queue.id}`;
  const queue = await api.get(path), consumers = await api.list(`${path}/consumers`);
  check(object(queue) && queue.queue_id === owned.queue.id && queue.queue_name === owned.queue.name &&
    object(queue.settings) && (typeof queue.settings.delivery_paused === 'boolean' ||
      (allowUnknownPause && !Object.hasOwn(queue.settings,'delivery_paused'))) &&
    queue.settings.delivery_delay === 0 && queue.settings.message_retention_period === 86400 &&
    Array.isArray(queue.producers) && queue.producers.length === 1 &&
    queue.producers[0]?.type === 'worker' && queue.producers[0].script === owned.workerName &&
    (queue.producers_total_count === undefined || queue.producers_total_count === 1) &&
    Array.isArray(consumers) && consumers.length === 1 &&
    (queue.consumers_total_count === undefined || queue.consumers_total_count === 1), 'fixture_queue_ownership_mismatch');
  check(deliveryPaused === undefined || queue.settings.delivery_paused === deliveryPaused, 'fixture_queue_pause_mismatch');
  validateConsumer(consumers[0], owned);
  const queueConfig = configuration(queue);
  queueConfig.settings = { ...queue.settings };
  delete queueConfig.settings.delivery_paused;
  if (queue.consumers !== undefined) {
    check(Array.isArray(queue.consumers) && queue.consumers.length === 1, 'fixture_queue_consumer_mismatch');
    validateConsumer(queue.consumers[0], owned);
    check(same(comparableConsumer(queue.consumers[0], owned), comparableConsumer(consumers[0], owned)), 'fixture_queue_consumer_inventory_changed');
    queueConfig.consumers = queue.consumers.map(configuration);
  }
  const stableConfig = canonical({ schemaVersion: 1,
    target: { accountId, environment: 'staging', workerName: owned.workerName, queueId: owned.queue.id },
    queue: queueConfig, consumers: consumers.map(configuration) });
  return { stableConfig, currentPaused: typeof queue.settings.delivery_paused === 'boolean' ? queue.settings.delivery_paused : null };
}

/** One PATCH at most. Callbacks must exclusively persist private records before returning. */
export async function setFixtureQueueDelivery(options) {
  return setFixtureQueueDeliveryInternal(options, false);
}

// Only the explicit staging pause operator can initialize an omitted state.
// This capability is module-private; the exported generic mutation is strict.
async function setFixtureQueueDeliveryInternal({ api, accountId, state, paused, expected, recordIntent, recordResult }, initializeUnknown) {
  const owned = ownedState(state, accountId);
  check(typeof paused === 'boolean' && typeof recordIntent === 'function' && typeof recordResult === 'function',
    'fixture_queue_explicit_change_required');
  check(object(expected), 'fixture_queue_expected_configuration_required');
  const snapshot = canonical(expected);
  check(!initializeUnknown || paused === true, 'fixture_queue_explicit_change_required');
  const before = await inspectFixtureQueue({ api, accountId, state: owned, allowUnknownPause: initializeUnknown });
  check(!initializeUnknown || before.currentPaused === null, 'fixture_queue_pause_mismatch');
  check(same(before.stableConfig, snapshot), 'fixture_queue_configuration_changed');
  const intent = { schemaVersion: 1, operation: 'set_staging_fixture_queue_delivery', state: 'intent',
    createdAt: Math.floor(Date.now() / 1000), target: before.stableConfig.target,
    beforePaused: before.currentPaused, requestedPaused: paused, changed: before.currentPaused !== paused,
    stableConfig: before.stableConfig };
  await recordIntent(structuredClone(intent));
  const confirmed = await inspectFixtureQueue({ api, accountId, state: owned,
    ...(initializeUnknown ? { allowUnknownPause: true } : { deliveryPaused: before.currentPaused }) });
  check(confirmed.currentPaused === before.currentPaused, 'fixture_queue_pause_mismatch');
  check(same(confirmed.stableConfig, snapshot), 'fixture_queue_configuration_changed');
  if (intent.changed) {
    await api.write('PATCH', `/accounts/${accountId}/queues/${owned.queue.id}`, { settings: { delivery_paused: paused } });
  }
  const after = await inspectFixtureQueue({ api, accountId, state: owned, deliveryPaused: paused });
  check(same(after.stableConfig, snapshot), 'fixture_queue_configuration_changed');
  const result = { ...intent, state: 'configured', completedAt: Math.floor(Date.now() / 1000), currentPaused: after.currentPaused };
  await recordResult(structuredClone(result));
  return result;
}

async function pausePreflight(operator, api) {
  const settings = await operator.bindings(), bindings = settings.bindings;
  const text = name => bindings.find(binding => binding.name === name && binding.type === 'plain_text')?.text;
  check(!bindings.some(binding => binding.name.toUpperCase().startsWith('DATAFORSEO')) &&
    text('ENVIRONMENT') === 'staging' && text('PROVIDER_MODE') === 'fixture' && text('LOCAL_IDENTITY') === 'false' &&
    text('SCANS_ENABLED') === 'false' && bindings.find(binding => binding.name === 'JOBS')?.type === 'queue' &&
    bindings.find(binding => binding.name === 'JOBS')?.queue_name === operator.manifest.queue.name &&
    !bindings.some(binding => binding.name === 'RECOVERY_LOCK' &&
      (binding.type !== 'plain_text' || !['', 'clear'].includes(binding.text))), 'fixture_queue_worker_not_paused');
  const verified = await verifyInheritanceSource(api, operator.worker, bindings);
  const controls = await operator.query('SELECT o.scans_paused,r.active FROM operational_control o JOIN recovery_control r ON r.id=o.id WHERE o.id=1');
  check(controls.length === 1 && controls[0].scans_paused === 1 && controls[0].active === 0, 'fixture_queue_database_not_paused');
  const response = await api.get(`${operator.worker}/schedules`), schedules = response?.schedules ?? response;
  check(Array.isArray(schedules) && schedules.length === 0, 'fixture_queue_cron_present');
  return verified;
}

// Separate initial-pause guard: an omitted boolean is never interpreted as
// unpaused. Verify only closed aggregate D1 reads, not delivery or quiescence.
async function initialPauseIdle(operator) {
  const rows = await operator.query(`SELECT
    (SELECT COUNT(*) FROM businesses WHERE enabled<>0) AS enabled_businesses,
    (SELECT COUNT(*) FROM schedules) AS schedules,
    (SELECT COUNT(*) FROM jobs WHERE state IN ('pending','claimed','request_started','unknown')) AS unfinished_jobs,
    (SELECT COUNT(*) FROM scans WHERE state IN ('planned','running')) AS unfinished_scans,
    (SELECT COUNT(*) FROM recovery_evidence WHERE review_state='unreviewed') AS unreviewed_recovery,
    (SELECT enabled FROM spending_phases WHERE id='production') AS production_enabled`);
  check(rows.length === 1 && object(rows[0]) &&
    ['enabled_businesses','schedules','unfinished_jobs','unfinished_scans','unreviewed_recovery','production_enabled']
      .every(key => rows[0][key] === 0), 'fixture_queue_initial_pause_not_idle');
}

async function privateOutput(outputDir) {
  check(typeof outputDir === 'string' && outputDir.length > 0, 'fixture_queue_private_output_required');
  const output = resolve(outputDir);
  await privatePath(join(output, 'intent.json'), { createParent: true });
  const directory = await lstat(output);
  check(directory.isDirectory() && !directory.isSymbolicLink() && (directory.mode & 0o077) === 0, 'private_output_directory_required');
  for (const name of ['intent.json', 'result.json']) {
    try { await lstat(join(output, name)); gateError('fixture_queue_output_exists'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return output;
}

/** Pause only. Fresh owner quiescence review must happen after this command. */
export async function pauseFixtureQueue({ outputDir, manifestDir = join(root, 'infra/environments'), env = process.env, api, initialJournal }) {
  if (initialJournal !== undefined) {
    check(isInitialQueuePauseJournal(initialJournal), 'fixture_queue_initial_journal_required');
    const identity=initialPauseContext(env);
    check(isInitialQueuePauseJournal(initialJournal, identity.commit), 'fixture_queue_initial_journal_source_mismatch');
  }
  const { state } = await loadManifests(manifestDir, 'staging');
  const { accountId, token } = deploymentCredentials(env);
  const output = await privateOutput(outputDir);
  api ??= new CloudflareAPI(token);
  const operator = new RemoteOperations({ api, accountId, manifest: state });
  const before = await pausePreflight(operator, api);
  const queue = await inspectFixtureQueue({ api, accountId, state, allowUnknownPause: true });
  const initializeUnknown = queue.currentPaused === null;
  // A future protected runner may supply only the exact one-time initial
  // journal; it is not exposed by CLI or by the generic pause/resume path.
  if (initializeUnknown) check(isInitialQueuePauseJournal(initialJournal), 'fixture_queue_initial_journal_required');
  else check(initialJournal === undefined, 'fixture_queue_initial_journal_invalid');
  if (initializeUnknown) await initialPauseIdle(operator);
  const unchangedWorker = async () => {
    const current = await pausePreflight(operator, api);
    check(current.version === before.version && same(current.bindings, before.bindings), 'fixture_queue_worker_changed');
    if (initializeUnknown) await initialPauseIdle(operator);
  };
  await setFixtureQueueDeliveryInternal({ api, accountId, state, paused: true, expected: queue.stableConfig,
    recordIntent: async value => {
      const record = { ...value, workerVersion: before.version, quiescenceVerified: false };
      await writePrivateJSON(join(output, 'intent.json'), record);
      if (initialJournal) await initialJournal.recordIntent(record);
      await unchangedWorker();
    },
    recordResult: async value => {
      await unchangedWorker();
      const record = { ...value, workerVersion: before.version, quiescenceVerified: false };
      // After the effect, preserve the independent durable result before
      // creating its local convenience copy. The remote record is authoritative.
      if (initialJournal) await initialJournal.recordResult(record);
      await writePrivateJSON(join(output, 'result.json'), record);
    } }, initializeUnknown);
  return { paused: true, quiescenceVerified: false };
}

export function argumentsFor(argv) {
  check(argv[0] === 'pause', 'fixture_queue_pause_command_required');
  const options = {};
  for (let index = 1; index < argv.length; index++) {
    const key = argv[index];
    check(['--apply', '--environment', '--output-dir', '--manifest-dir'].includes(key) && !Object.hasOwn(options, key), 'fixture_queue_invalid_arguments');
    options[key] = key === '--apply' ? true : argv[++index];
    check(options[key] === true || (typeof options[key] === 'string' && options[key].length > 0 && !options[key].startsWith('--')), 'fixture_queue_invalid_arguments');
  }
  check(options['--apply'] === true && options['--environment'] === 'staging' && options['--output-dir'], 'fixture_queue_explicit_staging_apply_required');
  return options;
}
export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = argumentsFor(argv);
  console.log(JSON.stringify(await pauseFixtureQueue({ outputDir: args['--output-dir'], manifestDir: args['--manifest-dir'], env })));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { console.error(JSON.stringify({ ok: false, code: 'fixture_queue_pause_failed_review_private_intent_no_retry' })); process.exitCode = 1; });
}
