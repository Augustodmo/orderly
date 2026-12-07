import './load-env.js';
import { join } from 'node:path';
import { createPool, loadPlatformEnv, migrate, PLATFORM_MIGRATIONS } from '@orderly/platform';

const env = loadPlatformEnv({ PORT: '0', ...process.env });
const pool = createPool(env.DATABASE_URL);
try {
  const applied = await migrate(pool, [PLATFORM_MIGRATIONS, join(import.meta.dirname, '../migrations')]);
  console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date');
} finally {
  await pool.end();
}
