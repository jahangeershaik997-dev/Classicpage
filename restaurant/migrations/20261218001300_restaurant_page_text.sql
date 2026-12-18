-- Owner-editable page text (CRM Restaurant tab), so the menu can change from rice bowls to anything else.
begin;
alter table restaurant.settings
  add column hero_title text check (char_length(hero_title) <= 120),
  add column hero_text text check (char_length(hero_text) <= 300),
  add column order_title text check (char_length(order_title) <= 120),
  add column order_text text check (char_length(order_text) <= 300),
  add column offer_line text check (char_length(offer_line) <= 200);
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
    coupon_limit = coalesce((p->>'coupon_limit')::integer, coupon_limit), coupon_to = nullif(p->>'coupon_to', '')::date,
    hero_title = nullif(trim(p->>'hero_title'), ''), hero_text = nullif(trim(p->>'hero_text'), ''),
    order_title = nullif(trim(p->>'order_title'), ''), order_text = nullif(trim(p->>'order_text'), ''), offer_line = nullif(trim(p->>'offer_line'), ''), updated_at = now(), updated_by = p_actor
  where id;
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
    'offers', coalesce((select jsonb_agg(restaurant._offer_json(o) - 'active' order by o.starts_on)
      from restaurant.offers o where o.active and o.ends_on >= (now() at time zone 'Asia/Kolkata')::date), '[]'::jsonb),
    'restaurant', (select jsonb_build_object('name', s.restaurant_name, 'phone', s.phone, 'address', s.address,
      'email', s.support_email, 'about', s.about_text, 'hours', s.opening_hours, 'legal_name', s.legal_name,
      'offer_title', s.offer_title, 'coupon_prefix', s.coupon_prefix, 'coupon_from', s.coupon_from, 'coupon_to', s.coupon_to, 'coupon_min_bill_paise', s.coupon_min_bill_paise,
      'hero_title', s.hero_title, 'hero_text', s.hero_text, 'order_title', s.order_title, 'order_text', s.order_text, 'offer_line', s.offer_line)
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
