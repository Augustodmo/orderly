import { join } from 'node:path';
import { createPool, migrate, PLATFORM_MIGRATIONS } from '@orderly/platform';
import pg from 'pg';
import { databaseUrl, POSTGRES_URL, RABBITMQ_API, SERVICES, VHOST } from './env.js';

async function rabbit(method: string, path: string) {
  const url = new URL(`/api/${path}`, RABBITMQ_API);
  const auth = Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`);
  url.username = '';
  url.password = '';
  const res = await fetch(url, {
    method,
    headers: { authorization: `Basic ${auth.toString('base64')}`, 'content-type': 'application/json' },
    body:
      method === 'PUT'
        ? JSON.stringify(path.startsWith('permissions') ? { configure: '.*', write: '.*', read: '.*' } : {})
        : undefined,
  });
  if (!res.ok && !(method === 'DELETE' && res.status === 404)) {
    throw new Error(`RabbitMQ management API ${method} ${path}: ${res.status} ${await res.text()}`);
  }
}

/** Fresh databases and a fresh vhost for every run. */
export default async function setup() {
  const admin = new pg.Client({ connectionString: `${POSTGRES_URL}/postgres` });
  await admin.connect();
  for (const service of SERVICES) {
    await admin.query(`drop database if exists orderly_test_${service} with (force)`);
    await admin.query(`create database orderly_test_${service}`);
  }
  await admin.end();

  for (const service of SERVICES) {
    const pool = createPool(databaseUrl(service));
    await migrate(pool, [
      PLATFORM_MIGRATIONS,
      join(import.meta.dirname, `../services/${service}/migrations`),
    ]);
    await pool.end();
  }

  const user = new URL(RABBITMQ_API).username || 'guest';
  await rabbit('DELETE', `vhosts/${VHOST}`);
  await rabbit('PUT', `vhosts/${VHOST}`);
  await rabbit('PUT', `permissions/${VHOST}/${user}`);
}
