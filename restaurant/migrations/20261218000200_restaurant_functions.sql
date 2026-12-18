-- Classic Page restaurant sandbox: functions. Requires 20261218000100_restaurant_schema.sql.
-- Every function is SECURITY DEFINER with an empty search_path, and only service_role may execute it.
-- Admin functions re-check the caller (p_actor) against restaurant.staff, even though the Worker checks first.
begin;

create function restaurant._owner(p_actor uuid) returns restaurant.staff
language plpgsql stable security definer set search_path = '' as $$
declare s restaurant.staff;
begin
  select * into s from restaurant.staff where user_id = p_actor and active and role = 'owner';
  if not found then raise exception using message = 'forbidden', errcode = '42501'; end if;
  return s;
end $$;

create function restaurant._status(b restaurant.bills) returns text
language sql stable set search_path = '' as $$
  select case
    when b.state = 'paid' and b.refunded_paise >= b.amount_paise then 'refunded'
    when b.state = 'paid' and b.refunded_paise > 0 then 'partially_refunded'
    when b.state = 'paid' then 'paid'
    when b.revoked_at is not null then 'revoked'
    when b.expires_at <= now() then 'expired'
    when b.state = 'pending' and exists (select 1 from restaurant.payments p where p.bill_id = b.id and p.status = 'failed')
      then 'failed'
    else b.state end
$$;

-- Public view of a bill for its private link holder. No internal identifiers beyond what the receipt needs.
create function restaurant._bill_json(b restaurant.bills, p_admin boolean) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'number', 'TEST-' || b.bill_no,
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
    'last_failure', (select jsonb_build_object('reason', p.error_reason, 'description', p.error_description)
      from restaurant.payments p where p.bill_id = b.id and p.status = 'failed' and b.state <> 'paid'
      order by p.updated_at desc limit 1),
    'restaurant', (select jsonb_build_object('name', s.restaurant_name, 'legal_name', s.legal_name,
      'address', s.address, 'phone', s.phone, 'support_email', s.support_email, 'gstin', s.gstin,
      'footer', s.receipt_footer) from restaurant.settings s)
  ) || case when p_admin then jsonb_build_object('id', b.id, 'provider_order', b.provider_order,
      'order_attempts', b.order_attempts, 'creating_since', b.creating_since, 'revoked_at', b.revoked_at,
      'revoke_reason', b.revoke_reason, 'needs_attention', b.needs_attention, 'table_label', b.table_label,
      'note', b.note, 'payment_id', b.payment_id) else '{}'::jsonb end
$$;

-- ---------- Customer and payment flow ----------

