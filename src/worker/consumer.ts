import { TallymanRepository, type StoredOutcome } from '../db/repository';
import { buildLiveTask, collectLive, createFixtureTransport, credentialsValid, type ProviderCredentials, type ProviderJob, type ProviderResult } from '../provider';
import { reserveDeliveryOperations, recordExceptionalDeliveryOperations } from './dispatcher';
import { recoveryLocked, stagingBenchmarkExpired, validateEnvironment, type Env, type JobMessage } from './env';
import { lostHintAckId, lostHintDropId, publicationIdValid, type LostHintRecord } from '../db/lost-hint';
import type { QueueApiObservation } from './queue-api-observation';
import { observesFetch } from './fetch-workload';
import { emitQueueWorkload, queueWorkload, type QueueWorkloadKind } from './queue-workload';

export interface ConsumerOptions {
  now?: () => number;
  queueObservation?: QueueApiObservation;
  repository?: TallymanRepository;
  /** Test-only injection; production selects its transport solely from validated Env. */
  collect?: (job: ProviderJob) => Promise<ProviderResult>;
}

function isMessage(value: unknown): value is JobMessage {
  if (typeof value !== 'object' || value === null) return false;
  const body = value as Record<string, unknown>;
  return typeof body.jobId === 'string' && /^[A-Za-z0-9:_-]{1,512}$/.test(body.jobId)
    && typeof body.scanId === 'string' && /^[A-Za-z0-9:_-]{1,160}$/.test(body.scanId)
    && (body.version === 1 && Object.keys(body).length === 3 ||
      body.version === 2 && Object.keys(body).length === 4 && publicationIdValid(body.publicationId));
}

function storedOutcome(result: ProviderResult): StoredOutcome {
  const metadata = {
    ...(result.providerTaskId ? { providerTaskId: result.providerTaskId } : {}),
    ...(result.actualCostMicrousd !== null ? { providerCostMicrousd: result.actualCostMicrousd } : {}),
    ...(result.pauseCollection ? { pauseReason: result.pauseReason === 'credentials'
      ? 'provider_credentials' : result.pauseReason ?? 'provider_unknown' } : {}),
  };
  if (result.state !== 'succeeded') return { ...metadata, state: result.state, errorCode: result.errorCode };
  const observedAt = result.observedAt ? Math.floor(Date.parse(result.observedAt) / 1000) : Number.NaN;
  if (!Number.isSafeInteger(observedAt) || observedAt < 0 || !result.providerTaskId) {
    return { ...metadata, state: 'unknown', errorCode: 'invalid_response' };
  }
  return result.outcome === 'ranked'
    ? { ...metadata, state: 'succeeded', outcome: 'ranked', rank: result.rank, observedAt, providerTaskId: result.providerTaskId }
    : { ...metadata, state: 'succeeded', outcome: 'not_found', observedAt, providerTaskId: result.providerTaskId };
}

