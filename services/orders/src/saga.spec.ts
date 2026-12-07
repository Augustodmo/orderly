import { createEnvelope, type EventData, type EventType } from '@orderly/contracts';
import { describe, expect, it } from 'vitest';
import { type OrderStatus, transition } from './saga.js';

const orderId = '7f9c2ba4-e88f-4d0a-9c3b-2f1e6a0d4b11';
const paymentId = '0b8e7d2c-3a41-4f5e-8b6c-9d0a1e2f3a4b';

function event<T extends EventType>(type: T, data: EventData<T>) {
  return createEnvelope(type, data, { source: 'inventory', correlationId: orderId });
}

const reserved = event('stock.reserved', { orderId, items: [{ sku: 'ACE-V60', quantity: 1 }] });
const rejected = event('stock.rejected', {
  orderId,
  reason: 'out_of_stock',
  missing: [{ sku: 'ACE-V60', requested: 2, available: 1 }],
});
const paid = event('payment.succeeded', { orderId, paymentId, amountCents: 18900 });
const declined = event('payment.failed', { orderId, paymentId, reason: 'card_declined' });
const released = event('stock.released', { orderId, items: [{ sku: 'ACE-V60', quantity: 1 }] });

describe('order saga', () => {
  it('follows the happy path to confirmed', () => {
    expect(transition('pending', reserved)).toEqual({ status: 'stock_reserved' });
    expect(transition('stock_reserved', paid)).toEqual({
      status: 'confirmed',
      emit: { type: 'order.confirmed' },
    });
  });

  it('rejects the order when stock is short', () => {
    expect(transition('pending', rejected)).toEqual({
      status: 'rejected',
      reason: 'out_of_stock',
      emit: { type: 'order.cancelled', reason: 'out_of_stock' },
    });
  });

  it('cancels with the payment failure reason', () => {
    expect(transition('stock_reserved', declined)).toEqual({
      status: 'cancelled',
      reason: 'card_declined',
      emit: { type: 'order.cancelled', reason: 'card_declined' },
    });
  });

  it('accepts a payment result that overtook the reservation', () => {
    expect(transition('pending', paid)?.status).toBe('confirmed');
  });

  it('does not move a reserved order back on a late reservation', () => {
    expect(transition('stock_reserved', reserved)).toBeNull();
  });

  it.each<OrderStatus>(['confirmed', 'rejected', 'cancelled'])('never reopens a %s order', (status) => {
    for (const late of [reserved, rejected, paid, declined]) {
      expect(transition(status, late)).toBeNull();
    }
  });

  it('keeps the status on events that are only part of the history', () => {
    expect(transition('cancelled', released)).toBeNull();
    expect(transition('stock_reserved', released)).toBeNull();
  });
});
