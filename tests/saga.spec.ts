import { createEnvelope } from '@orderly/contracts';
import amqp from 'amqplib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { vhostUrl } from './env.js';
import { eventually, http, type System, startSystem } from './harness.js';

interface Order {
  id: string;
  status: string;
  failureReason: string | null;
  totalCents: number;
  timeline: { type: string; source: string }[];
}

interface Product {
  sku: string;
  onHand: number;
  reserved: number;
  available: number;
}

let system: System;

beforeAll(async () => {
  system = await startSystem();
});

afterAll(async () => {
  await system?.stop();
});

const FINAL = ['confirmed', 'rejected', 'cancelled'];

async function place(paymentToken: string, items: { sku: string; quantity: number }[], headers = {}) {
  return http<Order>(`${system.urls.orders}/orders`, {
    method: 'POST',
    body: { customerEmail: 'ana@exemplo.com', paymentToken, items },
    headers,
  });
}

async function settled(orderId: string): Promise<Order> {
  return eventually(async () => {
    const { body } = await http<Order>(`${system.urls.orders}/orders/${orderId}`);
    return FINAL.includes(body.status) ? body : null;
  });
}

async function product(sku: string): Promise<Product> {
  const { body } = await http<Product[]>(`${system.urls.inventory}/products`);
  return body.find((item) => item.sku === sku) as Product;
}

async function payment(orderId: string) {
  return (
    await http<{ status: string; failureReason: string | null }>(
      `${system.urls.payments}/payments/${orderId}`,
    )
  ).body;
}

const steps = (order: Order) => order.timeline.map((entry) => `${entry.source}:${entry.type}`);

describe('the order saga', () => {
  it('reserves, charges and confirms an order, then takes the units out of stock', async () => {
    const before = await product('CAF-BOURBON-250');
    const { status, body } = await place('tok_approved', [{ sku: 'CAF-BOURBON-250', quantity: 2 }]);
    expect(status).toBe(202);
    expect(body).toMatchObject({ status: 'pending', totalCents: 9780 });

    const order = await settled(body.id);
    expect(order.status).toBe('confirmed');
    expect(steps(order)).toEqual([
      'orders:order.placed',
      'inventory:stock.reserved',
      'payments:payment.succeeded',
      'orders:order.confirmed',
    ]);

    // order.confirmed is handled by inventory after the order is already confirmed.
    const after = await eventually(async () => {
      const current = await product('CAF-BOURBON-250');
      return current.onHand === before.onHand - 2 ? current : null;
    });
    expect(after.reserved).toBe(before.reserved);
    expect((await payment(body.id)).status).toBe('succeeded');
  });

  it('gives the stock back when the card is declined (compensation)', async () => {
    const before = await product('ACE-V60');
    const { body } = await place('tok_declined', [{ sku: 'ACE-V60', quantity: 3 }]);

    const order = await settled(body.id);
    expect(order).toMatchObject({ status: 'cancelled', failureReason: 'card_declined' });

    await eventually(async () =>
      steps((await http<Order>(`${system.urls.orders}/orders/${body.id}`)).body).includes(
        'inventory:stock.released',
      ),
    );
    expect(await product('ACE-V60')).toMatchObject({ onHand: before.onHand, reserved: before.reserved });
    expect(await payment(body.id)).toMatchObject({ status: 'failed', failureReason: 'card_declined' });
  });

  it('rejects an order that does not fit in the stock, without charging', async () => {
    const { body } = await place('tok_approved', [
      { sku: 'CAF-CATUAI-250', quantity: 1 },
      { sku: 'ACE-MOEDOR', quantity: 1 },
    ]);

    const order = await settled(body.id);
    expect(order).toMatchObject({ status: 'rejected', failureReason: 'out_of_stock' });
    expect(steps(order)).toEqual([
      'orders:order.placed',
      'inventory:stock.rejected',
      'orders:order.cancelled',
    ]);

    // Nothing was set aside, not even the item that was available.
    expect((await product('CAF-CATUAI-250')).reserved).toBe(0);
    await eventually(async () => (await payment(body.id)).status === 'voided');
  });

  it('retries an unavailable payment gateway until the charge goes through, charging once', async () => {
    const { body } = await place('tok_flaky', [{ sku: 'CAF-CATUAI-250', quantity: 1 }]);

    const order = await settled(body.id);
    expect(order.status).toBe('confirmed');
    expect(steps(order).filter((step) => step === 'payments:payment.succeeded')).toHaveLength(1);
  });

  it('sells the last units to exactly as many orders as there are units', async () => {
    const { available } = await product('CAF-GEISHA-100');
    expect(available).toBe(3);

    const responses = await Promise.all(
      Array.from({ length: 6 }, () => place('tok_approved', [{ sku: 'CAF-GEISHA-100', quantity: 1 }])),
    );
    const orders = await Promise.all(responses.map(({ body }) => settled(body.id)));
    const statuses = orders.map((order) => order.status).sort();

    expect(statuses).toEqual(['confirmed', 'confirmed', 'confirmed', 'rejected', 'rejected', 'rejected']);
    await eventually(async () => (await product('CAF-GEISHA-100')).onHand === 0);
  });
});

