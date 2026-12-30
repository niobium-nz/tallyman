import { isCid, parseLosslessCidJson } from './json.ts';
import type {
  LiveOptions, LiveTask, PauseReason, ProviderErrorCode, ProviderJob, ProviderResult,
} from './types';

export const LIVE_ENDPOINT = 'https://api.dataforseo.com/v3/serp/google/maps/live/advanced';
export const MAX_RESPONSE_BYTES = 1_048_576;
export const PROVIDER_TIMEOUT_MS = 20_000;
export const PARSER_VERSION = 1;

type JsonObject = Record<string, unknown>;
type Provenance = Pick<ProviderResult,
  'providerTaskId' | 'providerStatusCode' | 'observedAt' | 'actualCostMicrousd'
  | 'organicCount' | 'pauseCollection' | 'pauseReason'>;

const emptyProvenance = (): Provenance => ({
  providerTaskId: null, providerStatusCode: null, observedAt: null,
  actualCostMicrousd: null, organicCount: 0, pauseCollection: false, pauseReason: null,
});

const object = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const safeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value);
const positiveRank = (value: unknown): value is number =>
  safeInteger(value) && value >= 1 && value <= 100;

function failure(errorCode: ProviderErrorCode, state: 'failed' | 'unknown' = 'failed',
  provenance: Partial<Provenance> = {}): ProviderResult {
  return { ...emptyProvenance(), ...provenance, state, outcome: null, rank: null, errorCode };
}

