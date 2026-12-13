-- Classic Page backend foundation.
-- No public checkout/payment path is enabled by this migration.
-- Coupon reservations are created only through reserve_order_v1 (service role only).

create sequence if not exists public.cp_order_number_seq;

alter table public.draws
  add column if not exists max_coupons integer not null default 10000,
  add column if not exists numbers_per_series integer not null default 1000,
  add column if not exists hold_minutes integer not null default 15;

alter table public.draws
  add constraint draws_max_coupons_range check (max_coupons between 1 and 10000),
  add constraint draws_numbers_per_series_range check (numbers_per_series between 1 and 1000),
  add constraint draws_hold_minutes_range check (hold_minutes between 1 and 60);

alter table public.customers
  add column if not exists email text;

alter table public.orders
  add column if not exists order_number bigint,
  add column if not exists order_status text not null default 'awaiting_payment',
  add column if not exists payment_route text,
  add column if not exists subtotal_paise integer not null default 0,
  add column if not exists discount_paise integer not null default 0,
  add column if not exists reservation_expires_at timestamptz,
  add column if not exists idempotency_key uuid,
  add column if not exists payment_provider_reference text,
  add column if not exists payment_upi_id text;

select setval(
  'public.cp_order_number_seq',
  coalesce((select max(order_number) from public.orders), 0) + 1,
  false
);

update public.orders
set order_number = nextval('public.cp_order_number_seq')
where order_number is null;

select setval(
  'public.cp_order_number_seq',
  coalesce((select max(order_number) from public.orders), 0) + 1,
  false
);

alter table public.orders
  alter column order_number set default nextval('public.cp_order_number_seq'),
  alter column order_number set not null;

update public.orders
set payment_route = case when mod(order_number, 2) = 0 then 'even' else 'odd' end
where payment_route is null;

alter table public.orders
  alter column payment_route set not null,
  add constraint orders_payment_route_check check (payment_route in ('odd', 'even')),
  add constraint orders_order_status_check check (
    order_status in ('awaiting_payment', 'payment_claimed', 'confirmed', 'expired', 'cancelled', 'refunded')
  ),
  add constraint orders_subtotal_paise_check check (subtotal_paise >= 0),
  add constraint orders_discount_paise_check check (discount_paise >= 0);

create unique index if not exists orders_order_number_unique
  on public.orders(order_number);
create unique index if not exists orders_idempotency_key_unique
  on public.orders(idempotency_key) where idempotency_key is not null;
create index if not exists orders_draw_status_created_idx
  on public.orders(draw_id, order_status, created_at desc);
create unique index if not exists orders_provider_reference_unique
  on public.orders(payment_provider_reference)
  where payment_provider_reference is not null;

alter table public.coupons
  drop constraint if exists coupons_coupon_letter_check,
  drop constraint if exists coupons_coupon_number_check,
  add constraint coupons_coupon_letter_range_check check (coupon_letter between 'A' and 'Z'),
  add constraint coupons_coupon_number_range_check check (coupon_number between 1 and 1000);

create table if not exists public.draw_price_tiers (
  draw_id uuid not null references public.draws(id) on delete cascade,
  quantity integer not null check (quantity > 0),
  total_amount_paise integer not null check (total_amount_paise > 0),
  label text,
  created_at timestamptz not null default now(),
  primary key (draw_id, quantity)
);

create table if not exists public.payment_route_settings (
  route text primary key check (route in ('odd', 'even')),
  upi_id text not null check (length(trim(upi_id)) between 4 and 120),
  updated_at timestamptz not null default now()
);

insert into public.payment_route_settings(route, upi_id)
values
  ('odd', '60E1596B75@mairtel'),
  ('even', '9951025098-2@ybl')
on conflict (route) do nothing;

create table if not exists public.order_coupon_holds (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  draw_id uuid not null references public.draws(id) on delete cascade,
  series_letter char(1) not null check (series_letter between 'A' and 'Z'),
  coupon_number integer not null check (coupon_number between 1 and 1000),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (draw_id, series_letter, coupon_number)
);

