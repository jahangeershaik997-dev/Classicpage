-- Everything on the customer site editable from the CRM: branding, pictures, colours, item photos and sold-out,
-- shop open/closed, order limits, discount and coupon rules text, contact buttons, announcement, policy pages,
-- coupon export and the owner's daily sales email.
begin;

alter table restaurant.settings
  add column brand_name text check (char_length(brand_name) <= 60),
  add column brand_tagline text check (char_length(brand_tagline) <= 80),
  add column logo_image text check (logo_image is null or (logo_image ~ '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$' and char_length(logo_image) <= 800000)),
  add column banner_image text check (banner_image is null or (banner_image ~ '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$' and char_length(banner_image) <= 800000)),
  add column images_updated_at timestamptz not null default now(),
  add column theme_accent text check (theme_accent ~ '^#[0-9a-fA-F]{6}$'),
  add column theme_bg text check (theme_bg ~ '^#[0-9a-fA-F]{6}$'),
  add column order_button_text text check (char_length(order_button_text) <= 60),
  add column discount_text text check (char_length(discount_text) <= 160),
  add column how_it_works text check (char_length(how_it_works) <= 1500),
  add column shop_open boolean not null default true,
  add column closed_message text check (char_length(closed_message) <= 200),
  add column min_order_paise integer not null default 0 check (min_order_paise between 0 and 100000000),
  add column max_items integer not null default 50 check (max_items between 1 and 50),
  add column whatsapp_number text check (whatsapp_number ~ '^[1-9][0-9]{9,14}$'),
  add column instagram_url text check (instagram_url ~ '^https://[^\s<>"]{3,300}$'),
  add column facebook_url text check (facebook_url ~ '^https://[^\s<>"]{3,300}$'),
  add column maps_url text check (maps_url ~ '^https://[^\s<>"]{3,300}$'),
  add column announcement text check (char_length(announcement) <= 200),
  add column terms_text text check (char_length(terms_text) <= 20000),
  add column privacy_text text check (char_length(privacy_text) <= 20000),
  add column refund_text text check (char_length(refund_text) <= 20000),
  add column shipping_text text check (char_length(shipping_text) <= 20000),
  add column daily_summary boolean not null default false,
  add column summary_sent_on date;

alter table restaurant.menu_items
  add column image text check (image is null or (image ~ '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$' and char_length(image) <= 800000)),
  add column image_updated_at timestamptz,
  add column sold_out boolean not null default false;

alter table restaurant.offers add column steps text check (char_length(steps) <= 1500);

-- Offer JSON now carries its own "how it works" steps.
create or replace function restaurant._offer_json(o restaurant.offers) returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('id', o.id, 'title', o.title, 'starts_on', o.starts_on, 'ends_on', o.ends_on,
    'prize', o.prize, 'worth_paise', o.worth_paise, 'details', o.details, 'steps', o.steps, 'active', o.active,
    'image_url', case when o.image is null then null else '/api/restaurant/offer-image/' || o.id || '?v=' || extract(epoch from o.updated_at)::bigint end)
$$;

