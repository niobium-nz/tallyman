import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Business, Grid, GridPoint, Keyword, Scan, Status } from '../../src/shared/contracts';
import { summarize } from '../../src/shared/scoring';
import { Measurement, PointDetails } from '../../src/web/app';
import { businessesResponse, chooseScan, DashboardError, dateLabel, getJSON, gridResponse, isStale, keywordsResponse, loadDashboard, percentage, pointLabel, pointSymbol, rankBand, scansResponse, STALE_AFTER } from '../../src/web/model';

const at = '2026-12-20T22:00:00.000Z';
const scan: Scan = { id: 'complete-scan', businessId: 'business-one', configId: 'config-old', scheduleSlot: 'weekly:2026-12-21', scheduledAt: at, deadlineAt: '2026-12-21T04:00:00.000Z', finishedAt: '2026-12-21T01:00:00.000Z', state: 'complete', expectedJobs: 9, measuredJobs: 9 };
const keyword: Keyword = { id: 'keyword-old', configId: 'config-old', term: 'plumber near me', seriesKey: 'series-old' };
const business: Business = { id: 'business-one', name: 'Example plumbing', enabled: true, activeConfigId: 'config-new', timeZone: 'Pacific/Auckland', lastCompleteScanId: scan.id, lastCompleteAt: scan.finishedAt };
const status: Status = { service: 'paused', applicationVersion: 'test', schemaVersion: '1', scansEnabled: false, lastDispatcherAt: null, staleBusinesses: 0, unknownJobs: 0, unfinishedScans: 0, checkedAt: at };
const points: GridPoint[] = Array.from({ length: 9 }, (_, pointIndex) => ({ pointIndex, row: Math.floor(pointIndex / 3), column: pointIndex % 3, latitude: -36.8 - pointIndex / 1000, longitude: 174.7, state: 'succeeded', outcome: 'ranked', rank: pointIndex + 1, rankScore: pointIndex + 1, observedAt: at }));
const grid = (selected = points): Grid => ({ scan: { ...scan }, keyword: { ...keyword }, points: structuredClone(selected), summary: summarize(selected), gridSize: 3, spacingMetres: 750, source: 'fixture' });
const unknown: GridPoint = { ...points[0]!, state: 'unknown', outcome: null, rank: null, rankScore: null, observedAt: null };
const notFound: GridPoint = { ...points[1]!, outcome: 'not_found', rank: null, rankScore: 21 };
const current: Scan = { ...scan, id: 'new-partial', configId: 'config-new', state: 'partial', scheduledAt: '2026-12-27T22:00:00Z', finishedAt: '2026-12-28T03:00:00Z', measuredJobs: 5 };
const response = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code, headers: { 'Content-Type': 'application/json' } });

describe('measurement truth and display', () => {
  it('keeps unknown, genuine not-found and ranked points distinct', () => {
    expect(pointLabel(unknown)).toBe('Outcome unknown'); expect(pointSymbol(unknown)).toBe('?'); expect(rankBand(unknown)).toBe('unmeasured');
    expect(pointLabel(notFound)).toBe('Not found in top 20'); expect(pointSymbol(notFound)).toBe('20+'); expect(rankBand(notFound)).toBe('not-found');
    expect(pointLabel(points[0]!)).toBe('Rank 1'); expect(pointSymbol(points[0]!)).toBe('1'); expect(percentage(null)).toBe('—');
    const summary = summarize([unknown, notFound, points[0]!]);
    expect(summary).toMatchObject({ measuredCount: 2, expectedCount: 3, meanRankScore: 11, top3Rate: .5, complete: false });
  });
  it('defaults to the recorded complete run despite a newer failed or partial run', () => {
    expect(chooseScan([current, scan], 'latest-complete', scan.id)).toEqual(scan);
    expect(chooseScan([current, scan], 'current', scan.id)).toEqual(current);
    expect(chooseScan([current], 'latest-complete', scan.id)).toBeNull();
    expect(chooseScan([scan], 'missing-id', scan.id)).toBeNull();
  });
  it('uses Auckland dates across a UTC day boundary and exact eight-day stale threshold', () => {
    expect(dateLabel('2026-12-20T22:00:00Z')).toContain('21 Dec 2026');
    expect(dateLabel('2026-12-20T22:00:00Z')).toContain('11:00');
    expect(isStale(at, Date.parse(at) + STALE_AFTER)).toBe(false);
    expect(isStale(at, Date.parse(at) + STALE_AFTER + 1)).toBe(true);
    expect(isStale(null)).toBe(true);
  });
  it('preserves original indexes and labels missing cells as excluded', () => {
    const value = grid(points.filter(p => p.pointIndex !== 1 && p.pointIndex !== 7));
    const html = renderToStaticMarkup(createElement(Measurement, { grid: value }));
    expect(html).toContain('Point 1: excluded from this measurement');
    expect(html).toContain('Point 7: excluded from this measurement');
    expect(html).toContain('Point 8: Rank 9');
    expect(html).toContain('Synthetic fixture data');
    expect(html).toContain('750 m between points');
    expect(html).toContain('aria-label="Measurement display"');
    expect(html).toContain('aria-label="Rank legend"');
  });
  it('renders partial metrics and unknown point details without assigning a rank', () => {
    const value = grid([unknown, notFound]); value.scan = { ...current };
    const html = renderToStaticMarkup(createElement(Measurement, { grid: value }));
    expect(html).toContain('Mean rank score · partial');
    expect(html).toContain('Partial coverage: metrics use measured points only');
    expect(html).toContain('Point 0: Outcome unknown');
    const details = renderToStaticMarkup(createElement(PointDetails, { point: unknown }));
    expect(details).toContain('contributes nothing to rank metrics'); expect(details).not.toContain('Rank 21');
  });
  it.each([3, 5, 7, 9] as const)('supports a %i by %i grid without reindexing exclusions', size => {
    const last: GridPoint = { ...points[0]!, pointIndex: size * size - 1, row: size - 1, column: size - 1 };
    const value = grid([last]); value.gridSize = size;
    const html = renderToStaticMarkup(createElement(Measurement, { grid: value }));
    expect(html).toContain(`--grid-size:${size}`); expect(html).toContain(`Point ${size * size - 1}: Rank 1`);
  });
});

