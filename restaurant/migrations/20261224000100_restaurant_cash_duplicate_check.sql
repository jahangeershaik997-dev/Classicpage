-- Warn the owner before a cash bill when the same mobile already has a paid bill in the last 30 minutes.
create or replace function public.rt_admin_recent_paid(p_actor uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare ph text := regexp_replace(coalesce(p->>'phone', ''), '[^0-9]', '', 'g');
begin
  perform restaurant._owner(p_actor);
  if char_length(ph) = 12 and left(ph, 2) = '91' then ph := right(ph, 10); end if;
  if ph !~ '^[6-9][0-9]{9}$' then return jsonb_build_object('rows', '[]'::jsonb); end if;
  return jsonb_build_object('rows', coalesce((select jsonb_agg(jsonb_build_object('number', 'CP-' || b.bill_no, 'amount_paise', b.amount_paise,
      'pay_method', b.pay_method, 'paid_at', b.paid_at) order by b.paid_at desc)
    from restaurant.bills b where b.customer_phone = ph and b.state = 'paid' and b.paid_at > now() - interval '30 minutes'), '[]'::jsonb));
end $$;
revoke all on function public.rt_admin_recent_paid(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.rt_admin_recent_paid(uuid, jsonb) to service_role;
