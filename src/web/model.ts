import type { Business, Grid, GridPoint, Keyword, Scan, Status } from '../shared/contracts';
import { validateContract } from '../shared/validation';
import { summarize } from '../shared/scoring';

export const POLL_INTERVAL = 60_000;
export const STALE_AFTER = 8 * 24 * 60 * 60 * 1000;
export type FailureKind = 'session' | 'unavailable' | 'invalid';
export class DashboardError extends Error {
  constructor(public readonly kind: FailureKind) { super(kind); }
}
export interface Selection { businessId: string; keywordTerm: string; measurement: string }
export interface DashboardData {
  businesses: Business[]; business: Business | null; status: Status | null; scans: Scan[];
  keywords: Keyword[]; keyword: Keyword | null; scan: Scan | null; current: Scan | null; grid: Grid | null;
  historyTruncated: boolean; checkedAt: number;
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const reject = (): never => { throw new DashboardError('invalid'); };

export function businessesResponse(value: unknown): Business[] {
  if (!exact(value, ['businesses']) || !Array.isArray(value.businesses) || value.businesses.length > 20 || !value.businesses.every(b => validateContract('Business', b))) return reject();
  const businesses = value.businesses as Business[];
  if (new Set(businesses.map(b => b.id)).size !== businesses.length) return reject();
  return businesses;
}
export function scansResponse(value: unknown, businessId: string): { scans: Scan[]; nextCursor: string | null } {
  if (!exact(value, ['scans', 'nextCursor']) || !Array.isArray(value.scans) || value.scans.length > 50 || !(value.nextCursor === null || typeof value.nextCursor === 'string' && value.nextCursor.length <= 2048)) return reject();
  if (!value.scans.every(scan => validateContract('Scan', scan))) return reject();
  const scans = value.scans as Scan[];
  if (scans.some(s => s.businessId !== businessId || s.measuredJobs > s.expectedJobs || s.state === 'complete' && s.measuredJobs !== s.expectedJobs)) return reject();
  return { scans, nextCursor: value.nextCursor as string | null };
}
export function keywordsResponse(value: unknown, businessId: string, configId: string): Keyword[] {
  if (!exact(value, ['businessId', 'configId', 'keywords']) || value.businessId !== businessId || value.configId !== configId || !Array.isArray(value.keywords) || value.keywords.length > 10 || !value.keywords.every(k => validateContract('Keyword', k))) return reject();
  const keywords = value.keywords as Keyword[];
  if (keywords.some(k => k.configId !== configId) || new Set(keywords.map(k => k.id)).size !== keywords.length) return reject();
  return keywords;
}
export function gridResponse(value: unknown, scan: Scan, keyword: Keyword): Grid {
  if (!validateContract('Grid', value)) return reject();
  const grid = value as Grid;
  if (grid.scan.id !== scan.id || grid.scan.businessId !== scan.businessId || grid.scan.configId !== scan.configId || grid.keyword.id !== keyword.id || grid.keyword.configId !== scan.configId || grid.keyword.term !== keyword.term) return reject();
  if (new Set(grid.points.map(p => p.pointIndex)).size !== grid.points.length || new Set(grid.points.map(p => `${p.row}:${p.column}`)).size !== grid.points.length) return reject();
  if (grid.points.some(p => p.row >= grid.gridSize || p.column >= grid.gridSize || p.pointIndex !== p.row * grid.gridSize + p.column || p.outcome === 'ranked' && p.rank !== p.rankScore)) return reject();
  const calculated = summarize(grid.points);
  for (const key of ['expectedCount', 'measuredCount', 'complete'] as const) if (grid.summary[key] !== calculated[key]) return reject();
  for (const key of ['meanRankScore', 'top3Rate', 'top10Rate'] as const) {
    const actual = grid.summary[key], expected = calculated[key];
    if (actual === null || expected === null ? actual !== expected : Math.abs(actual - expected) > 0.000001) return reject();
  }
  if (grid.scan.state === 'complete' && !grid.summary.complete) return reject();
  return grid;
}
export async function getJSON(path: string, signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<unknown> {
  if (!path.startsWith('/api/v1/') || path.startsWith('//')) return reject();
  let response: Response;
  try {
    response = await fetcher(path, { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
      headers: { Accept: 'application/json' }, signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]) });
  } catch (error) { if (signal.aborted) throw error; throw new DashboardError('unavailable'); }
  if (response.status === 401 || response.status === 403 || response.type === 'opaqueredirect' || response.status >= 300 && response.status < 400) throw new DashboardError('session');
  if (!response.ok) throw new DashboardError('unavailable');
  if (!response.headers.get('content-type')?.includes('application/json')) throw new DashboardError('session');
  try {
    const reader = response.body?.getReader(); if (!reader) return reject();
    const decoder = new TextDecoder(); let text = ''; let bytes = 0;
    while (true) {
      const part = await reader.read(); if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > 262144) { await reader.cancel(); return reject(); }
      text += decoder.decode(part.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) { if (error instanceof DashboardError) throw error; if (signal.aborted) throw error; return reject(); }
}
export function chooseScan(scans: Scan[], choice: string, latestCompleteId: string | null): Scan | null {
  if (choice === 'current') return scans[0] ?? null;
  if (choice === 'latest-complete') return latestCompleteId ? scans.find(s => s.id === latestCompleteId && s.state === 'complete') ?? null : scans.find(s => s.state === 'complete') ?? null;
  return scans.find(s => s.id === choice) ?? null;
}
export async function loadDashboard(selection: Selection, signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<DashboardData> {
  const get = (path: string) => getJSON(path, signal, fetcher);
  const [businessValue, status] = await Promise.all([get('/api/v1/businesses'), get('/api/v1/status').then(value => {
    if (!validateContract('Status', value)) return reject(); return value as Status;
  }).catch(error => { if (error instanceof DashboardError && error.kind !== 'session') return null; throw error; })]);
  const businesses = businessesResponse(businessValue);
  const business = businesses.find(b => b.id === selection.businessId) ?? businesses[0] ?? null;
  const result: DashboardData = { businesses, business, status, scans: [], keywords: [], keyword: null, scan: null, current: null, grid: null, historyTruncated: false, checkedAt: Date.now() };
  if (!business) return result;
  const base = `/api/v1/businesses/${encodeURIComponent(business.id)}`;
  let cursor: string | null = null;
  // At most two history pages per refresh, including when seeking an older complete run.
  for (let page = 0; page < 2; page++) {
    const response = scansResponse(await get(`${base}/scans?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`), business.id);
    result.scans.push(...response.scans); cursor = response.nextCursor;
    const wanted = selection.measurement === 'latest-complete' ? business.lastCompleteScanId : selection.measurement;
    if (!cursor || wanted === 'current' || result.scans.some(s => s.id === wanted) || !wanted) break;
  }
  if (new Set(result.scans.map(s => s.id)).size !== result.scans.length) return reject();
  result.historyTruncated = cursor !== null; result.current = result.scans[0] ?? null;
  result.scan = chooseScan(result.scans, selection.measurement, business.lastCompleteScanId);
  if (!result.scan) return result;
  result.keywords = keywordsResponse(await get(`${base}/keywords?configId=${encodeURIComponent(result.scan.configId)}`), business.id, result.scan.configId);
  result.keyword = result.keywords.find(k => k.term === selection.keywordTerm) ?? result.keywords[0] ?? null;
  if (!result.keyword) return result;
  result.grid = gridResponse(await get(`/api/v1/scans/${encodeURIComponent(result.scan.id)}/grid?keywordId=${encodeURIComponent(result.keyword.id)}`), result.scan, result.keyword);
  result.scan = result.grid.scan;
  return result;
}
export function pointLabel(point: GridPoint): string {
  if (point.state === 'succeeded') return point.outcome === 'not_found' ? 'Not found in top 20' : `Rank ${point.rank}`;
  return { pending: 'Awaiting measurement', claimed: 'Preparing measurement', request_started: 'Measuring', failed: 'Measurement failed', unknown: 'Outcome unknown', cancelled: 'Cancelled' }[point.state];
}
export function pointSymbol(point: GridPoint): string {
  return point.state === 'succeeded' ? point.outcome === 'not_found' ? '20+' : String(point.rank) : point.state === 'unknown' ? '?' : point.state === 'failed' ? '!' : '·';
}
export function rankBand(point: GridPoint): string {
  if (point.state !== 'succeeded') return point.state === 'unknown' || point.state === 'failed' ? 'unmeasured' : 'pending';
  if (point.outcome === 'not_found') return 'not-found';
  return point.rank! <= 3 ? 'top-three' : point.rank! <= 10 ? 'top-ten' : 'ranked';
}
export function isStale(observedAt: string | null, now = Date.now()): boolean { return observedAt === null || now - Date.parse(observedAt) > STALE_AFTER; }
export function dateLabel(value: string | null, time = true): string {
  if (!value) return 'Not yet measured';
  return new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', day: 'numeric', month: 'short', year: 'numeric',
    ...(time ? { hour: '2-digit', minute: '2-digit', hour12: false } as const : {}) }).format(new Date(value));
}
export const percentage = (value: number | null) => value === null ? '—' : `${Math.round(value * 100)}%`;
