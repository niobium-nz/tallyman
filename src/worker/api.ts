import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { Business, Grid, GridPoint, Keyword, Scan, Status } from '../shared/contracts';
import { summarize } from '../shared/scoring';
import { validateContract } from '../shared/validation';
import type { JobRow, ScanRow } from '../db/repository';
import type { Env } from './env';
import { apiError, json } from './http';
import { observesFetch, type FetchObservation } from './fetch-workload';

/** Existing SELECT results are unchanged; only the staging fixture path collects returned metadata. */
async function allRows<T>(statement: D1PreparedStatement, observation?: FetchObservation): Promise<T[]> {
  observation?.beginStatement();
  try {
    const result = await statement.all<T>();
    if (observation) {
      if (result.success === true) observation.recordMetadata(result.meta);
      else observation.missingMetadata();
    }
    return result.results;
  } catch (error) { observation?.missingMetadata(); throw error; }
}
async function firstRow<T>(statement: D1PreparedStatement, observation?: FetchObservation): Promise<T | null> {
  return observation ? (await allRows<T>(statement, observation))[0] ?? null : statement.first<T>();
}

class InputError extends Error {}
class MissingError extends Error {}
class UnavailableError extends Error {}
const ID = /^[A-Za-z0-9:_-]{1,128}$/u;
const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();
const optionalIso = (seconds: number | null): string | null => seconds === null ? null : iso(seconds);
function id(value: string | null, name: string): string {
  if (!value || !ID.test(value)) throw new InputError(`invalid_${name}`);
  return value;
}
function parameters(url: URL, allowed: readonly string[]): URLSearchParams {
  const seen = new Set<string>();
  for (const [name] of url.searchParams) {
    if (!allowed.includes(name) || seen.has(name)) throw new InputError('invalid_query');
    seen.add(name);
  }
  return url.searchParams;
}
function decodePath(value: string): string {
  try { return id(decodeURIComponent(value), 'identifier'); } catch { throw new InputError('invalid_identifier'); }
}
/** Exact calendar-month retention with end-of-month clamping, computed once per read. */
function retentionCutoff(now: number): number {
  const current = new Date(now);
  const target = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() - 13, 1,
    current.getUTCHours(), current.getUTCMinutes(), current.getUTCSeconds()));
  const finalDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(current.getUTCDate(), finalDay));
  return Math.floor(target.valueOf() / 1000);
}
async function businessExists(db: D1Database, businessId: string, observation?: FetchObservation): Promise<void> {
  if (!await firstRow(db.prepare('SELECT id FROM businesses WHERE id=?').bind(businessId), observation)) throw new MissingError('business_not_found');
}
type CountedScan = ScanRow & { measured_jobs: number };
function scanContract(row: CountedScan): Scan {
  const scan: Scan = {
    id: row.id, businessId: row.business_id, configId: row.config_id, scheduleSlot: row.schedule_slot,
    scheduledAt: iso(row.scheduled_at), deadlineAt: iso(row.deadline_at), finishedAt: optionalIso(row.finished_at),
    state: row.state, expectedJobs: row.expected_jobs, measuredJobs: row.measured_jobs,
  };
  if (!validateContract('Scan', scan) || scan.measuredJobs > scan.expectedJobs) throw new UnavailableError();
  return scan;
}
function keywordContract(row: { id: string; config_id: string; term: string; series_key: string }): Keyword {
  const keyword = { id: row.id, configId: row.config_id, term: row.term, seriesKey: row.series_key };
  if (!validateContract('Keyword', keyword)) throw new UnavailableError();
  return keyword;
}
interface Cursor { v: 1; businessId: string; scheduledAt: number; scanId: string }
function encodeCursor(value: Cursor): string {
  return btoa(JSON.stringify(value)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}
function decodeCursor(value: string, businessId: string): Cursor {
  try {
    if (!/^[A-Za-z0-9_-]{1,2048}$/u.test(value)) throw new Error();
    const parsed = JSON.parse(atob(value.replaceAll('-', '+').replaceAll('_', '/'))) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).sort().join(',') !== 'businessId,scanId,scheduledAt,v' ||
        parsed.v !== 1 || parsed.businessId !== businessId || typeof parsed.scheduledAt !== 'number' ||
        !Number.isSafeInteger(parsed.scheduledAt) || parsed.scheduledAt < 0 || typeof parsed.scanId !== 'string' || !ID.test(parsed.scanId)) throw new Error();
    return parsed as unknown as Cursor;
  } catch { throw new InputError('invalid_cursor'); }
}

