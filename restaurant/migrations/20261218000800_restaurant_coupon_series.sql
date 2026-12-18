-- Coupon series chosen by the owner: a letter prefix (A, B, C … up to 3 letters) and how many coupons
-- that series has. Each series numbers from 1 (A1, A2 … then B1, B2 …); a code is never reused.
begin;

alter table restaurant.settings
  add column coupon_prefix text not null default 'A' check (coupon_prefix ~ '^[A-Z]{1,3}$'),
  add column coupon_limit integer not null default 10000 check (coupon_limit between 1 and 1000000);

alter table restaurant.coupons drop constraint coupons_code_check;
alter table restaurant.coupons drop constraint coupons_n_check;
alter table restaurant.coupons drop constraint coupons_n_key;
alter table restaurant.coupons add column prefix text not null default 'A';
alter table restaurant.coupons alter column prefix drop default;
alter table restaurant.coupons add constraint coupons_code_check check (code ~ '^[A-Z]{1,3}[1-9][0-9]{0,6}$' and code = prefix || n);
alter table restaurant.coupons add constraint coupons_n_check check (n between 1 and 1000000);
alter table restaurant.coupons add constraint coupons_prefix_n_key unique (prefix, n);

create or replace function restaurant._issue_coupons() returns trigger language plpgsql security definer set search_path = '' as $$
declare s restaurant.settings; nbowls integer; d date := (now() at time zone 'Asia/Kolkata')::date; i integer; k integer;
begin
  if new.state <> 'paid' or old.state = 'paid' then return new; end if;
  select * into s from restaurant.settings for update;  -- one numbering at a time
  if new.amount_paise < s.coupon_min_bill_paise then return new; end if;
  if (s.coupon_from is not null and d < s.coupon_from) or (s.coupon_to is not null and d > s.coupon_to) then return new; end if;
  select coalesce(sum(i2.qty), 0) into nbowls from restaurant.bill_items i2 where i2.bill_id = new.id;
  select coalesce(max(c.n), 0) into k from restaurant.coupons c where c.prefix = s.coupon_prefix;
  for i in 1 .. nbowls loop
    exit when k >= s.coupon_limit;  -- series full: no more coupons until the owner starts a new series
    k := k + 1;
    insert into restaurant.coupons(code, prefix, n, bill_id) values (s.coupon_prefix || k, s.coupon_prefix, k, new.id);
    if i = 1 then new.serial_no := s.coupon_prefix || k; end if;
  end loop;
  return new;
end $$;

alter table restaurant.bills drop constraint if exists bills_serial_no_check;
alter table restaurant.bills add constraint bills_serial_no_check check (serial_no ~ '^[A-Z]{1,3}[1-9][0-9]{0,6}$');
drop sequence restaurant.serial_seq;

-- How far each series has got, for the CRM.
create function public.rt_admin_coupon_series(p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform restaurant._owner(p_actor);
  return jsonb_build_object('current', (select jsonb_build_object('prefix', s.coupon_prefix, 'limit', s.coupon_limit,
      'issued', (select count(*) from restaurant.coupons c where c.prefix = s.coupon_prefix)) from restaurant.settings s),
    'series', coalesce((select jsonb_agg(jsonb_build_object('prefix', prefix, 'issued', cnt, 'last', last) order by prefix)
      from (select prefix, count(*) cnt, max(n) last from restaurant.coupons group by prefix) x), '[]'::jsonb));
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
    coupon_from = nullif(p->>'coupon_from', '')::date, offer_title = nullif(trim(p->>'offer_title'), ''),
    coupon_prefix = coalesce(nullif(upper(trim(p->>'coupon_prefix')), ''), coupon_prefix),
    coupon_limit = coalesce((p->>'coupon_limit')::integer, coupon_limit), coupon_to = nullif(p->>'coupon_to', '')::date, updated_at = now(), updated_by = p_actor;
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
      'offer_title', s.offer_title, 'coupon_prefix', s.coupon_prefix, 'coupon_from', s.coupon_from, 'coupon_to', s.coupon_to, 'coupon_min_bill_paise', s.coupon_min_bill_paise)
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
