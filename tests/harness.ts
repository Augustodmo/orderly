import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { flushTelemetry, initTelemetry } from '@orderly/platform/telemetry';
import pg from 'pg';
import { createApp as createInventory } from '../services/inventory/src/app.js';
import { createApp as createOrders } from '../services/orders/src/app.js';
import { createApp as createPayments } from '../services/payments/src/app.js';
import { databaseUrl, type Service, vhostUrl } from './env.js';

export interface CapturedSpan {
  scope: string;
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  kind: number;
  attributes: Record<string, unknown>;
}

/** A tiny OTLP/HTTP receiver: keeps every span the services export. */
async function startCollector() {
  const spans: CapturedSpan[] = [];
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const payload = JSON.parse(body || '{}');
      for (const resource of payload.resourceSpans ?? []) {
        for (const scope of resource.scopeSpans ?? []) {
          for (const span of scope.spans ?? []) {
            spans.push({
              scope: scope.scope?.name,
              name: span.name,
              traceId: span.traceId,
              spanId: span.spanId,
              parentSpanId: span.parentSpanId || undefined,
              kind: span.kind,
              attributes: Object.fromEntries(
                (span.attributes ?? []).map((a: { key: string; value: Record<string, unknown> }) => [
                  a.key,
                  Object.values(a.value)[0],
                ]),
              ),
            });
          }
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { spans, url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) };
}

const factories = { orders: createOrders, inventory: createInventory, payments: createPayments };

export async function startSystem() {
  const collector = await startCollector();
  initTelemetry('orderly-tests', collector.url);

  const apps = {} as Record<Service, INestApplication>;
  const urls = {} as Record<Service, string>;
  const pools = {} as Record<Service, pg.Pool>;

  for (const service of ['orders', 'inventory', 'payments'] as const) {
    const app = await factories[service](
      {
        NODE_ENV: 'test',
        PORT: '0',
        LOG_LEVEL: 'silent',
        DATABASE_URL: databaseUrl(service),
        RABBITMQ_URL: vhostUrl,
        RETRY_DELAYS_MS: '100,200,300',
        OUTBOX_POLL_MS: '300',
      },
      { logs: false },
    );
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as AddressInfo;
    apps[service] = app;
    urls[service] = `http://127.0.0.1:${port}`;
    pools[service] = new pg.Pool({ connectionString: databaseUrl(service), max: 2 });
  }

  return {
    urls,
    /** Direct database access, to check what each service stored. */
    db: pools,
    spans: collector.spans,
    async flushSpans() {
      await flushTelemetry();
    },
    async stop() {
      // Payments and inventory first, so no service stops while another still sends it work.
      for (const service of ['payments', 'inventory', 'orders'] as const) await apps[service].close();
      for (const pool of Object.values(pools)) await pool.end();
      await collector.close();
    },
  };
}

export type System = Awaited<ReturnType<typeof startSystem>>;

export async function http<T = unknown>(
  url: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: T }> {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...init.headers },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return { status: res.status, body: (await res.json()) as T };
}

/** Polls until `check` returns something truthy. */
export async function eventually<T>(
  check: () => Promise<T | undefined | null | false>,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out after ${timeoutMs}ms${last ? `: ${(last as Error).message}` : ''}`);
}
