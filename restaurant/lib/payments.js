import { check, fail, reply, sha256Hex, verifyHmac, UUID } from './http.js';
import { LOCK_SECONDS, notificationCandidates } from './config.js';
import { rpc } from './db.js';
import * as rzp from './razorpay.js';

const PENDING_RECONCILE_SECONDS = 600;

async function tokenHash(data) {
  check(typeof data.token === 'string' && UUID.test(data.token), 'not_found', 404);
  return sha256Hex(data.token.toLowerCase());
}

function publicBill(b) {
  const { order, ...rest } = b; // the order id is only returned where checkout needs it
  return rest;
}

// POST /api/restaurant/order — a customer places their own order; returns the private bill token.
export async function placeOrder(env, data) {
  const lines = Array.isArray(data.lines) ? data.lines.slice(0, 10).map(l => ({ sku: String(l?.sku || '').slice(0, 40), qty: Number(l?.qty) }))
    .filter(l => Number.isInteger(l.qty) && l.qty > 0) : [];
  check(lines.length > 0 && lines.every(l => l.qty <= 50), 'invalid_item_or_quantity', 400);
  const str = v => typeof v === 'string' ? v.trim().slice(0, 160) : '';
  const r = await rpc(env, 'rt_public_order', { p: { lines, name: str(data.name), phone: str(data.phone), email: str(data.email), whatsapp: data.whatsapp === true } });
  return reply({ token: r.token, amount_paise: r.amount_paise }, 201);
}

// POST /api/restaurant/menu
export async function readMenu(env) {
  return reply(await rpc(env, 'rt_public_menu', {}));
}

// POST /api/restaurant/bill
export async function readBill(env, data) {
  const b = await rpc(env, 'rt_bill_public', { p_token_hash: await tokenHash(data) });
  check(b, 'not_found', 404);
  return reply(publicBill(b));
}

// Attach a provider order found by receipt, if any matches the bill exactly.
async function adoptExisting(env, claim) {
  const orders = await rzp.ordersForBill(env, claim.id);
  const match = orders.find(o => o.amount === claim.amount_paise && o.currency === claim.currency);
  if (!match) return null;
  return rpc(env, 'rt_attach_order', { p_bill: claim.id, p_attempt: claim.attempt, p_order: match.id,
    p_amount: match.amount, p_currency: match.currency });
}

// POST /api/razorpay/create-order
// Never creates a second order blindly: an expired lock is reconciled against Razorpay (by receipt) first.
// If the provider call times out, the lock is kept; the next attempt reconciles.
export async function createOrder(env, data) {
  const claim = await rpc(env, 'rt_claim_order', { p_token_hash: await tokenHash(data), p_lock_seconds: LOCK_SECONDS });
  switch (claim?.outcome) {
    case 'not_found': fail('not_found', 404);
    case 'paid': return reply(publicBill(claim.bill));
    case 'expired': fail('expired', 410);
    case 'revoked': fail('revoked', 410);
    case 'busy': fail('busy', 409);
    case 'pending': return reply({ ...publicBill(claim.bill), key: env.RAZORPAY_KEY_ID, order: claim.order });
    case 'claimed': case 'reconcile': break;
    default: fail('service_unavailable', 503);
  }
  let attached = claim.outcome === 'reconcile' ? await adoptExisting(env, claim) : null;
  if (!attached) {
    const order = await rzp.createOrder(env, { id: claim.id, amount_paise: claim.amount_paise });
    attached = await rpc(env, 'rt_attach_order', { p_bill: claim.id, p_attempt: claim.attempt, p_order: order.id,
      p_amount: order.amount, p_currency: order.currency });
  }
  if (attached?.outcome === 'mismatch') fail('payment_mismatch', 409);
  if (attached?.outcome !== 'pending') fail('busy', 409);
  return reply({ ...publicBill(claim.bill), state: 'pending', status: 'pending', key: env.RAZORPAY_KEY_ID, order: attached.order });
}

// Apply a provider-fetched payment and map the result to an HTTP reply.
async function applyPayment(env, payment, source, ctx, deps) {
  const result = await rpc(env, 'rt_apply_payment', { p_payment: rzp.paymentFields(payment), p_source: source,
    p_notify: notificationCandidates(env) });
  if (['paid', 'failed'].includes(result?.outcome)) deps.kick?.(ctx);
  return result;
}

// POST /api/razorpay/verify-payment
// The browser callback is only a hint: the signature is checked, then the payment is re-fetched from Razorpay.
export async function verifyPayment(env, data, ctx, deps) {
  const b = await rpc(env, 'rt_bill_public', { p_token_hash: await tokenHash(data) });
  check(b, 'not_found', 404);
  const { razorpay_payment_id: payment, razorpay_order_id: order, razorpay_signature: mac } = data;
  check(typeof payment === 'string' && /^pay_[A-Za-z0-9]+$/.test(payment) && b.order && order === b.order,
    'verification_failed', 400);
  if (!await verifyHmac(env.RAZORPAY_KEY_SECRET, b.order + '|' + payment, mac)) fail('verification_failed', 401);
  if (b.state === 'paid') {
    check(b.payment === payment, 'payment_mismatch', 409);
    return reply({ state: 'paid', status: b.status });
  }
  const p = await rzp.fetchPayment(env, payment);
  check(p.order_id === b.order, 'payment_mismatch', 409);
  const result = await applyPayment(env, p, 'checkout_callback', ctx, deps);
  return paymentReply(result);
}

