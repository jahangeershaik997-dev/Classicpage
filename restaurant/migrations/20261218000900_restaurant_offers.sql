-- Festival offers managed from the CRM Offers tab: name, start and end dates (India time), what the customer
-- wins and its worth. Coupons are issued only while an active offer is running (when any offer exists).
begin;

create table restaurant.offers (
  id bigint generated always as identity primary key,
  title text not null check (char_length(title) between 2 and 120),
  starts_on date not null,
  ends_on date not null check (ends_on >= starts_on),
  prize text check (char_length(prize) <= 300),
  worth_paise integer check (worth_paise between 0 and 1000000000),
  details text check (char_length(details) <= 1000),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table restaurant.offers enable row level security;
alter table restaurant.coupons add column offer_id bigint references restaurant.offers(id);

create or replace function restaurant._issue_coupons() returns trigger language plpgsql security definer set search_path = '' as $$
declare s restaurant.settings; nbowls integer; d date := (now() at time zone 'Asia/Kolkata')::date; i integer; k integer; o bigint;
begin
  if new.state <> 'paid' or old.state = 'paid' then return new; end if;
  select * into s from restaurant.settings for update;  -- one numbering at a time
  if new.amount_paise < s.coupon_min_bill_paise then return new; end if;
  if exists (select 1 from restaurant.offers where active) then
    select id into o from restaurant.offers where active and d between starts_on and ends_on order by starts_on, id limit 1;
    if o is null then return new; end if;  -- no offer running today
  elsif (s.coupon_from is not null and d < s.coupon_from) or (s.coupon_to is not null and d > s.coupon_to) then return new; end if;
  select coalesce(sum(i2.qty), 0) into nbowls from restaurant.bill_items i2 where i2.bill_id = new.id;
  select coalesce(max(c.n), 0) into k from restaurant.coupons c where c.prefix = s.coupon_prefix;
  for i in 1 .. nbowls loop
    exit when k >= s.coupon_limit;
    k := k + 1;
    insert into restaurant.coupons(code, prefix, n, bill_id, offer_id) values (s.coupon_prefix || k, s.coupon_prefix, k, new.id, o);
    if i = 1 then new.serial_no := s.coupon_prefix || k; end if;
  end loop;
  return new;
end $$;

create function restaurant._offer_json(o restaurant.offers) returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('id', o.id, 'title', o.title, 'starts_on', o.starts_on, 'ends_on', o.ends_on,
    'prize', o.prize, 'worth_paise', o.worth_paise, 'details', o.details, 'active', o.active)
$$;

create function public.rt_admin_offers(p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform restaurant._owner(p_actor);
  return coalesce((select jsonb_agg(restaurant._offer_json(o) || jsonb_build_object('coupons',
      (select count(*) from restaurant.coupons c where c.offer_id = o.id)) order by o.starts_on desc, o.id desc)
    from restaurant.offers o), '[]'::jsonb);
end $$;

create function public.rt_admin_save_offer(p_actor uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare rid bigint := nullif(p->>'id', '')::bigint;
begin
  perform restaurant._owner(p_actor);
  if rid is null then
    insert into restaurant.offers(title, starts_on, ends_on, prize, worth_paise, details, active)
    values (trim(p->>'title'), (p->>'starts_on')::date, (p->>'ends_on')::date, nullif(trim(p->>'prize'), ''),
      nullif(p->>'worth_paise', '')::integer, nullif(trim(p->>'details'), ''), coalesce((p->>'active')::boolean, true)) returning id into rid;
  else
    update restaurant.offers set title = trim(p->>'title'), starts_on = (p->>'starts_on')::date, ends_on = (p->>'ends_on')::date,
      prize = nullif(trim(p->>'prize'), ''), worth_paise = nullif(p->>'worth_paise', '')::integer, details = nullif(trim(p->>'details'), ''),
      active = coalesce((p->>'active')::boolean, active), updated_at = now() where id = rid;
    if not found then raise exception using message = 'not_found'; end if;
  end if;
  insert into restaurant.events(source, event_type, outcome, processed_at) values ('admin', 'offer.saved', 'ok', now());
  return jsonb_build_object('outcome', 'saved', 'id', rid);
end $$;

create function public.rt_admin_delete_offer(p_actor uuid, p_id bigint) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform restaurant._owner(p_actor);
  if exists (select 1 from restaurant.coupons where offer_id = p_id) then
    update restaurant.offers set active = false, updated_at = now() where id = p_id;  -- keep history once coupons exist
    return jsonb_build_object('outcome', 'turned_off');
  end if;
  delete from restaurant.offers where id = p_id;
  return jsonb_build_object('outcome', 'deleted');
end $$;

create or replace function public.rt_public_menu() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(jsonb_build_object('sku', m.sku, 'name', m.name, 'description', m.description,
        'price_paise', m.price_paise) order by c.sort, m.name)
      from restaurant.menu_items m join restaurant.categories c on c.id = m.category_id and c.active where m.active), '[]'::jsonb),
    'discounts', coalesce((select jsonb_agg(jsonb_build_object('name', d.name, 'kind', d.kind, 'value', d.value,
        'min_quantity', d.min_quantity)) from restaurant.discounts d where d.active and d.auto_apply), '[]'::jsonb),
    'offers', coalesce((select jsonb_agg(restaurant._offer_json(o) - 'active' - 'id' order by o.starts_on)
      from restaurant.offers o where o.active and o.ends_on >= (now() at time zone 'Asia/Kolkata')::date), '[]'::jsonb),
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
