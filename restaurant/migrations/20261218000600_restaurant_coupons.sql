-- Coupons: one numbered coupon (A1 … A10000) per bowl on each paid bill of at least INR 450,
-- inside the owner's offer window (coupon_from … coupon_to, India time; empty = always).
begin;

alter table restaurant.settings
  add column coupon_from date,
  add column coupon_to date,
  add column coupon_min_bill_paise integer not null default 45000 check (coupon_min_bill_paise >= 0),
  add check (coupon_to is null or coupon_from is null or coupon_to >= coupon_from);

create table restaurant.coupons (
  code text primary key check (code ~ '^A[1-9][0-9]{0,4}$'),
  n integer not null unique check (n between 1 and 10000),
  bill_id uuid not null references restaurant.bills(id),
  created_at timestamptz not null default now()
);
create index coupons_bill_idx on restaurant.coupons(bill_id, n);
alter table restaurant.coupons enable row level security;
revoke all on restaurant.coupons from public;

-- Replaces the single serial: a paid bill gets one coupon per item quantity.
drop trigger bills_assign_serial on restaurant.bills;
drop function restaurant._assign_serial();

create function restaurant._issue_coupons() returns trigger language plpgsql security definer set search_path = '' as $$
declare s restaurant.settings; nbowls integer; d date := (now() at time zone 'Asia/Kolkata')::date; i integer; k bigint;
begin
  if new.state <> 'paid' or old.state = 'paid' then return new; end if;
  select * into s from restaurant.settings;
  if new.amount_paise < s.coupon_min_bill_paise then return new; end if;
  if (s.coupon_from is not null and d < s.coupon_from) or (s.coupon_to is not null and d > s.coupon_to) then return new; end if;
  select coalesce(sum(i2.qty), 0) into nbowls from restaurant.bill_items i2 where i2.bill_id = new.id;
  for i in 1 .. nbowls loop
    begin
      k := nextval('restaurant.serial_seq');
    exception when sequence_generator_limit_exceeded then exit;
    end;
    insert into restaurant.coupons(code, n, bill_id) values ('A' || k, k, new.id);
    if i = 1 then new.serial_no := 'A' || k; end if;
  end loop;
  return new;
end $$;
create trigger bills_issue_coupons before update of state on restaurant.bills
  for each row execute function restaurant._issue_coupons();

create or replace function restaurant._bill_json(b restaurant.bills, p_admin boolean) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'number', 'CP-' || b.bill_no,
    'bill_no', b.bill_no,
    'created_at', b.created_at,
    'expires_at', b.expires_at,
    'status', restaurant._status(b),
    'state', b.state,
    'items', coalesce((select jsonb_agg(jsonb_build_object('name', i.name, 'category', i.category,
        'kind', i.category_kind, 'unit', i.unit_paise, 'qty', i.qty, 'amount', i.line_paise) order by i.line_no)
      from restaurant.bill_items i where i.bill_id = b.id), '[]'::jsonb),
    'subtotal', b.subtotal_paise, 'discount', b.discount_paise,
    'discount_name', b.discount_snapshot->>'name',
    'taxable', b.taxable_paise, 'tax', b.tax_paise, 'tax_lines', b.tax_lines, 'tax_inclusive', b.tax_inclusive,
    'amount_paise', b.amount_paise, 'currency', b.currency,
    'refunded_paise', b.refunded_paise,
    'payment', case when b.state = 'paid' then b.payment_id end,
    'paid_at', b.paid_at,
    'serial_no', b.serial_no,
    'coupons', coalesce((select jsonb_agg(c.code order by c.n) from restaurant.coupons c where c.bill_id = b.id), '[]'::jsonb), 'customer_name', b.customer_name, 'source', b.source,
    'last_failure', (select jsonb_build_object('reason', p.error_reason, 'description', p.error_description)
      from restaurant.payments p where p.bill_id = b.id and p.status = 'failed' and b.state <> 'paid'
      order by p.updated_at desc limit 1),
    'restaurant', (select jsonb_build_object('name', s.restaurant_name, 'legal_name', s.legal_name,
      'address', s.address, 'phone', s.phone, 'support_email', s.support_email, 'gstin', s.gstin,
      'footer', s.receipt_footer) from restaurant.settings s)
  ) || case when p_admin then jsonb_build_object('id', b.id, 'provider_order', b.provider_order,
      'order_attempts', b.order_attempts, 'creating_since', b.creating_since, 'revoked_at', b.revoked_at,
      'revoke_reason', b.revoke_reason, 'needs_attention', b.needs_attention, 'table_label', b.table_label,
      'note', b.note, 'payment_id', b.payment_id,
      'customer_phone', b.customer_phone, 'customer_email', b.customer_email) else '{}'::jsonb end
$$;

