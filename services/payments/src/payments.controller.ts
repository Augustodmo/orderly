import { Controller, Get, Inject, Param, ParseUUIDPipe } from '@nestjs/common';
import { AppError, POOL } from '@orderly/platform';
import type pg from 'pg';

@Controller('payments')
export class PaymentsController {
  constructor(@Inject(POOL) private readonly pool: pg.Pool) {}

  @Get(':orderId')
  async byOrder(@Param('orderId', ParseUUIDPipe) orderId: string) {
    const { rows } = await this.pool.query(
      `select id, order_id as "orderId", amount_cents as "amountCents", status,
              failure_reason as "failureReason", gateway_reference as "gatewayReference",
              created_at as "createdAt", updated_at as "updatedAt"
         from payments where order_id = $1`,
      [orderId],
    );
    if (!rows[0]) throw AppError.notFound('Payment');
    return rows[0];
  }
}
