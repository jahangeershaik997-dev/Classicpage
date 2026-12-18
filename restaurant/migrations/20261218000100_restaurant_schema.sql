-- Classic Page restaurant sandbox: schema.
-- Installs into its own private schema; it never touches the site's own tables.
-- It does not reference, read or change any CRM, draw, coupon, order or customer table.
-- Tables live in the private "restaurant" schema, which is NOT exposed through the Supabase
-- Data API. The Worker reaches them only through the vetted public.rt_* functions
-- (migration 20261218000200), which only service_role may execute.
begin;

do $$ begin
  -- Installing next to the Classic Page site tables is allowed only when the operator opts in
  -- explicitly for this session with: set restaurant.allow_shared_db = 'on';
  if (to_regclass('public.orders') is not null or to_regclass('public.draws') is not null)
     and coalesce(current_setting('restaurant.allow_shared_db', true), '') <> 'on' then
    raise exception 'Refusing to install next to the Classic Page site tables without: set restaurant.allow_shared_db = ''on'';';
  end if;
end $$;

create schema restaurant;
revoke all on schema restaurant from public;

-- One row of restaurant identity. Values are entered by the owner in the CRM; nothing is assumed.
create table restaurant.settings (
  id boolean primary key default true check (id),
  restaurant_name text check (char_length(restaurant_name) between 2 and 120),
  legal_name text check (char_length(legal_name) <= 160),
  address text check (char_length(address) <= 400),
  phone text check (phone ~ '^\+?[0-9 ()-]{6,20}$'),
  support_email text check (support_email ~* '^[^\s@<>,;]+@[^\s@<>,;]+\.[a-z]{2,63}$'),
  gstin text check (gstin ~ '^[0-9]{2}[A-Z0-9]{13}$'),
  prices_include_tax boolean not null default true,  -- menu prices are tax-inclusive by default
  bill_validity_minutes integer not null default 120 check (bill_validity_minutes between 5 and 10080),
  receipt_footer text check (char_length(receipt_footer) <= 400),
  updated_at timestamptz not null default now(),
  updated_by uuid
);
insert into restaurant.settings default values;