create index if not exists order_coupon_holds_expiry_idx
  on public.order_coupon_holds(draw_id, expires_at);

create table if not exists public.user_roles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null check (role in ('owner', 'agent', 'customer')),
  agent_id uuid references public.agents(id) on delete cascade,
  customer_id uuid references public.customers(id) on delete cascade,
  created_at timestamptz not null default now(),
  constraint user_roles_subject_check check (
    (role = 'owner' and agent_id is null and customer_id is null) or
    (role = 'agent' and agent_id is not null and customer_id is null) or
    (role = 'customer' and customer_id is not null and agent_id is null)
  )
);

alter table public.draw_price_tiers enable row level security;
alter table public.payment_route_settings enable row level security;
alter table public.order_coupon_holds enable row level security;
alter table public.user_roles enable row level security;

-- No anonymous/authenticated write policies are granted for private business tables.
-- Service-role access is reserved for server-side Worker operations.

-- Helper functions expose only the signed-in user's own role linkage.
create or replace function public.cp_current_role()
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $
  select role from public.user_roles where user_id = auth.uid() limit 1
$;

create or replace function public.cp_current_agent_id()
returns uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $
  select agent_id from public.user_roles
  where user_id = auth.uid() and role = 'agent'
  limit 1
$;

create or replace function public.cp_current_customer_id()
returns uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $
  select customer_id from public.user_roles
  where user_id = auth.uid() and role = 'customer'
  limit 1
$;

revoke all on function public.cp_current_role() from public, anon;
revoke all on function public.cp_current_agent_id() from public, anon;
revoke all on function public.cp_current_customer_id() from public, anon;
grant execute on function public.cp_current_role() to authenticated, service_role;
grant execute on function public.cp_current_agent_id() to authenticated, service_role;
grant execute on function public.cp_current_customer_id() to authenticated, service_role;

create policy "user_roles_read_self_or_owner"
  on public.user_roles for select to authenticated
  using (user_id = auth.uid() or public.cp_current_role() = 'owner');

create policy "agents_read_self_or_owner"
  on public.agents for select to authenticated
  using (auth_user_id = auth.uid() or public.cp_current_role() = 'owner');

create policy "customers_read_self_or_owner"
  on public.customers for select to authenticated
  using (auth_user_id = auth.uid() or public.cp_current_role() = 'owner');

create policy "orders_read_scoped"
  on public.orders for select to authenticated
  using (
    public.cp_current_role() = 'owner'
    or (public.cp_current_role() = 'agent' and agent_id = public.cp_current_agent_id())
    or (public.cp_current_role() = 'customer' and customer_id = public.cp_current_customer_id())
  );

create policy "coupons_read_scoped"
  on public.coupons for select to authenticated
  using (
    public.cp_current_role() = 'owner'
    or exists (
      select 1 from public.orders o
      where o.id = coupons.order_id
        and (
          (public.cp_current_role() = 'agent' and o.agent_id = public.cp_current_agent_id())
          or (public.cp_current_role() = 'customer' and o.customer_id = public.cp_current_customer_id())
        )
    )
  );

create policy "draw_price_tiers_read_open_draws"
  on public.draw_price_tiers for select to anon, authenticated
  using (
    exists (
      select 1 from public.draws d
      where d.id = draw_price_tiers.draw_id and d.status = 'open'
    )
  );

