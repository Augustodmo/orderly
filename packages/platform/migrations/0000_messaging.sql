-- Shared by every service, applied before the service's own migrations.

-- Transactional outbox: events are written in the same transaction as the
-- state change that produced them, and a relay publishes them afterwards.
-- If the broker is down the event waits here; it is never lost or sent for
-- a change that rolled back.
create table outbox (
  id uuid primary key,
  type text not null,
  envelope jsonb not null,
  -- Trace context of the transaction that wrote the event (W3C traceparent),
  -- so the trace continues across the broker.
  headers jsonb not null default '{}',
  created_at timestamptz not null default clock_timestamp(),
  published_at timestamptz,
  publish_attempts int not null default 0,
  last_error text
);

create index outbox_unpublished on outbox (created_at) where published_at is null;

-- Wakes the relay right away instead of waiting for the next poll.
create function outbox_notify() returns trigger language plpgsql as $$
begin
  perform pg_notify('orderly_outbox', '');
  return null;
end $$;

create trigger outbox_inserted after insert on outbox
  for each statement execute function outbox_notify();

-- Inbox: one row per message a consumer handled. The insert happens in the
-- same transaction as the handler, so a redelivered message finds its row
-- and is skipped: at-least-once delivery, exactly-once effect.
create table inbox (
  consumer text not null,
  message_id uuid not null,
  type text not null,
  processed_at timestamptz not null default now(),
  primary key (consumer, message_id)
);
