import {
  type BeforeApplicationShutdown,
  Controller,
  type DynamicModule,
  Get,
  Global,
  HttpCode,
  Inject,
  Injectable,
  Logger,
  Module,
  type OnApplicationBootstrap,
  Post,
} from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import type { ServiceName } from '@orderly/contracts';
import { LoggerModule } from 'nestjs-pino';
import type pg from 'pg';
import type { z } from 'zod';
import { Broker } from '../broker.js';
import { createPool } from '../database.js';
import { loadPlatformEnv, type PlatformEnv } from '../env.js';
import { OutboxRelay } from '../outbox.js';
import { currentTraceId, shutdownTelemetry } from '../telemetry.js';
import { AppError, AppExceptionFilter } from './errors.js';
import { TracingInterceptor } from './tracing.interceptor.js';

export const PLATFORM_ENV = Symbol('PLATFORM_ENV');
export const POOL = Symbol('POOL');
export const SERVICE_NAME = Symbol('SERVICE_NAME');

export interface PlatformOptions {
  service: ServiceName;
  /** Overrides for tests; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Variables the service needs besides the shared ones, validated at startup. */
  envShape?: z.ZodRawShape;
  /** Turn off to run the HTTP side only (the relay still publishes). */
  consume?: boolean;
}

@Injectable()
class Lifecycle implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger('Lifecycle');

  constructor(
    private readonly broker: Broker,
    private readonly relay: OutboxRelay,
    @Inject(POOL) private readonly pool: pg.Pool,
    @Inject('CONSUME') private readonly consume: boolean,
  ) {}

  // After every module's onModuleInit, so all handlers are registered.
  async onApplicationBootstrap() {
    await this.broker.start({ consume: this.consume });
    await this.relay.start();
  }

  async beforeApplicationShutdown() {
    await this.relay.stop();
    await this.broker.stop();
    await this.pool.end();
    await shutdownTelemetry();
    this.logger.log('Stopped cleanly');
  }
}

@Controller()
class OperationsController {
  constructor(
    private readonly broker: Broker,
    @Inject(POOL) private readonly pool: pg.Pool,
  ) {}

  @Get('health')
  async health() {
    const database = await this.pool
      .query('select 1')
      .then(() => 'up')
      .catch(() => 'down');
    const broker = this.broker.connected ? 'up' : 'down';
    if (database === 'down' || broker === 'down') {
      throw new AppError(503, 'unavailable', `database ${database}, broker ${broker}`);
    }
    const { rows } = await this.pool.query<{ pending: number }>(
      'select count(*)::int as pending from outbox where published_at is null',
    );
    return { status: 'ok', service: this.broker.service, outboxPending: rows[0]?.pending ?? 0 };
  }

  @Get('admin/dead-letters')
  async deadLetters() {
    return { queue: this.broker.deadLetterQueue, messages: await this.broker.deadLetterCount() };
  }

  /** After fixing whatever made them fail, sends the parked messages through again. */
  @Post('admin/dead-letters/replay')
  @HttpCode(200)
  async replay() {
    return { replayed: await this.broker.replayDeadLetters() };
  }
}

@Global()
@Module({})
export class PlatformModule {
  static forRoot(options: PlatformOptions): DynamicModule {
    const env = loadPlatformEnv(options.env, options.envShape);

    return {
      module: PlatformModule,
      imports: [
        LoggerModule.forRoot({
          pinoHttp: {
            level: env.LOG_LEVEL,
            base: { service: options.service },
            transport:
              env.NODE_ENV === 'development'
                ? { target: 'pino-pretty', options: { singleLine: true } }
                : undefined,
            autoLogging: { ignore: (req) => req.url === '/health' },
            // Every log line carries the trace id, so logs and traces can be joined.
            mixin: () => {
              const traceId = currentTraceId();
              return traceId ? { traceId } : {};
            },
          },
        }),
      ],
      controllers: [OperationsController],
      providers: [
        { provide: PLATFORM_ENV, useValue: env },
        { provide: SERVICE_NAME, useValue: options.service },
        { provide: 'CONSUME', useValue: options.consume ?? true },
        { provide: POOL, useFactory: () => createPool(env.DATABASE_URL) },
        {
          provide: Broker,
          inject: [POOL],
          useFactory: (pool: pg.Pool) =>
            new Broker(options.service, pool, {
              url: env.RABBITMQ_URL,
              retryDelaysMs: env.RETRY_DELAYS_MS,
              prefetch: env.PREFETCH,
            }),
        },
        {
          provide: OutboxRelay,
          inject: [POOL, Broker],
          useFactory: (pool: pg.Pool, broker: Broker) => new OutboxRelay(pool, broker, env.OUTBOX_POLL_MS),
        },
        Lifecycle,
        { provide: APP_FILTER, useClass: AppExceptionFilter },
        { provide: APP_INTERCEPTOR, useFactory: () => new TracingInterceptor(options.service) },
      ],
      exports: [PLATFORM_ENV, SERVICE_NAME, POOL, Broker, OutboxRelay],
    };
  }
}

export type { PlatformEnv };
