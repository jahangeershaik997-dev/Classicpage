-- Cash payments at the counter (CRM only): a bill is created and marked paid in cash in one step.
-- No customer pay link or customer invoice; coupons, owner email, Google Sheet and reports work as for online bills.
begin;
alter table restaurant.bills
  add column pay_method text not null default 'online' check (pay_method in ('online','cash')),
  add column cash_received_paise integer check (cash_received_paise between 0 and 100000000),
  add column cash_by uuid;

create or replace function restaurant._bill_json(b restaurant.bills, p_admin boolean) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'number', 'CP-' || b.bill_no,
    'bill_no', b.bill_no,
    'created_at', b.created_at,
    'expires_at', b.expires_at,
    'status', restaurant._status(b),
    'state', b.state,
    'items', coalesce((select jsonb_agg(jsonb_build_object('name', i.name, 'category', i.category,
        'kind', i.category_kind, 'unit', i.unit_paise, 'qty', i.qty, 'amount', i.line_paise) order by i.line_no)
      from restaurant.bill_items i where i.bill_id = b.id), '[]'::jsonb),
    'subtotal', b.subtotal_paise, 'discount', b.discount_paise,
    'discount_name', b.discount_snapshot->>'name',
    'taxable', b.taxable_paise, 'tax', b.tax_paise, 'tax_lines', b.tax_lines, 'tax_inclusive', b.tax_inclusive,
    'amount_paise', b.amount_paise, 'currency', b.currency,
    'refunded_paise', b.refunded_paise,
    'payment', case when b.state = 'paid' then b.payment_id end,
    'paid_at', b.paid_at,
    'serial_no', b.serial_no,
    'coupons', coalesce((select jsonb_agg(c.code order by c.n) from restaurant.coupons c where c.bill_id = b.id), '[]'::jsonb), 'customer_name', b.customer_name, 'source', b.source,
    'pay_method', b.pay_method, 'cash_received_paise', b.cash_received_paise,
    'last_failure', (select jsonb_build_object('reason', p.error_reason, 'description', p.error_description)
      from restaurant.payments p where p.bill_id = b.id and p.status = 'failed' and b.state <> 'paid'
      order by p.updated_at desc limit 1),
    'restaurant', (select jsonb_build_object('name', s.restaurant_name, 'legal_name', s.legal_name,
      'address', s.address, 'phone', s.phone, 'support_email', s.support_email, 'gstin', s.gstin,
      'footer', s.receipt_footer) from restaurant.settings s)
  ) || case when p_admin then jsonb_build_object('id', b.id, 'provider_order', b.provider_order,
      'order_attempts', b.order_attempts, 'creating_since', b.creating_since, 'revoked_at', b.revoked_at,
      'revoke_reason', b.revoke_reason, 'needs_attention', b.needs_attention, 'table_label', b.table_label,
      'note', b.note, 'payment_id', b.payment_id,
      'customer_phone', b.customer_phone, 'customer_email', b.customer_email) else '{}'::jsonb end
$$;

create or replace function public.rt_admin_bills(p_actor uuid, p jsonb) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare lim integer := least(greatest(coalesce((p->>'limit')::integer, 50), 1), 500);
  off integer := greatest(coalesce((p->>'offset')::integer, 0), 0); r jsonb;
begin
  perform restaurant._owner(p_actor);
  with f as (
    select b.*, restaurant._status(b) st from restaurant.bills b
    where (p->>'q' is null or b.bill_no = nullif(regexp_replace(p->>'q', '[^0-9]', '', 'g'), '')::bigint)
      and (p->>'from' is null or b.created_at >= ((p->>'from')::date)::timestamp at time zone 'Asia/Kolkata')
      and (p->>'to' is null or b.created_at < ((p->>'to')::date + 1)::timestamp at time zone 'Asia/Kolkata')
  ), g as (select * from f where p->>'status' is null or f.st = p->>'status')
  select jsonb_build_object('total', (select count(*) from g), 'rows', coalesce((
    select jsonb_agg(jsonb_build_object('id', x.id, 'bill_no', x.bill_no, 'number', 'CP-' || x.bill_no,
      'status', x.st, 'amount_paise', x.amount_paise, 'refunded_paise', x.refunded_paise, 'created_at', x.created_at,
      'paid_at', x.paid_at, 'expires_at', x.expires_at, 'payment_id', x.payment_id, 'table_label', x.table_label,
      'serial_no', x.serial_no,
      'coupons', coalesce((select jsonb_agg(c.code order by c.n) from restaurant.coupons c where c.bill_id = x.id), '[]'::jsonb), 'customer_name', x.customer_name, 'customer_phone', x.customer_phone, 'source', x.source, 'pay_method', x.pay_method,
      'needs_attention', x.needs_attention,
      'notifications', (select jsonb_object_agg(n.status, n.c) from (select status, count(*) c from restaurant.notifications
        where bill_id = x.id group by status) n)) order by x.created_at desc)
    from (select * from g order by created_at desc limit lim offset off) x), '[]'::jsonb)) into r;
  return r;
end $$;

