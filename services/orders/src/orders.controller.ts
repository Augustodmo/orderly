import {
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { PLATFORM_ENV, ZodPipe } from '@orderly/platform';
import type { Response } from 'express';
import { z } from 'zod';
import type { OrdersEnv } from './app.module.js';
import { OrdersService, type PlaceOrder, placeOrderSchema } from './orders.service.js';

@Controller()
export class OrdersController {
  constructor(
    private readonly orders: OrdersService,
    @Inject(PLATFORM_ENV) private readonly env: OrdersEnv,
  ) {}

  @Get('catalog')
  catalog() {
    return this.orders.catalog();
  }

  /** 202: the order exists, its outcome is decided asynchronously by the saga. */
  @Post('orders')
  async place(
    @Body(new ZodPipe(placeOrderSchema)) body: PlaceOrder,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { order, created } = await this.orders.place(body, idempotencyKey?.slice(0, 200));
    res.status(created ? 202 : 200).location(`/orders/${order.id}`);
    return order;
  }

  @Get('orders')
  list(@Query('limit', new ZodPipe(z.coerce.number().int().min(1).max(100).default(20))) limit: number) {
    return this.orders.list(limit);
  }

  /** The latest orders with their histories, in one call: what the dashboard polls. */
  @Get('dashboard/orders')
  async board(
    @Query('limit', new ZodPipe(z.coerce.number().int().min(1).max(30).default(10))) limit: number,
  ) {
    const orders = await this.orders.list(limit);
    const timelines = await this.orders.timelines(orders.map((order) => order.id));
    return orders.map((order) => ({ ...order, timeline: timelines.get(order.id) ?? [] }));
  }

  @Get('orders/:id')
  async get(@Param('id', ParseUUIDPipe) id: string) {
    const [order, timeline] = await Promise.all([this.orders.get(id), this.orders.timeline(id)]);
    return { ...order, timeline };
  }

  /** Where the dashboard reads stock from. */
  @Get('dashboard/config')
  config() {
    return { inventoryUrl: this.env.INVENTORY_PUBLIC_URL };
  }
}
