import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';

export async function createApp(env: NodeJS.ProcessEnv = process.env, options: { logs?: boolean } = {}) {
  const app = await NestFactory.create(AppModule.forRoot(env), {
    bufferLogs: true,
    logger: options.logs === false ? false : undefined,
  });
  if (options.logs !== false) app.useLogger(app.get(Logger));
  // The orders dashboard shows stock levels straight from here.
  app.enableCors({ origin: env.DASHBOARD_ORIGIN ?? 'http://localhost:3001', methods: ['GET'] });
  app.enableShutdownHooks();
  return app;
}
