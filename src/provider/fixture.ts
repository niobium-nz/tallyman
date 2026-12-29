import { buildLiveTask, collectLive, LIVE_ENDPOINT, MAX_RESPONSE_BYTES } from './dataforseo';
import type { ProviderJob, ProviderResult } from './types';

export type FixtureScenario = 'ranked' | 'not_found' | 'paid_only' | 'insufficient_depth'
  | 'provider_error' | 'unexpected_cost' | 'malformed' | 'near_limit' | 'oversized';

/** Synthetic provider transport. It cannot fall through to a network request. */
export function createFixtureTransport(job: ProviderJob, scenario: FixtureScenario = 'ranked'): typeof globalThis.fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (String(input) !== LIVE_ENDPOINT || init?.method !== 'POST') {
      throw new TypeError('Fixture transport received an unexpected request');
    }
    if (scenario === 'malformed') return new Response('{', { headers: { 'Content-Type': 'application/json' } });
    if (scenario === 'oversized') return new Response(' '.repeat(MAX_RESPONSE_BYTES + 1));
    const items: Array<Record<string, unknown>> = [];
    const targetFields = job.target.kind === 'place_id'
      ? { place_id: job.target.value } : { cid: job.target.value };
    // The paid target must never obscure its actual organic position.
    items.push({ type: 'maps_paid_item', rank_group: 1, rank_absolute: 1, ...targetFields });
    const count = scenario === 'insufficient_depth' ? 3 : 99;
    for (let rank = 1; rank <= count; rank++) {
      const target = (scenario === 'ranked' || scenario === 'unexpected_cost' || scenario === 'near_limit') && rank === 7;
      items.push({
        type: 'maps_search', rank_group: rank, rank_absolute: rank + 1,
        place_id: `synthetic-place-${rank}`, cid: String(10_000 + rank),
        ...(target ? targetFields : {}),
      });
    }
    const rejected = scenario === 'provider_error';
    const cost = rejected ? 0 : scenario === 'unexpected_cost' ? 0.003 : 0.002;
    const response = {
      status_code: 20000, tasks_count: 1, tasks_error: rejected ? 1 : 0, cost,
      tasks: [{
        id: `fixture-${job.jobId.slice(0, 40)}-${job.attemptId.slice(0, 40)}`.replaceAll(':', '_'),
        status_code: rejected ? 40200 : 20000, cost, data: buildLiveTask(job),
        result_count: rejected ? 0 : 1,
        result: rejected ? null : [{
          type: 'maps', keyword: job.keyword, language_code: job.languageCode,
          datetime: '2027-01-06 00:00:00 +00:00', spell: null,
          items_count: items.length, items,
        }],
      }],
    };
    let text = JSON.stringify(response);
    if (scenario === 'near_limit') {
      // Exercise the real stream/parser near the byte ceiling. Generation CPU is included.
      const padding = MAX_RESPONSE_BYTES - new TextEncoder().encode(text).byteLength - 64;
      text = `${text.slice(0, -1)},"fixture_padding":"${'x'.repeat(Math.max(0, padding))}"}`;
    }
    return new Response(text, { headers: { 'Content-Type': 'application/json' } });
  }) as typeof globalThis.fetch;
}

/** Staging uses the exact live request, streaming reader and parser with fake I/O. */
export function collectFixture(job: ProviderJob, scenario: FixtureScenario = 'ranked'): Promise<ProviderResult> {
  return collectLive(job, {
    credentials: { login: 'synthetic-fixture', password: 'synthetic-fixture-only' },
    fetch: createFixtureTransport(job, scenario),
  });
}