create or replace function public.reserve_order_v1(
  p_idempotency_key uuid,
  p_draw_number integer,
  p_full_name text,
  p_mobile text,
  p_email text,
  p_coupon_codes text[],
  p_agent_code text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_draw public.draws%rowtype;
  v_order public.orders%rowtype;
  v_customer_id uuid;
  v_agent_id uuid;
  v_now timestamptz := clock_timestamp();
  v_quantity integer;
  v_subtotal integer;
  v_total integer;
  v_discount integer;
  v_code text;
  v_series char(1);
  v_number integer;
  v_codes text[] := array[]::text[];
  v_existing_count integer;
  v_hold_until timestamptz;
  v_order_number bigint;
  v_payment_route text;
  v_payment_upi_id text;
begin
  if p_idempotency_key is null then
    raise exception using message = 'invalid_request';
  end if;

  select * into v_order
  from public.orders
  where idempotency_key = p_idempotency_key;

  if found then
    return jsonb_build_object(
      'order_code', v_order.order_code,
      'order_number', v_order.order_number,
      'payment_route', v_order.payment_route,
      'payment_upi_id', v_order.payment_upi_id,
      'order_status', v_order.order_status,
      'payment_status', v_order.payment_status,
      'amount_paise', v_order.amount_paise,
      'reservation_expires_at', v_order.reservation_expires_at
    );
  end if;

  if p_draw_number is null
    or p_full_name is null
    or length(trim(p_full_name)) < 2
    or length(trim(p_full_name)) > 80
    or p_mobile is null
    or p_mobile !~ '^[6-9][0-9]{9}
    or (p_email is not null and (length(p_email) > 160 or p_email !~* '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'))
    or p_coupon_codes is null
    or cardinality(p_coupon_codes) < 1
    or cardinality(p_coupon_codes) > 10000
  then
    raise exception using message = 'invalid_request';
  end if;

  select * into v_draw
  from public.draws
  where draw_number = p_draw_number
    and status = 'open'
  for update;

  if not found then
    raise exception using message = 'draw_not_open';
  end if;

  v_quantity := cardinality(p_coupon_codes);
  if v_quantity > v_draw.max_coupons then
    raise exception using message = 'capacity_reached';
  end if;

  if (select count(distinct upper(trim(x))) from unnest(p_coupon_codes) as t(x)) <> v_quantity then
    raise exception using message = 'duplicate_coupon';
  end if;

  update public.orders
  set order_status = 'expired'
  where draw_id = v_draw.id
    and order_status = 'awaiting_payment'
    and reservation_expires_at is not null
    and reservation_expires_at <= v_now;

  delete from public.order_coupon_holds
  where draw_id = v_draw.id
    and expires_at <= v_now;

  select count(*) into v_existing_count
  from (
    select 1 from public.coupons where draw_id = v_draw.id
    union all
    select 1 from public.order_coupon_holds where draw_id = v_draw.id
  ) allocated;

  if v_existing_count + v_quantity > v_draw.max_coupons then
    raise exception using message = 'capacity_reached';
  end if;

  foreach v_code in array p_coupon_codes loop
    v_code := upper(trim(v_code));
    if v_code is null or v_code !~ '^[A-Z][0-9]{1,4}
      raise exception using message = 'invalid_coupon_code';
    end if;

    v_series := substring(v_code from 1 for 1);
    v_number := substring(v_code from 2)::integer;

    if v_number < 1 or v_number > v_draw.numbers_per_series then
      raise exception using message = 'invalid_coupon_code';
    end if;

    if exists (
      select 1 from public.coupons c
      where c.draw_id = v_draw.id
        and c.coupon_letter = v_series
        and c.coupon_number = v_number
    ) or exists (
      select 1 from public.order_coupon_holds h
      where h.draw_id = v_draw.id
        and h.series_letter = v_series
        and h.coupon_number = v_number
    ) then
      raise exception using message = 'coupon_unavailable';
    end if;

    v_codes := array_append(v_codes, v_code);
  end loop;

  if p_agent_code is not null and length(trim(p_agent_code)) > 0 then
    select id into v_agent_id
    from public.agents
    where upper(agent_code) = upper(trim(p_agent_code))
      and active = true;

    if v_agent_id is null then
      raise exception using message = 'invalid_agent_code';
    end if;
  end if;

  insert into public.customers as current_customer(full_name, mobile, email)
  values (trim(p_full_name), trim(p_mobile), nullif(trim(p_email), ''))
  on conflict (mobile) do update
    set full_name = excluded.full_name,
        email = coalesce(excluded.email, current_customer.email)
  returning id into v_customer_id;

  v_subtotal := v_draw.ticket_price * 100 * v_quantity;
  select total_amount_paise into v_total
  from public.draw_price_tiers
  where draw_id = v_draw.id
    and quantity = v_quantity;

  if v_total is null then
    v_total := v_subtotal;
  end if;

  if v_total > v_subtotal then
    raise exception using message = 'invalid_price_configuration';
  end if;

  v_discount := v_subtotal - v_total;
  v_hold_until := v_now + make_interval(mins => v_draw.hold_minutes);

  v_order_number := nextval('public.cp_order_number_seq');
  v_payment_route := case when mod(v_order_number, 2) = 0 then 'even' else 'odd' end;

  select upi_id into v_payment_upi_id
  from public.payment_route_settings
  where route = v_payment_route;

  if v_payment_upi_id is null then
    raise exception using message = 'payment_route_not_configured';
  end if;

  insert into public.orders(
    order_number, customer_id, agent_id, draw_id, quantity,
    subtotal_paise, discount_paise, amount_paise,
    payment_status, order_status, payment_route, payment_upi_id,
    idempotency_key, reservation_expires_at
  )
  values (
    v_order_number, v_customer_id, v_agent_id, v_draw.id, v_quantity,
    v_subtotal, v_discount, v_total,
    'pending', 'awaiting_payment', v_payment_route, v_payment_upi_id,
    p_idempotency_key, v_hold_until
  )
  returning * into v_order;

  foreach v_code in array v_codes loop
    v_series := substring(v_code from 1 for 1);
    v_number := substring(v_code from 2)::integer;

    insert into public.order_coupon_holds(
      order_id, draw_id, series_letter, coupon_number, expires_at
    )
    values (
      v_order.id, v_draw.id, v_series, v_number, v_hold_until
    );
  end loop;

  return jsonb_build_object(
    'order_code', v_order.order_code,
    'order_number', v_order.order_number,
    'payment_route', v_order.payment_route,
    'payment_upi_id', v_order.payment_upi_id,
    'order_status', v_order.order_status,
    'payment_status', v_order.payment_status,
    'coupon_codes', to_jsonb(v_codes),
    'quantity', v_order.quantity,
    'subtotal_paise', v_order.subtotal_paise,
    'discount_paise', v_order.discount_paise,
    'amount_paise', v_order.amount_paise,
    'reservation_expires_at', v_order.reservation_expires_at
  );
end;
$;


-- Call only after an authenticated payment provider/bank verification.
-- This RPC itself does not verify an external payment.
create or replace function public.finalize_verified_order_v1(
  p_order_id uuid,
  p_provider_reference text,
  p_verified_amount_paise integer
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $
declare
  v_order public.orders%rowtype;
  v_hold_count integer;
  v_coupon_codes jsonb;
begin
  if p_order_id is null
    or p_provider_reference is null
    or length(trim(p_provider_reference)) < 4
    or length(trim(p_provider_reference)) > 160
    or p_verified_amount_paise is null
  then
    raise exception using message = 'invalid_request';
  end if;

  select * into v_order
  from public.orders
  where id = p_order_id
  for update;

  if not found then
    raise exception using message = 'order_not_found';
  end if;

  if v_order.order_status = 'confirmed' and v_order.payment_status = 'verified'
     and v_order.payment_provider_reference = trim(p_provider_reference) then
    select jsonb_agg(c.coupon_letter::text || lpad(c.coupon_number::text, 3, '0') order by c.coupon_letter, c.coupon_number)
      into v_coupon_codes
    from public.coupons c
    where c.order_id = v_order.id;

    return jsonb_build_object(
      'order_code', v_order.order_code,
      'order_status', v_order.order_status,
      'payment_status', v_order.payment_status,
      'coupon_codes', coalesce(v_coupon_codes, '[]'::jsonb)
    );
  end if;

  if v_order.order_status <> 'awaiting_payment'
     or v_order.reservation_expires_at is null
     or v_order.reservation_expires_at <= clock_timestamp()
  then
    raise exception using message = 'late_or_expired_payment';
  end if;

  if p_verified_amount_paise <> v_order.amount_paise then
    raise exception using message = 'payment_amount_mismatch';
  end if;

  if exists (
    select 1 from public.orders
    where payment_provider_reference = trim(p_provider_reference)
      and id <> v_order.id
  ) then
    raise exception using message = 'payment_reference_already_used';
  end if;

  select count(*) into v_hold_count
  from public.order_coupon_holds
  where order_id = v_order.id
    and expires_at > clock_timestamp();

  if v_hold_count <> v_order.quantity then
    raise exception using message = 'coupon_hold_missing';
  end if;

  insert into public.coupons(order_id, draw_id, coupon_number, coupon_letter)
  select h.order_id, h.draw_id, h.coupon_number, h.series_letter
  from public.order_coupon_holds h
  where h.order_id = v_order.id
    and h.expires_at > clock_timestamp();

  update public.orders
  set payment_status = 'verified',
      order_status = 'confirmed',
      payment_provider_reference = trim(p_provider_reference)
  where id = v_order.id
  returning * into v_order;

  delete from public.order_coupon_holds where order_id = v_order.id;

  select jsonb_agg(c.coupon_letter::text || lpad(c.coupon_number::text, 3, '0') order by c.coupon_letter, c.coupon_number)
    into v_coupon_codes
  from public.coupons c
  where c.order_id = v_order.id;

  return jsonb_build_object(
    'order_code', v_order.order_code,
    'order_status', v_order.order_status,
    'payment_status', v_order.payment_status,
    'coupon_codes', coalesce(v_coupon_codes, '[]'::jsonb)
  );
end;
$;

revoke all on function public.finalize_verified_order_v1(uuid, text, integer)
  from public, anon, authenticated;
grant execute on function public.finalize_verified_order_v1(uuid, text, integer)
  to service_role;

revoke all on function public.reserve_order_v1(uuid, integer, text, text, text, text[], text)
  from public, anon, authenticated;
grant execute on function public.reserve_order_v1(uuid, integer, text, text, text, text[], text)
  to service_role;

    or (p_email is not null and (length(p_email) > 160 or p_email !~* '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'))
    or p_coupon_codes is null
    or cardinality(p_coupon_codes) < 1
    or cardinality(p_coupon_codes) > 10000
  then
    raise exception using message = 'invalid_request';
  end if;

  select * into v_draw
  from public.draws
  where draw_number = p_draw_number
    and status = 'open'
  for update;

  if not found then
    raise exception using message = 'draw_not_open';
  end if;

  v_quantity := cardinality(p_coupon_codes);
  if v_quantity > v_draw.max_coupons then
    raise exception using message = 'capacity_reached';
  end if;

  if (select count(distinct upper(trim(x))) from unnest(p_coupon_codes) as t(x)) <> v_quantity then
    raise exception using message = 'duplicate_coupon';
  end if;

  update public.orders
  set order_status = 'expired'
  where draw_id = v_draw.id
    and order_status = 'awaiting_payment'
    and reservation_expires_at is not null
    and reservation_expires_at <= v_now;

  delete from public.order_coupon_holds
  where draw_id = v_draw.id
    and expires_at <= v_now;

  select count(*) into v_existing_count
  from (
    select 1 from public.coupons where draw_id = v_draw.id
    union all
    select 1 from public.order_coupon_holds where draw_id = v_draw.id
  ) allocated;

  if v_existing_count + v_quantity > v_draw.max_coupons then
    raise exception using message = 'capacity_reached';
  end if;

  foreach v_code in array p_coupon_codes loop
    v_code := upper(trim(v_code));
    if v_code !~ '^[A-Z][0-9]{1,4}$' then
      raise exception using message = 'invalid_coupon_code';
    end if;

    v_series := substring(v_code from 1 for 1);
    v_number := substring(v_code from 2)::integer;

    if v_number < 1 or v_number > v_draw.numbers_per_series then
      raise exception using message = 'invalid_coupon_code';
    end if;

    if exists (
      select 1 from public.coupons c
      where c.draw_id = v_draw.id
        and c.coupon_letter = v_series
        and c.coupon_number = v_number
    ) or exists (
      select 1 from public.order_coupon_holds h
      where h.draw_id = v_draw.id
        and h.series_letter = v_series
        and h.coupon_number = v_number
    ) then
      raise exception using message = 'coupon_unavailable';
    end if;

    v_codes := array_append(v_codes, v_code);
  end loop;

  if p_agent_code is not null and length(trim(p_agent_code)) > 0 then
    select id into v_agent_id
    from public.agents
    where upper(agent_code) = upper(trim(p_agent_code))
      and active = true;

    if v_agent_id is null then
      raise exception using message = 'invalid_agent_code';
    end if;
  end if;

  insert into public.customers(full_name, mobile, email)
  values (trim(p_full_name), trim(p_mobile), nullif(trim(p_email), ''))
  on conflict (mobile) do update
    set full_name = excluded.full_name,
        email = coalesce(excluded.email, public.customers.email)
  returning id into v_customer_id;

  v_subtotal := v_draw.ticket_price * 100 * v_quantity;
  select total_amount_paise into v_total
  from public.draw_price_tiers
  where draw_id = v_draw.id
    and quantity = v_quantity;

  if v_total is null then
    v_total := v_subtotal;
  end if;

  if v_total > v_subtotal then
    raise exception using message = 'invalid_price_configuration';
  end if;

  v_discount := v_subtotal - v_total;
  v_hold_until := v_now + make_interval(mins => v_draw.hold_minutes);

  insert into public.orders(
    customer_id, agent_id, draw_id, quantity,
    subtotal_paise, discount_paise, amount_paise,
    payment_status, order_status, payment_route,
    idempotency_key, reservation_expires_at
  )
  values (
    v_customer_id, v_agent_id, v_draw.id, v_quantity,
    v_subtotal, v_discount, v_total,
    'pending', 'awaiting_payment',
    case when nextval('public.cp_order_number_seq') % 2 = 0 then 'even' else 'odd' end,
    p_idempotency_key, v_hold_until
  )
  returning * into v_order;

  foreach v_code in array v_codes loop
    v_series := substring(v_code from 1 for 1);
    v_number := substring(v_code from 2)::integer;

    insert into public.order_coupon_holds(
      order_id, draw_id, series_letter, coupon_number, expires_at
    )
    values (
      v_order.id, v_draw.id, v_series, v_number, v_hold_until
    );
  end loop;

  return jsonb_build_object(
    'order_code', v_order.order_code,
    'order_number', v_order.order_number,
    'payment_route', v_order.payment_route,
    'order_status', v_order.order_status,
    'payment_status', v_order.payment_status,
    'coupon_codes', to_jsonb(v_codes),
    'quantity', v_order.quantity,
    'subtotal_paise', v_order.subtotal_paise,
    'discount_paise', v_order.discount_paise,
    'amount_paise', v_order.amount_paise,
    'reservation_expires_at', v_order.reservation_expires_at
  );
end;
$$;

revoke all on function public.reserve_order_v1(uuid, integer, text, text, text, text[], text)
  from public, anon, authenticated;
grant execute on function public.reserve_order_v1(uuid, integer, text, text, text, text[], text)
  to service_role;
 then
      raise exception using message = 'invalid_coupon_code';
    end if;

    v_series := substring(v_code from 1 for 1);
    v_number := substring(v_code from 2)::integer;

    if v_number < 1 or v_number > v_draw.numbers_per_series then
      raise exception using message = 'invalid_coupon_code';
    end if;

    if exists (
      select 1 from public.coupons c
      where c.draw_id = v_draw.id
        and c.coupon_letter = v_series
        and c.coupon_number = v_number
    ) or exists (
      select 1 from public.order_coupon_holds h
      where h.draw_id = v_draw.id
        and h.series_letter = v_series
        and h.coupon_number = v_number
    ) then
      raise exception using message = 'coupon_unavailable';
    end if;

    v_codes := array_append(v_codes, v_code);
  end loop;

  if p_agent_code is not null and length(trim(p_agent_code)) > 0 then
    select id into v_agent_id
    from public.agents
    where upper(agent_code) = upper(trim(p_agent_code))
      and active = true;

    if v_agent_id is null then
      raise exception using message = 'invalid_agent_code';
    end if;
  end if;

  insert into public.customers(full_name, mobile, email)
  values (trim(p_full_name), trim(p_mobile), nullif(trim(p_email), ''))
  on conflict (mobile) do update
    set full_name = excluded.full_name,
        email = coalesce(excluded.email, public.customers.email)
  returning id into v_customer_id;

  v_subtotal := v_draw.ticket_price * 100 * v_quantity;
  select total_amount_paise into v_total
  from public.draw_price_tiers
  where draw_id = v_draw.id
    and quantity = v_quantity;

  if v_total is null then
    v_total := v_subtotal;
  end if;

  if v_total > v_subtotal then
    raise exception using message = 'invalid_price_configuration';
  end if;

  v_discount := v_subtotal - v_total;
  v_hold_until := v_now + make_interval(mins => v_draw.hold_minutes);

  v_order_number := nextval('public.cp_order_number_seq');

  insert into public.orders(
    order_number, customer_id, agent_id, draw_id, quantity,
    subtotal_paise, discount_paise, amount_paise,
    payment_status, order_status, payment_route,
    idempotency_key, reservation_expires_at
  )
  values (
    v_order_number, v_customer_id, v_agent_id, v_draw.id, v_quantity,
    v_subtotal, v_discount, v_total,
    'pending', 'awaiting_payment',
    case when mod(v_order_number, 2) = 0 then 'even' else 'odd' end,
    p_idempotency_key, v_hold_until
  )
  returning * into v_order;

  foreach v_code in array v_codes loop
    v_series := substring(v_code from 1 for 1);
    v_number := substring(v_code from 2)::integer;

    insert into public.order_coupon_holds(
      order_id, draw_id, series_letter, coupon_number, expires_at
    )
    values (
      v_order.id, v_draw.id, v_series, v_number, v_hold_until
    );
  end loop;

  return jsonb_build_object(
    'order_code', v_order.order_code,
    'order_number', v_order.order_number,
    'payment_route', v_order.payment_route,
    'order_status', v_order.order_status,
    'payment_status', v_order.payment_status,
    'coupon_codes', to_jsonb(v_codes),
    'quantity', v_order.quantity,
    'subtotal_paise', v_order.subtotal_paise,
    'discount_paise', v_order.discount_paise,
    'amount_paise', v_order.amount_paise,
    'reservation_expires_at', v_order.reservation_expires_at
  );
end;
$$;

revoke all on function public.reserve_order_v1(uuid, integer, text, text, text, text[], text)
  from public, anon, authenticated;
grant execute on function public.reserve_order_v1(uuid, integer, text, text, text, text[], text)
  to service_role;

    or (p_email is not null and (length(p_email) > 160 or p_email !~* '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'))
    or p_coupon_codes is null
    or cardinality(p_coupon_codes) < 1
    or cardinality(p_coupon_codes) > 10000
  then
    raise exception using message = 'invalid_request';
  end if;

  select * into v_draw
  from public.draws
  where draw_number = p_draw_number
    and status = 'open'
  for update;

  if not found then
    raise exception using message = 'draw_not_open';
  end if;

  v_quantity := cardinality(p_coupon_codes);
  if v_quantity > v_draw.max_coupons then
    raise exception using message = 'capacity_reached';
  end if;

  if (select count(distinct upper(trim(x))) from unnest(p_coupon_codes) as t(x)) <> v_quantity then
    raise exception using message = 'duplicate_coupon';
  end if;

  update public.orders
  set order_status = 'expired'
  where draw_id = v_draw.id
    and order_status = 'awaiting_payment'
    and reservation_expires_at is not null
    and reservation_expires_at <= v_now;

  delete from public.order_coupon_holds
  where draw_id = v_draw.id
    and expires_at <= v_now;

  select count(*) into v_existing_count
  from (
    select 1 from public.coupons where draw_id = v_draw.id
    union all
    select 1 from public.order_coupon_holds where draw_id = v_draw.id
  ) allocated;

  if v_existing_count + v_quantity > v_draw.max_coupons then
    raise exception using message = 'capacity_reached';
  end if;

  foreach v_code in array p_coupon_codes loop
    v_code := upper(trim(v_code));
    if v_code !~ '^[A-Z][0-9]{1,4}$' then
      raise exception using message = 'invalid_coupon_code';
    end if;

    v_series := substring(v_code from 1 for 1);
    v_number := substring(v_code from 2)::integer;

    if v_number < 1 or v_number > v_draw.numbers_per_series then
      raise exception using message = 'invalid_coupon_code';
    end if;

    if exists (
      select 1 from public.coupons c
      where c.draw_id = v_draw.id
        and c.coupon_letter = v_series
        and c.coupon_number = v_number
    ) or exists (
      select 1 from public.order_coupon_holds h
      where h.draw_id = v_draw.id
        and h.series_letter = v_series
        and h.coupon_number = v_number
    ) then
      raise exception using message = 'coupon_unavailable';
    end if;

    v_codes := array_append(v_codes, v_code);
  end loop;

  if p_agent_code is not null and length(trim(p_agent_code)) > 0 then
    select id into v_agent_id
    from public.agents
    where upper(agent_code) = upper(trim(p_agent_code))
      and active = true;

    if v_agent_id is null then
      raise exception using message = 'invalid_agent_code';
    end if;
  end if;

  insert into public.customers(full_name, mobile, email)
  values (trim(p_full_name), trim(p_mobile), nullif(trim(p_email), ''))
  on conflict (mobile) do update
    set full_name = excluded.full_name,
        email = coalesce(excluded.email, public.customers.email)
  returning id into v_customer_id;

  v_subtotal := v_draw.ticket_price * 100 * v_quantity;
  select total_amount_paise into v_total
  from public.draw_price_tiers
  where draw_id = v_draw.id
    and quantity = v_quantity;

  if v_total is null then
    v_total := v_subtotal;
  end if;

  if v_total > v_subtotal then
    raise exception using message = 'invalid_price_configuration';
  end if;

  v_discount := v_subtotal - v_total;
  v_hold_until := v_now + make_interval(mins => v_draw.hold_minutes);

  insert into public.orders(
    customer_id, agent_id, draw_id, quantity,
    subtotal_paise, discount_paise, amount_paise,
    payment_status, order_status, payment_route,
    idempotency_key, reservation_expires_at
  )
  values (
    v_customer_id, v_agent_id, v_draw.id, v_quantity,
    v_subtotal, v_discount, v_total,
    'pending', 'awaiting_payment',
    case when nextval('public.cp_order_number_seq') % 2 = 0 then 'even' else 'odd' end,
    p_idempotency_key, v_hold_until
  )
  returning * into v_order;

  foreach v_code in array v_codes loop
    v_series := substring(v_code from 1 for 1);
    v_number := substring(v_code from 2)::integer;

    insert into public.order_coupon_holds(
      order_id, draw_id, series_letter, coupon_number, expires_at
    )
    values (
      v_order.id, v_draw.id, v_series, v_number, v_hold_until
    );
  end loop;

  return jsonb_build_object(
    'order_code', v_order.order_code,
    'order_number', v_order.order_number,
    'payment_route', v_order.payment_route,
    'order_status', v_order.order_status,
    'payment_status', v_order.payment_status,
    'coupon_codes', to_jsonb(v_codes),
    'quantity', v_order.quantity,
    'subtotal_paise', v_order.subtotal_paise,
    'discount_paise', v_order.discount_paise,
    'amount_paise', v_order.amount_paise,
    'reservation_expires_at', v_order.reservation_expires_at
  );
end;
$$;

revoke all on function public.reserve_order_v1(uuid, integer, text, text, text, text[], text)
  from public, anon, authenticated;
grant execute on function public.reserve_order_v1(uuid, integer, text, text, text, text[], text)
  to service_role;
