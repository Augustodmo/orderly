import { type DynamicModule, Module } from '@nestjs/common';
import { PlatformModule } from '@orderly/platform';
import { InventoryHandlers } from './inventory.handlers.js';
import { ProductsController } from './products.controller.js';

@Module({})
export class AppModule {
  static forRoot(env: NodeJS.ProcessEnv = process.env): DynamicModule {
    return {
      module: AppModule,
      imports: [PlatformModule.forRoot({ service: 'inventory', env })],
      controllers: [ProductsController],
      providers: [InventoryHandlers],
    };
  }
}
