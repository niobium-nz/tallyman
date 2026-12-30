// Shared exact read-only Queue snapshot, without importing private journals.
import { ownedConsumer, comparableConsumer } from '../infra/queue-consumer.mjs';
import { validateManifest } from '../infra/reconcile.mjs';
import { gateError } from './private-files.mjs';
const check=(v,code)=>{if(!v)gateError(code);};
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const SETTINGS = Object.freeze({ batch_size: 1, max_concurrency: 2, max_retries: 3, max_wait_time_ms: 1000, retry_delay: 60 });
export function canonical(value, depth = 0) {
  check(depth <= 12, 'fixture_queue_invalid_metadata');
  if (Array.isArray(value)) return value.map(item => canonical(item, depth + 1));
  if (object(value)) return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => [key, canonical(item, depth + 1)]));
  check(value === null || typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value)), 'fixture_queue_invalid_metadata');
  return value;
}
export const same = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
// Only documented, read-only timestamps may change during the PATCH.
const configuration = value => Object.fromEntries(Object.entries(value)
  .filter(([key]) => !['created_on', 'modified_on'].includes(key)));
export function ownedState(state, accountId) {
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
