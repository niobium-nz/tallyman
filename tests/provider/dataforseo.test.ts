import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildLiveTask, collectFixture, collectLive, createFixtureTransport, LIVE_ENDPOINT, MAX_RESPONSE_BYTES,
  parseLiveResponse, PROVIDER_TIMEOUT_MS,
} from '../../src/provider';
import type { ProviderJob } from '../../src/provider';

const job: ProviderJob = {
  jobId: 'synthetic-job-1', attemptId: 'attempt-1', keyword: 'dumplings',
  target: { kind: 'place_id', value: 'synthetic-target-place' },
  latitude: -36.9088077, longitude: 174.7559719,
  languageCode: 'en', device: 'desktop', os: 'windows', zoom: 17,
  reservationMicrousd: 2500,
};
const credentials = { login: 'fixture-login', password: 'fixture-password' };
const organic = (rank: number, placeId = `synthetic-place-${rank}`) => ({
  type: 'maps_search', rank_group: rank, rank_absolute: rank + 3,
  place_id: placeId, cid: String(10_000 + rank),
});
const fullGrid = () => Array.from({ length: 20 }, (_, i) => organic(i + 1));
const document = (items: unknown[], input = job) => ({
  status_code: 20000, tasks_count: 1, tasks_error: 0, cost: 0.002,
  tasks: [{
    id: 'synthetic-provider-task', status_code: 20000, cost: 0.002,
    data: buildLiveTask(input), result_count: 1,
    result: [{
      type: 'maps', keyword: input.keyword, language_code: input.languageCode,
      datetime: '2027-01-06 00:00:00 +00:00', spell: null,
      items_count: items.length, items,
    }],
  }],
});
const parseItems = (items: unknown[], input = job) => parseLiveResponse(JSON.stringify(document(items, input)), input);
const transport = (response: Response) => vi.fn<typeof fetch>().mockResolvedValue(response);

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('fixed request contract', () => {
  it('pins the one-unit request and encodes literal percent and plus without altering Unicode', () => {
    const task = buildLiveTask({ ...job, keyword: '包子 + 50% deal' });
    expect(task).toEqual({
      keyword: '包子 %2B 50%25 deal', location_coordinate: '-36.9088077,174.7559719,17z',
      language_code: 'en', device: 'desktop', os: 'windows', depth: 100,
      search_this_area: true, search_places: false, tag: 'tallyman:synthetic-job-1:attempt-1',
    });
    expect(task).not.toHaveProperty('calculate_rectangles');
  });

  it('rejects unsafe numeric target IDs before transport', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const invalid = { ...job, target: { kind: 'cid', value: 11400809443112171936 } } as unknown as ProviderJob;
    expect(await collectLive(invalid, { credentials, fetch })).toMatchObject({ state: 'failed', errorCode: 'invalid_request' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('bounds a long job tag while preserving its complete unique attempt ID', () => {
    const task = buildLiveTask({ ...job, jobId: 'j'.repeat(400) });
    expect(task.tag).toHaveLength(255);
    expect(task.tag.endsWith(`:${job.attemptId}`)).toBe(true);
  });

  it.each([
    { zoom: 22 }, { latitude: 91 }, { keyword: '' }, { reservationMicrousd: 0 },
    { device: 'desktop', os: 'android' }, { jobId: 'contains whitespace' },
  ])('rejects invalid job settings %j', (change) => {
    expect(() => buildLiveTask({ ...job, ...change } as ProviderJob)).toThrow('Invalid provider job');
  });
});

describe('organic rank and result quality', () => {
  it('ignores a target advertisement and uses organic group rank rather than absolute rank', () => {
    const items = [
      { type: 'maps_paid_item', rank_group: 1, rank_absolute: 1, place_id: job.target.value },
      organic(1), organic(2), organic(3, job.target.value),
    ];
    expect(parseItems(items)).toMatchObject({ state: 'succeeded', outcome: 'ranked', rank: 3, organicCount: 3 });
  });

  it('accepts100 organic entries with additional paid entries within the byte envelope', () => {
    const items = [
      { type: 'maps_paid_item', rank_group: 1, place_id: job.target.value },
      ...Array.from({ length: 100 }, (_, index) => organic(index + 1)),
    ];
    expect(parseItems(items)).toMatchObject({ state: 'succeeded', outcome: 'not_found', organicCount: 100 });
  });

  it.each([1, 3, 10, 20])('preserves an observed rank %s in a short result', (rank) => {
    expect(parseItems([organic(rank, job.target.value)])).toMatchObject({ outcome: 'ranked', rank });
  });

  it('censors a directly observed organic rank beyond 20', () => {
    expect(parseItems([organic(35, job.target.value)])).toMatchObject({ state: 'succeeded', outcome: 'not_found', rank: null });
  });

  it('requires complete ranks 1 through 20 for target absence', () => {
    expect(parseItems(fullGrid())).toMatchObject({ state: 'succeeded', outcome: 'not_found', rank: null });
    expect(parseItems(fullGrid().slice(0, 19))).toMatchObject({ state: 'failed', errorCode: 'insufficient_depth', outcome: null, rank: null });
    expect(parseItems(Array.from({ length: 20 }, (_, i) => organic(i + 2)))).toMatchObject({ errorCode: 'insufficient_depth' });
  });

  it('does not match a name or another branch', () => {
    const items = fullGrid().map((item) => ({ ...item, title: job.keyword, place_id: `${job.target.value}-other-branch` }));
    expect(parseItems(items)).toMatchObject({ state: 'succeeded', outcome: 'not_found', rank: null });
  });

  it('rejects duplicate ranks and conflicting target occurrences', () => {
    expect(parseItems([organic(1), organic(1)])).toMatchObject({ errorCode: 'invalid_ranks', outcome: null });
    expect(parseItems([organic(1, job.target.value), organic(2, job.target.value)])).toMatchObject({ errorCode: 'identity_conflict' });
  });

  it.each([0, -1, 1.5, '1', null, 101])('rejects invalid rank %s', (rank) => {
    expect(parseItems([{ ...organic(1), rank_group: rank }])).toMatchObject({ errorCode: 'invalid_ranks', rank: null });
  });

  it('does not claim absence when an organic identity is missing', () => {
    const items: Array<Record<string, unknown>> = fullGrid();
    delete items[0]!.place_id;
    expect(parseItems(items)).toMatchObject({ errorCode: 'incomplete_identity', outcome: null });
    const outsideTop20 = { ...organic(21), place_id: null };
    expect(parseItems([...fullGrid(), outsideTop20])).toMatchObject({ outcome: 'not_found' });
  });

  it('preserves lossless uint64 CID strings and numeric JSON tokens', () => {
    const cidJob: ProviderJob = { ...job, target: { kind: 'cid', value: '11400809443112171936' } };
    const raw = JSON.stringify(document([{ ...organic(4), cid: cidJob.target.value }], cidJob));
    expect(parseLiveResponse(raw, cidJob)).toMatchObject({ outcome: 'ranked', rank: 4 });
    const numeric = raw.replace('"cid":"11400809443112171936"', '"cid":11400809443112171936');
    expect(parseLiveResponse(numeric, cidJob)).toMatchObject({ outcome: 'ranked', rank: 4 });
    const escapedKey = numeric.replace('"cid":', '"c\\u0069d":');
    expect(parseLiveResponse(escapedKey, cidJob)).toMatchObject({ outcome: 'ranked', rank: 4 });
    expect(parseLiveResponse(numeric.replace('11400809443112171936', '11400809443112171937'), cidJob))
      .toMatchObject({ errorCode: 'insufficient_depth', outcome: null });
  });

  it('does not rewrite CID-looking text inside unrelated strings', () => {
    const item = { ...organic(1, job.target.value), title: 'embedded "cid":11400809443112171936 and \\ escape' };
    expect(parseItems([item])).toMatchObject({ outcome: 'ranked', rank: 1 });
  });

  it.each(['1.5', '1e3', '-100', '18446744073709551616'])('rejects invalid numeric CID token %s', (token) => {
    const raw = JSON.stringify(document([organic(1, job.target.value)]));
    expect(parseLiveResponse(raw.replace('"cid":"10001"', `"cid":${token}`), job))
      .toMatchObject({ state: 'unknown', errorCode: 'invalid_response' });
  });
});

describe('provider response and provenance', () => {
  it('keeps only bounded sanitized provenance', () => {
    const raw = document([{ ...organic(1, job.target.value), title: 'PRIVATE COMPETITOR', phone: 'PRIVATE PHONE' }]);
    const result = parseLiveResponse(JSON.stringify(raw), job);
    expect(result).toEqual({
      state: 'succeeded', outcome: 'ranked', rank: 1, errorCode: null,
      providerTaskId: 'synthetic-provider-task', providerStatusCode: 20000,
      observedAt: '2027-01-06T00:00:00.000Z', actualCostMicrousd: 2000,
      organicCount: 1, pauseCollection: false, pauseReason: null,
    });
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
  });

  it('records unexpected cost and requests a pause without discarding a valid measurement', () => {
    const raw = document([organic(1, job.target.value)]);
    raw.cost = 0.003; raw.tasks[0]!.cost = 0.003;
    expect(parseLiveResponse(JSON.stringify(raw), job)).toMatchObject({
      state: 'succeeded', actualCostMicrousd: 3000, pauseCollection: true, pauseReason: 'unexpected_cost',
    });
  });

  it.each([
    [40100, 'failed', true, 'credentials'], [40200, 'failed', true, 'provider_budget'],
    [40203, 'failed', true, 'provider_budget'], [40202, 'failed', false, null],
    [40209, 'failed', false, null], [50401, 'unknown', false, null],
  ])('classifies task code %s independently of HTTP success', (code, state, pauseCollection, pauseReason) => {
    const raw = document([]);
    raw.tasks_error = 1; raw.tasks[0]!.status_code = code as number;
    expect(parseLiveResponse(JSON.stringify(raw), job)).toMatchObject({
      state, errorCode: 'provider_error', providerStatusCode: code, pauseCollection, pauseReason, outcome: null,
    });
  });

  it('rejects malformed JSON, task counts, item counts and impossible dates', () => {
    expect(parseLiveResponse('{', job)).toMatchObject({ state: 'unknown', errorCode: 'invalid_response' });
    for (const mutate of [
      (raw: ReturnType<typeof document>) => { raw.tasks_count = 2; },
      (raw: ReturnType<typeof document>) => { raw.tasks_error = 1; },
      (raw: ReturnType<typeof document>) => { raw.tasks[0]!.result[0]!.items_count = 99; },
      (raw: ReturnType<typeof document>) => { raw.tasks[0]!.result[0]!.datetime = '2027-02-30 00:00:00 +00:00'; },
      (raw: ReturnType<typeof document>) => { raw.tasks[0]!.cost = -1; },
    ]) {
      const raw = document(fullGrid()); mutate(raw);
      expect(parseLiveResponse(JSON.stringify(raw), job)).toMatchObject({ errorCode: 'invalid_response', outcome: null });
    }
  });

  it('rejects mismatched echoed settings and search correction', () => {
    const raw = document(fullGrid()); raw.tasks[0]!.data.tag = 'another-job';
    expect(parseLiveResponse(JSON.stringify(raw), job)).toMatchObject({ errorCode: 'unexpected_response' });
    const corrected = document(fullGrid()) as unknown as { tasks: Array<{ result: Array<Record<string, unknown>> }> };
    corrected.tasks[0]!.result[0]!.spell = { keyword: 'different search', type: 'showing_results_for' };
    expect(parseLiveResponse(JSON.stringify(corrected), job)).toMatchObject({ errorCode: 'search_corrected', outcome: null });
  });

  it('accepts equivalent echoed coordinate formatting but rejects a different search location', () => {
    const input = { ...job, latitude: -36.9, longitude: 174.75 };
    const raw = document([organic(1, job.target.value)], input);
    raw.tasks[0]!.data.location_coordinate = '-36.9,174.75,17z';
    expect(parseLiveResponse(JSON.stringify(raw), input)).toMatchObject({ outcome: 'ranked' });
    raw.tasks[0]!.data.location_coordinate = '-36.91,174.75,17z';
    expect(parseLiveResponse(JSON.stringify(raw), input)).toMatchObject({ errorCode: 'unexpected_response' });
  });
});

describe('bounded one-shot transport', () => {
  it('uses the supplied Base64 login/password without re-encoding it', async () => {
    const apiKeyBase64 = btoa('fixture-login:fixture:password');
    const fetch = transport(new Response(JSON.stringify(document([organic(1, job.target.value)]))));
    expect(await collectLive(job, { credentials: { apiKeyBase64 }, fetch })).toMatchObject({ outcome: 'ranked', rank: 1 });
    expect(new Headers(fetch.mock.calls[0]![1]!.headers).get('Authorization')).toBe(`Basic ${apiKeyBase64}`);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(['', 'not base64', btoa('no-separator'), btoa(':password'), btoa('login:'), btoa('login:password\n')])('rejects malformed encoded credentials without transport', async (apiKeyBase64) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    expect(await collectLive(job, { credentials: { apiKeyBase64 }, fetch })).toMatchObject({ errorCode: 'invalid_credentials', pauseCollection: true });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses one fixed endpoint and one task, with redirects disabled', async () => {
    const fetch = transport(new Response(JSON.stringify(document([organic(1, job.target.value)]))));
    const result = await collectLive(job, { credentials, fetch });
    expect(result).toMatchObject({ outcome: 'ranked', rank: 1 });
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(LIVE_ENDPOINT);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(JSON.parse(init!.body as string)).toEqual([buildLiveTask(job)]);
    expect(new Headers(init!.headers).get('Authorization')).toBe(`Basic ${btoa('fixture-login:fixture-password')}`);
  });

  it('limits streamed bytes even when Content-Length is misleading and cancels the body', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(MAX_RESPONSE_BYTES)); controller.enqueue(new Uint8Array(1)); },
      cancel() { cancelled = true; },
    });
    const fetch = transport(new Response(stream, { headers: { 'Content-Length': '1' } }));
    expect(await collectLive(job, { credentials, fetch })).toMatchObject({ state: 'unknown', errorCode: 'response_too_large' });
    expect(cancelled).toBe(true); expect(fetch).toHaveBeenCalledOnce();
  });

  it('handles split UTF-8 code points within the byte cap', async () => {
    const input = { ...job, keyword: '包子' };
    const bytes = new TextEncoder().encode(JSON.stringify(document([organic(1, job.target.value)], input)));
    const split = bytes.indexOf(0xe5) + 1;
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(bytes.slice(0, split)); controller.enqueue(bytes.slice(split)); controller.close();
    } });
    expect(await collectLive(input, { credentials, fetch: transport(new Response(stream)) }))
      .toMatchObject({ outcome: 'ranked', rank: 1 });
  });

  it('aborts after 20 seconds and does not retry a pending request', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(() => new Promise(() => undefined));
    const pending = collectLive(job, { credentials, fetch });
    await vi.advanceTimersByTimeAsync(PROVIDER_TIMEOUT_MS);
    expect(await pending).toMatchObject({ state: 'unknown', errorCode: 'timeout' });
    expect(fetch.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('applies the same deadline while streaming the response body', async () => {
    vi.useFakeTimers();
    let cancelled = false;
    const fetch = transport(new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } })));
    const pending = collectLive(job, { credentials, fetch });
    await vi.advanceTimersByTimeAsync(PROVIDER_TIMEOUT_MS);
    expect(await pending).toMatchObject({ state: 'unknown', errorCode: 'timeout' });
    expect(cancelled).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('returns only an error category after a transport error and never retries', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error('PRIVATE AUTHORIZATION DATA'));
    const result = await collectLive(job, { credentials, fetch });
    expect(result).toMatchObject({ state: 'unknown', errorCode: 'transport_error' });
    expect(JSON.stringify(result)).not.toContain('PRIVATE'); expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([[401, true], [402, true], [429, false], [503, false], [302, false]])('handles HTTP %s without parsing raw error data', async (status, pauseCollection) => {
    const fetch = transport(new Response('PRIVATE DIAGNOSTIC', { status: status as number }));
    const result = await collectLive(job, { credentials, fetch });
    expect(result).toMatchObject({ errorCode: 'http_error', pauseCollection, outcome: null });
    expect(JSON.stringify(result)).not.toContain('PRIVATE'); expect(fetch).toHaveBeenCalledOnce();
  });

  it('rejects missing credentials without transport', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    expect(await collectLive(job, { credentials: { login: '', password: '' }, fetch }))
      .toMatchObject({ state: 'failed', errorCode: 'invalid_credentials', pauseCollection: true });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('honors tighter configured byte limits and rejects attempts to expand the hard envelope', async () => {
    const fetch = transport(new Response('x'.repeat(1025)));
    expect(await collectLive(job, { credentials, fetch, maxResponseBytes: 1024 })).toMatchObject({ errorCode: 'response_too_large' });
    const forbidden = vi.fn<typeof globalThis.fetch>();
    expect(await collectLive(job, { credentials, fetch: forbidden, timeoutMs: PROVIDER_TIMEOUT_MS + 1 }))
      .toMatchObject({ errorCode: 'invalid_request' });
    expect(forbidden).not.toHaveBeenCalled();
  });
});

