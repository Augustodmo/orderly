import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { Envelope } from '@orderly/contracts';
import { Broker, type HandlerContext } from '@orderly/platform';
import { type Requested, shortages } from './stock.js';

@Injectable()
export class InventoryHandlers implements OnModuleInit {
  private readonly logger = new Logger('Inventory');

  constructor(@Inject(Broker) private readonly broker: Broker) {}

  onModuleInit() {
    this.broker
      .on('order.placed', (event, ctx) => this.reserve(event, ctx))
      .on('payment.failed', (event, ctx) => this.release(event, ctx))
      .on('order.confirmed', (event, ctx) => this.commit(event, ctx));
  }

  /** All or nothing: either every item is set aside, or none is. */
  private async reserve(event: Envelope<'order.placed'>, { tx, publish }: HandlerContext) {
    const { orderId } = event.data;
    const items: Requested[] = event.data.items.map(({ sku, quantity }) => ({ sku, quantity }));

    const existing = await tx.query('select 1 from reservations where order_id = $1', [orderId]);
    if (existing.rowCount) return;

    // Locking in sku order means two orders for the same products cannot deadlock.
    const { rows } = await tx.query<{ sku: string; available: number }>(
      `select sku, on_hand - reserved as available from products
        where sku = any($1) order by sku for update`,
      [items.map((item) => item.sku)],
    );
    const missing = shortages(items, new Map(rows.map((row) => [row.sku, row.available])));

    if (missing.length) {
      await publish('stock.rejected', { orderId, reason: 'out_of_stock', missing });
      this.logger.log(`Order ${orderId} rejected: ${missing.map((item) => item.sku).join(', ')} short`);
      return;
    }

    for (const item of [...items].sort((a, b) => a.sku.localeCompare(b.sku))) {
      await tx.query('update products set reserved = reserved + $2, updated_at = now() where sku = $1', [
        item.sku,
        item.quantity,
      ]);
    }
    await tx.query(`insert into reservations (order_id, status, items) values ($1, 'reserved', $2)`, [
      orderId,
      JSON.stringify(items),
    ]);
    await publish('stock.reserved', { orderId, items });
  }

  /** Compensation: the payment failed, so the items go back on the shelf. */
  private async release(event: Envelope<'payment.failed'>, { tx, publish }: HandlerContext) {
    const items = await this.settle(tx, event.data.orderId, 'released');
    if (!items) return;
    for (const item of items) {
      await tx.query('update products set reserved = reserved - $2, updated_at = now() where sku = $1', [
        item.sku,
        item.quantity,
      ]);
    }
    await publish('stock.released', { orderId: event.data.orderId, items });
  }

  /** The sale happened: the reserved units leave the stock for good. */
  private async commit(event: Envelope<'order.confirmed'>, { tx }: HandlerContext) {
    const items = await this.settle(tx, event.data.orderId, 'committed');
    if (!items) return;
    for (const item of items) {
      await tx.query(
        `update products set on_hand = on_hand - $2, reserved = reserved - $2, updated_at = now()
          where sku = $1`,
        [item.sku, item.quantity],
      );
    }
  }

  /** Moves a reservation out of `reserved`. Returns its items, or null if there was nothing to settle. */
  private async settle(
    tx: HandlerContext['tx'],
    orderId: string,
    status: 'released' | 'committed',
  ): Promise<Requested[] | null> {
    const { rows } = await tx.query<{ items: Requested[] }>(
      `update reservations set status = $2, updated_at = now()
        where order_id = $1 and status = 'reserved'
        returning items`,
      [orderId, status],
    );
    return rows[0]?.items ?? null;
  }
}
