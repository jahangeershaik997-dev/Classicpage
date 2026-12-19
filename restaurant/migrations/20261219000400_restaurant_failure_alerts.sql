-- Failure alerts: the cron asks every few minutes; at most one alert email per 15 minutes lists what went wrong
-- since the last check (payment problems, failed customer/owner messages, failed WhatsApp updates).
begin;
alter table restaurant.settings add column alerts_checked_at timestamptz;

create or replace function public.rt_failure_alerts_due() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s restaurant.settings; since timestamptz; items jsonb;
begin
  select * into s from restaurant.settings for update;
  if s.alerts_checked_at is not null and s.alerts_checked_at > now() - interval '15 minutes' then return null; end if;
  since := coalesce(s.alerts_checked_at, now() - interval '1 hour');
  update restaurant.settings set alerts_checked_at = now() where id;
  select coalesce(jsonb_agg(x order by x->>'at'), '[]'::jsonb) into items from (
    select jsonb_build_object('at', e.received_at, 'what', 'Payment event ' || e.event_type || ' from ' || e.source || ': ' || e.outcome,
      'ref', coalesce(e.order_id, e.payment_id, e.refund_id, '')) x
      from restaurant.events e
     where e.received_at > since and e.outcome in ('error','mismatch','duplicate_payment')
    union all
    select jsonb_build_object('at', b.updated_at, 'what', 'Bill CP-' || b.bill_no || ' needs attention: ' || b.needs_attention, 'ref', '')
      from restaurant.bills b where b.updated_at > since and b.needs_attention is not null
    union all
    select jsonb_build_object('at', n.updated_at, 'what', initcap(n.channel) || ' ' || replace(n.kind, '_', ' ') || ' to ' || n.role
      || case when n.status = 'dead' then ' gave up' else ' failed (will retry)' end || ': ' || coalesce(n.last_error, 'unknown error'), 'ref', '')
      from restaurant.notifications n
     where n.updated_at > since and (n.status = 'dead' or (n.status = 'failed' and n.attempts >= 2))
    union all
    select jsonb_build_object('at', bs.updated_at, 'what', 'WhatsApp update failed: ' || coalesce(bs.last_error, 'unknown error'), 'ref', '')
      from restaurant.broadcast_sends bs where bs.updated_at > since and bs.status = 'failed' and bs.attempts >= 3
    limit 30) q;
  if jsonb_array_length(items) = 0 then return null; end if;
  return jsonb_build_object('name', coalesce(s.brand_name, s.restaurant_name), 'since', since, 'items', items);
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
