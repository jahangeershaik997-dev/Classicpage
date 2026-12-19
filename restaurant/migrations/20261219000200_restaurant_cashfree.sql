-- Cashfree needs the customer's mobile/name/email when a payment order is created. Service role only.
begin;
create function public.rt_bill_contact(p_bill uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('name', b.customer_name, 'phone', b.customer_phone, 'email', b.customer_email)
  from restaurant.bills b where b.id = p_bill
$$;

alter table restaurant.events drop constraint events_source_check;
alter table restaurant.events add constraint events_source_check
  check (source in ('razorpay_webhook','cashfree_webhook','checkout_callback','reconcile','whatsapp_webhook','admin','system'));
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
