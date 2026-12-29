import { TallymanRepository, type StoredOutcome } from '../db/repository';
import { buildLiveTask, collectLive, createFixtureTransport, credentialsValid, type ProviderCredentials, type ProviderJob, type ProviderResult } from '../provider';
import { reserveDeliveryOperations } from './dispatcher';
import { recoveryLocked, stagingBenchmarkExpired, validateEnvironment, type Env, type JobMessage } from './env';

export interface ConsumerOptions {
  now?: () => number;
  repository?: TallymanRepository;
  /** Test-only injection; production selects its transport solely from validated Env. */
  collect?: (job: ProviderJob) => Promise<ProviderResult>;
}

function isMessage(value: unknown): value is JobMessage {
  if (typeof value !== 'object' || value === null) return false;
  const body = value as Partial<JobMessage>;
  return body.version === 1 && typeof body.jobId === 'string' && /^[A-Za-z0-9:_-]{1,512}$/.test(body.jobId)
    && typeof body.scanId === 'string' && /^[A-Za-z0-9:_-]{1,160}$/.test(body.scanId);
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
  if (recoveryLocked(env) || stagingBenchmarkExpired(env)) {
    for (const message of batch.messages) message.ack();
    return;
  }
  const clock = options.now ?? (() => Math.floor(Date.now() / 1000));
  const repository = options.repository ?? new TallymanRepository(env.DB);
  const [message, ...extra] = batch.messages;
  for (const item of extra) item.retry({ delaySeconds: 60 });
  if (!message) return;
  const now = clock();
  if (!isMessage(message.body)) { message.ack(); return; }
  const body = message.body;
  try {
    if (stagingBenchmarkExpired(env)) { message.ack(); return; }
    if (!await reserveDeliveryOperations(repository, body.jobId, now)) { message.ack(); return; }
    if (stagingBenchmarkExpired(env)) { message.ack(); return; }
    const existing = await repository.getJob(body.jobId);
    if (stagingBenchmarkExpired(env)) { message.ack(); return; }
    if (!existing || existing.scan_id !== body.scanId) { message.ack(); return; }
    if (['succeeded', 'failed', 'unknown', 'cancelled'].includes(existing.state)) { message.ack(); return; }
    if (existing.state === 'request_started') { message.retry({ delaySeconds: 120 }); return; }
    if (existing.state === 'claimed') { message.retry({ delaySeconds: 65 }); return; }
    if (env.SCANS_ENABLED !== 'true') { message.ack(); return; }
    const token = crypto.randomUUID();
    if (stagingBenchmarkExpired(env)) { message.ack(); return; }
    const claimed = await repository.claimJob(body.jobId, token, now);
    if (stagingBenchmarkExpired(env)) { message.ack(); return; }
    if (!claimed) { message.retry({ delaySeconds: 65 }); return; }
    const input = await repository.loadJobInput(body.jobId);
    if (stagingBenchmarkExpired(env)) { message.ack(); return; }
    if (!input) { message.retry({ delaySeconds: 65 }); return; }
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
      await repository.setPaused(true, 'Provider credentials unavailable', clock()); message.ack(); return;
    }
    if (stagingBenchmarkExpired(env)) { message.ack(); return; }
    await repository.db.prepare("UPDATE scans SET state='running' WHERE id=? AND state='planned'").bind(body.scanId).run();
    if (stagingBenchmarkExpired(env)) { message.ack(); return; }
    const intent = await repository.startPaidAttempt(body.jobId, token, clock(), env.SCANS_ENABLED === 'true');
    if (stagingBenchmarkExpired(env)) { message.ack(); return; }
    if (!intent) { message.ack(); return; }
    let result: ProviderResult;
    try {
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
    if (stagingBenchmarkExpired(env)) { message.ack(); return; }
    const saved = await repository.recordOutcome(body.jobId, token, storedOutcome(result), clock());
    if (stagingBenchmarkExpired(env)) { message.ack(); return; }
    if (!saved) {
      const current = await repository.getJob(body.jobId);
      if (stagingBenchmarkExpired(env)) { message.ack(); return; }
      if (!current || !['succeeded', 'failed', 'unknown', 'cancelled'].includes(current.state)) {
        message.retry({ delaySeconds: 120 }); return;
      }
    }
    message.ack();
  } catch {
    // A failed/ambiguous DB acknowledgement never authorizes a provider replay.
    if (stagingBenchmarkExpired(env)) message.ack();
    else message.retry({ delaySeconds: 120 });
  }
}