create function public.rt_bill_public(p_token_hash text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select restaurant._bill_json(b, false) || jsonb_build_object('order',
      case when b.state in ('pending','paid') then b.provider_order end, 'payable', restaurant._status(b) in ('open','pending','failed'))
  from restaurant.bills b where b.token_hash = p_token_hash
$$;

-- Take the order-creation lock. Never hands out a lock that is still within its lifetime.
-- A stale lock (holder timed out) is handed over as 'reconcile': the caller must look up the
-- provider order by receipt before creating any new order.
create function public.rt_claim_order(p_token_hash text, p_lock_seconds integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare b restaurant.bills; st text;
begin
  select * into b from restaurant.bills where token_hash = p_token_hash for update;
  if not found then return jsonb_build_object('outcome', 'not_found'); end if;
  st := restaurant._status(b);
  if b.state = 'paid' then return jsonb_build_object('outcome', 'paid', 'bill', restaurant._bill_json(b, false)); end if;
  if st in ('revoked', 'expired') then return jsonb_build_object('outcome', st, 'bill', restaurant._bill_json(b, false)); end if;
  if b.state = 'pending' then
    return jsonb_build_object('outcome', 'pending', 'order', b.provider_order, 'bill', restaurant._bill_json(b, false));
  end if;
  if b.state = 'creating' and b.creating_since > now() - make_interval(secs => p_lock_seconds) then
    return jsonb_build_object('outcome', 'busy', 'bill', restaurant._bill_json(b, false));
  end if;
  update restaurant.bills set
    order_attempts = order_attempts + 1, creating_since = now(), updated_at = now(),
    state = 'creating'
  where id = b.id returning * into b;
  return jsonb_build_object('outcome', case when b.order_attempts = 1 then 'claimed' else 'reconcile' end,
    'id', b.id, 'attempt', b.order_attempts, 'amount_paise', b.amount_paise, 'currency', b.currency,
    'bill', restaurant._bill_json(b, false));
end $$;

-- Attach a provider order. Only the current lock holder (matching attempt) can do this.
create function public.rt_attach_order(p_bill uuid, p_attempt integer, p_order text, p_amount integer, p_currency text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare b restaurant.bills;
begin
  select * into b from restaurant.bills where id = p_bill for update;
  if not found then return jsonb_build_object('outcome', 'not_found'); end if;
  if b.state = 'pending' and b.provider_order = p_order then
    return jsonb_build_object('outcome', 'pending', 'order', p_order);
  end if;
  if b.state <> 'creating' or b.order_attempts <> p_attempt then return jsonb_build_object('outcome', 'lost_lock'); end if;
  if p_amount <> b.amount_paise or p_currency <> b.currency or p_order !~ '^order_[A-Za-z0-9]+$' then
    update restaurant.bills set needs_attention = 'Provider order ' || p_order || ' did not match the bill amount'
      where id = b.id;
    return jsonb_build_object('outcome', 'mismatch');
  end if;
  update restaurant.bills set state = 'pending', provider_order = p_order, creating_since = null, updated_at = now()
    where id = b.id;
  insert into restaurant.events(source, event_type, bill_id, order_id, outcome, processed_at)
    values ('system', 'order.attached', b.id, p_order, 'pending', now());
  return jsonb_build_object('outcome', 'pending', 'order', p_order);
end $$;

-- Release the lock ONLY after the provider confirmed that no order exists for this bill's receipt.
create function public.rt_release_order_claim(p_bill uuid, p_attempt integer, p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  update restaurant.bills set state = 'open', creating_since = null, updated_at = now()
    where id = p_bill and state = 'creating' and order_attempts = p_attempt;
  get diagnostics n = row_count;
  insert into restaurant.events(source, event_type, bill_id, outcome, detail, processed_at)
    values ('reconcile', 'order.claim_released', p_bill, case when n = 1 then 'released' else 'lost_lock' end,
      jsonb_build_object('reason', left(p_reason, 80)), now());
  return jsonb_build_object('outcome', case when n = 1 then 'released' else 'lost_lock' end);
end $$;

-- Queue notifications. Candidates come from the Worker's allowlist; WhatsApp also needs active consent here.
create function restaurant._enqueue(p_bill uuid, p_kind text, p_key text, p_refund text, p_payment text, p_candidates jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare c jsonb; ok boolean; st text;
begin
  for c in select * from jsonb_array_elements(coalesce(p_candidates, '[]'::jsonb)) loop
    if c->>'channel' not in ('email','whatsapp','sheets') or c->>'role' not in ('customer','owner','report')
       or coalesce(c->>'recipient','') = '' then continue; end if;
    if p_kind = 'payment_failure' and c->>'role' = 'customer' then continue; end if; -- failures go to the owner only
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

-- Record any provider payment state. Marks a bill paid exactly once, only for a captured payment that matches
-- the bill's order, amount and currency. A captured payment can never be lost: mismatches are flagged.
create function public.rt_apply_payment(p_payment jsonb, p_source text, p_notify jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare b restaurant.bills; pid text := p_payment->>'id'; oid text := p_payment->>'order_id';
  amt integer := (p_payment->>'amount')::integer; cur text := p_payment->>'currency';
  st text := p_payment->>'status'; cap boolean := coalesce((p_payment->>'captured')::boolean, false);
  refunded integer := coalesce((p_payment->>'amount_refunded')::integer, 0);
  outcome text;
begin
  if pid !~ '^pay_[A-Za-z0-9]+$' or oid !~ '^order_[A-Za-z0-9]+$' or amt is null or st is null then
    return jsonb_build_object('outcome', 'invalid');
  end if;
  select * into b from restaurant.bills where provider_order = oid for update;
  if not found then return jsonb_build_object('outcome', 'unknown_order'); end if;
  if st not in ('created','authorized','captured','failed','refunded') then st := 'created'; end if;

  insert into restaurant.payments as p(payment_id, bill_id, order_id, amount_paise, currency, status, method, captured,
      amount_refunded_paise, error_code, error_reason, error_description)
    values (pid, b.id, oid, amt, cur, st, left(p_payment->>'method', 20), cap, refunded,
      left(p_payment->>'error_code', 60), left(p_payment->>'error_reason', 60), left(p_payment->>'error_description', 200))
    on conflict (payment_id) do update set
      -- status never moves backwards (e.g. a late 'authorized' after 'captured')
      status = case when p.status in ('captured','refunded') and excluded.status in ('created','authorized','failed')
                    then p.status else excluded.status end,
      captured = p.captured or excluded.captured,
      amount_refunded_paise = greatest(p.amount_refunded_paise, excluded.amount_refunded_paise),
      method = coalesce(excluded.method, p.method),
      error_code = coalesce(excluded.error_code, p.error_code),
      error_reason = coalesce(excluded.error_reason, p.error_reason),
      error_description = coalesce(excluded.error_description, p.error_description),
      updated_at = now()
    where p.bill_id = excluded.bill_id;

  if b.state = 'paid' then
    if b.payment_id = pid then outcome := 'already_paid';
    elsif st in ('captured','refunded') or cap then
      outcome := 'duplicate_payment';
      update restaurant.bills set needs_attention = 'Second captured payment ' || pid || ' on a paid bill: refund it',
        updated_at = now() where id = b.id;
    else outcome := 'recorded'; end if;
  elsif amt <> b.amount_paise or cur <> b.currency then
    outcome := 'mismatch';
    if cap or st = 'captured' then
      update restaurant.bills set needs_attention = 'Captured payment ' || pid || ' does not match the bill amount or currency',
        updated_at = now() where id = b.id;
    end if;
  elsif st = 'captured' and cap and refunded = 0 then
    update restaurant.bills set state = 'paid', payment_id = pid, paid_at = now(), creating_since = null, updated_at = now()
      where id = b.id and state = 'pending' returning * into b;
    outcome := 'paid';
    perform restaurant._enqueue(b.id, 'payment_confirmation', 'paid:' || b.id, null, pid, p_notify);
  elsif st = 'failed' then
    outcome := 'failed';
    perform restaurant._enqueue(b.id, 'payment_failure', 'failed:' || pid, null, pid, p_notify);
  elsif st = 'captured' or st = 'refunded' then
    outcome := 'mismatch';
    update restaurant.bills set needs_attention = 'Payment ' || pid || ' refunded or inconsistent before confirmation',
      updated_at = now() where id = b.id;
  else
    outcome := 'pending';
  end if;
  return jsonb_build_object('outcome', outcome, 'status', restaurant._status(b), 'bill_id', b.id);
end $$;

-- Record a refund (created / processed / failed). Totals are recomputed from processed refunds, so replays are safe.
create function public.rt_apply_refund(p_refund jsonb, p_notify jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare b restaurant.bills; rid text := p_refund->>'id'; pid text := p_refund->>'payment_id';
  amt integer := (p_refund->>'amount')::integer; st text := p_refund->>'status'; total integer;
begin
  if rid !~ '^rfnd_[A-Za-z0-9]+$' or pid !~ '^pay_[A-Za-z0-9]+$' or amt is null or amt <= 0 then
    return jsonb_build_object('outcome', 'invalid');
  end if;
  st := case st when 'processed' then 'processed' when 'failed' then 'failed' else 'pending' end;
  select b2.* into b from restaurant.bills b2 join restaurant.payments p on p.bill_id = b2.id
    where p.payment_id = pid for update of b2;
  if not found then return jsonb_build_object('outcome', 'unknown_payment'); end if;
  insert into restaurant.refunds as r(refund_id, payment_id, bill_id, amount_paise, status, processed_at)
    values (rid, pid, b.id, amt, st, case when st = 'processed' then now() end)
    on conflict (refund_id) do update set
      status = case when r.status = 'processed' then 'processed' else excluded.status end,
      processed_at = coalesce(r.processed_at, excluded.processed_at), updated_at = now();
  select coalesce(sum(amount_paise), 0) into total from restaurant.refunds where bill_id = b.id and status = 'processed';
  if total > b.amount_paise then
    update restaurant.bills set needs_attention = 'Refunds exceed bill amount', updated_at = now() where id = b.id;
    total := b.amount_paise;
  end if;
  update restaurant.bills set refunded_paise = total, updated_at = now() where id = b.id returning * into b;
  update restaurant.payments set amount_refunded_paise = greatest(amount_refunded_paise,
      (select coalesce(sum(amount_paise), 0) from restaurant.refunds where payment_id = pid and status = 'processed')),
    status = case when status = 'captured' and
      (select coalesce(sum(amount_paise), 0) from restaurant.refunds where payment_id = pid and status = 'processed') >= amount_paise
      then 'refunded' else status end,
    updated_at = now() where payment_id = pid;
  if st = 'processed' and b.state = 'paid' and b.payment_id = pid then
    perform restaurant._enqueue(b.id, 'refund_confirmation', 'refund:' || rid, rid, pid, p_notify);
  end if;
  return jsonb_build_object('outcome', st, 'refunded_paise', total, 'status', restaurant._status(b), 'bill_id', b.id);
end $$;

-- Webhook idempotency. Returns duplicate=true only when the same event already finished successfully.
create function public.rt_record_event(p_source text, p_event_id text, p_type text, p_detail jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare e restaurant.events;
begin
  if p_event_id is not null then
    select * into e from restaurant.events where source = p_source and provider_event_id = p_event_id for update;
    if found then
      if e.processed_at is not null and e.outcome is distinct from 'error' then
        return jsonb_build_object('id', e.id, 'duplicate', true, 'outcome', e.outcome);
      end if;
      update restaurant.events set processed_at = null, outcome = null where id = e.id;
      return jsonb_build_object('id', e.id, 'duplicate', false);
    end if;
  end if;
  insert into restaurant.events(source, provider_event_id, event_type, detail)
    values (p_source, p_event_id, left(p_type, 80), coalesce(p_detail, '{}'::jsonb))
    on conflict (source, provider_event_id) do nothing returning * into e;
  if not found then
    return jsonb_build_object('duplicate', true, 'outcome', 'in_progress');
  end if;
  return jsonb_build_object('id', e.id, 'duplicate', false);
end $$;

create function public.rt_finish_event(p_id bigint, p_outcome text, p_bill uuid, p_payment text, p_order text, p_refund text)
returns void language sql security definer set search_path = '' as $$
  update restaurant.events set outcome = left(p_outcome, 40), processed_at = now(),
    bill_id = coalesce(p_bill, bill_id), payment_id = coalesce(p_payment, payment_id),
    order_id = coalesce(p_order, order_id), refund_id = coalesce(p_refund, refund_id)
  where id = p_id
$$;

-- Bills needing reconciliation by the scheduled job: stale creation locks and long-pending orders.
create function public.rt_reconcile_candidates(p_lock_seconds integer, p_pending_seconds integer, p_limit integer)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(x), '[]'::jsonb) from (
    select jsonb_build_object('id', b.id, 'state', b.state, 'attempt', b.order_attempts, 'order', b.provider_order,
      'amount_paise', b.amount_paise, 'currency', b.currency) x
    from restaurant.bills b
    where (b.state = 'creating' and b.creating_since < now() - make_interval(secs => p_lock_seconds))
       or (b.state = 'pending' and b.updated_at < now() - make_interval(secs => p_pending_seconds)
           and b.updated_at > now() - interval '3 days')
    order by b.updated_at limit least(p_limit, 50)) q
$$;

-- Hand a stale creation lock to the reconciler without changing the attempt number.
create function public.rt_take_stale_claim(p_bill uuid, p_attempt integer, p_lock_seconds integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  update restaurant.bills set creating_since = now(), updated_at = now()
    where id = p_bill and state = 'creating' and order_attempts = p_attempt
      and creating_since < now() - make_interval(secs => p_lock_seconds);
  get diagnostics n = row_count;
  return jsonb_build_object('outcome', case when n = 1 then 'taken' else 'busy' end);
end $$;

-- ---------- Notification outbox ----------

create function public.rt_claim_notifications(p_limit integer, p_lease_seconds integer) returns jsonb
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
      'bill', restaurant._bill_json(b, false))), '[]'::jsonb) into r
  from claimed c join restaurant.bills b on b.id = c.bill_id;
  return r;
end $$;

-- p_status: sent | accepted | skipped | failed. Failed attempts back off; after max_attempts they become 'dead'.
create function public.rt_finish_notification(p_id bigint, p_status text, p_error text, p_provider_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare n restaurant.notifications;
begin
  select * into n from restaurant.notifications where id = p_id and status = 'sending' for update;
  if not found then return jsonb_build_object('outcome', 'not_sending'); end if;
  if p_status = 'skipped' then
    update restaurant.notifications set status = 'skipped', lease_until = null, last_error = left(p_error, 200),
      updated_at = now() where id = p_id;
  elsif p_status in ('sent','accepted') then
    update restaurant.notifications set status = p_status, lease_until = null, last_error = null,
      provider_message_id = coalesce(p_provider_id, provider_message_id), updated_at = now() where id = p_id;
  else
    update restaurant.notifications set
      status = case when n.attempts >= n.max_attempts then 'dead' else 'failed' end,
      next_attempt_at = now() + make_interval(secs => least(3600, 60 * power(2, n.attempts - 1)::integer)),
      lease_until = null, last_error = left(coalesce(p_error, 'error'), 200), updated_at = now() where id = p_id;
  end if;
  return jsonb_build_object('outcome', 'ok');
end $$;

-- WhatsApp delivery status webhook. Status only moves forward.
create function public.rt_wa_status(p_provider_id text, p_status text, p_error text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  update restaurant.notifications set
    status = case
      when p_status = 'failed' then 'failed'
      when p_status = 'read' then 'read'
      when p_status = 'delivered' and status <> 'read' then 'delivered'
      else status end,
    next_attempt_at = case when p_status = 'failed' then now() + interval '10 minutes' else next_attempt_at end,
    last_error = case when p_status = 'failed' then left(coalesce(p_error, 'provider reported failure'), 200) else last_error end,
    updated_at = now()
  where provider_message_id = p_provider_id and channel = 'whatsapp' and status not in ('dead','skipped');
  get diagnostics n = row_count;
  return jsonb_build_object('outcome', case when n = 1 then 'updated' else 'unknown' end);
end $$;

-- Inbound "STOP" (or similar) from a WhatsApp recipient revokes consent and skips queued messages.
create function public.rt_wa_opt_out(p_recipient text, p_source text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  update restaurant.consents set revoked_at = now(), revoke_source = left(p_source, 120)
    where channel = 'whatsapp' and recipient = p_recipient and revoked_at is null;
  get diagnostics n = row_count;
  update restaurant.notifications set status = 'skipped', last_error = 'Recipient opted out', updated_at = now()
    where channel = 'whatsapp' and recipient = p_recipient and status in ('queued','failed');
  insert into restaurant.events(source, event_type, outcome, detail, processed_at)
    values ('whatsapp_webhook', 'consent.opt_out', case when n > 0 then 'revoked' else 'no_consent' end,
      jsonb_build_object('recipient_tail', right(p_recipient, 4)), now());
  return jsonb_build_object('outcome', case when n > 0 then 'revoked' else 'no_consent' end);
end $$;

-- ---------- Owner CRM ----------

create function public.rt_staff_session(p_actor uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('role', s.role, 'display_name', s.display_name, 'email', s.email)
  from restaurant.staff s where s.user_id = p_actor and s.active
$$;

create function public.rt_admin_catalog(p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform restaurant._owner(p_actor);
  return jsonb_build_object(
    'settings', (select to_jsonb(s) - 'id' - 'updated_by' from restaurant.settings s),
    'categories', coalesce((select jsonb_agg(to_jsonb(c) order by c.sort, c.name) from restaurant.categories c), '[]'),
    'items', coalesce((select jsonb_agg(to_jsonb(i) - 'updated_by' order by i.category_id, i.name) from restaurant.menu_items i), '[]'),
    'taxes', coalesce((select jsonb_agg(to_jsonb(t) order by t.sort, t.code) from restaurant.tax_components t), '[]'),
    'discounts', coalesce((select jsonb_agg(to_jsonb(d) order by d.name) from restaurant.discounts d), '[]'));
end $$;

create function public.rt_admin_save_settings(p_actor uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform restaurant._owner(p_actor);
  update restaurant.settings set
    restaurant_name = nullif(trim(p->>'restaurant_name'), ''), legal_name = nullif(trim(p->>'legal_name'), ''),
    address = nullif(trim(p->>'address'), ''), phone = nullif(trim(p->>'phone'), ''),
    support_email = nullif(lower(trim(p->>'support_email')), ''), gstin = nullif(upper(trim(p->>'gstin')), ''),
    bill_validity_minutes = coalesce((p->>'bill_validity_minutes')::integer, bill_validity_minutes),
    prices_include_tax = coalesce((p->>'prices_include_tax')::boolean, prices_include_tax),
    receipt_footer = nullif(trim(p->>'receipt_footer'), ''), updated_at = now(), updated_by = p_actor;
  insert into restaurant.events(source, event_type, outcome, processed_at) values ('admin', 'settings.saved', 'ok', now());
  return jsonb_build_object('outcome', 'saved');
end $$;

create function public.rt_admin_save_category(p_actor uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare rid bigint;
begin
  perform restaurant._owner(p_actor);
  if p ? 'id' and p->>'id' is not null then
    update restaurant.categories set name = trim(p->>'name'), kind = p->>'kind',
      sort = coalesce((p->>'sort')::integer, sort), active = coalesce((p->>'active')::boolean, active), updated_at = now()
      where id = (p->>'id')::bigint returning id into rid;
    if rid is null then raise exception using message = 'not_found'; end if;
  else
    insert into restaurant.categories(name, kind, sort, active)
      values (trim(p->>'name'), p->>'kind', coalesce((p->>'sort')::integer, 0), coalesce((p->>'active')::boolean, true))
      returning id into rid;
  end if;
  return jsonb_build_object('outcome', 'saved', 'id', rid);
end $$;

create function public.rt_admin_save_item(p_actor uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare rid bigint;
begin
  perform restaurant._owner(p_actor);
  if p ? 'id' and p->>'id' is not null then
    update restaurant.menu_items set category_id = (p->>'category_id')::bigint, name = trim(p->>'name'),
      description = nullif(trim(p->>'description'), ''), price_paise = (p->>'price_paise')::integer,
      active = coalesce((p->>'active')::boolean, active), updated_at = now(), updated_by = p_actor
      where id = (p->>'id')::bigint returning id into rid;
    if rid is null then raise exception using message = 'not_found'; end if;
  else
    insert into restaurant.menu_items(category_id, sku, name, description, price_paise, active, updated_by)
      values ((p->>'category_id')::bigint, lower(trim(p->>'sku')), trim(p->>'name'), nullif(trim(p->>'description'), ''),
        (p->>'price_paise')::integer, coalesce((p->>'active')::boolean, true), p_actor)
      returning id into rid;
  end if;
  return jsonb_build_object('outcome', 'saved', 'id', rid);
end $$;

create function public.rt_admin_save_tax(p_actor uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare rid bigint;
begin
  perform restaurant._owner(p_actor);
  if p ? 'id' and p->>'id' is not null then
    update restaurant.tax_components set name = trim(p->>'name'), rate_bp = (p->>'rate_bp')::integer,
      active = coalesce((p->>'active')::boolean, active), sort = coalesce((p->>'sort')::integer, sort), updated_at = now()
      where id = (p->>'id')::bigint returning id into rid;
    if rid is null then raise exception using message = 'not_found'; end if;
  else
    insert into restaurant.tax_components(code, name, rate_bp, active, sort)
      values (upper(trim(p->>'code')), trim(p->>'name'), (p->>'rate_bp')::integer,
        coalesce((p->>'active')::boolean, true), coalesce((p->>'sort')::integer, 0)) returning id into rid;
  end if;
  return jsonb_build_object('outcome', 'saved', 'id', rid);
end $$;

create function public.rt_admin_save_discount(p_actor uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare rid bigint;
begin
  perform restaurant._owner(p_actor);
  if p ? 'id' and p->>'id' is not null then
    update restaurant.discounts set name = trim(p->>'name'), kind = p->>'kind', value = (p->>'value')::integer,
      min_subtotal_paise = coalesce((p->>'min_subtotal_paise')::integer, 0),
      max_discount_paise = (p->>'max_discount_paise')::integer,
      min_quantity = coalesce((p->>'min_quantity')::integer, 1), auto_apply = coalesce((p->>'auto_apply')::boolean, false),
      active = coalesce((p->>'active')::boolean, active), updated_at = now()
      where id = (p->>'id')::bigint returning id into rid;
    if rid is null then raise exception using message = 'not_found'; end if;
  else
    insert into restaurant.discounts(name, kind, value, min_subtotal_paise, max_discount_paise, min_quantity, auto_apply, active)
      values (trim(p->>'name'), p->>'kind', (p->>'value')::integer, coalesce((p->>'min_subtotal_paise')::integer, 0),
        (p->>'max_discount_paise')::integer, coalesce((p->>'min_quantity')::integer, 1),
        coalesce((p->>'auto_apply')::boolean, false), coalesce((p->>'active')::boolean, true)) returning id into rid;
  end if;
  return jsonb_build_object('outcome', 'saved', 'id', rid);
end $$;

-- Create an itemised bill. Prices, discount and taxes come only from the configured tables.
-- Returns the private token ONCE; only its SHA-256 hash is stored.
create function public.rt_admin_issue_bill(p_actor uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare token uuid := gen_random_uuid(); sub integer; qty integer; disc integer := 0; d restaurant.discounts;
  taxable integer; taxes integer := 0; rate integer; tlines jsonb; minutes integer; b restaurant.bills; nlines integer;
  incl boolean; t record; remaining integer; part integer; n integer := 0; cnt integer;
begin
  perform restaurant._owner(p_actor);
  if jsonb_typeof(p->'lines') <> 'array' or jsonb_array_length(p->'lines') not between 1 and 50 then
    raise exception using message = 'invalid_lines';
  end if;
  if exists (select 1 from jsonb_array_elements(p->'lines') l
      left join restaurant.menu_items m on m.id = (l->>'item_id')::bigint and m.active
      left join restaurant.categories c on c.id = m.category_id and c.active
      where c.id is null or coalesce(l->>'qty', '') !~ '^[1-9][0-9]?$') then
    raise exception using message = 'invalid_item_or_quantity';
  end if;
  select count(distinct (l->>'item_id')::bigint), count(*) into nlines, cnt from jsonb_array_elements(p->'lines') l;
  if nlines <> cnt then raise exception using message = 'duplicate_item'; end if;
  select sum(m.price_paise * (l->>'qty')::integer), sum((l->>'qty')::integer) into sub, qty
    from jsonb_array_elements(p->'lines') l join restaurant.menu_items m on m.id = (l->>'item_id')::bigint;
  -- Discount: an explicitly chosen (authorised) discount, otherwise the best automatic one that qualifies.
  if p->>'discount_id' is not null then
    select * into d from restaurant.discounts where id = (p->>'discount_id')::bigint and active;
    if not found then raise exception using message = 'invalid_discount'; end if;
    if sub < d.min_subtotal_paise or qty < d.min_quantity then raise exception using message = 'discount_minimum_not_met'; end if;
  else
    select * into d from restaurant.discounts x where x.active and x.auto_apply and qty >= x.min_quantity and sub >= x.min_subtotal_paise
      order by least(case x.kind when 'percent' then (sub::bigint * x.value + 5000) / 10000 else x.value end,
        coalesce(x.max_discount_paise, 2147483647)) desc, x.id limit 1;
  end if;
  if d.id is not null then
    disc := case d.kind when 'percent' then (sub::bigint * d.value + 5000) / 10000 else d.value end;
    disc := least(disc, coalesce(d.max_discount_paise, disc), sub - 1);
  end if;
  taxable := sub - disc;
  select s.prices_include_tax, coalesce((p->>'valid_minutes')::integer, s.bill_validity_minutes) into incl, minutes from restaurant.settings s;
  if minutes not between 5 and 10080 then raise exception using message = 'invalid_validity'; end if;
  -- Taxes from configured components. Inclusive: tax contained = taxable * r / (10000 + r), split by component.
  select coalesce(sum(rate_bp), 0), count(*) into rate, cnt from restaurant.tax_components where active;
  if rate > 0 then
    taxes := case when incl then (taxable::bigint * rate * 2 + (10000 + rate)) / (2 * (10000 + rate))
                  else (taxable::bigint * rate + 5000) / 10000 end;
  end if;
  tlines := '[]'::jsonb; remaining := taxes;
  for t in select * from restaurant.tax_components where active order by sort, code loop
    n := n + 1;
    part := case when n = cnt then remaining else (taxes::bigint * t.rate_bp * 2 + rate) / (2 * rate) end;
    remaining := remaining - part;
    tlines := tlines || jsonb_build_object('code', t.code, 'name', t.name, 'rate_bp', t.rate_bp, 'amount', part, 'included', incl);
  end loop;
  insert into restaurant.bills(token_hash, subtotal_paise, discount_paise, taxable_paise, tax_paise, amount_paise, tax_inclusive,
      discount_snapshot, tax_lines, expires_at, table_label, note, created_by)
    values (encode(sha256(convert_to(token::text, 'UTF8')), 'hex'), sub, disc, taxable, taxes,
      taxable + case when incl then 0 else taxes end, incl,
      case when d.id is not null then jsonb_build_object('id', d.id, 'name', d.name, 'kind', d.kind, 'value', d.value,
        'min_quantity', d.min_quantity, 'automatic', p->>'discount_id' is null) end,
      tlines, now() + make_interval(mins => minutes), nullif(trim(p->>'table_label'), ''), nullif(trim(p->>'note'), ''), p_actor)
    returning * into b;
  insert into restaurant.bill_items(bill_id, line_no, menu_item_id, sku, name, category, category_kind, unit_paise, qty, line_paise)
    select b.id, row_number() over (order by c.sort, m.name), m.id, m.sku, m.name, c.name, c.kind, m.price_paise,
      (l->>'qty')::integer, m.price_paise * (l->>'qty')::integer
    from jsonb_array_elements(p->'lines') l join restaurant.menu_items m on m.id = (l->>'item_id')::bigint
      join restaurant.categories c on c.id = m.category_id;
  insert into restaurant.events(source, event_type, bill_id, outcome, processed_at) values ('admin', 'bill.issued', b.id, 'ok', now());
  return jsonb_build_object('id', b.id, 'bill_no', b.bill_no, 'token', token, 'amount_paise', b.amount_paise,
    'discount_paise', b.discount_paise, 'tax_paise', b.tax_paise, 'expires_at', b.expires_at);
end $$;

-- Replace the private link of an unpaid bill (old link stops working). Token returned once.
create function public.rt_admin_reissue_link(p_actor uuid, p_bill uuid, p_valid_minutes integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare token uuid := gen_random_uuid(); b restaurant.bills;
begin
  perform restaurant._owner(p_actor);
  if p_valid_minutes is not null and p_valid_minutes not between 5 and 10080 then raise exception using message = 'invalid_validity'; end if;
  update restaurant.bills set token_hash = encode(sha256(convert_to(token::text, 'UTF8')), 'hex'),
    expires_at = case when p_valid_minutes is null then expires_at else now() + make_interval(mins => p_valid_minutes) end,
    updated_at = now()
    where id = p_bill and state <> 'paid' and revoked_at is null returning * into b;
  if not found then raise exception using message = 'not_reissuable'; end if;
  insert into restaurant.events(source, event_type, bill_id, outcome, processed_at) values ('admin', 'bill.link_reissued', b.id, 'ok', now());
  return jsonb_build_object('id', b.id, 'bill_no', b.bill_no, 'token', token, 'expires_at', b.expires_at);
end $$;

create function public.rt_admin_revoke_bill(p_actor uuid, p_bill uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  perform restaurant._owner(p_actor);
  update restaurant.bills set revoked_at = now(), revoked_by = p_actor, revoke_reason = left(nullif(trim(p_reason), ''), 200),
    updated_at = now() where id = p_bill and state <> 'paid' and revoked_at is null;
  get diagnostics n = row_count;
  if n = 0 then raise exception using message = 'not_revocable'; end if;
  insert into restaurant.events(source, event_type, bill_id, outcome, processed_at) values ('admin', 'bill.revoked', p_bill, 'ok', now());
  return jsonb_build_object('outcome', 'revoked');
end $$;

-- p: {q (bill number), status, from, to (ISO dates, IST), limit, offset}
create function public.rt_admin_bills(p_actor uuid, p jsonb) returns jsonb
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
    select jsonb_agg(jsonb_build_object('id', x.id, 'bill_no', x.bill_no, 'number', 'TEST-' || x.bill_no,
      'status', x.st, 'amount_paise', x.amount_paise, 'refunded_paise', x.refunded_paise, 'created_at', x.created_at,
      'paid_at', x.paid_at, 'expires_at', x.expires_at, 'payment_id', x.payment_id, 'table_label', x.table_label,
      'needs_attention', x.needs_attention,
      'notifications', (select jsonb_object_agg(n.status, n.c) from (select status, count(*) c from restaurant.notifications
        where bill_id = x.id group by status) n)) order by x.created_at desc)
    from (select * from g order by created_at desc limit lim offset off) x), '[]'::jsonb)) into r;
  return r;
end $$;

create function public.rt_admin_bill(p_actor uuid, p_bill uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare b restaurant.bills;
begin
  perform restaurant._owner(p_actor);
  select * into b from restaurant.bills where id = p_bill;
  if not found then raise exception using message = 'not_found'; end if;
  return restaurant._bill_json(b, true) || jsonb_build_object(
    'payments', coalesce((select jsonb_agg(to_jsonb(p) - 'bill_id' order by p.first_seen_at) from restaurant.payments p where p.bill_id = b.id), '[]'),
    'refunds', coalesce((select jsonb_agg(to_jsonb(r) - 'bill_id' order by r.created_at) from restaurant.refunds r where r.bill_id = b.id), '[]'),
    'notifications', coalesce((select jsonb_agg(jsonb_build_object('id', n.id, 'kind', n.kind, 'channel', n.channel,
        'role', n.role, 'recipient', case when n.channel = 'sheets' then 'report' else
          regexp_replace(n.recipient, '^(.{2}).*(.{4})$', '\1…\2') end,
        'status', n.status, 'attempts', n.attempts, 'last_error', n.last_error, 'updated_at', n.updated_at) order by n.id)
      from restaurant.notifications n where n.bill_id = b.id), '[]'),
    'events', coalesce((select jsonb_agg(jsonb_build_object('source', e.source, 'type', e.event_type, 'outcome', e.outcome,
        'payment_id', e.payment_id, 'refund_id', e.refund_id, 'at', e.received_at) order by e.id desc)
      from (select * from restaurant.events where bill_id = b.id order by id desc limit 50) e), '[]'));
end $$;

-- Sales report in IST buckets. Gross = captured sales; net = gross - processed refunds.
create function public.rt_admin_report(p_actor uuid, p jsonb) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare bucket text := coalesce(p->>'bucket', 'day'); r jsonb;
begin
  perform restaurant._owner(p_actor);
  if bucket not in ('day','week','month') then raise exception using message = 'invalid_bucket'; end if;
  select coalesce(jsonb_agg(x order by x->>'period'), '[]'::jsonb) into r from (
    select jsonb_build_object('period', to_char(date_trunc(bucket, b.paid_at at time zone 'Asia/Kolkata'), 'YYYY-MM-DD'),
      'paid_bills', count(*), 'gross_paise', sum(b.amount_paise), 'discount_paise', sum(b.discount_paise),
      'tax_paise', sum(b.tax_paise), 'refunded_paise', sum(b.refunded_paise),
      'net_paise', sum(b.amount_paise - b.refunded_paise)) x
    from restaurant.bills b
    where b.state = 'paid'
      and (p->>'from' is null or b.paid_at >= ((p->>'from')::date)::timestamp at time zone 'Asia/Kolkata')
      and (p->>'to' is null or b.paid_at < ((p->>'to')::date + 1)::timestamp at time zone 'Asia/Kolkata')
    group by date_trunc(bucket, b.paid_at at time zone 'Asia/Kolkata')) q;
  return jsonb_build_object('bucket', bucket, 'rows', r,
    'open_attention', (select count(*) from restaurant.bills where needs_attention is not null));
end $$;

create function public.rt_admin_retry_notification(p_actor uuid, p_id bigint) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  perform restaurant._owner(p_actor);
  update restaurant.notifications set status = 'queued', next_attempt_at = now(),
    max_attempts = greatest(max_attempts, attempts + 1), updated_at = now()
    where id = p_id and status in ('failed','dead');
  get diagnostics n = row_count;
  if n = 0 then raise exception using message = 'not_retryable'; end if;
  return jsonb_build_object('outcome', 'queued');
end $$;

create function public.rt_admin_resolve_attention(p_actor uuid, p_bill uuid, p_note text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform restaurant._owner(p_actor);
  insert into restaurant.events(source, event_type, bill_id, outcome, detail, processed_at)
    select 'admin', 'attention.resolved', id, 'ok', jsonb_build_object('was', needs_attention, 'note', left(p_note, 200)), now()
    from restaurant.bills where id = p_bill and needs_attention is not null;
  update restaurant.bills set needs_attention = null, updated_at = now() where id = p_bill;
  return jsonb_build_object('outcome', 'resolved');
end $$;

-- p: {action: grant|revoke, recipient, role, source, evidence, granted_at}
create function public.rt_admin_consent(p_actor uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform restaurant._owner(p_actor);
  if p->>'action' = 'grant' then
    insert into restaurant.consents(channel, recipient, role, granted_at, source, evidence, recorded_by)
      values ('whatsapp', p->>'recipient', p->>'role', coalesce((p->>'granted_at')::timestamptz, now()),
        p->>'source', nullif(p->>'evidence', ''), p_actor)
      on conflict (channel, recipient) where revoked_at is null do nothing;
  elsif p->>'action' = 'revoke' then
    update restaurant.consents set revoked_at = now(), revoke_source = 'owner:' || p_actor
      where channel = 'whatsapp' and recipient = p->>'recipient' and revoked_at is null;
  else raise exception using message = 'invalid_action'; end if;
  insert into restaurant.events(source, event_type, outcome, detail, processed_at)
    values ('admin', 'consent.' || (p->>'action'), 'ok', jsonb_build_object('recipient_tail', right(p->>'recipient', 4)), now());
  return jsonb_build_object('outcome', 'ok', 'consents', (select coalesce(jsonb_agg(jsonb_build_object('recipient', c.recipient,
    'role', c.role, 'granted_at', c.granted_at, 'source', c.source, 'revoked_at', c.revoked_at) order by c.id desc), '[]')
    from restaurant.consents c));
end $$;

create function public.rt_admin_consents(p_actor uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform restaurant._owner(p_actor);
  return coalesce((select jsonb_agg(jsonb_build_object('recipient', c.recipient, 'role', c.role, 'granted_at', c.granted_at,
    'source', c.source, 'evidence', c.evidence, 'revoked_at', c.revoked_at, 'revoke_source', c.revoke_source) order by c.id desc)
    from restaurant.consents c), '[]'::jsonb);
end $$;

-- Lock down: only service_role (the Worker's server-side key) can execute anything.
do $$ declare f record; begin
  for f in select p.oid::regprocedure sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where (n.nspname = 'public' and p.proname like 'rt\_%') or n.nspname = 'restaurant' loop
    execute format('revoke all on function %s from public', f.sig);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on function %s from anon, authenticated', f.sig);
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      if f.sig::text like 'rt\_%' or f.sig::text like 'public.rt\_%' then
        execute format('grant execute on function %s to service_role', f.sig);
      end if;
    end if;
  end loop;
end $$;

commit;