create or replace function public.rt_admin_report(p_actor uuid, p jsonb) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare bucket text := coalesce(p->>'bucket', 'day'); r jsonb;
begin
  perform restaurant._owner(p_actor);
  if bucket not in ('day','week','month') then raise exception using message = 'invalid_bucket'; end if;
  select coalesce(jsonb_agg(x order by x->>'period'), '[]'::jsonb) into r from (
    select jsonb_build_object('period', to_char(date_trunc(bucket, b.paid_at at time zone 'Asia/Kolkata'), 'YYYY-MM-DD'),
      'paid_bills', count(*), 'gross_paise', sum(b.amount_paise), 'discount_paise', sum(b.discount_paise),
      'tax_paise', sum(b.tax_paise), 'refunded_paise', sum(b.refunded_paise),
      'net_paise', sum(b.amount_paise - b.refunded_paise),
      'cash_paise', coalesce(sum(b.amount_paise) filter (where b.pay_method = 'cash'), 0),
      'online_paise', coalesce(sum(b.amount_paise) filter (where b.pay_method = 'online'), 0)) x
    from restaurant.bills b
    where b.state = 'paid'
      and (p->>'from' is null or b.paid_at >= ((p->>'from')::date)::timestamp at time zone 'Asia/Kolkata')
      and (p->>'to' is null or b.paid_at < ((p->>'to')::date + 1)::timestamp at time zone 'Asia/Kolkata')
    group by date_trunc(bucket, b.paid_at at time zone 'Asia/Kolkata')) q;
  return jsonb_build_object('bucket', bucket, 'rows', r,
    'open_attention', (select count(*) from restaurant.bills where needs_attention is not null));
end $$;

create or replace function public.rt_daily_summary_due() returns jsonb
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
    'cash_paise', (select coalesce(sum(b.amount_paise), 0) from restaurant.bills b where b.state = 'paid' and b.pay_method = 'cash' and (b.paid_at at time zone 'Asia/Kolkata')::date = d),
    'online_paise', (select coalesce(sum(b.amount_paise), 0) from restaurant.bills b where b.state = 'paid' and b.pay_method = 'online' and (b.paid_at at time zone 'Asia/Kolkata')::date = d),
    'coupons', (select count(*) from restaurant.coupons c where (c.created_at at time zone 'Asia/Kolkata')::date = d),
    'online_orders', (select count(*) from restaurant.bills b where b.source = 'online' and (b.created_at at time zone 'Asia/Kolkata')::date = d));
end $$;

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
           'customer_phone', b.customer_phone, 'customer_email', b.customer_email, 'source', b.source, 'pay_method', b.pay_method,
           'coupons', coalesce((select jsonb_agg(jsonb_build_object('code', k.code, 'offer', o.title) order by k.prefix, k.n)
             from restaurant.coupons k left join restaurant.offers o on o.id = k.offer_id where k.bill_id = b.id), '[]'::jsonb)))
         else '{}'::jsonb end), '[]'::jsonb) into r
  from claimed c join restaurant.bills b on b.id = c.bill_id;
  return r;
end $$;

create function public.rt_admin_cash_bill(p_actor uuid, p jsonb, p_notify jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r jsonb; b restaurant.bills; nm text := nullif(trim(p->>'customer_name'), '');
  ph text := nullif(regexp_replace(coalesce(p->>'customer_phone', ''), '[^0-9]', '', 'g'), '');
  em text := nullif(lower(trim(p->>'customer_email')), ''); got integer := nullif(p->>'cash_received_paise', '')::integer;
begin
  perform restaurant._owner(p_actor);
  if ph is not null and char_length(ph) = 12 and left(ph, 2) = '91' then ph := right(ph, 10); end if;
  if (nm is not null and char_length(nm) not between 2 and 80) or (ph is not null and ph !~ '^[6-9][0-9]{9}$')
     or (em is not null and (char_length(em) > 160 or em !~* '^[^\s@<>,;]+@[^\s@<>,;]+\.[a-z]{2,63}$')) then
    raise exception using message = 'invalid_customer';
  end if;
  r := public.rt_admin_issue_bill(p_actor, p - 'customer_name' - 'customer_phone' - 'customer_email' - 'cash_received_paise');
  select * into b from restaurant.bills where id = (r->>'id')::uuid;
  if got is not null and got < b.amount_paise then raise exception using message = 'cash_too_low'; end if;
  update restaurant.bills set state = 'paid', provider_order = 'order_CASH' || bill_no, payment_id = 'pay_CASH' || bill_no,
      paid_at = now(), pay_method = 'cash', cash_received_paise = got, cash_by = p_actor, source = 'counter',
      customer_name = nm, customer_phone = ph, customer_email = em,
      token_hash = md5(random()::text || clock_timestamp()::text) || md5(clock_timestamp()::text || random()::text),
      updated_at = now()
    where id = b.id returning * into b;
  insert into restaurant.events(source, event_type, bill_id, outcome, processed_at) values ('admin', 'bill.cash_paid', b.id, 'ok', now());
  -- Customer copies are not sent for cash bills: the receipt stays in the CRM.
  perform restaurant._enqueue(b.id, 'payment_confirmation', 'paid:' || b.id, null, b.payment_id,
    (select coalesce(jsonb_agg(c), '[]'::jsonb) from jsonb_array_elements(coalesce(p_notify, '[]'::jsonb)) c where c->>'role' <> 'customer'));
  return restaurant._bill_json(b, true);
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
