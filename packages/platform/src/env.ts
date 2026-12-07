import { z } from 'zod';

const delays = z
  .string()
  .regex(/^\d+(,\d+)*$/, 'comma-separated milliseconds, e.g. 1000,5000,30000')
  .transform((value) => value.split(',').map(Number));

export const platformEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().nonnegative(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().min(1),
  RABBITMQ_URL: z.string().min(1).default('amqp://guest:guest@localhost:5672'),
  /** How long a failed message waits before each new attempt. After the last one it is dead-lettered. */
  RETRY_DELAYS_MS: delays.default([1_000, 5_000, 30_000]),
  PREFETCH: z.coerce.number().int().positive().default(16),
  /** Fallback poll; the relay is normally woken by NOTIFY as soon as a row is written. */
  OUTBOX_POLL_MS: z.coerce.number().int().positive().default(2_000),
  /** e.g. http://localhost:4318 (Jaeger, Tempo, an OTel collector). Unset disables export. */
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
});

export type PlatformEnv = z.infer<typeof platformEnvSchema>;

/** `extension` adds the service's own variables to the shared ones. */
export function loadPlatformEnv<E extends z.ZodRawShape = Record<never, never>>(
  source: NodeJS.ProcessEnv = process.env,
  extension?: E,
): PlatformEnv & z.infer<z.ZodObject<E>> {
  const parsed = platformEnvSchema.extend(extension ?? {}).safeParse(source);
  if (!parsed.success) {
    throw new Error(`Invalid environment variables:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data as PlatformEnv & z.infer<z.ZodObject<E>>;
}