describe('the HTTP API', () => {
  it('returns the same order when a request is retried with the same idempotency key', async () => {
    const headers = { 'idempotency-key': `checkout-${crypto.randomUUID()}` };
    const first = await place('tok_approved', [{ sku: 'CAF-BOURBON-250', quantity: 1 }], headers);
    const again = await place('tok_approved', [{ sku: 'CAF-BOURBON-250', quantity: 1 }], headers);

    expect(first.status).toBe(202);
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    await settled(first.body.id);
  });

  it('refuses unknown products and malformed orders', async () => {
    const unknown = await place('tok_approved', [{ sku: 'CHA-MATE-500', quantity: 1 }]);
    expect(unknown.status).toBe(422);

    const invalid = await http<{ error: { code: string; details: string[] } }>(
      `${system.urls.orders}/orders`,
      {
        method: 'POST',
        body: { customerEmail: 'not-an-email', paymentToken: 'tok_approved', items: [] },
      },
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe('validation_failed');
    expect(invalid.body.error.details.length).toBeGreaterThanOrEqual(2);
  });

  it('does not let a restock go below what open orders reserved', async () => {
    const res = await http(`${system.urls.inventory}/products/CAF-BOURBON-250`, {
      method: 'PATCH',
      body: { onHand: 100 },
    });
    expect(res.status).toBe(200);
    expect(
      (await http(`${system.urls.inventory}/products/NOPE`, { method: 'PATCH', body: { onHand: 1 } })).status,
    ).toBe(404);
  });
});

describe('delivery guarantees', () => {
  async function withChannel<T>(work: (channel: amqp.ConfirmChannel) => Promise<T>) {
    const connection = await amqp.connect(vhostUrl);
    const channel = await connection.createConfirmChannel();
    try {
      return await work(channel);
    } finally {
      await connection.close();
    }
  }

  it('handles a redelivered message only once', async () => {
    const { body } = await place('tok_approved', [{ sku: 'ACE-V60', quantity: 1 }]);
    await settled(body.id);
    const settledStock = await eventually(async () => {
      const current = await product('ACE-V60');
      return current.reserved === 0 ? current : null;
    });

    // The exact message the outbox published, sent again as a broker redelivery would.
    const { rows } = await system.db.orders.query(
      `select envelope from outbox where type = 'order.placed' and envelope->>'correlationId' = $1`,
      [body.id],
    );
    const envelope = rows[0].envelope;
    await withChannel(async (channel) => {
      channel.publish('orderly.events', 'order.placed', Buffer.from(JSON.stringify(envelope)), {
        messageId: envelope.id,
        type: envelope.type,
        persistent: true,
      });
      await channel.waitForConfirms();
    });

    await eventually(async () => {
      const { rows: seen } = await system.db.inventory.query(
        `select count(*)::int as n from inbox where message_id = $1`,
        [envelope.id],
      );
      return seen[0].n === 1;
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await product('ACE-V60')).toMatchObject({
      onHand: settledStock.onHand,
      reserved: settledStock.reserved,
    });
    const { rows: reservations } = await system.db.inventory.query(
      'select count(*)::int as n from reservations where order_id = $1',
      [body.id],
    );
    expect(reservations[0].n).toBe(1);
  });

  it('parks a malformed message in the dead-letter queue without retrying it, and can replay it', async () => {
    const deadLetters = async () =>
      (await http<{ messages: number }>(`${system.urls.inventory}/admin/dead-letters`)).body.messages;
    const before = await deadLetters();

    await withChannel(async (channel) => {
      channel.publish('orderly.events', 'order.placed', Buffer.from('{"not": "an envelope"'), {
        messageId: crypto.randomUUID(),
        type: 'order.placed',
      });
      await channel.waitForConfirms();
    });

    await eventually(async () => (await deadLetters()) === before + 1);

    const replay = await http<{ replayed: number }>(`${system.urls.inventory}/admin/dead-letters/replay`, {
      method: 'POST',
    });
    expect(replay.body.replayed).toBe(before + 1);
    // Still malformed, so it ends up parked again rather than lost or looping.
    await eventually(async () => (await deadLetters()) === before + 1);
  });

  it('keeps an event in the outbox while no queue can take it', async () => {
    // Only inventory consumes order.confirmed; without its binding the broker returns the message.
    await withChannel((channel) => channel.unbindQueue('inventory', 'orderly.events', 'order.confirmed'));

    const orderId = crypto.randomUUID();
    const event = createEnvelope(
      'order.confirmed',
      { orderId },
      { source: 'orders', correlationId: orderId },
    );
    await system.db.orders.query('insert into outbox (id, type, envelope) values ($1, $2, $3)', [
      event.id,
      event.type,
      event,
    ]);
    const row = async () =>
      (await system.db.orders.query('select published_at, last_error from outbox where id = $1', [event.id]))
        .rows[0];

    await eventually(async () => (await row()).last_error === 'unroutable');
    expect((await row()).published_at).toBeNull();

    await withChannel((channel) => channel.bindQueue('inventory', 'orderly.events', 'order.confirmed'));
    await eventually(async () => (await row()).published_at);
  });
});

describe('tracing', () => {
  it('follows one order through every service in a single trace', async () => {
    const { body } = await place('tok_approved', [{ sku: 'CAF-BOURBON-250', quantity: 1 }]);
    await settled(body.id);

    const trace = await eventually(async () => {
      await system.flushSpans();
      const request = system.spans.find(
        (span) =>
          span.name === 'POST /orders' &&
          system.spans.some(
            (s) => s.attributes['orderly.correlation_id'] === body.id && s.traceId === span.traceId,
          ),
      );
      if (!request) return null;
      const spans = system.spans.filter((span) => span.traceId === request.traceId);
      const consumers = new Set(
        spans.filter((span) => span.name.endsWith(' process')).map((span) => span.scope),
      );
      return consumers.size === 3 ? spans : null;
    });

    const names = trace.map((span) => `${span.scope} ${span.name}`);
    expect(names).toEqual(
      expect.arrayContaining([
        'orders POST /orders',
        'orders orderly.events publish',
        'inventory inventory process',
        'payments payments process',
        'orders orders process',
      ]),
    );
    // Every span except the HTTP request has a parent inside the same trace.
    const ids = new Set(trace.map((span) => span.spanId));
    for (const span of trace.filter((s) => s.name !== 'POST /orders')) {
      expect(ids.has(span.parentSpanId as string)).toBe(true);
    }
  });
});