describe('fixture adapter', () => {
  it('exercises the same reader/parser without global fetch', async () => {
    const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network is forbidden'));
    expect(await collectFixture(job)).toMatchObject({ outcome: 'ranked', rank: 7, organicCount: 99 });
    expect(await collectFixture(job, 'not_found')).toMatchObject({ outcome: 'not_found' });
    expect(await collectFixture(job, 'paid_only')).toMatchObject({ outcome: 'not_found' });
    expect(await collectFixture(job, 'insufficient_depth')).toMatchObject({ errorCode: 'insufficient_depth' });
    expect(await collectFixture(job, 'provider_error')).toMatchObject({ errorCode: 'provider_error', pauseCollection: true });
    expect(await collectFixture(job, 'malformed')).toMatchObject({ errorCode: 'invalid_response' });
    expect(await collectFixture(job, 'oversized')).toMatchObject({ errorCode: 'response_too_large' });
    const near = await createFixtureTransport(job, 'near_limit')(LIVE_ENDPOINT, { method: 'POST' });
    const nearBytes = (await near.arrayBuffer()).byteLength;
    expect(nearBytes).toBeGreaterThan(MAX_RESPONSE_BYTES - 128);
    expect(nearBytes).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    expect(await collectFixture(job, 'near_limit')).toMatchObject({ state: 'succeeded', outcome: 'ranked', rank: 7 });
    expect(network).not.toHaveBeenCalled();
  });
});
