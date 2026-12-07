import { Body, Controller, Get, Inject, Param, Patch } from '@nestjs/common';
import { AppError, POOL, ZodPipe } from '@orderly/platform';
import type pg from 'pg';
import { z } from 'zod';

const restockSchema = z.object({ onHand: z.number().int().min(0).max(100_000) });

const COLUMNS = `sku, name, on_hand as "onHand", reserved, on_hand - reserved as available,
  updated_at as "updatedAt"`;

@Controller('products')
export class ProductsController {
  constructor(@Inject(POOL) private readonly pool: pg.Pool) {}

  @Get()
  async list() {
    const { rows } = await this.pool.query(`select ${COLUMNS} from products order by sku`);
    return rows;
  }

  /** Sets the physical count, e.g. after receiving goods. Cannot go below what is reserved. */
  @Patch(':sku')
  async restock(@Param('sku') sku: string, @Body(new ZodPipe(restockSchema)) body: { onHand: number }) {
    const { rows } = await this.pool.query(
      `update products set on_hand = $2, updated_at = now()
        where sku = $1 and reserved <= $2
        returning ${COLUMNS}`,
      [sku, body.onHand],
    );
    if (rows[0]) return rows[0];

    const exists = await this.pool.query('select reserved from products where sku = $1', [sku]);
    if (!exists.rowCount) throw AppError.notFound('Product');
    throw AppError.conflict(
      'below_reserved',
      `${exists.rows[0].reserved} units are reserved for open orders`,
    );
  }
}
