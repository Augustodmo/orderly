import { z } from 'zod';

/**
 * Every message on the bus is an envelope around one of the events below.
 * Services own the events they publish; consumers only depend on this
 * package, never on another service's code.
 */

const money = z.number().int().nonnegative();
const sku = z.string().min(1).max(40);

const lineItem = z.object({
  sku,
  quantity: z.number().int().positive(),
  unitPriceCents: money,
});

export const eventSchemas = {
  /** orders → a customer placed an order; starts the saga. */
  'order.placed': z.object({
    orderId: z.uuid(),
    customerEmail: z.email(),
    items: z.array(lineItem).min(1),
    totalCents: money,
    /** Opaque token from the payment provider, never card data. */
    paymentToken: z.string().min(1),
  }),

  /** inventory → every item is set aside for the order. */
  'stock.reserved': z.object({
    orderId: z.uuid(),
    items: z.array(z.object({ sku, quantity: z.number().int().positive() })),
  }),

  /** inventory → at least one item is short; nothing was reserved. */
  'stock.rejected': z.object({
    orderId: z.uuid(),
    reason: z.literal('out_of_stock'),
    missing: z.array(z.object({ sku, requested: z.number().int(), available: z.number().int() })),
  }),

  /** inventory → compensation: a reservation went back to the shelf. */
  'stock.released': z.object({
    orderId: z.uuid(),
    items: z.array(z.object({ sku, quantity: z.number().int().positive() })),
  }),

  /** payments → the card was charged. */
  'payment.succeeded': z.object({
    orderId: z.uuid(),
    paymentId: z.uuid(),
    amountCents: money,
  }),

  /** payments → the charge was refused; triggers the compensation. */
  'payment.failed': z.object({
    orderId: z.uuid(),
    paymentId: z.uuid(),
    reason: z.enum(['card_declined', 'insufficient_funds']),
  }),

  /** orders → the saga finished successfully. */
  'order.confirmed': z.object({
    orderId: z.uuid(),
  }),

  /** orders → the saga finished without a sale. */
  'order.cancelled': z.object({
    orderId: z.uuid(),
    reason: z.enum(['out_of_stock', 'card_declined', 'insufficient_funds']),
  }),
} as const;

export type EventType = keyof typeof eventSchemas;
export type EventData<T extends EventType> = z.infer<(typeof eventSchemas)[T]>;

export const EVENT_TYPES = Object.keys(eventSchemas) as EventType[];

export const SERVICES = ['orders', 'inventory', 'payments'] as const;
export type ServiceName = (typeof SERVICES)[number];

export interface Envelope<T extends EventType = EventType> {
  /** Unique per message; consumers deduplicate on it. */
  id: string;
  type: T;
  version: 1;
  source: ServiceName;
  occurredAt: string;
  /** The order the message belongs to: groups the whole saga. */
  correlationId: string;
  /** Id of the message that caused this one, when there is one. */
  causationId: string | null;
  data: EventData<T>;
}

const envelopeShape = z.object({
  id: z.uuid(),
  type: z.enum(EVENT_TYPES as [EventType, ...EventType[]]),
  version: z.literal(1),
  source: z.enum(SERVICES),
  occurredAt: z.iso.datetime(),
  correlationId: z.uuid(),
  causationId: z.uuid().nullable(),
  data: z.unknown(),
});

export class InvalidEnvelopeError extends Error {
  override name = 'InvalidEnvelopeError';
}

/** Validates the envelope and the payload for its type. Throws InvalidEnvelopeError. */
export function parseEnvelope(raw: unknown): Envelope {
  const envelope = envelopeShape.safeParse(raw);
  if (!envelope.success) {
    throw new InvalidEnvelopeError(`Malformed envelope: ${z.prettifyError(envelope.error)}`);
  }
  const data = eventSchemas[envelope.data.type].safeParse(envelope.data.data);
  if (!data.success) {
    throw new InvalidEnvelopeError(`Invalid ${envelope.data.type} payload: ${z.prettifyError(data.error)}`);
  }
  return { ...envelope.data, data: data.data } as Envelope;
}

export function createEnvelope<T extends EventType>(
  type: T,
  data: EventData<T>,
  meta: { source: ServiceName; correlationId: string; causationId?: string | null },
): Envelope<T> {
  return {
    id: crypto.randomUUID(),
    type,
    version: 1,
    source: meta.source,
    occurredAt: new Date().toISOString(),
    correlationId: meta.correlationId,
    causationId: meta.causationId ?? null,
    data: eventSchemas[type].parse(data) as EventData<T>,
  };
}
