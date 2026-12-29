import { afterEach, describe, expect, it } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';
import { readApi } from '../../src/worker/api';
import type { Env } from '../../src/worker/env';
import { TallymanRepository, type AdmissionInput } from '../../src/db/repository';
import { validateContract } from '../../src/shared/validation';
import { SqliteD1 } from '../db/sqlite-d1';
import { configFixture } from '../db/fixtures';

const NOW = Date.parse('2027-01-05T23:00:00Z');
const SECOND = Math.floor(NOW / 1000);
const opened: SqliteD1[] = [];
afterEach(() => { for (const instance of opened.splice(0)) instance.sqlite.close(); });
function environment(db: D1Database): Env {
  return { DB: db, ENVIRONMENT: 'local', PROVIDER_MODE: 'fixture', LOCAL_IDENTITY: 'true', SCANS_ENABLED: 'true', APPLICATION_VERSION: 'fixture-version',
    JOBS: { send: () => { throw new Error('API must not enqueue'); } } as unknown as Env['JOBS'],
    ASSETS: { fetch: () => { throw new Error('API must not fetch assets'); } } as unknown as Env['ASSETS'] };
}
async function fixture(): Promise<{ db: SqliteD1; env: Env; repository: TallymanRepository }> {
  const db = new SqliteD1(); opened.push(db);
  const repository = new TallymanRepository(db.asD1());
  const config = configFixture(); config.keywords = ['fixture']; config.grid.excludedPointIndexes = Array.from({ length: 46 }, (_v, n) => n + 3);
  await repository.importConfig(config, { id: 'config-one', revision: 1, sourceCommit: 'abcdef123456', createdAt: SECOND - 10 });
  await repository.setBusinessEnabled('fixture-business', true, SECOND - 5); await repository.setPaused(false, 'Synthetic read fixture', SECOND - 5);
  return { db, env: environment(db.asD1()), repository };
}
async function addScan(repository: TallymanRepository, id: string, time = SECOND): Promise<void> {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-NZ', { timeZone: 'Pacific/Auckland', year: 'numeric', month: '2-digit' })
    .formatToParts(new Date(time * 1000)).map((part) => [part.type, part.value]));
  const input: AdmissionInput = { id, businessId: 'fixture-business', configId: 'config-one', phase: 'development', now: time,
    scheduledAt: time, scheduleSlot: `manual:${id}`, hardEnabled: true,
    mode: { kind: 'calibration', approvalId: id, budgetMonth: `${parts.year}-${parts.month}` } };
  expect((await repository.admitScan(input)).admitted).toBe(true);
}
async function qualityGrid(repository: TallymanRepository, db: SqliteD1, scanId: string, allComplete = false): Promise<void> {
  const ids = db.sqlite.prepare('SELECT id FROM jobs WHERE scan_id=? ORDER BY point_index').all(scanId).map((row) => String(row.id));
  for (const id of ids) { await repository.claimJob(id, 'owner', SECOND); await repository.startPaidAttempt(id, 'owner', SECOND, true); }
  await repository.recordOutcome(ids[0]!, 'owner', { state: 'succeeded', outcome: 'ranked', rank: 3, observedAt: SECOND, providerTaskId: 'ranked' }, SECOND + 1);
  await repository.recordOutcome(ids[1]!, 'owner', { state: 'succeeded', outcome: 'not_found', observedAt: SECOND, providerTaskId: 'absent' }, SECOND + 1);
  await repository.recordOutcome(ids[2]!, 'owner', allComplete
    ? { state: 'succeeded', outcome: 'ranked', rank: 1, observedAt: SECOND, providerTaskId: 'last' }
    : { state: 'unknown', errorCode: 'timeout' }, SECOND + 1);
}
const request = (path: string, method = 'GET'): Request => new Request(`https://tallyman.niobium.co.nz${path}`, { method });

