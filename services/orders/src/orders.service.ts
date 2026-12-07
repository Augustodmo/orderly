import { Inject, Injectable } from '@nestjs/common';
import { createEnvelope, type Envelope } from '@orderly/contracts';
import { AppError, enqueue, PG, POOL, pgCode, type Tx, withTransaction } from '@orderly/platform';
import type pg from 'pg';
import { z } from 'zod';
import type { OrderStatus } from './saga.js';

export const placeOrderSchema = z.object({
  customerEmail: z.email(),
  paymentToken: z.string().min(1).max(100),
  items: z
    .array(z.object({ sku: z.string().min(1), quantity: z.number().int().min(1).max(20) }))
    .min(1)
    .max(20)
    .refine((items) => new Set(items.map((item) => item.sku)).size === items.length, {
      message: 'each sku can appear only once',
    }),
});

export type PlaceOrder = z.infer<typeof placeOrderSchema>;

export interface OrderSummary {
  id: string;
  customerEmail: string;
  status: OrderStatus;
  totalCents: number;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
  items: { sku: string; name: string; quantity: number; unitPriceCents: number }[];
}

export interface TimelineEntry {
  messageId: string;
  type: string;
  source: string;
  occurredAt: string;
  data: unknown;
}

/** Saves an event, ours or another service's, in the order's history. */
export async function recordTimeline(tx: Tx, event: Envelope) {
  await tx.query(
    `insert into order_timeline (message_id, order_id, type, source, data, occurred_at)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (message_id) do nothing`,
    [event.id, event.correlationId, event.type, event.source, event.data, event.occurredAt],
  );
}

const SUMMARY = `
  select o.id, o.customer_email as "customerEmail", o.status, o.total_cents as "totalCents",
         o.failure_reason as "failureReason", o.created_at as "createdAt", o.updated_at as "updatedAt",
         coalesce(json_agg(json_build_object(
           'sku', i.sku, 'name', i.name, 'quantity', i.quantity, 'unitPriceCents', i.unit_price_cents
         ) order by i.sku), '[]') as items
    from orders o join order_items i on i.order_id = o.id`;

@Injectable()
export class OrdersService {
  constructor(@Inject(POOL) private readonly pool: pg.Pool) {}

  async catalog() {
    const { rows } = await this.pool.query(
      'select sku, name, price_cents as "priceCents" from catalog order by price_cents',
    );
    return rows as { sku: string; name: string; priceCents: number }[];
  }

  /**
   * Saves the order and its `order.placed` event in one transaction. The
   * response only says the order was accepted; the outcome arrives through
   * the saga and shows up in GET /orders/:id.
   */
  async place(
    input: PlaceOrder,
    idempotencyKey?: string,
  ): Promise<{ order: OrderSummary; created: boolean }> {
    if (idempotencyKey) {
      const existing = await this.findIdByKey(idempotencyKey);
      if (existing) return { order: await this.get(existing), created: false };
    }

    const catalog = new Map((await this.catalog()).map((product) => [product.sku, product]));
    const unknown = input.items.filter((item) => !catalog.has(item.sku)).map((item) => item.sku);
    if (unknown.length) {
      throw AppError.unprocessable('unknown_sku', `Not in the catalog: ${unknown.join(', ')}`);
    }

    const items = input.items.map((item) => {
      const product = catalog.get(item.sku) as { name: string; priceCents: number };
      return { ...item, name: product.name, unitPriceCents: product.priceCents };
    });
    const totalCents = items.reduce((sum, item) => sum + item.quantity * item.unitPriceCents, 0);
    const orderId = crypto.randomUUID();

    try {
      await withTransaction(this.pool, async (tx) => {
        await tx.query(
          `insert into orders (id, customer_email, total_cents, payment_token, idempotency_key)
           values ($1, $2, $3, $4, $5)`,
          [orderId, input.customerEmail, totalCents, input.paymentToken, idempotencyKey ?? null],
        );
        for (const item of items) {
          await tx.query(
            `insert into order_items (order_id, sku, name, quantity, unit_price_cents)
             values ($1, $2, $3, $4, $5)`,
            [orderId, item.sku, item.name, item.quantity, item.unitPriceCents],
          );
        }
        const event = await enqueue(
          tx,
          createEnvelope(
            'order.placed',
            {
              orderId,
              customerEmail: input.customerEmail,
              paymentToken: input.paymentToken,
              totalCents,
              items: items.map(({ sku, quantity, unitPriceCents }) => ({ sku, quantity, unitPriceCents })),
            },
            { source: 'orders', correlationId: orderId },
          ),
        );
        await recordTimeline(tx, event);
      });
    } catch (error) {
      // Two requests with the same key at the same time: the loser returns the winner's order.
      if (idempotencyKey && pgCode(error) === PG.UNIQUE_VIOLATION) {
        const winner = await this.findIdByKey(idempotencyKey);
        if (winner) return { order: await this.get(winner), created: false };
      }
      throw error;
    }

    return { order: await this.get(orderId), created: true };
  }

  async list(limit: number): Promise<OrderSummary[]> {
    const { rows } = await this.pool.query(`${SUMMARY} group by o.id order by o.created_at desc limit $1`, [
      limit,
    ]);
    return rows;
  }

  async get(id: string): Promise<OrderSummary> {
    const { rows } = await this.pool.query(`${SUMMARY} where o.id = $1 group by o.id`, [id]);
    if (!rows[0]) throw AppError.notFound('Order');
    return rows[0];
  }

  async timeline(id: string): Promise<TimelineEntry[]> {
    const { rows } = await this.pool.query(
      `select message_id as "messageId", type, source, occurred_at as "occurredAt", data
         from order_timeline where order_id = $1 order by occurred_at, recorded_at`,
      [id],
    );
    return rows;
  }

  async timelines(ids: string[]): Promise<Map<string, TimelineEntry[]>> {
    const { rows } = await this.pool.query<TimelineEntry & { orderId: string }>(
      `select order_id as "orderId", message_id as "messageId", type, source,
              occurred_at as "occurredAt", data
         from order_timeline where order_id = any($1) order by occurred_at, recorded_at`,
      [ids],
    );
    const byOrder = new Map<string, TimelineEntry[]>();
    for (const { orderId, ...entry } of rows) {
      byOrder.set(orderId, [...(byOrder.get(orderId) ?? []), entry]);
    }
    return byOrder;
  }

  private async findIdByKey(key: string): Promise<string | undefined> {
    const { rows } = await this.pool.query<{ id: string }>(
      'select id from orders where idempotency_key = $1',
      [key],
    );
    return rows[0]?.id;
  }
}
