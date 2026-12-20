-- Receipt shows the customer's mobile masked (98xxxxx210), never the full number.
begin;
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
    'coupons', coalesce((select jsonb_agg(c.code order by c.n) from restaurant.coupons c where c.bill_id = b.id), '[]'::jsonb), 'customer_name', b.customer_name,
    'phone_masked', case when b.customer_phone ~ '^[0-9]{10}$' then left(b.customer_phone, 2) || 'xxxxx' || right(b.customer_phone, 3) end, 'source', b.source,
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
commit;
