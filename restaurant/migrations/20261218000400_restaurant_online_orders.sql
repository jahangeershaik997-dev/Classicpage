-- Classic Page restaurant: customers order online themselves.
-- Adds customer details to bills, a public order function, and a serial number A1..A10000 given to each of
-- the first 10,000 paid orders. The serial is only an order reference: no prize or draw is attached to it.
begin;

alter table restaurant.bills
  add column customer_name text check (char_length(customer_name) between 2 and 80),
  add column customer_phone text check (customer_phone ~ '^[6-9][0-9]{9}$'),
  add column customer_email text check (char_length(customer_email) <= 160 and customer_email ~* '^[^\s@<>,;]+@[^\s@<>,;]+\.[a-z]{2,63}$'),
  add column source text not null default 'counter' check (source in ('counter','online')),
  add column serial_no text unique check (serial_no ~ '^A[1-9][0-9]{0,4}$');

create sequence restaurant.serial_seq minvalue 1 maxvalue 10000 no cycle;
revoke all on sequence restaurant.serial_seq from public;

-- Serial numbers go to paid orders only, in payment order. After A10000 no more are given.
create function restaurant._assign_serial() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.state = 'paid' and old.state is distinct from 'paid' and new.serial_no is null then
    begin
      new.serial_no := 'A' || nextval('restaurant.serial_seq');
    exception when sequence_generator_limit_exceeded then
      new.serial_no := null;
    end;
  end if;
  return new;
end $$;
create trigger bills_assign_serial before update of state on restaurant.bills
  for each row execute function restaurant._assign_serial();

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
    'serial_no', b.serial_no, 'customer_name', b.customer_name, 'source', b.source,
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

create or replace function restaurant._enqueue(p_bill uuid, p_kind text, p_key text, p_refund text, p_payment text, p_candidates jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare c jsonb; ok boolean; st text; cust text := (select customer_email from restaurant.bills where id = p_bill);
begin
  for c in select * from jsonb_array_elements(coalesce(p_candidates, '[]'::jsonb)) loop
    if c->>'channel' not in ('email','whatsapp','sheets') or c->>'role' not in ('customer','owner','report')
       or coalesce(c->>'recipient','') = '' then continue; end if;
    if p_kind = 'payment_failure' and c->>'role' = 'customer' then continue; end if; -- failures go to the owner only
    -- '@customer' means "this bill's own customer email", given by the customer when ordering online.
    if c->>'recipient' = '@customer' then
      if cust is null then continue; end if;
      c := jsonb_set(c, '{recipient}', to_jsonb(cust));
    end if;
    ok := true;
    if c->>'channel' = 'whatsapp' then
      ok := exists (select 1 from restaurant.consents k where k.channel = 'whatsapp' and k.recipient = c->>'recipient'
        and k.role = c->>'role' and k.revoked_at is null);
    end if;
    st := case when ok then 'queued' else 'skipped' end;
    insert into restaurant.notifications(dedupe_key, bill_id, refund_id, payment_id, kind, channel, role, recipient, status, last_error)
      values (p_key || ':' || (c->>'channel') || ':' || (c->>'role'), p_bill, p_refund, p_payment, p_kind,
        c->>'channel', c->>'role', c->>'recipient', st, case when ok then null else 'No active recorded consent' end)
      on conflict (dedupe_key) do nothing;
  end loop;
end $$;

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
      'serial_no', x.serial_no, 'customer_name', x.customer_name, 'customer_phone', x.customer_phone, 'source', x.source,
      'needs_attention', x.needs_attention,
      'notifications', (select jsonb_object_agg(n.status, n.c) from (select status, count(*) c from restaurant.notifications
        where bill_id = x.id group by status) n)) order by x.created_at desc)
    from (select * from g order by created_at desc limit lim offset off) x), '[]'::jsonb)) into r;
  return r;
end $$;

-- A customer places their own order: p = {lines: [{sku, qty}], name, phone, email}.
-- Prices, discount and tax come only from the database. Returns the private bill token.
create function public.rt_public_order(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare owner uuid; lines jsonb; r jsonb; nm text := trim(p->>'name'); ph text := regexp_replace(coalesce(p->>'phone', ''), '[^0-9]', '', 'g');
  em text := lower(trim(p->>'email')); total integer;
begin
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
  select jsonb_agg(jsonb_build_object('item_id', m.id, 'qty', l->>'qty')) into lines
    from jsonb_array_elements(p->'lines') l left join restaurant.menu_items m on m.sku = l->>'sku' and m.active;
  if exists (select 1 from jsonb_array_elements(lines) x where x->>'item_id' is null) then
    raise exception using message = 'invalid_item_or_quantity';
  end if;
  select user_id into owner from restaurant.staff where active and role = 'owner' order by created_at limit 1;
  if owner is null then raise exception using message = 'not_configured'; end if;
  r := public.rt_admin_issue_bill(owner, jsonb_build_object('lines', lines, 'valid_minutes', 60));
  update restaurant.bills set customer_name = nm, customer_phone = ph, customer_email = em, source = 'online', created_by = null
    where id = (r->>'id')::uuid;
  update restaurant.events set event_type = 'order.placed'
    where bill_id = (r->>'id')::uuid and event_type = 'bill.issued';
  return jsonb_build_object('token', r->>'token', 'amount_paise', r->'amount_paise');
end $$;

-- Public menu for the order page.
create function public.rt_public_menu() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(jsonb_build_object('sku', m.sku, 'name', m.name, 'description', m.description,
        'price_paise', m.price_paise) order by c.sort, m.name)
      from restaurant.menu_items m join restaurant.categories c on c.id = m.category_id and c.active where m.active), '[]'::jsonb),
    'discounts', coalesce((select jsonb_agg(jsonb_build_object('name', d.name, 'kind', d.kind, 'value', d.value,
        'min_quantity', d.min_quantity)) from restaurant.discounts d where d.active and d.auto_apply), '[]'::jsonb),
    'restaurant', (select jsonb_build_object('name', s.restaurant_name, 'phone', s.phone, 'address', s.address)
      from restaurant.settings s))
$$;

do $$ declare f record; begin
  for f in select p.oid::regprocedure sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where (n.nspname = 'public' and p.proname like 'rt\_%') or n.nspname = 'restaurant' loop
    execute format('revoke all on function %s from public', f.sig);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on function %s from anon, authenticated', f.sig);
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') and f.sig::text like 'rt\_%' then
      execute format('grant execute on function %s to service_role', f.sig);
    end if;
  end loop;
end $$;

commit;
