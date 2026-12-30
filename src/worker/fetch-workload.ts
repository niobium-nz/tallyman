import type { Env } from './env';

export const observesFetch = (env: Env): boolean =>
  env.ENVIRONMENT === 'staging' && env.PROVIDER_MODE === 'fixture' && env.LOCAL_IDENTITY === 'false';

let handledAnyEvent = false;
export function markHandledEvent(env: Env): boolean {
  if (!observesFetch(env)) return false;
  const first = !handledAnyEvent;
  handledAnyEvent = true;
  return first;
}

export type Route = 'status' | 'businesses' | 'keywords' | 'history' | 'grid' | 'api_other' | 'asset';
export function categorize(path: string): Route {
  if (path === '/api/v1/status') return 'status';
  if (path === '/api/v1/businesses') return 'businesses';
  if (/^\/api\/v1\/businesses\/[^/]+\/keywords$/u.test(path)) return 'keywords';
  if (/^\/api\/v1\/businesses\/[^/]+\/scans$/u.test(path)) return 'history';
  if (/^\/api\/v1\/scans\/[^/]+\/grid$/u.test(path)) return 'grid';
  return path === '/api' || path.startsWith('/api/') ? 'api_other' : 'asset';
}

export type RemoteJwksObservation = 'response_200_observed' | 'attempted_without_200' | 'not_observed' | 'ambiguous_concurrent' | 'not_instrumented';
export interface AuthObservation { remoteJwks: RemoteJwksObservation }

export class FetchObservation implements AuthObservation {
  remoteJwks: RemoteJwksObservation = 'not_instrumented';
  route: Route = 'api_other';
  assetBindingCompleted = false;
  assetCache: 'hit' | 'miss' | 'other' | 'unknown' = 'unknown';
  gridSize: number | null = null;
  gridPoints: number | null = null;
  gridMeasured: number | null = null;
  historyRows: number | null = null;
  d1Statements = 0;
  d1RowsRead: number | null = 0;
  d1RowsWritten: number | null = 0;
  constructor(readonly firstHandledEvent: boolean) {}
  beginStatement(): void { this.d1Statements++; }
  missingMetadata(): void { this.d1RowsRead = null; this.d1RowsWritten = null; }
  recordMetadata(meta: { rows_read?: number; rows_written?: number } | undefined): void {
    if (this.d1RowsRead === null || this.d1RowsWritten === null) return;
    const read = meta?.rows_read, written = meta?.rows_written;
    if (typeof read !== 'number' || typeof written !== 'number' || !Number.isSafeInteger(read) ||
        !Number.isSafeInteger(written) || read < 0 || written < 0 ||
        !Number.isSafeInteger(this.d1RowsRead + read) || !Number.isSafeInteger(this.d1RowsWritten + written)) {
      this.missingMetadata(); return;
    }
    this.d1RowsRead += read; this.d1RowsWritten += written;
  }
  finish(response: Response): Response {
    try {
      console.log(JSON.stringify({
        event: 'tallyman_fetch_workload', schemaVersion: 1,
        firstHandledEvent: this.firstHandledEvent, remoteJwks: this.remoteJwks, route: this.route, responseStatus: response.status,
        assetBindingCompleted: this.assetBindingCompleted, assetCache: this.assetCache,
        gridSize: this.gridSize, gridPoints: this.gridPoints, gridMeasured: this.gridMeasured, historyRows: this.historyRows,
        d1Statements: this.d1Statements, d1RowsRead: this.d1RowsRead, d1RowsWritten: this.d1RowsWritten,
      }));
    } catch { /* Evidence is absent if logging fails; do not change responses. */ }
    return response;
  }
}
