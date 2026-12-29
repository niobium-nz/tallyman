import type { Env } from './env';

export type QueueWorkloadKind = 'provider_result' | 'loss_probe_ack' | 'suppressed_original_ack' |
  'suppressed_legacy_ack' | 'terminal_ack' | 'other_ack' | 'retry';
/** Private staging evidence only. IDs are synthetic job/audit correlations, never account or search data.
 * Platform request/version IDs are supplied by Cloudflare logs, not generated here.
 */
export interface QueueWorkloadEvent {
  event: 'tallyman_queue_workload'; schemaVersion: 1; profile: NonNullable<Env['FIXTURE_SCENARIO']>;
  applicationVersion: string; benchmarkUntil: number | null; at: number;
  kind: QueueWorkloadKind; completed: boolean; batchSize: number;
  jobId: string | null; scanId: string | null; publicationId: string | null; deliveryId: string | null;
  attemptId: string | null; armId: string | null; dropId: string | null; ackId: string | null;
  providerCalls: 0 | 1; outcomeSaved: boolean; resultState: 'succeeded' | 'failed' | 'unknown' | null;
  errorCode: string | null; reason: string | null;
}
export function queueWorkload(env: Env, batchSize: number): QueueWorkloadEvent {
  return { event: 'tallyman_queue_workload', schemaVersion: 1, profile: env.FIXTURE_SCENARIO ?? 'ranked',
    applicationVersion: env.APPLICATION_VERSION, benchmarkUntil: env.STAGING_BENCHMARK_UNTIL ? Number(env.STAGING_BENCHMARK_UNTIL) : null,
    at: Math.floor(Date.now() / 1000), kind: 'other_ack', completed: false, batchSize,
    jobId: null, scanId: null, publicationId: null, deliveryId: null, attemptId: null, armId: null, dropId: null, ackId: null,
    providerCalls: 0, outcomeSaved: false, resultState: null, errorCode: null, reason: 'unclassified' };
}
/** The consumer calls this after ack/retry and any required durable post-ack observation. */
export function emitQueueWorkload(env: Env, event: QueueWorkloadEvent): void {
  if (env.ENVIRONMENT !== 'staging' || env.PROVIDER_MODE !== 'fixture') return;
  console.log(JSON.stringify({ ...event, at: Math.floor(Date.now() / 1000) }));
}
