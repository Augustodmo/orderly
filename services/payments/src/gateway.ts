import { setTimeout as sleep } from 'node:timers/promises';

export type ChargeResult =
  | { status: 'approved'; reference: string }
  | { status: 'declined'; reason: 'card_declined' | 'insufficient_funds' };

/** The provider is down or timed out. Worth trying again later. */
export class GatewayUnavailableError extends Error {
  override name = 'GatewayUnavailableError';
}

/**
 * Stands in for a card processor. The token decides the outcome, the way
 * test cards work at real providers:
 *
 *   tok_approved            approved
 *   tok_declined            declined (card_declined)
 *   tok_insufficient_funds  declined (insufficient_funds)
 *   tok_flaky               unavailable on the first two calls, then approved
 *
 * Calls are idempotent by key, like real providers: retrying a charge that
 * actually went through returns the first result instead of charging twice.
 * That is what makes it safe to call the gateway inside a message handler
 * that may run more than once.
 */
export class FakeGateway {
  private readonly results = new Map<string, ChargeResult>();
  private readonly calls = new Map<string, number>();

  constructor(private readonly latencyMs = 0) {}

  async charge(input: { idempotencyKey: string; token: string; amountCents: number }): Promise<ChargeResult> {
    if (this.latencyMs) await sleep(this.latencyMs);

    const previous = this.results.get(input.idempotencyKey);
    if (previous) return previous;

    const call = (this.calls.get(input.idempotencyKey) ?? 0) + 1;
    this.calls.set(input.idempotencyKey, call);

    if (input.token === 'tok_flaky' && call <= 2) {
      throw new GatewayUnavailableError('Gateway timed out (503)');
    }

    const result: ChargeResult =
      input.token === 'tok_declined'
        ? { status: 'declined', reason: 'card_declined' }
        : input.token === 'tok_insufficient_funds'
          ? { status: 'declined', reason: 'insufficient_funds' }
          : { status: 'approved', reference: `ch_${input.idempotencyKey.replaceAll('-', '').slice(0, 20)}` };

    this.results.set(input.idempotencyKey, result);
    return result;
  }
}
