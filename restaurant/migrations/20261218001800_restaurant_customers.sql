-- Customer list for the CRM: paid bills grouped by mobile (or email when there is no mobile).
begin;
create function public.rt_admin_customers(p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform restaurant._owner(p_actor);
  return coalesce((select jsonb_agg(x order by x->>'last_order' desc) from (
    select jsonb_build_object(
      'name', (array_agg(b.customer_name order by b.paid_at desc) filter (where b.customer_name is not null))[1],
      'phone', max(b.customer_phone),
      'email', (array_agg(b.customer_email order by b.paid_at desc) filter (where b.customer_email is not null))[1],
      'orders', count(*), 'spent_paise', sum(b.amount_paise),
      'cash_orders', count(*) filter (where b.pay_method = 'cash'),
      'first_order', min(b.paid_at), 'last_order', max(b.paid_at),
      'bills', (array_agg('CP-' || b.bill_no order by b.paid_at desc))[1:5],
      'coupons', (select count(*) from restaurant.coupons c where c.bill_id = any(array_agg(b.id))),
      'whatsapp', exists (select 1 from restaurant.consents k where k.channel = 'whatsapp' and k.revoked_at is null
                          and k.recipient = '91' || max(b.customer_phone))) x
    from restaurant.bills b
    where b.state = 'paid' and (b.customer_phone is not null or b.customer_email is not null)
    group by coalesce(b.customer_phone, lower(b.customer_email))) s), '[]'::jsonb);
end $$;
-- Fix: the coupon CSV used a column that does not exist (bill number is 'CP-' || bill_no).
create or replace function public.rt_admin_coupon_export(p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform restaurant._owner(p_actor);
  return coalesce((select jsonb_agg(jsonb_build_object('code', c.code, 'offer', o.title, 'bill', 'CP-' || b.bill_no,
      'customer', b.customer_name, 'phone', b.customer_phone, 'email', b.customer_email, 'amount_paise', b.amount_paise,
      'paid_at', b.paid_at, 'issued_at', c.created_at) order by c.prefix, c.n)
    from restaurant.coupons c join restaurant.bills b on b.id = c.bill_id left join restaurant.offers o on o.id = c.offer_id), '[]'::jsonb);
end $$;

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
