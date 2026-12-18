-- Offer pictures uploaded from the CRM (resized in the browser to a small JPEG), served at /api/restaurant/offer-image/<id>.
begin;
alter table restaurant.offers add column image text
  check (image is null or (image ~ '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$' and char_length(image) <= 800000));

create or replace function restaurant._offer_json(o restaurant.offers) returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('id', o.id, 'title', o.title, 'starts_on', o.starts_on, 'ends_on', o.ends_on,
    'prize', o.prize, 'worth_paise', o.worth_paise, 'details', o.details, 'active', o.active,
    'image_url', case when o.image is null then null else '/api/restaurant/offer-image/' || o.id || '?v=' || extract(epoch from o.updated_at)::bigint end)
$$;

create function public.rt_admin_offer_image(p_actor uuid, p_id bigint, p_image text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform restaurant._owner(p_actor);
  update restaurant.offers set image = nullif(p_image, ''), updated_at = now() where id = p_id;
  if not found then raise exception using message = 'not_found'; end if;
  return jsonb_build_object('outcome', 'saved');
end $$;

create function public.rt_public_offer_image(p_id bigint) returns text
language sql stable security definer set search_path = '' as $$
  select image from restaurant.offers where id = p_id and active
$$;

-- Public menu: same as before (offers now carry image_url via _offer_json).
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