/** One provider operation maximum per invocation, even if queue settings drift. */
export async function consumeBatch(batch: MessageBatch<JobMessage>, env: Env, options: ConsumerOptions = {}): Promise<void> {
  validateEnvironment(env);
  const workload = queueWorkload(env, batch.messages.length);
  const observation = observesFetch(env) ? options.queueObservation : undefined;
  observation?.received(workload.batchSize);
  const clock = options.now ?? (() => Math.floor(Date.now() / 1000));
  const repository = options.repository ?? new TallymanRepository(env.DB);
  const [message, ...extra] = batch.messages;
  let acknowledged = false, deliveryReservationUnconfirmed = false;
  const invokeAck = (item: Message<JobMessage>): void => {
    observation?.ackAttempted(); item.ack(); observation?.ackReturned();
  };
  const invokeRetry = (item: Message<JobMessage>, delaySeconds: number): void => {
    observation?.retryAttempted(); item.retry({ delaySeconds }); observation?.retryReturned();
  };
  const ack = (kind: QueueWorkloadKind, completed: boolean, reason: string | null = null): void => {
    invokeAck(message!); acknowledged = true;
    workload.kind = kind; workload.completed = completed; workload.reason = reason;
  };
  const retry = (delaySeconds: number, reason: string): void => {
    if (!acknowledged) invokeRetry(message!, delaySeconds);
    workload.kind = acknowledged ? 'other_ack' : 'retry'; workload.completed = false; workload.reason = reason;
  };
  const expired = (): boolean => {
    if (!stagingBenchmarkExpired(env)) return false;
    if (!acknowledged) ack('other_ack', false, 'benchmark_expired');
    else { workload.kind = 'other_ack'; workload.completed = false; workload.reason = 'benchmark_expired'; }
    return true;
  };
  try {
    if (recoveryLocked(env) || stagingBenchmarkExpired(env)) {
      for (const item of batch.messages) invokeAck(item);
      workload.reason = recoveryLocked(env) ? 'recovery_locked' : 'benchmark_expired'; return;
    }
    if (!message) { workload.reason = 'empty_batch'; return; }
    // The native batch limit is 100. Impossible larger input cannot start
    // database/accounting or provider work and does not enter an extra loop.
    if (batch.messages.length > 100) { retry(120, 'invalid_batch_size'); return; }
    if (extra.length) {
      const accounted = await recordExceptionalDeliveryOperations(repository, extra.length, 'extra_batch', clock());
      // Some extras may already have received a retry if expiry is observed
      // during the loop. Acknowledge only the still-unhandled messages, never
      // issue a second Queue action for an already handled extra.
      for (let index = 0; index < extra.length; index++) {
        if (expired()) {
          for (const item of extra.slice(index)) invokeAck(item);
          return;
        }
        invokeRetry(extra[index]!, 60);
      }
      if (expired()) return;
      if (!accounted) { ack('other_ack', false, 'extra_batch_accounting_unconfirmed'); return; }
    }
    if (expired()) return;
    if (!isMessage(message.body)) {
      const accounted = await recordExceptionalDeliveryOperations(repository, 1, 'invalid_message', clock());
      if (expired()) return;
      ack('other_ack', false, accounted ? 'invalid_message' : 'invalid_message_accounting_unconfirmed'); return;
    }
    const body = message.body, publicationId = body.version === 2 ? body.publicationId : null;
    workload.jobId = body.jobId; workload.scanId = body.scanId; workload.publicationId = publicationId;
    if (expired()) return;
    try { workload.deliveryId = await reserveDeliveryOperations(repository, body.jobId, clock(), publicationId); }
    catch { deliveryReservationUnconfirmed = true; throw new Error('delivery_reservation_unconfirmed'); }
    if (expired()) return;
    if (!workload.deliveryId) {
      // Only the confirmed zero-row normal reservation can reach this path.
      const accounted = await recordExceptionalDeliveryOperations(repository, 1, 'delivery_budget', clock());
      if (expired()) return;
      ack('other_ack', false, accounted ? 'delivery_budget' : 'delivery_budget_accounting_unconfirmed'); return;
    }
    const existing = await repository.getJob(body.jobId);
    if (expired()) return;
    if (!existing || existing.scan_id !== body.scanId) { ack('other_ack', false, 'missing_or_mismatched_job'); return; }
    const suppress = async (record: LostHintRecord | null): Promise<boolean> => {
      if (!record) return false;
      workload.armId = record.id;
      if (publicationId !== null && publicationId !== record.arm.publicationId) return false;
      if (publicationId === null) { ack('suppressed_legacy_ack', false, 'legacy_armed_job'); return true; }
      // Suppression has no expiry/profile condition. Only creating new fault evidence is restricted.
      const eligible = env.ENVIRONMENT === 'staging' && env.PROVIDER_MODE === 'fixture' && env.FIXTURE_SCENARIO === 'oversized' &&
        env.SCANS_ENABLED === 'true' && env.APPLICATION_VERSION === record.arm.commit && record.arm.scanId === body.scanId &&
        Number(env.STAGING_BENCHMARK_UNTIL) >= record.arm.until && clock() >= record.arm.armedAt && clock() < record.arm.until;
      if (!eligible) { ack('suppressed_original_ack', true); return true; }
      if (expired()) return true;
      let drop;
      try { drop = await repository.beginLostHintDrop(record, workload.deliveryId!, crypto.randomUUID(), clock()); }
      catch { ack('other_ack', false, 'drop_intent_unverified'); return true; }
      if (expired()) return true;
      if (!drop) { ack('suppressed_original_ack', true); return true; }
      workload.dropId = lostHintDropId(record.id);
      // ack has no remote receipt. Never treat the intent alone as acknowledgement evidence.
      ack('other_ack', false, 'post_ack_pending_unverified');
      if (expired()) return true;
      let observed = false;
      try { observed = await repository.recordLostHintAck(record, drop, clock()); } catch { /* The ack cannot be rolled back. */ }
      if (expired()) return true;
      if (observed) { workload.ackId = lostHintAckId(record.id); workload.kind = 'loss_probe_ack'; workload.completed = true; workload.reason = null; }
      return true;
    };
    if (env.ENVIRONMENT === 'staging') {
      const arm = await repository.getLostHintArm(body.jobId);
      if (expired()) return;
      if (await suppress(arm)) return;
    }
    if (['succeeded', 'failed', 'unknown', 'cancelled'].includes(existing.state)) { ack('terminal_ack', true); return; }
    if (existing.state === 'request_started') { retry(120, 'paid_intent_in_progress'); return; }
    if (existing.state === 'claimed') { retry(65, 'claim_in_progress'); return; }
    if (env.SCANS_ENABLED !== 'true') { ack('other_ack', false, 'collection_disabled'); return; }
    const token = crypto.randomUUID();
    if (expired()) return;
    const claimed = env.ENVIRONMENT === 'staging'
      ? await repository.claimPublishedJob(body.jobId, token, clock(), publicationId)
      : await repository.claimJob(body.jobId, token, clock());
    if (expired()) return;
    if (!claimed) {
      // An arm may have won after our earlier read. Its original must still be ack-only.
      if (env.ENVIRONMENT === 'staging') {
        const arm = await repository.getLostHintArm(body.jobId);
        if (expired()) return;
        if (await suppress(arm)) return;
      }
      retry(65, 'claim_unavailable'); return;
    }
    const input = await repository.loadJobInput(body.jobId);
    if (expired()) return;
    if (!input) { retry(65, 'job_input_unavailable'); return; }
    const job: ProviderJob = {
      jobId: body.jobId, attemptId: token, keyword: input.keyword, target: input.config.business.target,
      latitude: input.latitude, longitude: input.longitude, languageCode: input.config.search.languageCode,
      device: input.config.search.device, os: input.config.search.os, zoom: input.config.search.zoom,
      reservationMicrousd: input.config.limits.reservationPerJobMicrousd,
    };
    buildLiveTask(job); // Validate before the irreversible paid-intent boundary.
    const credentials: ProviderCredentials = env.PROVIDER_MODE === 'fixture'
      ? { login: 'synthetic-fixture', password: 'synthetic-fixture-only' }
      : env.DATAFORSEO_APIKEY_BASE64 ? { apiKeyBase64: env.DATAFORSEO_APIKEY_BASE64 }
      : { login: env.DATAFORSEO_LOGIN ?? '', password: env.DATAFORSEO_PASSWORD ?? '' };
    if (!credentialsValid(credentials)) {
      await repository.setPaused(true, 'Provider credentials unavailable', clock()); ack('other_ack', false, 'credentials_unavailable'); return;
    }
    if (expired()) return;
    await repository.db.prepare("UPDATE scans SET state='running' WHERE id=? AND state='planned'").bind(body.scanId).run();
    if (expired()) return;
    const intent = await repository.startPaidAttempt(body.jobId, token, clock(), env.SCANS_ENABLED === 'true');
    if (expired()) return;
    if (!intent) { ack('other_ack', false, 'paid_intent_denied'); return; }
    workload.attemptId = token;
    let result: ProviderResult;
    try {
      if (!options.collect) workload.providerCalls = 1;
      result = options.collect ? await options.collect(job) : await collectLive(job, {
        credentials,
        ...(env.PROVIDER_MODE === 'fixture' ? { fetch: createFixtureTransport(job, env.FIXTURE_SCENARIO) } : {}),
        maxResponseBytes: input.config.limits.maxProviderResponseBytes,
        timeoutMs: input.config.limits.providerTimeoutSeconds * 1000,
      });
    } catch {
      result = {
        state: 'unknown', outcome: null, rank: null, errorCode: 'transport_error',
        providerTaskId: null, providerStatusCode: null, observedAt: null, actualCostMicrousd: null,
        organicCount: 0, pauseCollection: false, pauseReason: null,
      };
    }
    workload.resultState = result.state; workload.errorCode = result.errorCode;
    if (expired()) return;
    const saved = await repository.recordOutcome(body.jobId, token, storedOutcome(result), clock());
    workload.outcomeSaved = saved;
    if (expired()) return;
    if (!saved) {
      const current = await repository.getJob(body.jobId);
      if (expired()) return;
      if (!current || !['succeeded', 'failed', 'unknown', 'cancelled'].includes(current.state)) {
        retry(120, 'result_unconfirmed'); return;
      }
    }
    ack(saved && !options.collect ? 'provider_result' : 'other_ack', saved && !options.collect,
      !saved ? 'result_unconfirmed' : options.collect ? 'test_injected_transport' : null);
  } catch {
    // A failed/ambiguous DB acknowledgement never authorizes a provider replay.
    if (message && !expired()) retry(120, deliveryReservationUnconfirmed ? 'delivery_reservation_unconfirmed' : 'consumer_error');
  } finally { emitQueueWorkload(env, workload); }
}
