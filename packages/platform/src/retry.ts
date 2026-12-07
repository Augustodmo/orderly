/**
 * What to do with a message whose handler failed.
 *
 * `attempt` counts the deliveries that already failed (1 after the first
 * failure). Each delay has its own retry queue, so a message waiting 30s
 * never blocks one that waits 1s: a single queue with per-message TTL only
 * expires messages from its head.
 */
export type RetryDecision =
  | { action: 'retry'; delayMs: number; queue: string }
  | { action: 'dead-letter'; queue: string };

export function retryQueueName(queue: string, delayMs: number) {
  return `${queue}.retry.${delayMs}ms`;
}

export function deadLetterQueueName(queue: string) {
  return `${queue}.dead-letter`;
}

export function decideRetry(
  queue: string,
  attempt: number,
  delays: readonly number[],
  permanent: boolean,
): RetryDecision {
  const delayMs = delays[attempt - 1];
  if (permanent || delayMs === undefined) {
    return { action: 'dead-letter', queue: deadLetterQueueName(queue) };
  }
  return { action: 'retry', delayMs, queue: retryQueueName(queue, delayMs) };
}

/**
 * A failure that will not go away by trying again (a payload that breaks a
 * business rule, a bug). Goes straight to the dead-letter queue.
 */
export class PermanentError extends Error {
  override name = 'PermanentError';
}
