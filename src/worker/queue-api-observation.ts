import type { Env } from './env';
import { observesFetch } from './fetch-workload';

type Handler = 'queue' | 'scheduled';
type Completion = 'returned' | 'threw';
type Counter = { attempted: number; returned: number };

/** Request-local diagnostic only. A returned call is not a remote receipt,
 * billing measurement, complete account operation count, or native success. */
export class QueueApiObservation {
  private receivedMessages: number | null = null;
  private readonly ack: Counter = { attempted: 0, returned: 0 };
  private readonly retry: Counter = { attempted: 0, returned: 0 };
  private readonly sends: Counter = { attempted: 0, returned: 0 };
  private readonly sendMessages: Counter = { attempted: 0, returned: 0 };
  constructor(private readonly handler: Handler) {}
  received(count: number): void { this.receivedMessages = count; }
  ackAttempted(): void { this.ack.attempted++; }
  ackReturned(): void { this.ack.returned++; }
  retryAttempted(): void { this.retry.attempted++; }
  retryReturned(): void { this.retry.returned++; }
  sendAttempted(messages: number): void { this.sends.attempted++; this.sendMessages.attempted += messages; }
  sendResolved(messages: number): void { this.sends.returned++; this.sendMessages.returned += messages; }
  record(handlerResult: Completion) {
    return {
      event: 'tallyman_queue_api_observation', schemaVersion: 1,
      handler: this.handler, handlerResult, receivedMessages: this.receivedMessages,
      ackAttempted: this.ack.attempted, ackReturned: this.ack.returned, ackWithoutReturn: this.ack.attempted - this.ack.returned,
      retryAttempted: this.retry.attempted, retryReturned: this.retry.returned, retryWithoutReturn: this.retry.attempted - this.retry.returned,
      sendBatchAttempted: this.sends.attempted, sendBatchResolved: this.sends.returned,
      sendBatchAmbiguous: this.sends.attempted - this.sends.returned,
      sendMessagesAttempted: this.sendMessages.attempted, sendMessagesResolved: this.sendMessages.returned,
      sendMessagesAmbiguous: this.sendMessages.attempted - this.sendMessages.returned,
      remoteReceipt: 'not_observed', nativeOutcome: 'not_evaluated',
      billableOperations: 'not_evaluated', accountCoverage: 'not_evaluated',
    };
  }
  finish(handlerResult: Completion): void {
    try { console.log(JSON.stringify(this.record(handlerResult))); }
    catch { /* Diagnostic logging cannot change the handler's outcome. */ }
  }
}
export function queueApiObservation(env: Env, handler: Handler): QueueApiObservation | undefined {
  return observesFetch(env) ? new QueueApiObservation(handler) : undefined;
}
