-- PostgREST runs with safeupdate: every UPDATE needs a WHERE clause (settings is a single row, id = true).
begin;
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
    coupon_limit = coalesce((p->>'coupon_limit')::integer, coupon_limit), coupon_to = nullif(p->>'coupon_to', '')::date, updated_at = now(), updated_by = p_actor
  where id;
  insert into restaurant.events(source, event_type, outcome, processed_at) values ('admin', 'settings.saved', 'ok', now());
  return jsonb_build_object('outcome', 'saved');
end $$;
commit;
