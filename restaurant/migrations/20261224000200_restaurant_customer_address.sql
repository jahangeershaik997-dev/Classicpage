-- Customer address: asked on the order page (required) and the cash bill form (optional); shown on receipts.
alter table restaurant.bills add column if not exists customer_address text check (char_length(customer_address) <= 200);

CREATE OR REPLACE FUNCTION restaurant._bill_json(b restaurant.bills, p_admin boolean)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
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
    'coupons', coalesce((select jsonb_agg(c.code order by c.n) from restaurant.coupons c where c.bill_id = b.id), '[]'::jsonb), 'customer_name', b.customer_name,
    'phone_masked', case when b.customer_phone ~ '^[0-9]{10}$' then left(b.customer_phone, 2) || 'xxxxx' || right(b.customer_phone, 3) end, 'customer_address', b.customer_address, 'source', b.source,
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
$function$;

CREATE OR REPLACE FUNCTION public.rt_public_order(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare owner uuid; lines jsonb; r jsonb; nm text := trim(p->>'name'); ph text := regexp_replace(coalesce(p->>'phone', ''), '[^0-9]', '', 'g');
  em text := lower(trim(p->>'email')); ad text := nullif(regexp_replace(trim(coalesce(p->>'address', '')), '\s+', ' ', 'g'), ''); total integer; s restaurant.settings; sub bigint; so boolean;
begin
  select * into s from restaurant.settings;
  if not s.shop_open then raise exception using message = 'shop_closed'; end if;
  if nm is null or char_length(nm) not between 2 and 80 then raise exception using message = 'invalid_customer'; end if;
  if char_length(ph) = 12 and left(ph, 2) = '91' then ph := right(ph, 10); end if;
  if ph !~ '^[6-9][0-9]{9}$' then raise exception using message = 'invalid_customer'; end if;
  if ad is null or char_length(ad) not between 3 and 200 then raise exception using message = 'invalid_address'; end if;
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
  update restaurant.bills set customer_name = nm, customer_phone = ph, customer_email = em, customer_address = ad, source = 'online', created_by = null
    where id = (r->>'id')::uuid;
  update restaurant.events set event_type = 'order.placed'
    where bill_id = (r->>'id')::uuid and event_type = 'bill.issued';
  return jsonb_build_object('token', r->>'token', 'amount_paise', r->'amount_paise');
end $function$;

CREATE OR REPLACE FUNCTION public.rt_admin_cash_bill(p_actor uuid, p jsonb, p_notify jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare r jsonb; b restaurant.bills; nm text := nullif(trim(p->>'customer_name'), '');
  ph text := nullif(regexp_replace(coalesce(p->>'customer_phone', ''), '[^0-9]', '', 'g'), '');
  em text := nullif(lower(trim(p->>'customer_email')), ''); ad text := nullif(regexp_replace(trim(coalesce(p->>'customer_address', '')), '\s+', ' ', 'g'), ''); got integer := nullif(p->>'cash_received_paise', '')::integer;
begin
  perform restaurant._owner(p_actor);
  if ph is not null and char_length(ph) = 12 and left(ph, 2) = '91' then ph := right(ph, 10); end if;
  if (nm is not null and char_length(nm) not between 2 and 80) or (ph is not null and ph !~ '^[6-9][0-9]{9}$')
     or (em is not null and (char_length(em) > 160 or em !~* '^[^\s@<>,;]+@[^\s@<>,;]+\.[a-z]{2,63}$')) then
    raise exception using message = 'invalid_customer';
  end if;
  r := public.rt_admin_issue_bill(p_actor, p - 'customer_name' - 'customer_phone' - 'customer_email' - 'customer_address' - 'cash_received_paise' - 'whatsapp_consent');
  select * into b from restaurant.bills where id = (r->>'id')::uuid;
  if got is not null and got < b.amount_paise then raise exception using message = 'cash_too_low'; end if;
  update restaurant.bills set state = 'paid', provider_order = 'order_CASH' || bill_no, payment_id = 'pay_CASH' || bill_no,
      paid_at = now(), pay_method = 'cash', cash_received_paise = got, cash_by = p_actor, source = 'counter',
      customer_name = nm, customer_phone = ph, customer_email = em, customer_address = left(ad, 200),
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
end $function$;
