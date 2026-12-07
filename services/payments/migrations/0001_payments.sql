create table payments (
  id uuid primary key,
  order_id uuid not null unique,
  amount_cents int not null check (amount_cents > 0),
  payment_token text not null,
  -- pending: waiting for the stock; voided: the order was rejected before any charge.
  status text not null default 'pending'
    check (status in ('pending', 'succeeded', 'failed', 'voided')),
  failure_reason text,
  gateway_reference text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