describe('read-only MVP API', () => {
  it('returns latest complete business state while retaining a newer partial scan separately', async () => {
    const { db, env, repository } = await fixture();
    await addScan(repository, 'complete', SECOND - 10); await qualityGrid(repository, db, 'complete', true);
    await addScan(repository, 'partial'); await qualityGrid(repository, db, 'partial');
    await repository.activateConfig({ businessId: 'fixture-business', configId: 'config-one', nextSlot: '2027-01-13', nextDueAt: SECOND + 604800, now: SECOND });
    const response = await readApi(request('/api/v1/businesses'), env, NOW + 2000);
    expect(response.status).toBe(200); expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    const body = await response.json() as { businesses: unknown[] };
    expect(body.businesses).toHaveLength(1); expect(validateContract('Business', body.businesses[0])).toBe(true);
    expect(body.businesses[0]).toMatchObject({ activeConfigId: 'config-one', lastCompleteScanId: 'complete', enabled: true });
    const scans = await (await readApi(request('/api/v1/businesses/fixture-business/scans'), env, NOW + 2000)).json() as { scans: { id: string; state: string }[] };
    expect(scans.scans[0]).toMatchObject({ id: 'partial', state: 'partial' });
  });
  it('defaults keywords to the active configuration and supports explicit historical revisions', async () => {
    const { env, repository } = await fixture();
    await repository.activateConfig({ businessId: 'fixture-business', configId: 'config-one', nextSlot: '2027-01-13', nextDueAt: SECOND + 604800, now: SECOND });
    const response = await readApi(request('/api/v1/businesses/fixture-business/keywords'), env, NOW);
    const body = await response.json() as { configId: string; keywords: unknown[] };
    expect(response.status).toBe(200); expect(body.configId).toBe('config-one'); expect(validateContract('Keyword', body.keywords[0])).toBe(true);
    expect((await readApi(request('/api/v1/businesses/fixture-business/keywords?configId=config-one'), env, NOW)).status).toBe(200);
  });
  it('keeps unknown points null, scores measured absence21, and provides explicit grid/source metadata', async () => {
    const { db, env, repository } = await fixture(); await addScan(repository, 'quality'); await qualityGrid(repository, db, 'quality');
    const response = await readApi(request('/api/v1/scans/quality/grid?keywordId=config-one:keyword:0'), env, NOW + 2000);
    const body = await response.json() as { points: { state: string; rank: number | null; rankScore: number | null }[]; summary: unknown };
    expect(response.status).toBe(200); expect(validateContract('Grid', body)).toBe(true);
    expect(body).toMatchObject({ gridSize: 7, spacingMetres: 750, source: 'fixture' });
    expect(body.points.map((point) => point.rankScore)).toEqual([3, 21, null]);
    expect(body.points[2]).toMatchObject({ state: 'unknown', rank: null, rankScore: null });
    expect(body.summary).toEqual({ expectedCount: 3, measuredCount: 2, complete: false, meanRankScore: 12, top3Rate: 0.5, top10Rate: 0.5 });
  });
  it('uses scoped keyset pagination and stable ordering across timestamp ties', async () => {
    const { env, repository } = await fixture();
    for (let n = 0; n < 23; n += 1) await addScan(repository, `scan-${String(n).padStart(2, '0')}`);
    const first = await (await readApi(request('/api/v1/businesses/fixture-business/scans'), env, NOW)).json() as { scans: { id: string }[]; nextCursor: string };
    expect(first.scans).toHaveLength(20); expect(first.scans[0]?.id).toBe('scan-22');
    const second = await (await readApi(request(`/api/v1/businesses/fixture-business/scans?cursor=${first.nextCursor}`), env, NOW)).json() as { scans: { id: string }[]; nextCursor: string | null };
    expect(second.scans).toHaveLength(3); expect(second.nextCursor).toBeNull();
    expect(new Set([...first.scans, ...second.scans].map((scan) => scan.id)).size).toBe(23);
    const other = configFixture(); other.business.id = 'other-business';
    await repository.importConfig(other, { id: 'other-config', revision: 1, sourceCommit: 'abcdef123456', createdAt: SECOND });
    expect((await readApi(request(`/api/v1/businesses/other-business/scans?cursor=${first.nextCursor}`), env, NOW)).status).toBe(422);
    expect((await readApi(request('/api/v1/businesses/fixture-business/scans?limit=50'), env, NOW)).status).toBe(200);
  });
  it.each([
    '/api/v1/businesses?unknown=1', '/api/v1/status?verbose=true',
    '/api/v1/businesses/fixture-business/scans?limit=51', '/api/v1/businesses/fixture-business/scans?limit=0',
    '/api/v1/businesses/fixture-business/scans?limit=1&limit=2', '/api/v1/businesses/fixture-business/scans?limit=1.5',
    '/api/v1/businesses/fixture-business/scans?cursor=', '/api/v1/businesses/fixture-business/scans?cursor=not-json',
    '/api/v1/businesses/fixture-business/keywords?configId=', '/api/v1/scans/quality/grid',
    '/api/v1/scans/quality/grid?keywordId=x&keywordId=y', '/api/v1/businesses/%ZZ/keywords',
    `/api/v1/businesses/${'x'.repeat(129)}/scans`,
  ])('rejects malformed or unsupported query: %s', async (path) => {
    const { env } = await fixture(); const response = await readApi(request(path), env, NOW);
    expect(response.status).toBe(422); expect(validateContract('Error', await response.json())).toBe(true);
  });
  it('distinguishes missing records from cross-configuration scope mismatch', async () => {
    const { env, repository } = await fixture(); await addScan(repository, 'known');
    const other = configFixture(); other.business.id = 'other-business';
    await repository.importConfig(other, { id: 'other-config', revision: 1, sourceCommit: 'abcdef123456', createdAt: SECOND });
    expect((await readApi(request('/api/v1/businesses/fixture-business/keywords?configId=other-config'), env, NOW)).status).toBe(422);
    expect((await readApi(request('/api/v1/scans/known/grid?keywordId=other-config:keyword:0'), env, NOW)).status).toBe(422);
    expect((await readApi(request('/api/v1/scans/absent/grid?keywordId=config-one:keyword:0'), env, NOW)).status).toBe(404);
    expect((await readApi(request('/api/v1/businesses/absent/scans'), env, NOW)).status).toBe(404);
  });
  it('hides expired detail/history while retaining accounting rows', async () => {
    const { db, env, repository } = await fixture();
    await addScan(repository, 'old', Math.floor(Date.parse('2025-11-01T00:00:00Z') / 1000));
    const response = await readApi(request('/api/v1/businesses/fixture-business/scans'), env, NOW);
    expect(await response.json()).toEqual({ scans: [], nextCursor: null });
    expect((await readApi(request('/api/v1/scans/old/grid?keywordId=config-one:keyword:0'), env, NOW)).status).toBe(404);
    expect(db.sqlite.prepare("SELECT count(*) AS n FROM scans WHERE id='old'").get()?.n).toBe(1);
  });
  it('reports heartbeat, pause, unknown quality, and stale enabled businesses', async () => {
    const { db, env, repository } = await fixture(); await addScan(repository, 'unknown'); await qualityGrid(repository, db, 'unknown');
    db.sqlite.prepare('INSERT INTO audit_events VALUES (?,?,?,?,?)').run('heartbeat', 'dispatcher_heartbeat', 'dispatcher', SECOND, '{}');
    const response = await readApi(request('/api/v1/status'), env, NOW + 2000); const body = await response.json();
    expect(response.status).toBe(200); expect(validateContract('Status', body)).toBe(true);
    expect(body).toMatchObject({ service: 'degraded', unknownJobs: 1, scansEnabled: true, lastDispatcherAt: new Date(NOW).toISOString(), schemaVersion: '3' });
    await repository.setPaused(true, 'Pause', SECOND);
    expect(await (await readApi(request('/api/v1/status'), env, NOW + 9 * 86400000)).json()).toMatchObject({ service: 'paused', staleBusinesses: 1, scansEnabled: false });
  });
  it('degrades for held budget warnings, fresh operational warnings and unresolved recovery evidence', async () => {
    const { db, env } = await fixture();
    const read = async () => (await readApi(request('/api/v1/status'), env, NOW)).json();
    expect(await read()).toMatchObject({ service: 'healthy', unknownJobs: 0 });
    db.sqlite.prepare("INSERT INTO recovery_reservations VALUES('incident','month','2027-01',4000000,?)").run(SECOND);
    expect(await read()).toMatchObject({ service: 'degraded' });
    const other = await fixture();
    other.db.sqlite.prepare("INSERT INTO recovery_reservations VALUES('incident','phase','development',800000,?)").run(SECOND);
    expect(await (await readApi(request('/api/v1/status'), other.env, NOW)).json()).toMatchObject({ service: 'degraded' });
    const observation = await fixture();
    observation.db.sqlite.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?)').run('operations-latest','operation_observation','operations',SECOND,JSON.stringify({ alerts: [{ code: 'usage_observation_missing', severity: 'warning' }] }));
    expect(await (await readApi(request('/api/v1/status'), observation.env, NOW)).json()).toMatchObject({ service: 'degraded' });
    observation.db.sqlite.prepare("INSERT INTO recovery_evidence VALUES('incident','lost-job','lost-scan','unknown',?,NULL,'unreviewed')").run(SECOND);
    expect(await (await readApi(request('/api/v1/status'), observation.env, NOW)).json()).toMatchObject({ service: 'degraded', unknownJobs: 1 });
    observation.db.sqlite.exec('UPDATE recovery_control SET active=1');
    expect(await (await readApi(request('/api/v1/status'), observation.env, NOW)).json()).toMatchObject({ service: 'paused', scansEnabled: false });
  });
  it('exposes no future feature or mutation and leaves the ledger unchanged through browsing', async () => {
    const { db, env, repository } = await fixture(); await addScan(repository, 'read');
    const before = db.sqlite.prepare('SELECT total_changes() AS n').get()?.n;
    const paths = ['/api/v1/businesses', '/api/v1/businesses/fixture-business/scans', '/api/v1/businesses/fixture-business/keywords?configId=config-one', '/api/v1/scans/read/grid?keywordId=config-one:keyword:0', '/api/v1/status'];
    for (const path of paths) expect((await readApi(request(path), env, NOW)).status).toBe(200);
    expect(db.sqlite.prepare('SELECT total_changes() AS n').get()?.n).toBe(before);
    for (const path of ['/api/v1/comparisons', '/api/v1/businesses/fixture-business/trends', '/api/v1/scans/read/export.csv']) expect((await readApi(request(path), env, NOW)).status).toBe(404);
    expect((await readApi(request('/api/v1/businesses', 'POST'), env, NOW)).status).toBe(404);
  });
  it('fails closed for unavailable/inconsistent data without leaking database diagnostics', async () => {
    const env = environment({ prepare: () => { throw new Error('private SQL and credentials'); } } as unknown as D1Database);
    const response = await readApi(request('/api/v1/businesses'), env, NOW);
    expect(response.status).toBe(503); expect(await response.text()).not.toContain('private SQL');
    const state = await fixture(); await addScan(state.repository, 'broken'); state.db.sqlite.exec("DELETE FROM jobs WHERE scan_id='broken'");
    expect((await readApi(request('/api/v1/scans/broken/grid?keywordId=config-one:keyword:0'), state.env, NOW)).status).toBe(503);
  });
});
