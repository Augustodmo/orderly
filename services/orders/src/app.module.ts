import { type DynamicModule, Module } from '@nestjs/common';
import { type PlatformEnv, PlatformModule } from '@orderly/platform';
import { z } from 'zod';
import { OrdersController } from './orders.controller.js';
import { OrdersService } from './orders.service.js';
import { SagaHandlers } from './saga.handlers.js';

const envShape = {
  /** Where the dashboard, running in the browser, reads stock levels from. */
  INVENTORY_PUBLIC_URL: z.url().default('http://localhost:3002'),
};

export type OrdersEnv = PlatformEnv & { INVENTORY_PUBLIC_URL: string };

@Module({})
export class AppModule {
  static forRoot(env: NodeJS.ProcessEnv = process.env): DynamicModule {
    return {
      module: AppModule,
      imports: [PlatformModule.forRoot({ service: 'orders', env, envShape })],
      controllers: [OrdersController],
      providers: [OrdersService, SagaHandlers],
    };
  }
}
