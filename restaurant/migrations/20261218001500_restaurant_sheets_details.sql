-- Google Sheets tracking: sheet rows also carry customer phone/email and each coupon's offer (owner's own sheet).
begin;
create or replace function public.rt_claim_notifications(p_limit integer, p_lease_seconds integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r jsonb;
begin
  with due as (
    select n.id from restaurant.notifications n
    where (n.status in ('queued','failed') and n.next_attempt_at <= now())
       or (n.status = 'sending' and n.lease_until < now())
    order by n.next_attempt_at limit least(p_limit, 20) for update skip locked
  ), claimed as (
    update restaurant.notifications n set status = 'sending', attempts = n.attempts + 1,
      lease_until = now() + make_interval(secs => p_lease_seconds), updated_at = now()
    from due where n.id = due.id returning n.*
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'kind', c.kind, 'channel', c.channel, 'role', c.role,
      'recipient', c.recipient, 'attempts', c.attempts, 'refund_id', c.refund_id, 'payment_id', c.payment_id,
      'refund_amount', (select r2.amount_paise from restaurant.refunds r2 where r2.refund_id = c.refund_id),
      'bill', restaurant._bill_json(b, false))
      || case when c.channel = 'sheets' then jsonb_build_object('sheet', jsonb_build_object(
           'customer_phone', b.customer_phone, 'customer_email', b.customer_email, 'source', b.source,
           'coupons', coalesce((select jsonb_agg(jsonb_build_object('code', k.code, 'offer', o.title) order by k.prefix, k.n)
             from restaurant.coupons k left join restaurant.offers o on o.id = k.offer_id where k.bill_id = b.id), '[]'::jsonb)))
         else '{}'::jsonb end), '[]'::jsonb) into r
  from claimed c join restaurant.bills b on b.id = c.bill_id;
  return r;
end $$;
revoke all on function public.rt_claim_notifications(integer, integer) from public;
do $$ begin if exists (select 1 from pg_roles where rolname = 'anon') then revoke all on function public.rt_claim_notifications(integer, integer) from anon, authenticated; end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then grant execute on function public.rt_claim_notifications(integer, integer) to service_role; end if; end $$;
commit;
