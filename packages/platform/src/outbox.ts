import { Logger } from '@nestjs/common';
import type { Envelope, EventType } from '@orderly/contracts';
import type pg from 'pg';
import type { Broker, OutgoingMessage } from './broker.js';
import { type Tx, withTransaction } from './database.js';
import { type Carrier, injectContext } from './telemetry.js';

/** Writes an event in the caller's transaction. It is published only if the transaction commits. */
export async function enqueue<T extends EventType>(tx: Tx, envelope: Envelope<T>): Promise<Envelope<T>> {
  await tx.query('insert into outbox (id, type, envelope, headers) values ($1, $2, $3, $4)', [
    envelope.id,
    envelope.type,
    envelope,
    injectContext(),
  ]);
  return envelope;
}

const BATCH = 100;
const HOUR = 60 * 60 * 1000;

/**
 * Publishes outbox rows to RabbitMQ in the order they were written.
 *
 * Woken by LISTEN/NOTIFY as soon as a row is inserted, with a slow poll as a
 * safety net (a missed notification, rows left by a broker outage). Rows are
 * locked with SKIP LOCKED, so several replicas can relay at the same time
 * without publishing the same row twice in parallel.
 *
 * A crash between publishing and marking the row publishes it again on the
 * next run. Consumers deduplicate by message id, so that is harmless.
 */
export class OutboxRelay {
  private readonly logger = new Logger('OutboxRelay');
  private listener?: pg.PoolClient;
  private timer?: NodeJS.Timeout;
  private janitor?: NodeJS.Timeout;
  private current?: Promise<void>;
  private again = false;
  private stopped = false;

  constructor(
    private readonly pool: pg.Pool,
    private readonly broker: Broker,
    private readonly pollMs: number,
  ) {}

  async start() {
    this.stopped = false;
    this.listener = await this.pool.connect();
    this.listener.on('notification', () => this.kick());
    this.listener.on('error', (error) => this.logger.error(`LISTEN connection: ${error.message}`));
    await this.listener.query('listen orderly_outbox');
    this.timer = setInterval(() => this.kick(), this.pollMs);
    this.janitor = setInterval(() => void this.cleanUp(), HOUR);
    this.kick();
  }

  /**
   * Published events and old inbox entries are history, not state. The inbox
   * keeps 30 days: far longer than any message can wait in a retry queue, so
   * deduplication still works for anything that can be redelivered.
   */
  async cleanUp() {
    try {
      await this.pool.query(`delete from outbox where published_at < now() - interval '7 days'`);
      await this.pool.query(`delete from inbox where processed_at < now() - interval '30 days'`);
    } catch (error) {
      this.logger.warn(`Cleanup skipped: ${(error as Error).message}`);
    }
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearInterval(this.janitor);
    await this.current;
    if (this.listener) {
      await this.listener.query('unlisten *').catch(() => undefined);
      this.listener.release();
      this.listener = undefined;
    }
  }

  /** Coalesces wake-ups: one run at a time, and one more if something arrived meanwhile. */
  kick() {
    if (this.stopped) return;
    if (this.current) {
      this.again = true;
      return;
    }
    this.current = this.drain().finally(() => {
      this.current = undefined;
      if (this.again) {
        this.again = false;
        this.kick();
      }
    });
  }

  private async drain() {
    try {
      while (!this.stopped && (await this.publishBatch()) === BATCH) {
        // A full batch means there may be more.
      }
    } catch (error) {
      // Broker down or database unreachable: the rows stay and the next poll tries again.
      this.logger.warn(`Outbox relay paused: ${(error as Error).message}`);
    }
  }

  /** Returns how many rows were published. */
  async publishBatch(): Promise<number> {
    return withTransaction(this.pool, async (tx) => {
      const { rows } = await tx.query<{ id: string; envelope: Envelope; headers: Carrier }>(
        `select id, envelope, headers from outbox
          where published_at is null
          order by created_at
          limit $1
          for update skip locked`,
        [BATCH],
      );
      if (rows.length === 0) return 0;

      const messages: OutgoingMessage[] = rows.map((row) => ({
        envelope: row.envelope,
        headers: row.headers,
      }));
      const failed = await this.broker.publish(messages);
      const published = rows.filter((row) => !failed.has(row.id)).map((row) => row.id);

      await tx.query(
        `update outbox set published_at = now(), publish_attempts = publish_attempts + 1
          where id = any($1)`,
        [published],
      );
      for (const [id, reason] of failed) {
        await tx.query(
          `update outbox set publish_attempts = publish_attempts + 1, last_error = $2 where id = $1`,
          [id, reason],
        );
        this.logger.warn(`Event ${id} was not routed to any queue; will retry`);
      }
      return published.length;
    });
  }
}
