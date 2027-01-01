import type { Env } from './env';
import { observesFetch } from './fetch-workload';

/** Source-only intended schedule marker. This is the runtime controller's
 * supplied scheduled time, not observed dispatch start/end, completion,
 * metered quota, or permission. Never use it for scheduling decisions. */
export function observeScheduledTick(env: Env, controller: Pick<ScheduledController, 'cron' | 'scheduledTime'>): void {
  if (!observesFetch(env) || controller.cron !== '*/15 * * * *') return;
  const scheduledTimeMs = controller.scheduledTime;
  if (!Number.isSafeInteger(scheduledTimeMs) || scheduledTimeMs <= 0 || scheduledTimeMs % 900_000 !== 0) return;
  try {
    console.log(JSON.stringify({ event: 'tallyman_scheduled_tick', schemaVersion: 1, cron: 'quarter_hour', scheduledTimeMs }));
  } catch { /* Absent diagnostic evidence must not change execution. */ }
}
