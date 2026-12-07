import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { Envelope } from '@orderly/contracts';
import { Broker, type HandlerContext } from '@orderly/platform';
import { FakeGateway } from './gateway.js';

interface PaymentRow {
  id: string;
  status: 'pending' | 'succeeded' | 'failed' | 'voided';
  amount_cents: number;
  payment_token: string;
}

/** Thrown when a reservation arrives before the order it belongs to; the retry sorts it out. */
class PaymentNotRegisteredYet extends Error {
  override name = 'PaymentNotRegisteredYet';
}

@Injectable()
export class PaymentsHandlers implements OnModuleInit {
  private readonly logger = new Logger('Payments');

  constructor(
    @Inject(Broker) private readonly broker: Broker,
    private readonly gateway: FakeGateway,
  ) {}

  onModuleInit() {
    this.broker
      .on('order.placed', (event, ctx) => this.register(event, ctx))
      .on('stock.reserved', (event, ctx) => this.charge(event, ctx))
      .on('order.cancelled', (event, ctx) => this.void(event, ctx));
  }

  /** Keeps what is needed to charge later; nothing is charged before the stock is secured. */
  private async register(event: Envelope<'order.placed'>, { tx }: HandlerContext) {
    await tx.query(
      `insert into payments (id, order_id, amount_cents, payment_token) values ($1, $2, $3, $4)
       on conflict (order_id) do nothing`,
      [crypto.randomUUID(), event.data.orderId, event.data.totalCents, event.data.paymentToken],
    );
  }

  private async charge(event: Envelope<'stock.reserved'>, { tx, publish }: HandlerContext) {
    const { orderId } = event.data;
    const { rows } = await tx.query<PaymentRow>(
      'select id, status, amount_cents, payment_token from payments where order_id = $1 for update',
      [orderId],
    );
    const payment = rows[0];
    if (!payment) throw new PaymentNotRegisteredYet(`No payment registered for order ${orderId} yet`);
    if (payment.status !== 'pending') return;

    // A GatewayUnavailableError propagates: the transaction rolls back and the
    // message goes to the retry queue. The payment id as idempotency key keeps
    // a retry from charging twice.
    const result = await this.gateway.charge({
      idempotencyKey: payment.id,
      token: payment.payment_token,
      amountCents: payment.amount_cents,
    });

    if (result.status === 'approved') {
      await tx.query(
        `update payments set status = 'succeeded', gateway_reference = $2, updated_at = now() where id = $1`,
        [payment.id, result.reference],
      );
      await publish('payment.succeeded', {
        orderId,
        paymentId: payment.id,
        amountCents: payment.amount_cents,
      });
      return;
    }

    await tx.query(
      `update payments set status = 'failed', failure_reason = $2, updated_at = now() where id = $1`,
      [payment.id, result.reason],
    );
    await publish('payment.failed', { orderId, paymentId: payment.id, reason: result.reason });
    this.logger.log(`Payment for order ${orderId} declined: ${result.reason}`);
  }

  /** The order ended without reaching payment (no stock): nothing will be charged. */
  private async void(event: Envelope<'order.cancelled'>, { tx }: HandlerContext) {
    await tx.query(
      `update payments set status = 'voided', failure_reason = $2, updated_at = now()
        where order_id = $1 and status = 'pending'`,
      [event.data.orderId, event.data.reason],
    );
  }
}
