import type { TallymanRepository } from '../db/repository';
import type { Env, JobMessage } from './env';
import type { QueueApiObservation } from './queue-api-observation';

export const DAILY_QUEUE_ENVELOPE = 7_500;
const DAY_SECONDS = 86_400;
export const QUEUE_ACCOUNTING_EVENTS = "('queue_publication','queue_delivery','queue_unreserved_delivery')";
const RECOVERY_INACTIVE = 'EXISTS(SELECT 1 FROM recovery_control WHERE id=1 AND active=0)';
const EXCEPTIONAL_REASONS = ['extra_batch', 'invalid_message', 'delivery_budget'] as const;
type ExceptionalReason = typeof EXCEPTIONAL_REASONS[number];

export async function reserveDeliveryOperations(repository: TallymanRepository, jobId: string, now: number,
  publicationId: string | null = null): Promise<string | null> {
  const day = Math.floor(now / DAY_SECONDS) * DAY_SECONDS;
  const deliveryId = crypto.randomUUID();
  const result = await repository.db.prepare(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
    SELECT ?,'queue_delivery',?,?,? WHERE ${RECOVERY_INACTIVE} AND COALESCE((SELECT SUM(json_extract(details_json,'$.estimatedOps'))
      FROM audit_events WHERE event_type IN ${QUEUE_ACCOUNTING_EVENTS} AND created_at>=? AND created_at<?),0)+2<=?`)
    .bind(deliveryId, jobId, now, JSON.stringify({ estimatedOps: 2, publicationId }), day, day + DAY_SECONDS, DAILY_QUEUE_ENVELOPE).run();
  // Only a confirmed zero-row result proves no normal reservation was made.
  // A failed or malformed acknowledgement may hide an accepted write; never
  // treat it as a budget refusal and debit the same delivery a second time.
  if (result?.success !== true || ![0, 1].includes(result.meta?.changes)) throw new Error('delivery_reservation_unconfirmed');
  return result.meta.changes === 1 ? deliveryId : null;
}

/** Bound the local estimate of an already received unreserved delivery.
 * No message body or identity, no new admission, no measured-cost claim. */
export async function recordExceptionalDeliveryOperations(repository: TallymanRepository, receivedMessages: number,
  reason: ExceptionalReason, now: number): Promise<boolean> {
  if (!Number.isSafeInteger(receivedMessages) || receivedMessages < 1 || receivedMessages > 100 ||
      !EXCEPTIONAL_REASONS.includes(reason) || !Number.isSafeInteger(now) || now <= 0) return false;
  try {
    const result = await repository.db.prepare(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
      SELECT ?,'queue_unreserved_delivery','queue-accounting',?,? WHERE ${RECOVERY_INACTIVE}`)
      .bind(crypto.randomUUID(), now, JSON.stringify({ estimatedOps: 4 * receivedMessages, receivedMessages, reason })).run();
    return result?.success === true && result.meta?.changes === 1;
  } catch { return false; }
}


/** Reserve a conservative queue envelope before publishing; an ambiguous send remains counted. */
export async function dispatchPending(repository: TallymanRepository, env: Pick<Env, 'JOBS' | 'SCANS_ENABLED'>, now: number,
  beforeOperation: () => void = () => {}, onPublished: (count: number) => void = () => {}, observation?: QueueApiObservation): Promise<number> {
  if (env.SCANS_ENABLED !== 'true') return 0;
  beforeOperation();
  const candidates = await repository.db.prepare(`SELECT j.id,j.scan_id FROM jobs j JOIN scans s ON s.id=j.scan_id
    JOIN businesses b ON b.id=s.business_id JOIN spending_phases p ON p.id=s.spend_phase
    WHERE j.state='pending' AND j.paid_attempts=0 AND s.deadline_at>? AND b.enabled=1 AND p.enabled=1
      AND EXISTS(SELECT 1 FROM operational_control WHERE id=1 AND scans_paused=0)
      AND (j.last_enqueued_at IS NULL OR j.last_enqueued_at<=?)
      AND (SELECT COUNT(*) FROM audit_events a WHERE a.subject_id=j.id AND a.event_type='queue_publication')<4
    ORDER BY j.last_enqueued_at,j.id LIMIT 25`).bind(now, now - 3600).all<{ id: string; scan_id: string }>();
  const day = Math.floor(now / DAY_SECONDS) * DAY_SECONDS;
  const reserved: Array<{ publicationId: string; message: JobMessage }> = [];
  for (const candidate of candidates.results) {
    const publicationId = crypto.randomUUID();
    beforeOperation();
    const admitted = await repository.db.prepare(`INSERT INTO audit_events(id,event_type,subject_id,created_at,details_json)
      SELECT ?,'queue_publication',j.id,?,? FROM jobs j JOIN scans s ON s.id=j.scan_id
      JOIN businesses b ON b.id=s.business_id JOIN spending_phases p ON p.id=s.spend_phase
      WHERE j.id=? AND j.state='pending' AND j.paid_attempts=0 AND s.deadline_at>? AND b.enabled=1 AND p.enabled=1
      AND EXISTS(SELECT 1 FROM operational_control WHERE id=1 AND scans_paused=0)
      AND (j.last_enqueued_at IS NULL OR j.last_enqueued_at<=?)
      AND NOT EXISTS(SELECT 1 FROM audit_events a WHERE a.subject_id=j.id AND a.event_type='queue_publication' AND a.created_at>?)
      AND (SELECT COUNT(*) FROM audit_events a WHERE a.subject_id=j.id AND a.event_type='queue_publication')<4
      AND COALESCE((SELECT SUM(json_extract(details_json,'$.estimatedOps')) FROM audit_events
        WHERE event_type IN ${QUEUE_ACCOUNTING_EVENTS} AND created_at>=? AND created_at<?),0)+3<=?`)
      .bind(publicationId, now, JSON.stringify({ estimatedOps: 3, status: 'intent' }), candidate.id,
        now, now - 3600, now - 60, day, day + DAY_SECONDS, DAILY_QUEUE_ENVELOPE).run();
    if (admitted.success && admitted.meta.changes === 1) {
      reserved.push({ publicationId, message: { version: 2, jobId: candidate.id, scanId: candidate.scan_id, publicationId } });
    }
  }
  if (!reserved.length) return 0;
  // A thrown send can still have accepted messages. Leave counted intents for bounded repair.
  beforeOperation();
  const messages = reserved.map(({ message }) => ({ body: message, contentType: 'json' as const }));
  observation?.sendAttempted(messages.length);
  await env.JOBS.sendBatch(messages);
  observation?.sendResolved(messages.length);
  // Only a resolved Queue send confirms acceptance. An intent or thrown send is never a completed publication metric.
  onPublished(reserved.length);
  beforeOperation();
  await repository.db.batch(reserved.flatMap(({ publicationId, message }) => [
    repository.db.prepare("UPDATE jobs SET last_enqueued_at=? WHERE id=? AND state='pending'").bind(now, message.jobId),
    repository.db.prepare("UPDATE audit_events SET details_json=? WHERE id=?")
      .bind(JSON.stringify({ estimatedOps: 3, status: 'published' }), publicationId),
  ]));
  return reserved.length;
}
