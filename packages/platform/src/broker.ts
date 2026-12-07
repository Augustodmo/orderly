import { Logger } from '@nestjs/common';
import { context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import {
  createEnvelope,
  type Envelope,
  type EventData,
  type EventType,
  InvalidEnvelopeError,
  parseEnvelope,
  type ServiceName,
} from '@orderly/contracts';
import amqp, {
  type Channel,
  type ChannelModel,
  type ConfirmChannel,
  type ConsumeMessage,
  type Message,
  type RecoveringChannelModel,
} from 'amqplib';
import type pg from 'pg';
import { type Tx, withTransaction } from './database.js';
import { enqueue } from './outbox.js';
import { deadLetterQueueName, decideRetry, PermanentError, retryQueueName } from './retry.js';
import { type Carrier, extractContext, injectContext, inSpan } from './telemetry.js';

export const EXCHANGE = 'orderly.events';

export interface HandlerContext {
  /** The transaction the inbox row was written in; domain changes go here too. */
  tx: Tx;
  /** Writes an event to the outbox, in `tx`, as a consequence of the message being handled. */
  publish<T extends EventType>(type: T, data: EventData<T>): Promise<Envelope<T>>;
}

export type Handler<T extends EventType> = (event: Envelope<T>, ctx: HandlerContext) => Promise<void>;

export interface OutgoingMessage {
  envelope: Envelope;
  /** Trace context saved with the outbox row. */
  headers: Carrier;
}

export interface BrokerOptions {
  url: string;
  retryDelaysMs: readonly number[];
  prefetch: number;
}

/**
 * One RabbitMQ connection per service, with automatic reconnection.
 *
 * Topology, for a service called `inventory`:
 *
 *   orderly.events (topic) ──order.placed──► inventory ──handler fails──► inventory.retry.1000ms
 *                          ──payment.failed─►    ▲                        inventory.retry.5000ms ...
 *                                                └──────── TTL expires ◄──┘
 *                                                   after the last delay ► inventory.dead-letter
 */
export class Broker {
  private readonly logger = new Logger('Broker');
  private readonly handlers = new Map<EventType, Handler<EventType>>();
  private readonly inFlight = new Set<Promise<void>>();
  private connection?: RecoveringChannelModel;
  private publisher?: ConfirmChannel;
  private consumer?: Channel;
  private consumerTag?: string;
  private consume = false;
  connected = false;

  constructor(
    readonly service: ServiceName,
    private readonly pool: pg.Pool,
    private readonly options: BrokerOptions,
  ) {}

  /** The service's own queue. */
  get queue(): string {
    return this.service;
  }

  get deadLetterQueue(): string {
    return deadLetterQueueName(this.queue);
  }

  on<T extends EventType>(type: T, handler: Handler<T>): this {
    if (this.connection) throw new Error('Register handlers before the broker starts');
    this.handlers.set(type, handler as unknown as Handler<EventType>);
    return this;
  }

  async start({ consume }: { consume: boolean }) {
    this.consume = consume;
    this.connection = await amqp.connect(this.options.url, {
      recovery: {
        initialMaxRetries: 15,
        maxDelay: 10_000,
        // Runs again after every reconnection: channels die with the connection.
        setup: (model: ChannelModel) => this.setup(model),
      },
    });
    this.connection.on('connect', () => {
      this.connected = true;
    });
    this.connection.on('disconnect', (error: Error) => {
      this.connected = false;
      this.logger.warn(`Lost the RabbitMQ connection, reconnecting: ${error.message}`);
    });
    this.connection.on('error', (error: Error) => this.logger.error(error.message));
    this.connected = true;
  }

  private async setup(model: ChannelModel) {
    const publisher = await model.createConfirmChannel();
    await publisher.assertExchange(EXCHANGE, 'topic', { durable: true });
    await publisher.assertQueue(this.queue, { durable: true });
    for (const type of this.handlers.keys()) {
      await publisher.bindQueue(this.queue, EXCHANGE, type);
    }
    for (const delayMs of this.options.retryDelaysMs) {
      await publisher.assertQueue(retryQueueName(this.queue, delayMs), {
        durable: true,
        arguments: {
          'x-message-ttl': delayMs,
          // Back to the main queue through the default exchange.
          'x-dead-letter-exchange': '',
          'x-dead-letter-routing-key': this.queue,
        },
      });
    }
    await publisher.assertQueue(this.deadLetterQueue, { durable: true });
    this.publisher = publisher;

    if (this.consume) {
      const consumer = await model.createChannel();
      await consumer.prefetch(this.options.prefetch);
      const { consumerTag } = await consumer.consume(this.queue, (message) => {
        if (message) this.track(this.process(consumer, message));
      });
      this.consumer = consumer;
      this.consumerTag = consumerTag;
    }
    this.connected = true;
    this.logger.log(`Connected to RabbitMQ, ${this.consume ? 'consuming' : 'publishing only'}`);
  }

  async stop() {
    if (this.consumer && this.consumerTag) {
      await this.consumer.cancel(this.consumerTag).catch(() => undefined);
    }
    // Lets messages being handled finish (and be acked) before closing.
    await Promise.allSettled([...this.inFlight]);
    await this.connection?.close().catch(() => undefined);
    this.connection = undefined;
    this.connected = false;
  }

  /**
   * Publishes and waits for the broker to confirm. Messages that no queue is
   * bound to come back as unroutable: the outbox keeps them and tries again
   * instead of the broker silently dropping them.
   */
  async publish(messages: OutgoingMessage[]): Promise<Map<string, string>> {
    const channel = this.requirePublisher();
    const failed = new Map<string, string>();
    const onReturn = (message: Message) => {
      if (message.properties.messageId) failed.set(message.properties.messageId, 'unroutable');
    };
    channel.on('return', onReturn);

    const tracer = trace.getTracer(this.service);
    const spans = messages.map(({ envelope, headers }) => {
      const span = tracer.startSpan(
        `${EXCHANGE} publish`,
        {
          kind: SpanKind.PRODUCER,
          attributes: {
            'messaging.system': 'rabbitmq',
            'messaging.operation.type': 'send',
            'messaging.destination.name': EXCHANGE,
            'messaging.rabbitmq.destination.routing_key': envelope.type,
            'messaging.message.id': envelope.id,
            'orderly.correlation_id': envelope.correlationId,
          },
        },
        extractContext(headers),
      );
      channel.publish(EXCHANGE, envelope.type, Buffer.from(JSON.stringify(envelope)), {
        persistent: true,
        mandatory: true,
        contentType: 'application/json',
        messageId: envelope.id,
        type: envelope.type,
        appId: envelope.source,
        correlationId: envelope.correlationId,
        timestamp: Math.floor(Date.parse(envelope.occurredAt) / 1000),
        headers: injectContext(trace.setSpan(context.active(), span)),
      });
      return span;
    });

    try {
      await channel.waitForConfirms();
    } catch (error) {
      for (const span of spans) span.setStatus({ code: SpanStatusCode.ERROR }).end();
      throw error;
    } finally {
      channel.off('return', onReturn);
    }
    for (const span of spans) span.end();
    return failed;
  }

  private track(work: Promise<void>) {
    this.inFlight.add(work);
    void work.finally(() => this.inFlight.delete(work));
  }

  private async process(channel: Channel, message: ConsumeMessage) {
    const headers = message.properties.headers ?? {};
    const failures = Number(headers['x-attempt'] ?? 0);

    await inSpan(
      this.service,
      `${this.queue} process`,
      {
        kind: SpanKind.CONSUMER,
        parent: extractContext(headers),
        attributes: {
          'messaging.system': 'rabbitmq',
          'messaging.operation.type': 'process',
          'messaging.destination.name': this.queue,
          'messaging.message.id': message.properties.messageId,
          'orderly.event': message.properties.type,
          'orderly.attempt': failures + 1,
        },
      },
      async (span) => {
        try {
          const envelope = parseEnvelope(JSON.parse(message.content.toString('utf8')));
          span.setAttribute('orderly.correlation_id', envelope.correlationId);
          const duplicate = !(await this.handle(envelope));
          if (duplicate) {
            span.setAttribute('orderly.duplicate', true);
            this.logger.debug(`Skipped ${envelope.type} ${envelope.id}: already handled`);
          }
          this.settle(channel, message, 'ack');
        } catch (error) {
          span.recordException(error as Error);
          span.setStatus({ code: SpanStatusCode.ERROR, message: (error as Error).message });
          await this.reroute(channel, message, failures + 1, error as Error);
        }
      },
    );
  }

  /** Returns false when the message was already handled (redelivery). */
  private async handle(envelope: Envelope): Promise<boolean> {
    const handler = this.handlers.get(envelope.type);
    if (!handler) return true;

    return withTransaction(this.pool, async (tx) => {
      const claimed = await tx.query(
        `insert into inbox (consumer, message_id, type) values ($1, $2, $3)
         on conflict do nothing`,
        [this.queue, envelope.id, envelope.type],
      );
      if (claimed.rowCount === 0) return false;

      await handler(envelope, {
        tx,
        publish: (type, data) =>
          enqueue(
            tx,
            createEnvelope(type, data, {
              source: this.service,
              correlationId: envelope.correlationId,
              causationId: envelope.id,
            }),
          ),
      });
      return true;
    });
  }

  private async reroute(channel: Channel, message: ConsumeMessage, attempt: number, error: Error) {
    const permanent =
      error instanceof PermanentError ||
      error instanceof InvalidEnvelopeError ||
      error instanceof SyntaxError;
    const decision = decideRetry(this.queue, attempt, this.options.retryDelaysMs, permanent);
    const { properties } = message;

    try {
      const publisher = this.requirePublisher();
      publisher.sendToQueue(decision.queue, message.content, {
        persistent: true,
        contentType: properties.contentType,
        messageId: properties.messageId,
        type: properties.type,
        appId: properties.appId,
        correlationId: properties.correlationId,
        timestamp: properties.timestamp,
        headers: {
          ...properties.headers,
          'x-attempt': attempt,
          'x-last-error': `${error.name}: ${error.message}`.slice(0, 500),
        },
      });
      await publisher.waitForConfirms();
      this.settle(channel, message, 'ack');
    } catch (rerouteError) {
      // Could not park the message anywhere: give it back to the broker as is.
      this.logger.error(`Could not reroute ${properties.messageId}: ${(rerouteError as Error).message}`);
      this.settle(channel, message, 'requeue');
      return;
    }

    const what = `${properties.type} ${properties.messageId} (attempt ${attempt})`;
    if (decision.action === 'retry') {
      this.logger.warn(`${what} failed, retrying in ${decision.delayMs}ms: ${error.message}`);
    } else {
      this.logger.error(`${what} dead-lettered: ${error.message}`);
    }
  }

  /** A channel replaced by a reconnection can no longer ack; the message comes back and the inbox skips it. */
  private settle(channel: Channel, message: ConsumeMessage, how: 'ack' | 'requeue') {
    try {
      if (how === 'ack') channel.ack(message);
      else channel.nack(message, false, true);
    } catch {
      // Channel closed; nothing to do.
    }
  }

  async deadLetterCount(): Promise<number> {
    const { messageCount } = await this.requirePublisher().checkQueue(this.deadLetterQueue);
    return messageCount;
  }

  /**
   * Moves dead-lettered messages back to the main queue with a fresh attempt
   * count. Only what was parked when the replay started: a message that fails
   * again lands back in the queue and must not be picked up in the same run.
   */
  async replayDeadLetters(): Promise<number> {
    const channel = this.requirePublisher();
    const { messageCount } = await channel.checkQueue(this.deadLetterQueue);
    let replayed = 0;
    while (replayed < messageCount) {
      const message = await channel.get(this.deadLetterQueue, { noAck: false });
      if (!message) break;
      const { 'x-attempt': _attempt, 'x-last-error': _error, ...headers } = message.properties.headers ?? {};
      channel.sendToQueue(this.queue, message.content, {
        ...message.properties,
        persistent: true,
        headers: { ...headers, 'x-replayed-at': new Date().toISOString() },
      });
      await channel.waitForConfirms();
      channel.ack(message);
      replayed++;
    }
    return replayed;
  }

  private requirePublisher(): ConfirmChannel {
    if (!this.publisher || !this.connected) throw new Error('RabbitMQ is not connected');
    return this.publisher;
  }
}