async function businesses(db: D1Database, cutoff: number, observation?: FetchObservation): Promise<Response> {
  const rows = await allRows<{ id: string; name: string; enabled: number; active_config_id: string | null; timezone: string; last_scan_id: string | null; last_finished: number | null }>(db.prepare(`SELECT b.id,b.name,b.enabled,q.active_config_id,COALESCE(q.timezone,'Pacific/Auckland') AS timezone,
    (SELECT s.id FROM scans s WHERE s.business_id=b.id AND s.state='complete' AND s.scheduled_at>=? ORDER BY s.scheduled_at DESC,s.id DESC LIMIT 1) AS last_scan_id,
    (SELECT s.finished_at FROM scans s WHERE s.business_id=b.id AND s.state='complete' AND s.scheduled_at>=? ORDER BY s.scheduled_at DESC,s.id DESC LIMIT 1) AS last_finished
    FROM businesses b LEFT JOIN schedules q ON q.business_id=b.id ORDER BY b.name,b.id LIMIT 21`).bind(cutoff, cutoff), observation);
  if (rows.length > 20) throw new UnavailableError();
  const values: Business[] = rows.map((row) => ({ id: row.id, name: row.name, enabled: row.enabled === 1,
    activeConfigId: row.active_config_id, timeZone: row.timezone, lastCompleteScanId: row.last_scan_id, lastCompleteAt: optionalIso(row.last_finished) }));
  if (!values.every((value) => validateContract('Business', value))) throw new UnavailableError();
  return json({ businesses: values });
}
async function keywords(db: D1Database, businessId: string, query: URLSearchParams, observation?: FetchObservation): Promise<Response> {
  await businessExists(db, businessId, observation);
  const requested = query.has('configId') ? id(query.get('configId'), 'config_id') : null;
  const config = requested
    ? await firstRow<{ id: string; business_id: string }>(db.prepare('SELECT id,business_id FROM configs WHERE id=?').bind(requested), observation)
    : await firstRow<{ id: string; business_id: string }>(db.prepare('SELECT c.id,c.business_id FROM schedules q JOIN configs c ON c.id=q.active_config_id WHERE q.business_id=?').bind(businessId), observation);
  if (!config) throw new MissingError('configuration_not_found');
  if (config.business_id !== businessId) throw new InputError('configuration_scope_mismatch');
  const rows = await allRows<{ id: string; config_id: string; term: string; series_key: string }>(db.prepare('SELECT id,config_id,term,series_key FROM keywords WHERE config_id=? ORDER BY id LIMIT 11').bind(config.id), observation);
  if (!rows.length || rows.length > 10) throw new UnavailableError();
  return json({ businessId, configId: config.id, keywords: rows.map(keywordContract) });
}
async function scans(db: D1Database, businessId: string, query: URLSearchParams, cutoff: number, observation?: FetchObservation): Promise<Response> {
  await businessExists(db, businessId, observation);
  const requestedLimit = query.get('limit');
  if (requestedLimit !== null && !/^[1-9][0-9]?$/u.test(requestedLimit)) throw new InputError('invalid_limit');
  const limit = requestedLimit === null ? 20 : Number(requestedLimit);
  if (limit > 50) throw new InputError('invalid_limit');
  const cursor = query.has('cursor') ? decodeCursor(query.get('cursor')!, businessId) : null;
  const condition = cursor ? 'AND (s.scheduled_at<? OR (s.scheduled_at=? AND s.id<?))' : '';
  const bindings = cursor ? [businessId, cutoff, cursor.scheduledAt, cursor.scheduledAt, cursor.scanId, limit + 1] : [businessId, cutoff, limit + 1];
  const rows = await allRows<CountedScan>(db.prepare(`SELECT s.*,(SELECT COUNT(*) FROM jobs j WHERE j.scan_id=s.id AND j.state='succeeded') AS measured_jobs
    FROM scans s WHERE s.business_id=? AND s.scheduled_at>=? ${condition} ORDER BY s.scheduled_at DESC,s.id DESC LIMIT ?`).bind(...bindings), observation);
  const visible = rows.slice(0, limit);
  if (observation) observation.historyRows = visible.length;
  const last = visible.at(-1);
  return json({ scans: visible.map(scanContract), nextCursor: rows.length > limit && last
    ? encodeCursor({ v: 1, businessId, scheduledAt: last.scheduled_at, scanId: last.id }) : null });
}
async function grid(db: D1Database, scanId: string, query: URLSearchParams, cutoff: number, source: 'fixture' | 'dataforseo', observation?: FetchObservation): Promise<Response> {
  const keywordId = id(query.get('keywordId'), 'keyword_id');
  const scan = await firstRow<CountedScan & { grid_size: 3 | 5 | 7 | 9; spacing_metres: number }>(db.prepare(`SELECT s.*,(SELECT COUNT(*) FROM jobs j WHERE j.scan_id=s.id AND j.state='succeeded') AS measured_jobs,
    json_extract(c.config_json,'$.grid.size') AS grid_size,json_extract(c.config_json,'$.grid.spacingMetres') AS spacing_metres
    FROM scans s JOIN configs c ON c.id=s.config_id WHERE s.id=? AND s.scheduled_at>=?`).bind(scanId, cutoff)
    , observation);
  if (!scan) throw new MissingError('scan_not_found');
  const keyword = await firstRow<{ id: string; config_id: string; term: string; series_key: string }>(db.prepare('SELECT id,config_id,term,series_key FROM keywords WHERE id=?').bind(keywordId)
    , observation);
  if (!keyword) throw new MissingError('keyword_not_found');
  if (keyword.config_id !== scan.config_id) throw new InputError('keyword_scope_mismatch');
  const rows = await allRows<{ point_index: number; row_index: number; column_index: number; latitude: number; longitude: number; state: JobRow['state'] | null;
      outcome: JobRow['outcome']; rank: number | null; observed_at: number | null }>(db.prepare(`SELECT p.point_index,p.row_index,p.column_index,p.latitude,p.longitude,j.state,j.outcome,j.rank,j.observed_at
    FROM grid_points p LEFT JOIN jobs j ON j.config_id=p.config_id AND j.point_index=p.point_index AND j.scan_id=? AND j.keyword_id=?
    WHERE p.config_id=? ORDER BY p.point_index LIMIT 82`).bind(scanId, keywordId, scan.config_id), observation);
  if (!rows.length || rows.length > 81 || rows.some((row) => row.state === null)) throw new UnavailableError();
  const points: GridPoint[] = rows.map((row) => {
    const measured = row.state === 'succeeded';
    return { pointIndex: row.point_index, row: row.row_index, column: row.column_index, latitude: row.latitude, longitude: row.longitude,
      state: row.state!, outcome: measured ? row.outcome : null, rank: measured ? row.rank : null,
      rankScore: measured ? row.outcome === 'not_found' ? 21 : row.rank : null,
      observedAt: measured ? optionalIso(row.observed_at) : null };
  });
  const response: Grid = { scan: scanContract(scan), keyword: keywordContract(keyword), points, summary: summarize(points), gridSize: scan.grid_size, spacingMetres: scan.spacing_metres, source };
  if (!validateContract('Grid', response)) throw new UnavailableError();
  if (observation) { observation.gridSize = response.gridSize; observation.gridPoints = points.length; observation.gridMeasured = points.filter(point => point.state === 'succeeded').length; }
  return json(response);
}
async function status(db: D1Database, env: Env, now: number, observation?: FetchObservation): Promise<Response> {
  const seconds = Math.floor(now / 1000);
  const monthParts = Object.fromEntries(new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit' }).formatToParts(new Date(now)).map(part => [part.type, part.value]));
  const budgetMonth = `${monthParts.year}-${monthParts.month}`;
  const row = await firstRow<{ scans_paused: number; recovery_active: number; monthly_reserved: number; development_reserved: number; operation_alerts: number; heartbeat: number | null; unknown_jobs: number; unfinished: number; overdue: number; scheduled_businesses: number; stale_businesses: number; schema_guards: number }>(db.prepare(`SELECT c.scans_paused,
    (SELECT active FROM recovery_control WHERE id=1) AS recovery_active,
    COALESCE((SELECT SUM(reserved_microusd) FROM scans WHERE budget_month=?),0)+COALESCE((SELECT SUM(amount_microusd) FROM recovery_reservations WHERE kind='month' AND group_key=?),0) AS monthly_reserved,
    COALESCE((SELECT SUM(reserved_microusd) FROM scans WHERE spend_phase='development'),0)+COALESCE((SELECT SUM(amount_microusd) FROM recovery_reservations WHERE kind='phase' AND group_key='development'),0) AS development_reserved,
    (SELECT COUNT(*) FROM audit_events a,json_each(a.details_json,'$.alerts') alerts WHERE a.id='operations-latest' AND a.created_at>=? AND json_extract(alerts.value,'$.severity') IN ('warning','stop')) AS operation_alerts,
    (SELECT created_at FROM audit_events WHERE subject_id='dispatcher' AND event_type='dispatcher_heartbeat' ORDER BY created_at DESC LIMIT 1) AS heartbeat,
    (SELECT COUNT(*) FROM (SELECT id FROM jobs WHERE state='unknown' UNION SELECT job_id FROM recovery_evidence WHERE review_state='unreviewed')) AS unknown_jobs,
    (SELECT COUNT(*) FROM scans WHERE state IN ('planned','running')) AS unfinished,
    (SELECT COUNT(*) FROM scans WHERE state IN ('planned','running') AND scheduled_at<?) AS overdue,
    (SELECT COUNT(*) FROM schedules) AS scheduled_businesses,
    (SELECT COUNT(*) FROM businesses b WHERE b.enabled=1 AND (
      COALESCE((SELECT MAX(s.scheduled_at) FROM scans s WHERE s.business_id=b.id AND s.state='complete'),?)<?
      OR (NOT EXISTS(SELECT 1 FROM scans s WHERE s.business_id=b.id AND s.state='complete') AND (
        EXISTS(SELECT 1 FROM schedules q WHERE q.business_id=b.id AND q.next_due_at<?)
        OR EXISTS(SELECT 1 FROM scans s WHERE s.business_id=b.id AND s.scheduled_at<?))))) AS stale_businesses,
    (SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ('scan_no_delete','job_initial_state','protect_development_ceiling','recovery_scan_guard','recovery_paid_intent_guard')) AS schema_guards
    FROM operational_control c WHERE c.id=1`).bind(budgetMonth, budgetMonth, seconds - 7200, seconds - 21600, seconds, seconds - 8 * 86400, seconds - 86400, seconds - 86400)
    , observation);
  if (!row || row.schema_guards !== 5 || !['true', 'false'].includes(env.SCANS_ENABLED)) throw new UnavailableError();
  const scansEnabled = env.SCANS_ENABLED === 'true' && row.scans_paused === 0 && row.recovery_active === 0;
  const heartbeatStale = row.scheduled_businesses > 0 && (row.heartbeat === null || row.heartbeat < seconds - 3600);
  const degraded = row.unknown_jobs > 0 || row.stale_businesses > 0 || row.overdue > 0 || heartbeatStale || row.monthly_reserved >= 4_000_000 || row.development_reserved >= 800_000 || row.operation_alerts > 0;
  const response: Status = { service: !scansEnabled ? 'paused' : degraded ? 'degraded' : 'healthy',
    applicationVersion: env.APPLICATION_VERSION, schemaVersion: '3', scansEnabled, lastDispatcherAt: optionalIso(row.heartbeat),
    staleBusinesses: row.stale_businesses, unknownJobs: row.unknown_jobs, unfinishedScans: row.unfinished, checkedAt: new Date(now).toISOString() };
  if (!validateContract('Status', response)) throw new UnavailableError();
  return json(response);
}

/** Called only after Worker authentication. Every database operation in this module is SELECT. */
export async function readApi(request: Request, env: Env, now = Date.now(), observation?: FetchObservation): Promise<Response> {
  if (!observesFetch(env)) observation = undefined;
  try {
    if (request.method !== 'GET') return apiError(404, 'not_found');
    const url = new URL(request.url);
    const cutoff = retentionCutoff(now);
    if (url.pathname === '/api/v1/businesses') { parameters(url, []); return await businesses(env.DB, cutoff, observation); }
    if (url.pathname === '/api/v1/status') { parameters(url, []); return await status(env.DB, env, now, observation); }
    const businessRoute = /^\/api\/v1\/businesses\/([^/]+)\/(keywords|scans)$/u.exec(url.pathname);
    if (businessRoute) {
      const businessId = decodePath(businessRoute[1]!);
      if (businessRoute[2] === 'keywords') return await keywords(env.DB, businessId, parameters(url, ['configId']), observation);
      return await scans(env.DB, businessId, parameters(url, ['limit', 'cursor']), cutoff, observation);
    }
    const gridRoute = /^\/api\/v1\/scans\/([^/]+)\/grid$/u.exec(url.pathname);
    if (gridRoute) return await grid(env.DB, decodePath(gridRoute[1]!), parameters(url, ['keywordId']), cutoff, env.PROVIDER_MODE === 'fixture' ? 'fixture' : 'dataforseo', observation);
    return apiError(404, 'not_found');
  } catch (error) {
    if (error instanceof InputError) return apiError(422, error.message);
    if (error instanceof MissingError) return apiError(404, error.message);
    return apiError(503, 'data_unavailable', 'Ranking data is temporarily unavailable.');
  }
}
