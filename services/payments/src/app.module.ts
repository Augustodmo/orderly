import { type DynamicModule, Module } from '@nestjs/common';
import { PlatformModule } from '@orderly/platform';
import { FakeGateway } from './gateway.js';
import { PaymentsController } from './payments.controller.js';
import { PaymentsHandlers } from './payments.handlers.js';

@Module({})
export class AppModule {
  static forRoot(env: NodeJS.ProcessEnv = process.env): DynamicModule {
    return {
      module: AppModule,
      imports: [PlatformModule.forRoot({ service: 'payments', env })],
      controllers: [PaymentsController],
      providers: [
        PaymentsHandlers,
        { provide: FakeGateway, useFactory: () => new FakeGateway(Number(env.GATEWAY_LATENCY_MS ?? 0)) },
      ],
    };
  }
}