describe('runtime response validation', () => {
  it('accepts matching derived measurements and rejects inconsistent scores or coverage', () => {
    expect(gridResponse(grid(), scan, keyword)).toEqual(grid());
    const badRank = grid(); badRank.points[0]!.rankScore = 3;
    expect(() => gridResponse(badRank, scan, keyword)).toThrow(DashboardError);
    const badCoverage = grid(); badCoverage.summary.measuredCount = 8;
    expect(() => gridResponse(badCoverage, scan, keyword)).toThrow(DashboardError);
    const badIndex = grid(); badIndex.points[0]!.pointIndex = 20;
    expect(() => gridResponse(badIndex, scan, keyword)).toThrow(DashboardError);
    const wrongSource = { ...grid(), source: 'unspecified' };
    expect(() => gridResponse(wrongSource, scan, keyword)).toThrow(DashboardError);
    expect(() => gridResponse(grid(), { ...scan, businessId: 'another-business' }, keyword)).toThrow(DashboardError);
  });
  it('validates list wrappers, uniqueness and configuration boundaries', () => {
    expect(businessesResponse({ businesses: [business] })).toEqual([business]);
    expect(() => businessesResponse({ businesses: [business, business] })).toThrow(DashboardError);
    expect(() => businessesResponse({ businesses: [business], extra: true })).toThrow(DashboardError);
    expect(() => keywordsResponse({ businessId: business.id, configId: 'wrong', keywords: [keyword] }, business.id, keyword.configId)).toThrow(DashboardError);
    expect(() => scansResponse({ scans: [{ ...scan, measuredJobs: 99 }], nextCursor: null }, business.id)).toThrow(DashboardError);
  });
});

describe('bounded same-origin reads', () => {
  it('reads historical configuration and latest complete grid, never a provider or write endpoint', async () => {
    const requests: string[] = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input); requests.push(path);
      expect(init?.method).toBe('GET'); expect(init?.credentials).toBe('same-origin'); expect(init?.cache).toBe('no-store'); expect(init?.redirect).toBe('manual');
      if (path === '/api/v1/businesses') return response({ businesses: [business] });
      if (path === '/api/v1/status') return response(status);
      if (path.includes('/scans?')) return response({ scans: [current, scan], nextCursor: null });
      if (path.includes('/keywords?')) { expect(path).toContain('configId=config-old'); return response({ businessId: business.id, configId: keyword.configId, keywords: [keyword] }); }
      if (path.includes('/grid?')) { expect(path).toContain('/complete-scan/grid?keywordId=keyword-old'); return response(grid()); }
      throw new Error('Unexpected route');
    }) as typeof fetch;
    const result = await loadDashboard({ businessId: '', keywordTerm: '', measurement: 'latest-complete' }, new AbortController().signal, fetcher);
    expect(result.grid?.scan.id).toBe(scan.id); expect(result.current?.state).toBe('partial'); expect(requests).toHaveLength(5);
  });
  it('caps history discovery at two pages when the complete run is outside loaded history', async () => {
    let pages = 0;
    const fetcher = (async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/businesses')) return response({ businesses: [business] });
      if (path.endsWith('/status')) return response(status);
      pages++; return response({ scans: [{ ...current, id: `partial-${pages}` }], nextCursor: `cursor-${pages}` });
    }) as typeof fetch;
    const result = await loadDashboard({ businessId: '', keywordTerm: '', measurement: 'latest-complete' }, new AbortController().signal, fetcher);
    expect(pages).toBe(2); expect(result.grid).toBeNull(); expect(result.historyTruncated).toBe(true);
  });
  it('rejects off-origin paths and stops on session expiry, HTML sign-in pages and oversized responses', async () => {
    const signal = new AbortController().signal;
    await expect(getJSON('https://example.test/api/v1/status', signal)).rejects.toMatchObject({ kind: 'invalid' });
    for (const code of [401, 403, 302]) await expect(getJSON('/api/v1/status', signal, (async () => new Response(null, { status: code })) as typeof fetch)).rejects.toMatchObject({ kind: 'session' });
    await expect(getJSON('/api/v1/status', signal, (async () => new Response('<html>sign in</html>', { headers: { 'Content-Type': 'text/html' } })) as typeof fetch)).rejects.toMatchObject({ kind: 'session' });
    await expect(getJSON('/api/v1/status', signal, (async () => response('x'.repeat(262145))) as typeof fetch)).rejects.toMatchObject({ kind: 'invalid' });
    await expect(getJSON('/api/v1/status', signal, (async () => response({}, 503)) as typeof fetch)).rejects.toMatchObject({ kind: 'unavailable' });
  });
});
