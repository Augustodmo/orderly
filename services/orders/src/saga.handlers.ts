import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { Envelope, EventType } from '@orderly/contracts';
import { Broker, type HandlerContext, PermanentError } from '@orderly/platform';
import { recordTimeline } from './orders.service.js';
import { type OrderStatus, transition } from './saga.js';

const FOLLOWED: EventType[] = [
  'stock.reserved',
  'stock.rejected',
  'stock.released',
  'payment.succeeded',
  'payment.failed',
];

@Injectable()
export class SagaHandlers implements OnModuleInit {
  constructor(@Inject(Broker) private readonly broker: Broker) {}

  onModuleInit() {
    for (const type of FOLLOWED) this.broker.on(type, (event, ctx) => this.apply(event, ctx));
  }

  private async apply(event: Envelope, { tx, publish }: HandlerContext) {
    // The row lock serializes events for the same order across consumers.
    const { rows } = await tx.query<{ status: OrderStatus }>(
      'select status from orders where id = $1 for update',
      [event.correlationId],
    );
    const order = rows[0];
    if (!order) throw new PermanentError(`Unknown order ${event.correlationId}`);

    await recordTimeline(tx, event);

    const next = transition(order.status, event);
    if (!next) return;

    await tx.query(`update orders set status = $2, failure_reason = $3, updated_at = now() where id = $1`, [
      event.correlationId,
      next.status,
      next.reason ?? null,
    ]);

    if (next.emit) {
      const orderId = event.correlationId;
      const announced =
        next.emit.type === 'order.confirmed'
          ? await publish('order.confirmed', { orderId })
          : await publish('order.cancelled', { orderId, reason: next.emit.reason });
      await recordTimeline(tx, announced);
    }
  }
}
