import { check, fail, timedFetch } from './http.js';
import { PROVIDER_TIMEOUT_MS } from './config.js';

// Minimal Razorpay REST client. Test keys only (enforced by requirePaymentConfig before any call).
async function call(env, method, path, body) {
  const response = await timedFetch('https://api.razorpay.com/v1/' + path, {
    method,
    headers: {
      Authorization: 'Basic ' + btoa(env.RAZORPAY_KEY_ID + ':' + env.RAZORPAY_KEY_SECRET),
      'Content-Type': 'application/json'
    },
    body: body && JSON.stringify(body)
  }, PROVIDER_TIMEOUT_MS, 'provider_unavailable');
  if (response.status === 404) return null;
  if (!response.ok) fail('provider_unavailable', 503);
  try { return await response.json(); } catch { fail('provider_unavailable', 503); }
}

export async function createOrder(env, bill) {
  const order = await call(env, 'POST', 'orders', {
    amount: bill.amount_paise, currency: 'INR', receipt: bill.id,
    notes: { restaurant_test_bill: bill.id, purpose: 'restaurant food and beverage bill (TEST)' },
    partial_payment: false
  });
  check(order && /^order_[A-Za-z0-9]+$/.test(order.id) && order.amount === bill.amount_paise &&
    order.currency === 'INR' && order.receipt === bill.id, 'provider_unavailable', 502);
  return order;
}

// Orders created for this bill (receipt = bill UUID). Used to recover after timeouts.
export async function ordersForBill(env, billId) {
  const list = await call(env, 'GET', 'orders?count=20&receipt=' + encodeURIComponent(billId));
  check(list && Array.isArray(list.items), 'provider_unavailable', 502);
  return list.items.filter(o => o.receipt === billId && /^order_[A-Za-z0-9]+$/.test(o.id))
    .sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
}

export async function fetchPayment(env, id) {
  check(/^pay_[A-Za-z0-9]+$/.test(id));
  const p = await call(env, 'GET', 'payments/' + id);
  check(p && p.id === id, 'verification_failed', 409);
  return p;
}

export async function orderPayments(env, orderId) {
  check(/^order_[A-Za-z0-9]+$/.test(orderId));
  const list = await call(env, 'GET', 'orders/' + orderId + '/payments');
  return Array.isArray(list?.items) ? list.items : [];
}

export async function fetchRefund(env, id) {
  check(/^rfnd_[A-Za-z0-9]+$/.test(id));
  const r = await call(env, 'GET', 'refunds/' + id);
  check(r && r.id === id, 'provider_unavailable', 502);
  return r;
}

// Only the fields the database needs. Card, contact and email details are never stored.
export const paymentFields = p => ({
  id: p.id, order_id: p.order_id, amount: p.amount, currency: p.currency, status: p.status,
  captured: p.captured === true, method: typeof p.method === 'string' ? p.method : null,
  amount_refunded: Number.isInteger(p.amount_refunded) ? p.amount_refunded : 0,
  error_code: p.error_code || null, error_reason: p.error_reason || null, error_description: p.error_description || null
});
export const refundFields = r => ({ id: r.id, payment_id: r.payment_id, amount: r.amount, status: r.status });
