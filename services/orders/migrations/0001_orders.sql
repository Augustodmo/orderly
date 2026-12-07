-- The catalog (names and prices) belongs to this service; stock belongs to inventory.
create table catalog (
  sku text primary key,
  name text not null,
  price_cents int not null check (price_cents > 0)
);

insert into catalog (sku, name, price_cents) values
  ('CAF-BOURBON-250', 'Café Bourbon Amarelo 250 g', 4890),
  ('CAF-CATUAI-250', 'Café Catuaí Vermelho 250 g', 4290),
  ('CAF-GEISHA-100', 'Geisha microlote 100 g', 11900),
  ('ACE-V60', 'Coador V60 de cerâmica', 18900),
  ('ACE-MOEDOR', 'Moedor manual de aço', 32900);

create table orders (
  id uuid primary key,
  customer_email text not null,
  status text not null default 'pending'
    check (status in ('pending', 'stock_reserved', 'confirmed', 'rejected', 'cancelled')),
  total_cents int not null check (total_cents > 0),
  payment_token text not null,
  failure_reason text,
  -- A client retrying POST /orders with the same key gets the same order back.
  idempotency_key text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index orders_recent on orders (created_at desc);

create table order_items (
  order_id uuid not null references orders on delete cascade,
  sku text not null,
  name text not null,
  quantity int not null check (quantity > 0),
  unit_price_cents int not null,
  primary key (order_id, sku)
);

-- Everything that happened to an order, from every service: the saga as it ran.
create table order_timeline (
  message_id uuid primary key,
  order_id uuid not null references orders on delete cascade,
  type text not null,
  source text not null,
  data jsonb not null,
  occurred_at timestamptz not null,
  recorded_at timestamptz not null default clock_timestamp()
);

create index order_timeline_by_order on order_timeline (order_id, occurred_at);