function validJob(job: ProviderJob): boolean {
  return object(job) && typeof job.jobId === 'string' && /^[A-Za-z0-9:_-]{1,512}$/.test(job.jobId)
    && typeof job.attemptId === 'string' && /^[A-Za-z0-9:_-]{1,100}$/.test(job.attemptId)
    && typeof job.keyword === 'string' && [...job.keyword].length <= 100 && job.keyword.trim().length > 0
    && !/[\u0000-\u001f\u007f]/.test(job.keyword)
    && object(job.target) && ((job.target.kind === 'cid' && isCid(job.target.value))
      || (job.target.kind === 'place_id' && typeof job.target.value === 'string'
        && /^[A-Za-z0-9_-]{1,255}$/.test(job.target.value)))
    && Number.isFinite(job.latitude) && Math.abs(job.latitude) <= 90
    && Number.isFinite(job.longitude) && Math.abs(job.longitude) <= 180
    && typeof job.languageCode === 'string' && /^[A-Za-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test(job.languageCode)
    && safeInteger(job.zoom) && job.zoom >= 3 && job.zoom <= 21
    && ((job.device === 'desktop' && (job.os === 'windows' || job.os === 'macos'))
      || (job.device === 'mobile' && (job.os === 'android' || job.os === 'ios')))
    && safeInteger(job.reservationMicrousd) && job.reservationMicrousd > 0;
}

/** The API decodes percent tokens and treats a literal + as a space. */
export function buildLiveTask(job: ProviderJob): LiveTask {
  if (!validJob(job)) throw new TypeError('Invalid provider job');
  return {
    keyword: job.keyword.replaceAll('%', '%25').replaceAll('+', '%2B'),
    location_coordinate: `${job.latitude.toFixed(7)},${job.longitude.toFixed(7)},${job.zoom}z`,
    language_code: job.languageCode, device: job.device, os: job.os,
    depth: 100, search_this_area: true, search_places: false,
    tag: `tallyman:${job.jobId.slice(0, 255 - 10 - job.attemptId.length)}:${job.attemptId}`,
  };
}

function costMicrousd(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  // Round upward if a provider introduces sub-micro-USD precision.
  const cost = Math.ceil(value * 1_000_000);
  return Number.isSafeInteger(cost) ? cost : null;
}

function pauseForCode(code: number): PauseReason | null {
  if ([40100, 40104, 40201, 40204, 40207].includes(code)) return 'credentials';
  if ([40200, 40203, 40205, 40206].includes(code)) return 'provider_budget';
  return null;
}

function providerFailure(code: number, provenance: Provenance): ProviderResult {
  const reason = pauseForCode(code) ?? provenance.pauseReason;
  return failure('provider_error', code >= 50000 || code === 40601 || code === 40602 ? 'unknown' : 'failed', {
    ...provenance, providerStatusCode: code, pauseCollection: reason !== null, pauseReason: reason,
  });
}

function observedTime(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?: \+00:00|Z)$/.exec(value);
  if (!match) return null;
  const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.000Z`;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) && date.toISOString() === iso ? iso : null;
}

function echoedSettingsMatch(data: unknown, task: LiveTask, job: ProviderJob): boolean {
  if (data === undefined) return true;
  if (!object(data)) return false;
  for (const [key, expected] of Object.entries(task)) {
    if (!(key in data)) continue;
    if (key === 'keyword' && (data[key] === expected || data[key] === job.keyword)) continue;
    if (key === 'location_coordinate' && typeof data[key] === 'string') {
      const parts = data[key].split(',');
      if (parts.length !== 3 || !/^-?\d+(?:\.\d{1,7})?$/.test(parts[0]!)
          || !/^-?\d+(?:\.\d{1,7})?$/.test(parts[1]!) || parts[2] !== `${job.zoom}z`
          || Number(parts[0]).toFixed(7) !== job.latitude.toFixed(7)
          || Number(parts[1]).toFixed(7) !== job.longitude.toFixed(7)) return false;
      continue;
    }
    if (data[key] !== expected) return false;
  }
  return (!('se' in data) || data.se === 'google')
    && (!('se_type' in data) || data.se_type === 'maps')
    && (!('function' in data) || data.function === 'live');
}

/** Pure bounded parser; this function never invokes the provider. */
export function parseLiveResponse(text: string, job: ProviderJob): ProviderResult {
  if (!validJob(job)) return failure('invalid_request');
  if (text.length > MAX_RESPONSE_BYTES || new TextEncoder().encode(text).byteLength > MAX_RESPONSE_BYTES) {
    return failure('response_too_large', 'unknown');
  }
  return parseBoundedLiveResponse(text, job);
}

/** The streaming caller has already checked decoded body bytes. */
function parseBoundedLiveResponse(text: string, job: ProviderJob): ProviderResult {
  let raw: unknown;
  try { raw = parseLosslessCidJson(text); }
  catch { return failure('invalid_response', 'unknown'); }
  if (!object(raw) || !safeInteger(raw.status_code)) return failure('invalid_response', 'unknown');

  const provenance = emptyProvenance();
  const outerCost = costMicrousd(raw.cost);
  provenance.actualCostMicrousd = outerCost;
  if (outerCost !== null && outerCost > job.reservationMicrousd) {
    provenance.pauseCollection = true; provenance.pauseReason = 'unexpected_cost';
  }
  if (raw.status_code !== 20000) return providerFailure(raw.status_code, provenance);
  if (raw.tasks_count !== 1 || !Array.isArray(raw.tasks) || raw.tasks.length !== 1 || !object(raw.tasks[0])) {
    return failure('invalid_response', 'unknown', provenance);
  }
  const task = raw.tasks[0];
  if (typeof task.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(task.id)) provenance.providerTaskId = task.id;
  const taskCost = costMicrousd(task.cost);
  if (taskCost !== null) provenance.actualCostMicrousd = Math.max(taskCost, outerCost ?? 0);
  if (provenance.actualCostMicrousd !== null && provenance.actualCostMicrousd > job.reservationMicrousd) {
    provenance.pauseCollection = true; provenance.pauseReason = 'unexpected_cost';
  }
  if (!safeInteger(task.status_code)) return failure('invalid_response', 'unknown', provenance);
  provenance.providerStatusCode = task.status_code;
  if (task.status_code !== 20000) return providerFailure(task.status_code, provenance);
  if (raw.tasks_error !== 0 || !provenance.providerTaskId || taskCost === null
      || (raw.cost !== undefined && outerCost !== taskCost)
      || task.result_count !== 1 || !Array.isArray(task.result) || task.result.length !== 1
      || !object(task.result[0])) return failure('invalid_response', 'unknown', provenance);
  if (!echoedSettingsMatch(task.data, buildLiveTask(job), job)) {
    return failure('unexpected_response', 'unknown', provenance);
  }
  const result = task.result[0];
  provenance.observedAt = observedTime(result.datetime);
  if (!provenance.observedAt || result.type !== 'maps' || !Array.isArray(result.items)
      // Paid entries may coexist with the requested organic depth. Their count
      // is independently bounded; valid organic rank groups remain 1..100.
      || result.items.length > 200 || result.items_count !== result.items.length) {
    return failure('invalid_response', 'unknown', provenance);
  }
  if ((result.keyword !== undefined && result.keyword !== job.keyword)
      || (result.language_code !== undefined && result.language_code !== job.languageCode)) {
    return failure('unexpected_response', 'unknown', provenance);
  }
  if (result.spell !== undefined && result.spell !== null) return failure('search_corrected', 'failed', provenance);

  const ranks = new Set<number>();
  const targetRanks: number[] = [];
  let missingIdentity = false;
  for (const item of result.items) {
    if (!object(item)) return failure('invalid_response', 'unknown', provenance);
    if (item.type === 'maps_paid_item') continue;
    if (item.type !== 'maps_search') return failure('invalid_response', 'unknown', provenance);
    provenance.organicCount++;
    if (!positiveRank(item.rank_group) || ranks.has(item.rank_group)) {
      return failure('invalid_ranks', 'failed', provenance);
    }
    ranks.add(item.rank_group);
    if ((item.place_id !== undefined && item.place_id !== null
          && (typeof item.place_id !== 'string' || !/^[A-Za-z0-9_-]{1,255}$/.test(item.place_id)))
        || (item.cid !== undefined && item.cid !== null && !isCid(item.cid))) {
      return failure('invalid_response', 'unknown', provenance);
    }
    const identity = job.target.kind === 'place_id' ? item.place_id : item.cid;
    if ((identity === undefined || identity === null) && item.rank_group <= 20) missingIdentity = true;
    if (identity === job.target.value) targetRanks.push(item.rank_group);
  }
  if (targetRanks.length > 1) return failure('identity_conflict', 'failed', provenance);
  if (targetRanks.length === 1) {
    const rank = targetRanks[0]!;
    return rank <= 20
      ? { ...provenance, state: 'succeeded', outcome: 'ranked', rank, errorCode: null }
      : { ...provenance, state: 'succeeded', outcome: 'not_found', rank: null, errorCode: null };
  }
  if (missingIdentity) return failure('incomplete_identity', 'failed', provenance);
  for (let rank = 1; rank <= 20; rank++) {
    if (!ranks.has(rank)) return failure('insufficient_depth', 'failed', provenance);
  }
  return { ...provenance, state: 'succeeded', outcome: 'not_found', rank: null, errorCode: null };
}

class OversizeResponse extends Error {}

async function readBoundedBody(response: Response, signal: AbortSignal, maxBytes: number): Promise<string> {
  if (!response.body) throw new TypeError('Missing response body');
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const pieces: string[] = [];
  let bytes = 0;
  try {
    while (true) {
      if (signal.aborted) throw new TypeError('Request aborted');
      const next = await reader.read();
      if (signal.aborted) throw new TypeError('Request aborted');
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maxBytes) throw new OversizeResponse();
      pieces.push(decoder.decode(next.value, { stream: true }));
    }
    pieces.push(decoder.decode());
    return pieces.join('');
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

function authorization(credentials: LiveOptions['credentials']): string | null {
  if (object(credentials) && 'apiKeyBase64' in credentials) {
    const value = credentials.apiKeyBase64;
    if (typeof value !== 'string' || value.length > 4096 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
    try {
      const decoded = atob(value);
      const separator = decoded.indexOf(':');
      if (separator < 1 || separator === decoded.length - 1 || /[\u0000-\u001f\u007f]/.test(decoded)) return null;
      return `Basic ${value}`;
    } catch { return null; }
  }
  if (!object(credentials) || typeof credentials.login !== 'string' || typeof credentials.password !== 'string'
      || credentials.login.length < 1 || credentials.login.length > 512 || credentials.login.includes(':')
      || credentials.password.length < 1 || credentials.password.length > 512
      || /[\u0000-\u001f\u007f]/.test(credentials.login + credentials.password)) return null;
  const bytes = new TextEncoder().encode(`${credentials.login}:${credentials.password}`);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

/** Validate configuration before recording a paid intent; never return credentials to callers. */
export const credentialsValid = (credentials: LiveOptions['credentials']): boolean => authorization(credentials) !== null;

/**
 * Call only after the durable ledger commits paid intent and its reservation.
 * This transport performs exactly one fetch and never automatically retries.
 */
export async function collectLive(job: ProviderJob, options: LiveOptions): Promise<ProviderResult> {
  if (!validJob(job)) return failure('invalid_request');
  const maxBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  const timeoutMs = options.timeoutMs ?? PROVIDER_TIMEOUT_MS;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_RESPONSE_BYTES
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > PROVIDER_TIMEOUT_MS) {
    return failure('invalid_request');
  }
  const auth = authorization(options.credentials);
  if (!auth) return failure('invalid_credentials', 'failed', { pauseCollection: true, pauseReason: 'credentials' });
  const controller = new AbortController();
  let timedOut = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<ProviderResult>((resolve) => {
    timeout = setTimeout(() => {
      timedOut = true; controller.abort(); resolve(failure('timeout', 'unknown'));
    }, timeoutMs);
  });
  const operation = (async (): Promise<ProviderResult> => {
    try {
      const response = await (options.fetch ?? globalThis.fetch)(LIVE_ENDPOINT, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { Authorization: auth, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify([buildLiveTask(job)]),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        const reason: PauseReason | null = response.status === 401 || response.status === 403
          ? 'credentials' : response.status === 402 ? 'provider_budget' : null;
        return failure('http_error', response.status >= 500 || response.status < 400 ? 'unknown' : 'failed', {
          pauseCollection: reason !== null, pauseReason: reason,
        });
      }
      const body = await readBoundedBody(response, controller.signal, maxBytes);
      return parseBoundedLiveResponse(body, job);
    } catch (error) {
      if (timedOut) return failure('timeout', 'unknown');
      if (error instanceof OversizeResponse) return failure('response_too_large', 'unknown');
      return failure('transport_error', 'unknown');
    }
  })();
  try { return await Promise.race([operation, deadline]); }
  finally { clearTimeout(timeout); }
}

/** Sandbox is only exported to the trusted integration runner, not the Worker provider barrel. */
export const SANDBOX_ENDPOINT = 'https://sandbox.dataforseo.com/v3/serp/google/maps/live/advanced';
type SandboxFailure = 'invalid_environment' | 'invalid_credentials' | 'http_error' | 'transport_error' |
  'timeout' | 'response_too_large' | 'invalid_sample' | 'reported_nonzero_cost';
export type SandboxProbeResult =
  | { mode: 'sandbox'; sampleOnly: true; ok: true; schema: 'maps_sample'; reportedZeroCost: true }
  | { mode: 'sandbox'; sampleOnly: true; ok: false; error: SandboxFailure };
const sandboxFailure = (error: SandboxFailure): SandboxProbeResult => ({
  mode: 'sandbox', sampleOnly: true, ok: false, error,
});

function sampleResult(text: string): SandboxProbeResult {
  let raw: unknown;
  try { raw = parseLosslessCidJson(text); }
  catch { return sandboxFailure('invalid_sample'); }
  if (!object(raw) || raw.status_code !== 20000 || raw.tasks_count !== 1 ||
      raw.tasks_error !== 0 || !Array.isArray(raw.tasks) || raw.tasks.length !== 1 || !object(raw.tasks[0]))
    return sandboxFailure('invalid_sample');
  const task = raw.tasks[0];
  // The sandbox response is dummy data, including any reported pricing.
  // Fail closed on absent or nonzero cost; never book or infer an actual charge.
  if (typeof raw.cost !== 'number' || !Number.isFinite(raw.cost) ||
      typeof task.cost !== 'number' || !Number.isFinite(task.cost)) return sandboxFailure('invalid_sample');
  if (raw.cost !== 0 || task.cost !== 0) return sandboxFailure('reported_nonzero_cost');
  const path = ['v3', 'serp', 'google', 'maps', 'live', 'advanced'];
  if ('path' in task && (!Array.isArray(task.path) || task.path.length !== path.length ||
      !path.every((part, i) => task.path instanceof Array && task.path[i] === part))) return sandboxFailure('invalid_sample');
  if (task.status_code !== 20000 || typeof task.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(task.id) ||
      task.result_count !== 1 || !Array.isArray(task.result) || task.result.length !== 1 || !object(task.result[0]))
    return sandboxFailure('invalid_sample');
  const result = task.result[0];
  // The service returns generic responses. Do not match customer identity,
  // echoed coordinates or real ranking semantics to a sandbox sample.
  if (result.type !== 'maps' || !Array.isArray(result.items) || result.items.length < 1 ||
      result.items.length > 200 || result.items_count !== result.items.length ||
      !result.items.every(item => object(item) && (item.type === 'maps_search' || item.type === 'maps_paid_item')))
    return sandboxFailure('invalid_sample');
  return { mode: 'sandbox', sampleOnly: true, ok: true, schema: 'maps_sample', reportedZeroCost: true };
}

/** One external non-production schema probe. No caller-supplied request or host,
 * no fallback or retries, no ProviderResult/paid-intent ledger or ranking output.
 * The ordinary API credential may also authorize live calls: use only from an
 * isolated trusted integration runner, never a Worker or untrusted CI job.
 */
export async function probeSandbox(environment: string, credentials: LiveOptions['credentials'],
  fetcher: typeof globalThis.fetch = globalThis.fetch): Promise<SandboxProbeResult> {
  if (environment !== 'local' && environment !== 'staging') return sandboxFailure('invalid_environment');
  const auth = authorization(credentials);
  if (!auth) return sandboxFailure('invalid_credentials');
  const job: ProviderJob = {
    jobId: 'sandbox-schema-check', attemptId: 'sample-1', keyword: 'synthetic schema test example',
    target: { kind: 'place_id', value: 'synthetic-nonexistent-target' }, latitude: 0, longitude: 0,
    zoom: 10, languageCode: 'en', device: 'desktop', os: 'windows', reservationMicrousd: 1,
  };
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const deadline = new Promise<SandboxProbeResult>(resolve => {
    timeout = setTimeout(() => {
      timedOut = true; controller.abort(); resolve(sandboxFailure('timeout'));
    }, PROVIDER_TIMEOUT_MS);
  });
  const operation = (async (): Promise<SandboxProbeResult> => {
    try {
      const response = await fetcher(SANDBOX_ENDPOINT, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { Authorization: auth, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify([buildLiveTask(job)]),
      });
      // Native fetch rejects redirects. An injected or unusual transport must
      // not silently accept a redirected or different URL either.
      if (!response.ok || response.redirected || (response.url !== '' && response.url !== SANDBOX_ENDPOINT)) {
        void response.body?.cancel().catch(() => undefined);
        return sandboxFailure('http_error');
      }
      return sampleResult(await readBoundedBody(response, controller.signal, MAX_RESPONSE_BYTES));
    } catch (error) {
      if (timedOut) return sandboxFailure('timeout');
      if (error instanceof OversizeResponse) return sandboxFailure('response_too_large');
      return sandboxFailure('transport_error');
    }
  })();
  try { return await Promise.race([operation, deadline]); }
  finally { clearTimeout(timeout); }
}
