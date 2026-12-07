create table products (
  sku text primary key,
  name text not null,
  on_hand int not null check (on_hand >= 0),
  -- Set aside for orders whose payment has not settled yet.
  reserved int not null default 0 check (reserved >= 0),
  updated_at timestamptz not null default now(),
  constraint reserved_within_stock check (reserved <= on_hand)
);

insert into products (sku, name, on_hand) values
  ('CAF-BOURBON-250', 'Café Bourbon Amarelo 250 g', 40),
  ('CAF-CATUAI-250', 'Café Catuaí Vermelho 250 g', 35),
  ('CAF-GEISHA-100', 'Geisha microlote 100 g', 3),
  ('ACE-V60', 'Coador V60 de cerâmica', 12),
  ('ACE-MOEDOR', 'Moedor manual de aço', 0);

-- One per order that got its items: reserved until the order is decided,
-- then committed (sold) or released (back on the shelf).
create table reservations (
  order_id uuid primary key,
  status text not null check (status in ('reserved', 'committed', 'released')),
  items jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
