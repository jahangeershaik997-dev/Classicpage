import { paymentMode } from './config.js';
import { timedFetch } from './http.js';
import { SEND_TIMEOUT_MS, stillAllowed, whatsappConfigured, sheetsConfigured } from './config.js';
import { rpc } from './db.js';
import { receiptHtml, receiptText, subject, whatsappParams } from './templates.js';

// Process due notifications from the durable outbox. Each row is leased, so concurrent runs never double-send.
// A row is only enqueued once per (bill/refund/payment, channel, role) by the database's unique dedupe_key.
export async function processOutbox(env, deps, limit = 5) {
  const rows = await rpc(env, 'rt_claim_notifications', { p_limit: limit, p_lease_seconds: 120 });
  const summary = {};
  for (const n of rows || []) {
    let status, error = null, providerId = null;
    try {
      if (!stillAllowed(env, n)) { status = 'skipped'; error = 'Channel disabled or recipient not allowlisted'; }
      else if (n.channel === 'email') {
        n.live = paymentMode(env) === 'live';
        const result = await deps.sendMail(env, { to: n.recipient, subject: subject(n), text: receiptText(n), html: receiptHtml(n) });
        status = result === 'accepted' ? 'sent' : 'failed'; if (status === 'failed') error = String(result).slice(0, 60);
      } else if (n.channel === 'whatsapp') {
        ({ status, error, providerId } = await sendWhatsApp(env, n));
      } else if (n.channel === 'sheets') {
        ({ status, error } = await sendSheets(env, n));
      } else { status = 'skipped'; error = 'Unknown channel'; }
    } catch { status = 'failed'; error = 'send error'; }
    await rpc(env, 'rt_finish_notification', { p_id: n.id, p_status: status, p_error: error ?? null, p_provider_id: providerId ?? null });
    summary[status] = (summary[status] || 0) + 1;
  }
  return summary;
}

async function sendWhatsApp(env, n) {
  if (!whatsappConfigured(env)) return { status: 'skipped', error: 'WhatsApp not configured' };
  const template = n.kind === 'refund_confirmation' ? env.WA_REFUND_TEMPLATE : n.kind === 'payment_confirmation' ? env.WA_APPROVED_TEMPLATE : null;
  if (!template || !/^[a-z0-9_]{1,512}$/.test(template)) return { status: 'skipped', error: 'No approved template for ' + n.kind };
  const response = await timedFetch(`https://graph.facebook.com/${env.WA_VERSION}/${env.WA_PHONE_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.WA_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: n.recipient, type: 'template',
      template: { name: template, language: { code: env.WA_LANGUAGE },
        components: [{ type: 'body', parameters: whatsappParams({ ...n, live: paymentMode(env) === 'live' }).map(text => ({ type: 'text', text: String(text) })) }] } })
  }, SEND_TIMEOUT_MS, 'provider_unavailable');
  if (!response.ok) return { status: 'failed', error: 'WhatsApp HTTP ' + response.status };
  const id = (await response.json().catch(() => null))?.messages?.[0]?.id;
  return { status: 'accepted', providerId: typeof id === 'string' ? id.slice(0, 200) : null };
}

// Owner's order-tracking Google Sheet (restaurant/sheets/TeaHutOrders.gs) via its own Apps Script deployment.
async function sendSheets(env, n) {
  if (!sheetsConfigured(env)) return { status: 'skipped', error: 'Sheets not configured' };
  const b = n.bill;
  const payload = {
    secret: env.RESTAURANT_SHEETS_WEBHOOK_SECRET, type: 'teahut_order', kind: n.kind,
    key: n.kind + ':' + (n.refund_id || n.payment_id || b.number),
    bill: { number: b.number, created_at: b.created_at, paid_at: b.paid_at, subtotal: b.subtotal, discount: b.discount,
      tax: b.tax, amount: b.amount_paise, refunded: b.refunded_paise, currency: b.currency, status: b.status,
      payment_id: b.payment, tax_lines: b.tax_lines },
    customer: { name: b.customer_name || '', phone: n.sheet?.customer_phone || '', email: n.sheet?.customer_email || '', source: n.sheet?.source || b.source || '', pay_method: n.sheet?.pay_method || 'online' },
    coupons: n.sheet?.coupons || [],
    items: (b.items || []).map(i => ({ name: i.name, category: i.category, qty: i.qty, unit: i.unit, amount: i.amount })),
    refund: n.refund_id ? { id: n.refund_id, amount: n.refund_amount } : null,
    payment_id: n.payment_id || null
  };
  // Apps Script answers POST with a 302 to script.googleusercontent.com; follow only that host.
  let response = await timedFetch(env.RESTAURANT_SHEETS_WEBHOOK_URL, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }, SEND_TIMEOUT_MS, 'provider_unavailable');
  if ([302, 303].includes(response.status)) {
    const dest = new URL(response.headers.get('Location') || '/', env.RESTAURANT_SHEETS_WEBHOOK_URL);
    if (dest.origin !== 'https://script.googleusercontent.com') return { status: 'failed', error: 'Unexpected Sheets redirect' };
    response = await timedFetch(dest.href, { method: 'GET', redirect: 'manual' }, SEND_TIMEOUT_MS, 'provider_unavailable');
  }
  const body = await response.json().catch(() => null);
  return body?.ok ? { status: 'sent' } : { status: 'failed', error: 'Sheets ' + (body?.error || 'HTTP ' + response.status) };
}
