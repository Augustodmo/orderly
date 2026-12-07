import { describe, expect, it } from 'vitest';
import { createEnvelope, InvalidEnvelopeError, parseEnvelope } from './events.js';

const orderId = '7f9c2ba4-e88f-4d0a-9c3b-2f1e6a0d4b11';

describe('envelopes', () => {
  const placed = createEnvelope(
    'order.placed',
    {
      orderId,
      customerEmail: 'ana@exemplo.com',
      paymentToken: 'tok_approved',
      totalCents: 9780,
      items: [{ sku: 'CAF-BOURBON-250', quantity: 2, unitPriceCents: 4890 }],
    },
    { source: 'orders', correlationId: orderId },
  );

  it('round-trips through JSON', () => {
    expect(parseEnvelope(JSON.parse(JSON.stringify(placed)))).toEqual(placed);
  });

  it('starts a causation chain at the first event', () => {
    expect(placed.causationId).toBeNull();
    expect(placed.version).toBe(1);
  });

  it('refuses an unknown event type', () => {
    expect(() => parseEnvelope({ ...placed, type: 'order.teleported' })).toThrow(InvalidEnvelopeError);
  });

  it('validates the payload against its type', () => {
    expect(() => parseEnvelope({ ...placed, data: { ...placed.data, items: [] } })).toThrow(
      /Invalid order.placed payload/,
    );
  });

  it('will not build an event that breaks its own contract', () => {
    expect(() =>
      createEnvelope(
        'stock.reserved',
        { orderId: 'not-a-uuid', items: [] },
        { source: 'inventory', correlationId: orderId },
      ),
    ).toThrow();
  });
});
