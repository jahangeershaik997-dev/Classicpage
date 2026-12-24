import { check, fail, reply, sha256Hex, UUID } from './http.js';
import { LOCK_SECONDS, notificationCandidates } from './config.js';
import { rpc } from './db.js';
import * as cf from './cashfree.js';
import { setBillGeo } from './geo.js';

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
export async function placeOrder(env, data, ctx, _d, request) {
  const lines = Array.isArray(data.lines) ? data.lines.slice(0, 10).map(l => ({ sku: String(l?.sku || '').slice(0, 40), qty: Number(l?.qty) }))
    .filter(l => Number.isInteger(l.qty) && l.qty > 0) : [];
  check(lines.length > 0 && lines.every(l => l.qty <= 50), 'invalid_item_or_quantity', 400);
  const str = v => typeof v === 'string' ? v.trim().slice(0, 160) : '';
  const r = await rpc(env, 'rt_public_order', { p: { lines, name: str(data.name), phone: str(data.phone), email: str(data.email), address: typeof data.address === 'string' ? data.address.trim().slice(0, 200) : '', whatsapp: data.whatsapp === true } });
  if (request && r?.token) { const job = sha256Hex(String(r.token).toLowerCase()).then(h => setBillGeo(env, request, h)).catch(() => {}); ctx?.waitUntil ? ctx.waitUntil(job) : await job; }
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

// Attach the Cashfree order for this attempt, if it exists and matches the bill exactly.
async function adoptExisting(env, claim, lookupAttempt = claim.attempt) {
  const o = await cf.getOrder(env, cf.orderIdFor(claim.id, lookupAttempt));
  if (!o || Math.round(Number(o.order_amount) * 100) !== claim.amount_paise || o.order_currency !== claim.currency) return null;
  return rpc(env, 'rt_attach_order', { p_bill: claim.id, p_attempt: claim.attempt, p_order: o.order_id,
    p_amount: claim.amount_paise, p_currency: o.order_currency });
}

// POST /api/restaurant/pay/start — locks the bill, creates (or reuses) the Cashfree order and returns its payment session.
export async function createOrder(env, data, ctx, deps, request) {
  const claim = await rpc(env, 'rt_claim_order', { p_token_hash: await tokenHash(data), p_lock_seconds: LOCK_SECONDS });
  const session = async order => {
    const o = await cf.getOrder(env, order);
    check(o && o.order_status === 'ACTIVE' && typeof o.payment_session_id === 'string', 'busy', 409);
    return o.payment_session_id;
  };
  const out = (bill, order, sess) => reply({ ...publicBill(bill), state: 'pending', status: 'pending', provider: 'cashfree',
    cf_mode: cf.cashfreeMode(env) === 'live' ? 'production' : 'sandbox', order, session: sess });
  switch (claim?.outcome) {
    case 'not_found': fail('not_found', 404);
    case 'paid': return reply(publicBill(claim.bill));
    case 'expired': fail('expired', 410);
    case 'revoked': fail('revoked', 410);
    case 'busy': fail('busy', 409);
    case 'pending': return out(claim.bill, claim.order, await session(claim.order));
    case 'claimed': case 'reconcile': break;
    default: fail('service_unavailable', 503);
  }
  if (claim.outcome === 'reconcile') {   // an earlier attempt may have created the order before its reply was lost
    const adopted = claim.attempt > 1 ? await adoptExisting(env, claim, claim.attempt - 1) : null;
    if (adopted?.outcome === 'pending') return out(claim.bill, adopted.order, await session(adopted.order));
  }
  const contact = await rpc(env, 'rt_bill_contact', { p_bill: claim.id }) || {};
  const origin = new URL(request?.url || 'https://classicpage.in').origin;
  const o = await cf.createOrder(env, { id: claim.id, attempt: claim.attempt, amount_paise: claim.amount_paise }, contact,
    origin + '/teahut?cf_return=1');
  const attached = await rpc(env, 'rt_attach_order', { p_bill: claim.id, p_attempt: claim.attempt, p_order: o.order_id,
    p_amount: claim.amount_paise, p_currency: o.order_currency });
  if (attached?.outcome === 'mismatch') fail('payment_mismatch', 409);
  if (attached?.outcome !== 'pending') fail('busy', 409);
  return out(claim.bill, attached.order, o.payment_session_id);
}

// Apply every finished Cashfree payment on the order (fetched from Cashfree, never taken from the browser).
async function applyCashfreeOrder(env, order, source, ctx, deps) {
  let best = null;
  const rank = r => ({ paid: 5, already_paid: 5, duplicate_payment: 4, mismatch: 3, failed: 2, recorded: 1, pending: 1 })[r?.outcome] || 0;
  for (const p of await cf.orderPayments(env, order)) {
    if (!cf.validPayment(p) || !['SUCCESS', 'FAILED', 'USER_DROPPED', 'CANCELLED', 'VOID'].includes(p.payment_status)) continue;
    const r = await applyPayment(env, p, source, ctx, deps, cf.paymentFields);
    if (rank(r) >= rank(best)) best = r;
  }
  return best;
}

// POST /api/restaurant/pay/verify — after the Cashfree window closes, or "Check payment status".
export async function verifyCashfree(env, data, ctx, deps) {
  const b = await rpc(env, 'rt_bill_public', { p_token_hash: await tokenHash(data) });
  check(b, 'not_found', 404);
  if (b.state === 'paid') return reply({ state: 'paid', status: b.status });
  if (!b.order || !/^order_CF/.test(b.order)) return reply({ state: b.state, status: b.status });
  const result = await applyCashfreeOrder(env, b.order, 'checkout_callback', ctx, deps);
  if (!result) return reply({ state: 'pending', status: b.status }, 202);
  return paymentReply(result);
}

// POST /api/restaurant/cashfree/webhook — signed with the secret key; details re-fetched from Cashfree before money moves.
export async function cashfreeWebhook(env, request, bytes, ctx, deps) {
  if (!await cf.verifySignature(env, bytes, request.headers.get('x-webhook-timestamp'), request.headers.get('x-webhook-signature'))) fail('unauthorized', 401);
  const data = JSON.parse(new TextDecoder().decode(bytes));
  const type = typeof data?.type === 'string' ? data.type : '';
  const isPay = /^PAYMENT_(SUCCESS|FAILED|USER_DROPPED)_WEBHOOK$/.test(type), isRefund = type === 'REFUND_STATUS_WEBHOOK';
  const rec = await rpc(env, 'rt_record_event', { p_source: 'cashfree_webhook', p_event_id: 'cf:' + await sha256Hex(bytes),
    p_type: isPay || isRefund ? type.toLowerCase().slice(0, 60) : 'unknown', p_detail: { event: type.slice(0, 60) } });
  if (rec?.duplicate) return reply({ duplicate: true });
  const finish = (outcome, ids = {}) => rpc(env, 'rt_finish_event', { p_id: rec.id, p_outcome: outcome,
    p_bill: ids.bill || null, p_payment: ids.payment || null, p_order: ids.order || null, p_refund: ids.refund || null });
  try {
    if (!isPay && !isRefund) { await finish('ignored'); return reply({ ignored: true }); }
    if (isPay) {
      const order = data.data?.order?.order_id;
      if (typeof order !== 'string' || !/^order_CF[0-9a-f]{32}A\d{1,4}$/.test(order)) { await finish('ignored'); return reply({ ignored: true }); }
      const result = await applyCashfreeOrder(env, order, 'cashfree_webhook', ctx, deps);
      await finish(result?.outcome || 'error', { bill: result?.bill_id, order });
      if (!result || result.outcome === 'unknown_order') return reply({ ignored: true });
      return reply({ ok: true, outcome: result.outcome });
    }
    const w = data.data?.refund;
    if (!cf.validRefund(w)) { await finish('ignored'); return reply({ ignored: true }); }
    const r = (await cf.orderRefunds(env, w.order_id)).find(x => String(x.cf_refund_id) === String(w.cf_refund_id));
    check(cf.validRefund(r), 'provider_unavailable', 503);
    const f = cf.refundFields(r);
    const result = await rpc(env, 'rt_apply_refund', { p_refund: f, p_notify: notificationCandidates(env) });
    await finish(result?.outcome || 'error', { bill: result?.bill_id, payment: f.payment_id, refund: f.id });
    if (result?.outcome === 'processed') deps.kick?.(ctx);
    return reply({ ok: true, outcome: result?.outcome });
  } catch (e) {
    try { await finish('error'); } catch {}
    throw e;
  }
}

// Apply a provider-fetched payment and map the result to an HTTP reply.
async function applyPayment(env, payment, source, ctx, deps, fields) {
  const result = await rpc(env, 'rt_apply_payment', { p_payment: fields(payment), p_source: source,
    p_notify: notificationCandidates(env) });
  if (['paid', 'failed'].includes(result?.outcome)) deps.kick?.(ctx);
  return result;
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
      } else if (b.state === 'pending' && b.order && /^order_CF/.test(b.order)) {
        const result = await applyCashfreeOrder(env, b.order, 'reconcile', ctx, deps);
        if (result?.outcome === 'paid') report.paid++;
      }
    } catch { report.errors++; }
  }
  return report;
}