-- Supabase Auth users (of THIS test project) who may use the restaurant CRM.
create table restaurant.staff (
  user_id uuid primary key,
  email text not null,
  display_name text not null check (char_length(display_name) between 2 and 80),
  role text not null default 'owner' check (role in ('owner')),
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table restaurant.categories (
  id bigint generated always as identity primary key,
  name text not null unique check (char_length(name) between 2 and 60),
  kind text not null check (kind in ('food','beverage')),
  sort integer not null default 0,
  active boolean not null default true,
  updated_at timestamptz not null default now()
);

create table restaurant.menu_items (
  id bigint generated always as identity primary key,
  category_id bigint not null references restaurant.categories(id),
  sku text not null unique check (sku ~ '^[a-z0-9][a-z0-9-]{1,39}$'),
  name text not null check (char_length(name) between 2 and 80),
  description text check (char_length(description) <= 200),
  price_paise integer not null check (price_paise between 1 and 10000000),
  active boolean not null default true,
  updated_at timestamptz not null default now(),
  updated_by uuid
);
create index menu_items_category_idx on restaurant.menu_items(category_id);

-- Tax components are configured by the owner. No rate is assumed or seeded.
create table restaurant.tax_components (
  id bigint generated always as identity primary key,
  code text not null unique check (code ~ '^[A-Z][A-Z0-9_]{1,19}$'),
  name text not null check (char_length(name) between 2 and 60),
  rate_bp integer not null check (rate_bp between 0 and 10000), -- basis points: 250 = 2.50%
  active boolean not null default true,
  sort integer not null default 0,
  updated_at timestamptz not null default now()
);

create table restaurant.discounts (
  id bigint generated always as identity primary key,
  name text not null unique check (char_length(name) between 2 and 60),
  kind text not null check (kind in ('percent','fixed')),
  value integer not null check (value > 0),          -- basis points for percent, paise for fixed
  min_subtotal_paise integer not null default 0 check (min_subtotal_paise >= 0),
  min_quantity integer not null default 1 check (min_quantity between 1 and 999), -- total items on the bill
  auto_apply boolean not null default false,  -- applied automatically when its conditions are met
  max_discount_paise integer check (max_discount_paise > 0),
  active boolean not null default true,
  updated_at timestamptz not null default now(),
  check (kind <> 'percent' or value <= 10000)
);

create table restaurant.bills (
  id uuid primary key default gen_random_uuid(),
  bill_no bigint generated always as identity unique,
  token_hash text not null unique check (token_hash ~ '^[a-f0-9]{64}$'),
  subtotal_paise integer not null check (subtotal_paise > 0),
  discount_paise integer not null default 0 check (discount_paise >= 0),
  taxable_paise integer not null,
  tax_paise integer not null default 0 check (tax_paise >= 0),
  amount_paise integer not null check (amount_paise > 0),
  currency text not null default 'INR' check (currency = 'INR'),
  discount_snapshot jsonb,
  tax_lines jsonb not null default '[]'::jsonb,
  tax_inclusive boolean not null default true, -- true: tax_paise is contained in amount_paise
  state text not null default 'open' check (state in ('open','creating','pending','paid')),
  provider_order text unique check (provider_order ~ '^order_[A-Za-z0-9]+$'),
  order_attempts integer not null default 0,
  creating_since timestamptz,
  payment_id text unique check (payment_id ~ '^pay_[A-Za-z0-9]+$'),
  paid_at timestamptz,
  refunded_paise integer not null default 0,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  revoked_by uuid,
  revoke_reason text check (char_length(revoke_reason) <= 200),
  needs_attention text check (char_length(needs_attention) <= 300),
  table_label text check (char_length(table_label) <= 40),
  note text check (char_length(note) <= 200),
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (taxable_paise = subtotal_paise - discount_paise and taxable_paise > 0),
  check (amount_paise = taxable_paise + case when tax_inclusive then 0 else tax_paise end),
  check (not tax_inclusive or tax_paise < taxable_paise),
  check (refunded_paise between 0 and amount_paise),
  check (state not in ('pending','paid') or provider_order is not null),
  check ((state = 'paid') = (payment_id is not null) and (state = 'paid') = (paid_at is not null)),
  check ((state = 'creating') = (creating_since is not null))
);
create index bills_state_idx on restaurant.bills(state, creating_since);
create index bills_created_idx on restaurant.bills(created_at desc);
create index bills_paid_idx on restaurant.bills(paid_at desc) where paid_at is not null;

create table restaurant.bill_items (
  bill_id uuid not null references restaurant.bills(id) on delete restrict,
  line_no integer not null,
  menu_item_id bigint references restaurant.menu_items(id),
  sku text not null,
  name text not null,
  category text not null,
  category_kind text not null check (category_kind in ('food','beverage')),
  unit_paise integer not null check (unit_paise > 0),
  qty integer not null check (qty between 1 and 99),
  line_paise integer not null,
  primary key (bill_id, line_no),
  check (line_paise = unit_paise * qty)
);

create table restaurant.payments (
  payment_id text primary key check (payment_id ~ '^pay_[A-Za-z0-9]+$'),
  bill_id uuid not null references restaurant.bills(id),
  order_id text not null,
  amount_paise integer not null,
  currency text not null,
  status text not null check (status in ('created','authorized','captured','failed','refunded')),
  method text,
  captured boolean not null default false,
  amount_refunded_paise integer not null default 0,
  error_code text,
  error_reason text,
  error_description text,
  first_seen_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index payments_bill_idx on restaurant.payments(bill_id, updated_at desc);
create index payments_status_idx on restaurant.payments(status, updated_at desc);

create table restaurant.refunds (
  refund_id text primary key check (refund_id ~ '^rfnd_[A-Za-z0-9]+$'),
  payment_id text not null,
  bill_id uuid not null references restaurant.bills(id),
  amount_paise integer not null check (amount_paise > 0),
  status text not null check (status in ('pending','processed','failed')),
  created_at timestamptz not null default now(),
  processed_at timestamptz,
  updated_at timestamptz not null default now()
);
create index refunds_bill_idx on restaurant.refunds(bill_id);

-- Audit trail and webhook idempotency. detail holds sanitised identifiers only, never secrets or raw bodies.
create table restaurant.events (
  id bigint generated always as identity primary key,
  source text not null check (source in ('razorpay_webhook','checkout_callback','reconcile','whatsapp_webhook','admin','system')),
  provider_event_id text,
  event_type text not null check (char_length(event_type) <= 80),
  bill_id uuid,
  payment_id text,
  order_id text,
  refund_id text,
  outcome text,
  detail jsonb not null default '{}'::jsonb,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  unique (source, provider_event_id)
);
create index events_bill_idx on restaurant.events(bill_id, received_at desc);
create index events_received_idx on restaurant.events(received_at desc);

-- Explicit, revocable consent for non-transactional channels (WhatsApp).
create table restaurant.consents (
  id bigint generated always as identity primary key,
  channel text not null check (channel in ('whatsapp')),
  recipient text not null check (recipient ~ '^[1-9][0-9]{7,14}$'),
  role text not null check (role in ('customer','owner')),
  granted_at timestamptz not null,
  source text not null check (char_length(source) between 3 and 120),
  evidence text check (char_length(evidence) <= 300),
  recorded_by uuid,
  revoked_at timestamptz,
  revoke_source text check (char_length(revoke_source) <= 120)
);
create unique index consents_active_idx on restaurant.consents(channel, recipient) where revoked_at is null;

-- Durable notification outbox with retry and exactly-one enqueue per dedupe_key.
create table restaurant.notifications (
  id bigint generated always as identity primary key,
  dedupe_key text not null unique,
  bill_id uuid not null references restaurant.bills(id),
  refund_id text,
  payment_id text,
  kind text not null check (kind in ('payment_confirmation','refund_confirmation','payment_failure','report')),
  channel text not null check (channel in ('email','whatsapp','sheets')),
  role text not null check (role in ('customer','owner','report')),
  recipient text not null,
  status text not null default 'queued'
    check (status in ('queued','sending','sent','accepted','delivered','read','failed','dead','skipped')),
  attempts integer not null default 0,
  max_attempts integer not null default 6,
  next_attempt_at timestamptz not null default now(),
  lease_until timestamptz,
  last_error text check (char_length(last_error) <= 200),
  provider_message_id text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index notifications_due_idx on restaurant.notifications(next_attempt_at) where status in ('queued','failed','sending');
create index notifications_bill_idx on restaurant.notifications(bill_id);

-- Least privilege: no API role can touch these tables directly. RLS is a second fence.
do $$ declare t text; begin
  foreach t in array array['settings','staff','categories','menu_items','tax_components','discounts','bills',
    'bill_items','payments','refunds','events','consents','notifications'] loop
    execute format('alter table restaurant.%I enable row level security', t);
    execute format('revoke all on restaurant.%I from public', t);
  end loop;
end $$;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on all tables in schema restaurant from anon, authenticated, service_role';
    execute 'revoke all on schema restaurant from anon, authenticated, service_role';
  end if;
end $$;

commit;
