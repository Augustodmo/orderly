import type { Envelope } from '@orderly/contracts';

export type OrderStatus = 'pending' | 'stock_reserved' | 'confirmed' | 'rejected' | 'cancelled';
export type CancelReason = 'out_of_stock' | 'card_declined' | 'insufficient_funds';

export const FINAL_STATUSES: readonly OrderStatus[] = ['confirmed', 'rejected', 'cancelled'];

export interface Transition {
  status: OrderStatus;
  reason?: CancelReason;
  /** What the order service announces when the saga ends. */
  emit?: { type: 'order.confirmed' } | { type: 'order.cancelled'; reason: CancelReason };
}

/**
 * The order's side of the saga, as a pure function of its current status and
 * an incoming event. There is no orchestrator: each service reacts to events,
 * and this table is how the order service follows along.
 *
 *   pending ──stock.reserved──► stock_reserved ──payment.succeeded──► confirmed
 *      │                              │
 *      └──stock.rejected──► rejected  └──payment.failed──► cancelled (inventory releases the stock)
 *
 * Messages can arrive out of order after retries (a payment result before the
 * reservation it depends on), so payment events are accepted from `pending` too.
 * Events that do not move a final order are ignored: redeliveries and late
 * messages cannot reopen a finished saga.
 */
export function transition(status: OrderStatus, event: Envelope): Transition | null {
  if (FINAL_STATUSES.includes(status)) return null;

  switch (event.type) {
    case 'stock.reserved':
      return status === 'pending' ? { status: 'stock_reserved' } : null;

    case 'stock.rejected':
      return {
        status: 'rejected',
        reason: 'out_of_stock',
        emit: { type: 'order.cancelled', reason: 'out_of_stock' },
      };

    case 'payment.succeeded':
      return { status: 'confirmed', emit: { type: 'order.confirmed' } };

    case 'payment.failed': {
      const reason = (event as Envelope<'payment.failed'>).data.reason;
      return { status: 'cancelled', reason, emit: { type: 'order.cancelled', reason } };
    }

    default:
      return null;
  }
}