create or replace function public.rt_admin_save_offer(p_actor uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare rid bigint := nullif(p->>'id', '')::bigint;
begin
  perform restaurant._owner(p_actor);
  if rid is null then
    insert into restaurant.offers(title, starts_on, ends_on, prize, worth_paise, details, steps, active)
    values (trim(p->>'title'), (p->>'starts_on')::date, (p->>'ends_on')::date, nullif(trim(p->>'prize'), ''),
      nullif(p->>'worth_paise', '')::integer, nullif(trim(p->>'details'), ''), nullif(trim(p->>'steps'), ''), coalesce((p->>'active')::boolean, true)) returning id into rid;
  else
    update restaurant.offers set title = trim(p->>'title'), starts_on = (p->>'starts_on')::date, ends_on = (p->>'ends_on')::date,
      prize = nullif(trim(p->>'prize'), ''), worth_paise = nullif(p->>'worth_paise', '')::integer, details = nullif(trim(p->>'details'), ''),
      steps = nullif(trim(p->>'steps'), ''), active = coalesce((p->>'active')::boolean, active), updated_at = now() where id = rid;
    if not found then raise exception using message = 'not_found'; end if;
  end if;
  insert into restaurant.events(source, event_type, outcome, processed_at) values ('admin', 'offer.saved', 'ok', now());
  return jsonb_build_object('outcome', 'saved', 'id', rid);
end $$;

-- CRM catalog: pictures are sent as links, not data.
create or replace function public.rt_admin_catalog(p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform restaurant._owner(p_actor);
  return jsonb_build_object(
    'settings', (select to_jsonb(s) - 'id' - 'updated_by' - 'logo_image' - 'banner_image'
        || jsonb_build_object('logo_url', case when s.logo_image is null then null else '/api/restaurant/site-image/logo?v=' || extract(epoch from s.images_updated_at)::bigint end,
                              'banner_url', case when s.banner_image is null then null else '/api/restaurant/site-image/banner?v=' || extract(epoch from s.images_updated_at)::bigint end)
      from restaurant.settings s),
    'categories', coalesce((select jsonb_agg(to_jsonb(c) order by c.sort, c.name) from restaurant.categories c), '[]'),
    'items', coalesce((select jsonb_agg(to_jsonb(i) - 'updated_by' - 'image' || jsonb_build_object('image_url',
        case when i.image is null then null else '/api/restaurant/item-image/' || i.id || '?v=' || extract(epoch from i.image_updated_at)::bigint end)
      order by i.category_id, i.name) from restaurant.menu_items i), '[]'),
    'taxes', coalesce((select jsonb_agg(to_jsonb(t) order by t.sort, t.code) from restaurant.tax_components t), '[]'),
    'discounts', coalesce((select jsonb_agg(to_jsonb(d) order by d.name) from restaurant.discounts d), '[]'));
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
    coupon_prefix = coalesce(nullif(upper(trim(p->>'coupon_prefix')), ''), coupon_prefix),
    coupon_limit = coalesce((p->>'coupon_limit')::integer, coupon_limit),
    coupon_min_bill_paise = coalesce((p->>'coupon_min_bill_paise')::integer, coupon_min_bill_paise),
    hero_title = nullif(trim(p->>'hero_title'), ''), hero_text = nullif(trim(p->>'hero_text'), ''),
    order_title = nullif(trim(p->>'order_title'), ''), order_text = nullif(trim(p->>'order_text'), ''), offer_line = nullif(trim(p->>'offer_line'), ''),
    brand_name = nullif(trim(p->>'brand_name'), ''), brand_tagline = nullif(trim(p->>'brand_tagline'), ''),
    theme_accent = nullif(trim(p->>'theme_accent'), ''), theme_bg = nullif(trim(p->>'theme_bg'), ''),
    order_button_text = nullif(trim(p->>'order_button_text'), ''), discount_text = nullif(trim(p->>'discount_text'), ''),
    how_it_works = nullif(trim(p->>'how_it_works'), ''),
    shop_open = coalesce((p->>'shop_open')::boolean, shop_open), closed_message = nullif(trim(p->>'closed_message'), ''),
    min_order_paise = coalesce((p->>'min_order_paise')::integer, min_order_paise), max_items = coalesce((p->>'max_items')::integer, max_items),
    whatsapp_number = nullif(p->>'whatsapp_number', ''), instagram_url = nullif(trim(p->>'instagram_url'), ''),
    facebook_url = nullif(trim(p->>'facebook_url'), ''), maps_url = nullif(trim(p->>'maps_url'), ''),
    announcement = nullif(trim(p->>'announcement'), ''),
    terms_text = nullif(trim(p->>'terms_text'), ''), privacy_text = nullif(trim(p->>'privacy_text'), ''),
    refund_text = nullif(trim(p->>'refund_text'), ''), shipping_text = nullif(trim(p->>'shipping_text'), ''),
    daily_summary = coalesce((p->>'daily_summary')::boolean, daily_summary),
    updated_at = now(), updated_by = p_actor
  where id;
  insert into restaurant.events(source, event_type, outcome, processed_at) values ('admin', 'settings.saved', 'ok', now());
  return jsonb_build_object('outcome', 'saved');
end $$;

create function public.rt_admin_site_image(p_actor uuid, p_kind text, p_image text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform restaurant._owner(p_actor);
  if p_kind = 'logo' then update restaurant.settings set logo_image = nullif(p_image, ''), images_updated_at = now() where id;
  elsif p_kind = 'banner' then update restaurant.settings set banner_image = nullif(p_image, ''), images_updated_at = now() where id;
  else raise exception using message = 'validation_failed'; end if;
  return jsonb_build_object('outcome', 'saved');
end $$;

create function public.rt_admin_item_image(p_actor uuid, p_id bigint, p_image text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform restaurant._owner(p_actor);
  update restaurant.menu_items set image = nullif(p_image, ''), image_updated_at = now() where id = p_id;
  if not found then raise exception using message = 'not_found'; end if;
  return jsonb_build_object('outcome', 'saved');
end $$;

create function public.rt_admin_item_sold_out(p_actor uuid, p_id bigint, p_sold_out boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform restaurant._owner(p_actor);
  update restaurant.menu_items set sold_out = p_sold_out, updated_at = now() where id = p_id;
  if not found then raise exception using message = 'not_found'; end if;
  return jsonb_build_object('outcome', 'saved');
end $$;

create function public.rt_public_image(p_kind text, p_id bigint) returns text
language sql stable security definer set search_path = '' as $$
  select case p_kind
    when 'logo' then (select logo_image from restaurant.settings)
    when 'banner' then (select banner_image from restaurant.settings)
    when 'item' then (select image from restaurant.menu_items where id = p_id and active)
    when 'offer' then (select image from restaurant.offers where id = p_id and active) end
$$;

-- Coupon list for download: every coupon with its offer, bill and customer.
create function public.rt_admin_coupon_export(p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform restaurant._owner(p_actor);
  return coalesce((select jsonb_agg(jsonb_build_object('code', c.code, 'offer', o.title, 'bill', b.number,
      'customer', b.customer_name, 'phone', b.customer_phone, 'email', b.customer_email, 'amount_paise', b.amount_paise,
      'paid_at', b.paid_at, 'issued_at', c.created_at) order by c.prefix, c.n)
    from restaurant.coupons c join restaurant.bills b on b.id = c.bill_id left join restaurant.offers o on o.id = c.offer_id), '[]'::jsonb);
end $$;

-- Daily sales email: due once per India day after 21:30 when the owner turned it on. Marks the day as sent.
create function public.rt_daily_summary_due() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare d date := (now() at time zone 'Asia/Kolkata')::date; s restaurant.settings;
begin
  select * into s from restaurant.settings for update;
  if not s.daily_summary or (now() at time zone 'Asia/Kolkata')::time < '21:30' or s.summary_sent_on = d then return null; end if;
  update restaurant.settings set summary_sent_on = d where id;
  return jsonb_build_object('date', d, 'name', coalesce(s.brand_name, s.restaurant_name),
    'paid_bills', (select count(*) from restaurant.bills b where b.state = 'paid' and (b.paid_at at time zone 'Asia/Kolkata')::date = d),
    'gross_paise', (select coalesce(sum(b.amount_paise), 0) from restaurant.bills b where b.state = 'paid' and (b.paid_at at time zone 'Asia/Kolkata')::date = d),
    'items', (select coalesce(sum(i.qty), 0) from restaurant.bill_items i join restaurant.bills b on b.id = i.bill_id where b.state = 'paid' and (b.paid_at at time zone 'Asia/Kolkata')::date = d),
    'coupons', (select count(*) from restaurant.coupons c where (c.created_at at time zone 'Asia/Kolkata')::date = d),
    'online_orders', (select count(*) from restaurant.bills b where b.source = 'online' and (b.created_at at time zone 'Asia/Kolkata')::date = d));
end $$;

create or replace function public.rt_public_menu() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(jsonb_build_object('sku', m.sku, 'name', m.name, 'description', m.description,
        'price_paise', m.price_paise, 'sold_out', m.sold_out,
        'image_url', case when m.image is null then null else '/api/restaurant/item-image/' || m.id || '?v=' || extract(epoch from m.image_updated_at)::bigint end)
        order by c.sort, m.name)
      from restaurant.menu_items m join restaurant.categories c on c.id = m.category_id and c.active where m.active), '[]'::jsonb),
    'discounts', coalesce((select jsonb_agg(jsonb_build_object('name', d.name, 'kind', d.kind, 'value', d.value,
        'min_quantity', d.min_quantity)) from restaurant.discounts d where d.active and d.auto_apply), '[]'::jsonb),
    'offers', coalesce((select jsonb_agg(restaurant._offer_json(o) - 'active' order by o.starts_on)
      from restaurant.offers o where o.active and o.ends_on >= (now() at time zone 'Asia/Kolkata')::date), '[]'::jsonb),
    'restaurant', (select jsonb_build_object('name', s.restaurant_name, 'phone', s.phone, 'address', s.address,
      'email', s.support_email, 'about', s.about_text, 'hours', s.opening_hours, 'legal_name', s.legal_name,
      'offer_title', s.offer_title, 'coupon_prefix', s.coupon_prefix, 'coupon_from', s.coupon_from, 'coupon_to', s.coupon_to,
      'coupon_min_bill_paise', s.coupon_min_bill_paise,
      'hero_title', s.hero_title, 'hero_text', s.hero_text, 'order_title', s.order_title, 'order_text', s.order_text, 'offer_line', s.offer_line,
      'brand_name', s.brand_name, 'brand_tagline', s.brand_tagline, 'theme_accent', s.theme_accent, 'theme_bg', s.theme_bg,
      'logo_url', case when s.logo_image is null then null else '/api/restaurant/site-image/logo?v=' || extract(epoch from s.images_updated_at)::bigint end,
      'banner_url', case when s.banner_image is null then null else '/api/restaurant/site-image/banner?v=' || extract(epoch from s.images_updated_at)::bigint end,
      'order_button_text', s.order_button_text, 'discount_text', s.discount_text, 'how_it_works', s.how_it_works,
      'shop_open', s.shop_open, 'closed_message', s.closed_message, 'min_order_paise', s.min_order_paise, 'max_items', s.max_items,
      'whatsapp_number', s.whatsapp_number, 'instagram_url', s.instagram_url, 'facebook_url', s.facebook_url, 'maps_url', s.maps_url,
      'announcement', s.announcement,
      'policies', jsonb_build_object('terms', s.terms_text is not null, 'privacy', s.privacy_text is not null,
        'refund', s.refund_text is not null, 'shipping', s.shipping_text is not null))
      from restaurant.settings s))
$$;

create function public.rt_public_policy(p_kind text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('name', coalesce(s.brand_name, s.restaurant_name), 'legal_name', s.legal_name,
    'text', case p_kind when 'terms' then s.terms_text when 'privacy' then s.privacy_text when 'refund' then s.refund_text when 'shipping' then s.shipping_text end)
  from restaurant.settings s
$$;

-- Online orders respect the shop switch, sold-out items, the maximum items and the minimum order.
create or replace function public.rt_public_order(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare owner uuid; lines jsonb; r jsonb; nm text := trim(p->>'name'); ph text := regexp_replace(coalesce(p->>'phone', ''), '[^0-9]', '', 'g');
  em text := lower(trim(p->>'email')); total integer; s restaurant.settings; sub bigint; so boolean;
begin
  select * into s from restaurant.settings;
  if not s.shop_open then raise exception using message = 'shop_closed'; end if;
  if nm is null or char_length(nm) not between 2 and 80 then raise exception using message = 'invalid_customer'; end if;
  if char_length(ph) = 12 and left(ph, 2) = '91' then ph := right(ph, 10); end if;
  if ph !~ '^[6-9][0-9]{9}$' then raise exception using message = 'invalid_customer'; end if;
  if em is null or char_length(em) > 160 or em !~* '^[^\s@<>,;]+@[^\s@<>,;]+\.[a-z]{2,63}$' then
    raise exception using message = 'invalid_customer';
  end if;
  if jsonb_typeof(p->'lines') <> 'array' or jsonb_array_length(p->'lines') not between 1 and 10 then
    raise exception using message = 'invalid_lines';
  end if;
  select sum((l->>'qty')::integer) into total from jsonb_array_elements(p->'lines') l where coalesce(l->>'qty', '') ~ '^[1-9][0-9]?$';
  if total is null or total > 50 then raise exception using message = 'invalid_item_or_quantity'; end if;
  if total > s.max_items then raise exception using message = 'too_many_items'; end if;
  select jsonb_agg(jsonb_build_object('item_id', m.id, 'qty', l->>'qty')), sum(m.price_paise::bigint * (l->>'qty')::integer),
         bool_or(m.sold_out) into lines, sub, so
    from jsonb_array_elements(p->'lines') l left join restaurant.menu_items m on m.sku = l->>'sku' and m.active;
  if exists (select 1 from jsonb_array_elements(lines) x where x->>'item_id' is null) then
    raise exception using message = 'invalid_item_or_quantity';
  end if;
  if so then raise exception using message = 'sold_out'; end if;
  if sub < s.min_order_paise then raise exception using message = 'below_minimum'; end if;
  select user_id into owner from restaurant.staff where active and role = 'owner' order by created_at limit 1;
  if owner is null then raise exception using message = 'not_configured'; end if;
  r := public.rt_admin_issue_bill(owner, jsonb_build_object('lines', lines, 'valid_minutes', 60));
  update restaurant.bills set customer_name = nm, customer_phone = ph, customer_email = em, source = 'online', created_by = null
    where id = (r->>'id')::uuid;
  update restaurant.events set event_type = 'order.placed'
    where bill_id = (r->>'id')::uuid and event_type = 'bill.issued';
  return jsonb_build_object('token', r->>'token', 'amount_paise', r->'amount_paise');
end $$;

drop function if exists public.rt_public_offer_image(bigint);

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