create or replace function public.rt_admin_bills(p_actor uuid, p jsonb) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare lim integer := least(greatest(coalesce((p->>'limit')::integer, 50), 1), 500);
  off integer := greatest(coalesce((p->>'offset')::integer, 0), 0); r jsonb;
begin
  perform restaurant._owner(p_actor);
  with f as (
    select b.*, restaurant._status(b) st from restaurant.bills b
    where (p->>'q' is null or b.bill_no = nullif(regexp_replace(p->>'q', '[^0-9]', '', 'g'), '')::bigint)
      and (p->>'from' is null or b.created_at >= ((p->>'from')::date)::timestamp at time zone 'Asia/Kolkata')
      and (p->>'to' is null or b.created_at < ((p->>'to')::date + 1)::timestamp at time zone 'Asia/Kolkata')
  ), g as (select * from f where p->>'status' is null or f.st = p->>'status')
  select jsonb_build_object('total', (select count(*) from g), 'rows', coalesce((
    select jsonb_agg(jsonb_build_object('id', x.id, 'bill_no', x.bill_no, 'number', 'CP-' || x.bill_no,
      'status', x.st, 'amount_paise', x.amount_paise, 'refunded_paise', x.refunded_paise, 'created_at', x.created_at,
      'paid_at', x.paid_at, 'expires_at', x.expires_at, 'payment_id', x.payment_id, 'table_label', x.table_label,
      'serial_no', x.serial_no,
      'coupons', coalesce((select jsonb_agg(c.code order by c.n) from restaurant.coupons c where c.bill_id = x.id), '[]'::jsonb), 'customer_name', x.customer_name, 'customer_phone', x.customer_phone, 'source', x.source,
      'needs_attention', x.needs_attention,
      'notifications', (select jsonb_object_agg(n.status, n.c) from (select status, count(*) c from restaurant.notifications
        where bill_id = x.id group by status) n)) order by x.created_at desc)
    from (select * from g order by created_at desc limit lim offset off) x), '[]'::jsonb)) into r;
  return r;
end $$;

create or replace function public.rt_admin_save_settings(p_actor uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform restaurant._owner(p_actor);
  update restaurant.settings set
    restaurant_name = nullif(trim(p->>'restaurant_name'), ''), legal_name = nullif(trim(p->>'legal_name'), ''),
    address = nullif(trim(p->>'address'), ''), phone = nullif(trim(p->>'phone'), ''),
    support_email = nullif(lower(trim(p->>'support_email')), ''), gstin = nullif(upper(trim(p->>'gstin')), ''),
    bill_validity_minutes = coalesce((p->>'bill_validity_minutes')::integer, bill_validity_minutes),
    prices_include_tax = coalesce((p->>'prices_include_tax')::boolean, prices_include_tax),
    receipt_footer = nullif(trim(p->>'receipt_footer'), ''),
    about_text = nullif(trim(p->>'about_text'), ''), opening_hours = nullif(trim(p->>'opening_hours'), ''),
    coupon_from = nullif(p->>'coupon_from', '')::date, coupon_to = nullif(p->>'coupon_to', '')::date, updated_at = now(), updated_by = p_actor;
  insert into restaurant.events(source, event_type, outcome, processed_at) values ('admin', 'settings.saved', 'ok', now());
  return jsonb_build_object('outcome', 'saved');
end $$;

create or replace function public.rt_public_menu() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(jsonb_build_object('sku', m.sku, 'name', m.name, 'description', m.description,
        'price_paise', m.price_paise) order by c.sort, m.name)
      from restaurant.menu_items m join restaurant.categories c on c.id = m.category_id and c.active where m.active), '[]'::jsonb),
    'discounts', coalesce((select jsonb_agg(jsonb_build_object('name', d.name, 'kind', d.kind, 'value', d.value,
        'min_quantity', d.min_quantity)) from restaurant.discounts d where d.active and d.auto_apply), '[]'::jsonb),
    'restaurant', (select jsonb_build_object('name', s.restaurant_name, 'phone', s.phone, 'address', s.address,
      'email', s.support_email, 'about', s.about_text, 'hours', s.opening_hours, 'legal_name', s.legal_name,
      'coupon_from', s.coupon_from, 'coupon_to', s.coupon_to, 'coupon_min_bill_paise', s.coupon_min_bill_paise)
      from restaurant.settings s))
$$;

do $$ declare f record; begin
  for f in select p.oid::regprocedure sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where (n.nspname = 'public' and p.proname like 'rt\_%') or n.nspname = 'restaurant' loop
    execute format('revoke all on function %s from public', f.sig);
    if exists (select 1 from pg_roles where rolname = 'anon') then execute format('revoke all on function %s from anon, authenticated', f.sig); end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') and f.sig::text like 'rt\_%' then
      execute format('grant execute on function %s to service_role', f.sig);
    end if;
  end loop;
end $$;
commit;
