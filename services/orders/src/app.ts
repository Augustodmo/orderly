import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';

export async function createApp(env: NodeJS.ProcessEnv = process.env, options: { logs?: boolean } = {}) {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(env), {
    bufferLogs: true,
    logger: options.logs === false ? false : undefined,
  });
  if (options.logs !== false) app.useLogger(app.get(Logger));
  app.disable('x-powered-by');
  // The dashboard: one static page that reads this API.
  app.useStaticAssets(join(import.meta.dirname, '../public'));
  app.enableShutdownHooks();
  return app;
}
