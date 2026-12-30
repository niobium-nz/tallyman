import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { SANDBOX_ENDPOINT, LIVE_ENDPOINT, MAX_RESPONSE_BYTES, PROVIDER_TIMEOUT_MS, probeSandbox } from '../../src/provider/dataforseo.ts';
import { runSandbox } from '../../scripts/provider-sandbox.ts';

const credentials = { apiKeyBase64: btoa('synthetic-test:synthetic-test') };
const env = { DATAFORSEO_SANDBOX_APIKEY_BASE64: credentials.apiKeyBase64 };
const sample = () => ({ status_code: 20000, cost: 0, tasks_count: 1, tasks_error: 0, tasks: [{
  id: 'private-sample-task', cost: 0, status_code: 20000, result_count: 1,
  data: { keyword: 'unrelated-sandbox-generic-data', location_coordinate: '1,1,1z' },
  result: [{ type: 'maps', keyword: 'private-sample-keyword', items_count: 1,
    items: [{ type: 'maps_search', title: 'private-sample-title', rank_group: 1, place_id: 'private-sample-place' }] }],
}] });
const mocked = (body = sample()) => vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(body));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('operator-only sandbox integration', () => {
  it('uses one pinned HTTPS sandbox request with synthetic input, no redirect, and a sample-only result', async () => {
    const fetcher = mocked();
    const result = await runSandbox(['--environment', 'staging'], env, fetcher);
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, options] = fetcher.mock.calls[0]!;
    expect(url).toBe('https://sandbox.dataforseo.com/v3/serp/google/maps/live/advanced');
    expect(url).toBe(SANDBOX_ENDPOINT); expect(url).not.toBe(LIVE_ENDPOINT);
    expect(options).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(new Headers(options!.headers).get('Authorization')).toBe('Basic ' + credentials.apiKeyBase64);
    expect(JSON.parse(options!.body as string)).toEqual([{
      keyword: 'synthetic schema test example', location_coordinate: '0.0000000,0.0000000,10z',
      language_code: 'en', device: 'desktop', os: 'windows', depth: 100, search_this_area: true,
      search_places: false, tag: 'tallyman:sandbox-schema-check:sample-1',
    }]);
    expect(result).toEqual({ mode: 'sandbox', sampleOnly: true, ok: true, schema: 'maps_sample', reportedZeroCost: true });
    expect(JSON.stringify(result)).not.toMatch(/private|providerTaskId|rank|actualCost|paid|observedAt/);
  });
  it('rejects missing, production or arbitrary CLI selection', async () => {
    for (const argv of [[], ['--environment', 'production'], ['--environment', 'local', '--host', LIVE_ENDPOINT], ['--environment','staging','--job','x']]) {
      const fetcher = mocked();
      expect(await runSandbox(argv, env, fetcher)).toMatchObject({ ok: false, error: 'invalid_environment' });
      expect(fetcher).not.toHaveBeenCalled();
    }
  });
  it('rejects live credentials, ambiguous settings or missing sandbox credentials without calling transport', async () => {
    for (const vars of [
      { ...env, DATAFORSEO_APIKEY_BASE64: 'synthetic-live' },
      { ...env, DATAFORSEO_LOGIN: '' }, { ...env, DATAFORSEO_HOST: LIVE_ENDPOINT },
      { ...env, DATAFORSEO_PASSWORD: '' }, { ...env, dataforseo_sandbox_apikey_base64: '' },
    ]) {
      const fetcher = mocked();
      expect(await runSandbox(['--environment','local'], vars, fetcher)).toMatchObject({ ok: false, error: 'invalid_environment' });
      expect(fetcher).not.toHaveBeenCalled();
    }
    const absent = mocked();
    expect(await runSandbox(['--environment','local'], {}, absent)).toMatchObject({ ok: false, error: 'invalid_credentials' });
    expect(await probeSandbox('production', credentials, absent)).toMatchObject({ ok: false, error: 'invalid_environment' });
    expect(absent).not.toHaveBeenCalled();
  });
  it('permits only its main workflow-dispatch job in GitHub and rejects ordinary CI contexts', async () => {
    const github = {
      ...env, CI: 'true', GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'niobium-nz/tallyman', GITHUB_REF: 'refs/heads/main',
      GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_WORKFLOW_REF: 'niobium-nz/tallyman/.github/workflows/provider-sandbox.yml@refs/heads/main',
      GITHUB_JOB: 'probe', GITHUB_SHA: 'a'.repeat(40),
    };
    expect(await runSandbox(['--environment','staging'], github, mocked())).toMatchObject({ ok: true });
    for (const invalid of [
      { ...env, CI: 'true' }, { ...github, GITHUB_EVENT_NAME: 'pull_request' }, { ...github, GITHUB_REF: 'refs/heads/other' },
      { ...github, GITHUB_WORKFLOW_REF: 'niobium-nz/tallyman/.github/workflows/release.yml@refs/heads/main' },
      { ...github, GITHUB_JOB: 'application-checks' }, { ...github, GITHUB_REPOSITORY:'elsewhere/tallyman' },
    ]) {
      const fetcher = mocked();
      expect(await runSandbox(['--environment','staging'], invalid, fetcher)).toMatchObject({ ok: false, error: 'invalid_environment' });
      expect(fetcher).not.toHaveBeenCalled();
    }
    expect(await runSandbox(['--environment','local'], github, mocked())).toMatchObject({ ok: false });
  });
  it('fails closed on malformed generic sample or absent/nonzero reported costs', async () => {
    for (const change of [
      (s: ReturnType<typeof sample>) => { s.cost = 0.002; },
      (s: ReturnType<typeof sample>) => { s.tasks[0]!.cost = 0.002; },
    ]) {
      const s = sample(); change(s);
      expect(await probeSandbox('staging', credentials, mocked(s))).toMatchObject({ ok: false, error: 'reported_nonzero_cost' });
    }
    for (const body of [
      { ...sample(), cost: null }, { ...sample(), status_code: 40100 }, { ...sample(), tasks: [] },
      { ...sample(), tasks: [{ ...sample().tasks[0], result: [{ type: 'organic', items_count: 1, items: [{type:'organic'}] }] }] },
      { ...sample(), tasks: [{ ...sample().tasks[0], result: [{ type: 'maps', items_count: 0, items: [] }] }] },
      { ...sample(), tasks: [{ ...sample().tasks[0], result: [{ type: 'maps', items_count: 1, items: [{type:'unexpected-element'}] }] }] },
      { ...sample(), tasks: [{ ...sample().tasks[0], path: ['v3','serp','google','organic','live','advanced'] }] },
    ]) {
      expect(await probeSandbox('local', credentials, mocked(body as ReturnType<typeof sample>)))
        .toEqual({ mode: 'sandbox', sampleOnly: true, ok: false, error: 'invalid_sample' });
    }
  });
  it('accepts only the documented Maps item types and never returns sample ranks', async () => {
    const s = sample(); s.tasks[0]!.result[0]!.items[0]!.type = 'maps_paid_item';
    const withPath = { ...s, tasks: [{ ...s.tasks[0], path: ['v3','serp','google','maps','live','advanced'] }] };
    const fetcher = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(withPath));
    expect(await probeSandbox('staging', credentials, fetcher)).toEqual({
      mode:'sandbox',sampleOnly:true,ok:true,schema:'maps_sample',reportedZeroCost:true,
    });
  });
  it('rejects redirects, unexpected final URLs, HTTP failures and transport failures, without retry or raw response', async () => {
    const different = Response.json(sample());
    Object.defineProperty(different, 'url', { value: LIVE_ENDPOINT });
    const redirected = Response.json(sample());
    Object.defineProperty(redirected, 'redirected', { value: true });
    for (const response of [new Response('private error', { status: 302 }), new Response('private error', {status:401}), different, redirected]) {
      const fetcher = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);
      expect(await probeSandbox('local', credentials, fetcher)).toEqual({ mode:'sandbox',sampleOnly:true,ok:false,error:'http_error' });
      expect(fetcher).toHaveBeenCalledOnce();
    }
    const failed = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error('private secret'));
    expect(await probeSandbox('local', credentials, failed)).toEqual({ mode:'sandbox',sampleOnly:true,ok:false,error:'transport_error' });
    expect(failed).toHaveBeenCalledOnce();
  });
  it('retains the live adapter stream byte cap and deadline without exposing payload', async () => {
    let cancelled = false;
    const oversized = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(MAX_RESPONSE_BYTES)); controller.enqueue(new Uint8Array(1)); },
      cancel() { cancelled = true; },
    })));
    expect(await probeSandbox('local', credentials, oversized)).toMatchObject({ ok: false, error: 'response_too_large' });
    expect(cancelled).toBe(true); expect(oversized).toHaveBeenCalledOnce();
    vi.useFakeTimers();
    const pendingFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(() => new Promise(() => undefined));
    const pending = probeSandbox('staging', credentials, pendingFetch);
    await vi.advanceTimersByTimeAsync(PROVIDER_TIMEOUT_MS);
    expect(await pending).toMatchObject({ ok: false, error: 'timeout' });
    expect(pendingFetch.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    expect(pendingFetch).toHaveBeenCalledOnce();
  });
  it('keeps the credential out of every ordinary workflow, deploy artifact and credential preflight', () => {
    const workflow = readFileSync('.github/workflows/provider-sandbox.yml','utf8');
    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).not.toMatch(/pull_request:|push:|schedule:|inputs:|CLOUDFLARE_API_TOKEN|secrets.DATAFORSEO_APIKEY_BASE64|upload-artifact|npm ci/);
    expect(workflow).toContain('environment: sandbox-integration');
    expect(workflow.indexOf('node scripts/release/protection.mjs')).toBeLessThan(workflow.indexOf('secrets.DATAFORSEO_SANDBOX_APIKEY_BASE64'));
    for (const path of ['design-checks.yml','release.yml','infrastructure.yml','health.yml','calibration-secret.yml']) {
      expect(readFileSync('.github/workflows/' + path,'utf8')).not.toContain('DATAFORSEO_SANDBOX_APIKEY_BASE64');
    }
  });
});
