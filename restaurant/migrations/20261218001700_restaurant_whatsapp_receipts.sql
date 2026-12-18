-- WhatsApp receipts to customers (via AiSensy) for cash and online bills, only with the customer's consent.
begin;
create function restaurant._grant_whatsapp(p_recipient text, p_source text, p_actor uuid) returns void
language sql security definer set search_path = '' as $$
  insert into restaurant.consents(channel, recipient, role, granted_at, source, recorded_by)
  select 'whatsapp', p_recipient, 'customer', now(), p_source, p_actor
  where not exists (select 1 from restaurant.consents k where k.channel = 'whatsapp' and k.recipient = p_recipient and k.revoked_at is null)
$$;

create or replace function restaurant._enqueue(p_bill uuid, p_kind text, p_key text, p_refund text, p_payment text, p_candidates jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare c jsonb; ok boolean; st text; cust text := (select customer_email from restaurant.bills where id = p_bill);
  cphone text := (select customer_phone from restaurant.bills where id = p_bill);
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
    -- '@customer_whatsapp' means "this bill's customer mobile" (India, 91 + 10 digits); consent is still required.
    if c->>'recipient' = '@customer_whatsapp' then
      if cphone is null then continue; end if;
      c := jsonb_set(c, '{recipient}', to_jsonb('91' || cphone));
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

create or replace function public.rt_admin_cash_bill(p_actor uuid, p jsonb, p_notify jsonb) returns jsonb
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
  r := public.rt_admin_issue_bill(p_actor, p - 'customer_name' - 'customer_phone' - 'customer_email' - 'cash_received_paise' - 'whatsapp_consent');
  select * into b from restaurant.bills where id = (r->>'id')::uuid;
  if got is not null and got < b.amount_paise then raise exception using message = 'cash_too_low'; end if;
  update restaurant.bills set state = 'paid', provider_order = 'order_CASH' || bill_no, payment_id = 'pay_CASH' || bill_no,
      paid_at = now(), pay_method = 'cash', cash_received_paise = got, cash_by = p_actor, source = 'counter',
      customer_name = nm, customer_phone = ph, customer_email = em,
      token_hash = md5(random()::text || clock_timestamp()::text) || md5(clock_timestamp()::text || random()::text),
      updated_at = now()
    where id = b.id returning * into b;
  if coalesce((p->>'whatsapp_consent')::boolean, false) then
    if ph is null then raise exception using message = 'invalid_customer'; end if;
    perform restaurant._grant_whatsapp('91' || ph, 'counter: customer agreed (recorded by owner)', p_actor);
  end if;
  insert into restaurant.events(source, event_type, bill_id, outcome, processed_at) values ('admin', 'bill.cash_paid', b.id, 'ok', now());
  -- Customer copies are not sent for cash bills: the receipt stays in the CRM.
  perform restaurant._enqueue(b.id, 'payment_confirmation', 'paid:' || b.id, null, b.payment_id,
    (select coalesce(jsonb_agg(c), '[]'::jsonb) from jsonb_array_elements(coalesce(p_notify, '[]'::jsonb)) c where c->>'role' <> 'customer' or c->>'recipient' = '@customer_whatsapp'));
  return restaurant._bill_json(b, true);
end $$;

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
  if coalesce((p->>'whatsapp')::boolean, false) then
    perform restaurant._grant_whatsapp('91' || ph, 'online order: customer ticked WhatsApp receipt', null);
  end if;
  r := public.rt_admin_issue_bill(owner, jsonb_build_object('lines', lines, 'valid_minutes', 60));
  update restaurant.bills set customer_name = nm, customer_phone = ph, customer_email = em, source = 'online', created_by = null
    where id = (r->>'id')::uuid;
  update restaurant.events set event_type = 'order.placed'
    where bill_id = (r->>'id')::uuid and event_type = 'bill.issued';
  return jsonb_build_object('token', r->>'token', 'amount_paise', r->'amount_paise');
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