function paymentReply(result) {
  switch (result?.outcome) {
    case 'paid': case 'already_paid': return reply({ state: 'paid', status: result.status });
    case 'failed': return reply({ state: 'failed', status: result.status });
    case 'pending': case 'recorded': return reply({ state: 'pending', status: result.status }, 202);
    case 'mismatch': case 'duplicate_payment': fail('payment_mismatch', 409);
    default: fail('verification_failed', 409);
  }
}

const PAYMENT_EVENTS = new Set(['payment.authorized', 'payment.captured', 'payment.failed', 'order.paid']);
const REFUND_EVENTS = new Set(['refund.created', 'refund.processed', 'refund.failed']);

// POST /api/razorpay/webhook — raw-body HMAC, idempotent by x-razorpay-event-id, provider re-fetch before money moves.
export async function webhook(env, request, bytes, ctx, deps) {
  if (!await verifyHmac(env.RAZORPAY_WEBHOOK_SECRET, bytes, request.headers.get('x-razorpay-signature'))) {
    fail('unauthorized', 401);
  }
  const data = JSON.parse(new TextDecoder().decode(bytes));
  check(data && typeof data.event === 'string');
  const header = request.headers.get('x-razorpay-event-id');
  const eventId = header && /^[A-Za-z0-9_-]{6,64}$/.test(header) ? header : 'body:' + await sha256Hex(bytes);
  const known = PAYMENT_EVENTS.has(data.event) || REFUND_EVENTS.has(data.event);
  const rec = await rpc(env, 'rt_record_event', { p_source: 'razorpay_webhook', p_event_id: eventId,
    p_type: known ? data.event : 'unknown', p_detail: { event: String(data.event).slice(0, 60) } });
  if (rec?.duplicate) return reply({ duplicate: true });
  const finish = (outcome, ids = {}) => rpc(env, 'rt_finish_event', { p_id: rec.id, p_outcome: outcome,
    p_bill: ids.bill || null, p_payment: ids.payment || null, p_order: ids.order || null, p_refund: ids.refund || null });
  try {
    if (!known) { await finish('ignored'); return reply({ ignored: true }); }
    if (PAYMENT_EVENTS.has(data.event)) {
      const entity = data.payload?.payment?.entity;
      check(entity && /^pay_[A-Za-z0-9]+$/.test(entity.id) && /^order_[A-Za-z0-9]+$/.test(entity.order_id || ''));
      const p = await rzp.fetchPayment(env, entity.id);   // never trust the webhook body for money
      check(p.order_id === entity.order_id, 'payment_mismatch', 409);
      const result = await applyPayment(env, p, 'razorpay_webhook', ctx, deps);
      await finish(result?.outcome || 'error', { bill: result?.bill_id, payment: p.id, order: p.order_id });
      if (result?.outcome === 'unknown_order') return reply({ ignored: true });
      if (result?.outcome === 'pending' && data.event !== 'payment.authorized') {
        return reply({ state: 'pending' }, 503); // ask Razorpay to retry until capture is visible
      }
      return reply({ ok: true, outcome: result?.outcome });
    }
    const entity = data.payload?.refund?.entity;
    check(entity && /^rfnd_[A-Za-z0-9]+$/.test(entity.id));
    const r = await rzp.fetchRefund(env, entity.id);
    const result = await rpc(env, 'rt_apply_refund', { p_refund: rzp.refundFields(r), p_notify: notificationCandidates(env) });
    await finish(result?.outcome || 'error', { bill: result?.bill_id, payment: r.payment_id, refund: r.id });
    if (result?.outcome === 'processed') deps.kick?.(ctx);
    if (result?.outcome === 'unknown_payment') return reply({ ignored: true });
    return reply({ ok: true, outcome: result?.outcome });
  } catch (e) {
    try { await finish('error'); } catch {}
    throw e; // errorReply -> 4xx/503; Razorpay retries 5xx deliveries
  }
}

// Scheduled reconciliation: recover stale creation locks and pending orders whose webhook never arrived.
export async function reconcile(env, ctx, deps) {
  const list = await rpc(env, 'rt_reconcile_candidates', { p_lock_seconds: LOCK_SECONDS,
    p_pending_seconds: PENDING_RECONCILE_SECONDS, p_limit: 20 });
  const report = { recovered: 0, released: 0, paid: 0, errors: 0 };
  for (const b of list || []) {
    try {
      if (b.state === 'creating') {
        const taken = await rpc(env, 'rt_take_stale_claim', { p_bill: b.id, p_attempt: b.attempt, p_lock_seconds: LOCK_SECONDS });
        if (taken?.outcome !== 'taken') continue;
        const attached = await adoptExisting(env, b);
        if (attached?.outcome === 'pending') report.recovered++;
        else if (!attached) {   // the provider confirms no order exists: safe to reopen the bill
          await rpc(env, 'rt_release_order_claim', { p_bill: b.id, p_attempt: b.attempt, p_reason: 'no provider order' });
          report.released++;
        }
      } else if (b.state === 'pending' && b.order) {
        for (const p of await rzp.orderPayments(env, b.order)) {
          if (!['captured', 'failed'].includes(p.status)) continue;
          const result = await applyPayment(env, p, 'reconcile', ctx, deps);
          if (result?.outcome === 'paid') report.paid++;
        }
      }
    } catch { report.errors++; }
  }
  return report;
}
