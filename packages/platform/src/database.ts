import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';

export type Tx = pg.PoolClient;

/** bigint and numeric come back as strings by default; counts here always fit a number. */
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({ connectionString, max: 10 });
}

export async function withTransaction<T>(pool: pg.Pool, work: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const result = await work(client);
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Arbitrary constant: every instance that migrates takes the same lock. */
const LOCK_ID = 4_120_731;

/**
 * Applies .sql files in name order, each in its own transaction, recording
 * them in schema_migrations. Several folders can be given (the shared
 * outbox/inbox tables first, then the service's own). An advisory lock makes
 * replicas starting together wait for each other instead of racing.
 */
export async function migrate(pool: pg.Pool, folders: string[]): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];

  try {
    await client.query('select pg_advisory_lock($1)', [LOCK_ID]);
    await client.query(`
      create table if not exists schema_migrations (
        name text primary key,
        applied_at timestamptz not null default now()
      )`);
    const done = new Set(
      (await client.query<{ name: string }>('select name from schema_migrations')).rows.map(
        (row) => row.name,
      ),
    );

    for (const folder of folders) {
      const files = (await readdir(folder)).filter((file) => file.endsWith('.sql')).sort();
      for (const file of files) {
        if (done.has(file)) continue;
        const sql = await readFile(join(folder, file), 'utf8');
        await client.query('begin');
        try {
          await client.query(sql);
          await client.query('insert into schema_migrations (name) values ($1)', [file]);
          await client.query('commit');
          applied.push(file);
        } catch (error) {
          await client.query('rollback');
          throw new Error(`Migration ${file} failed: ${(error as Error).message}`);
        }
      }
    }
  } finally {
    await client.query('select pg_advisory_unlock($1)', [LOCK_ID]).catch(() => undefined);
    client.release();
  }
  return applied;
}

/** The outbox/inbox migrations shipped with this package. */
export const PLATFORM_MIGRATIONS = join(import.meta.dirname, '../migrations');

/** Postgres error codes the services turn into meaningful answers. */
export const PG = {
  UNIQUE_VIOLATION: '23505',
  CHECK_VIOLATION: '23514',
} as const;

export const pgCode = (error: unknown) => (error as { code?: string } | null)?.code;
