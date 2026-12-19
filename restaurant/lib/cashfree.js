import { check, fail, timedFetch } from './http.js';
import { PROVIDER_TIMEOUT_MS } from './config.js';

// Minimal Cashfree Payment Gateway client (API version 2023-08-01).
// Order and payment ids are mapped into the same shapes the database already uses for every provider:
//   Cashfree order_id  = "order_CF<bill uuid hex>A<attempt>"  (we choose it, so retries find the same order)
//   payment id         = "pay_CF<cf_payment_id>"
//   refund id          = "rfnd_CF<cf_refund_id>"
const API_VERSION = '2023-08-01';
export const cashfreeMode = env => env.CASHFREE_MODE === 'live' ? 'live' : 'test';
const base = env => cashfreeMode(env) === 'live' ? 'https://api.cashfree.com/pg/' : 'https://sandbox.cashfree.com/pg/';

async function call(env, method, path, body) {
  const response = await timedFetch(base(env) + path, {
    method,
    headers: { 'x-client-id': env.CASHFREE_APP_ID, 'x-client-secret': env.CASHFREE_SECRET_KEY,
      'x-api-version': API_VERSION, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body && JSON.stringify(body)
  }, PROVIDER_TIMEOUT_MS, 'provider_unavailable');
  if (response.status === 404) return null;
  const data = await response.json().catch(() => null);
  if (response.status === 409 && method === 'POST') return { conflict: true };
  if (!response.ok) {
    console.error('restaurant: cashfree call failed', path.split('/')[0], response.status, String(data?.code || data?.type || '').slice(0, 60));
    fail('provider_unavailable', 503);
  }
  return data;
}

export const orderIdFor = (billId, attempt) => 'order_CF' + String(billId).replace(/-/g, '') + 'A' + Number(attempt);
const paise = rupees => Math.round(Number(rupees) * 100);
const ORDER = /^order_CF[0-9a-f]{32}A\d{1,4}$/;

export async function getOrder(env, orderId) {
  check(ORDER.test(orderId), 'verification_failed', 400);
  const o = await call(env, 'GET', 'orders/' + orderId);
  return o && o.order_id === orderId ? o : null;
}

// Create (or, after a timeout, find) the Cashfree order for this bill attempt.
export async function createOrder(env, bill, contact, returnUrl) {
  const id = orderIdFor(bill.id, bill.attempt);
  const phone = /^[6-9]\d{9}$/.test(contact?.phone || '') ? contact.phone : '9999999999'; // Cashfree requires a phone; walk-in bills have none
  let o = await call(env, 'POST', 'orders', {
    order_id: id, order_amount: bill.amount_paise / 100, order_currency: 'INR',
    customer_details: { customer_id: 'cust_' + (contact?.phone || String(bill.id).slice(0, 8)), customer_phone: phone,
      ...(contact?.name ? { customer_name: String(contact.name).slice(0, 80) } : {}),
      ...(contact?.email ? { customer_email: contact.email } : {}) },
    order_meta: { return_url: returnUrl },
    order_note: 'Restaurant food bill', order_tags: { restaurant_bill: String(bill.id) }
  });
  if (!o || o.conflict) o = await getOrder(env, id);
  check(o && o.order_id === id && paise(o.order_amount) === bill.amount_paise && o.order_currency === 'INR' &&
    typeof o.payment_session_id === 'string', 'provider_unavailable', 502);
  return o;
}

export async function orderPayments(env, orderId) {
  check(ORDER.test(orderId), 'verification_failed', 400);
  const list = await call(env, 'GET', 'orders/' + orderId + '/payments');
  return Array.isArray(list) ? list.filter(p => p.order_id === orderId) : [];
}

export async function orderRefunds(env, orderId) {
  check(ORDER.test(orderId), 'verification_failed', 400);
  const list = await call(env, 'GET', 'orders/' + orderId + '/refunds');
  return Array.isArray(list) ? list.filter(r => r.order_id === orderId) : [];
}

const STATUS = { SUCCESS: 'captured', FAILED: 'failed', USER_DROPPED: 'failed', CANCELLED: 'failed', VOID: 'failed' };
// Only the fields the database needs, in the same shape as every provider. No card or contact details.
export const paymentFields = p => ({
  id: 'pay_CF' + String(p.cf_payment_id).replace(/\D/g, ''), order_id: p.order_id, amount: paise(p.payment_amount),
  currency: p.payment_currency || 'INR', status: STATUS[p.payment_status] || 'created', captured: p.payment_status === 'SUCCESS',
  method: typeof p.payment_group === 'string' ? p.payment_group.slice(0, 20) : null, amount_refunded: 0,
  error_code: p.error_details?.error_code || null, error_reason: p.error_details?.error_reason || null,
  error_description: p.error_details?.error_description || (p.payment_status === 'USER_DROPPED' ? 'Payment cancelled by customer' : null)
});
export const refundFields = r => ({ id: 'rfnd_CF' + String(r.cf_refund_id).replace(/\D/g, ''), payment_id: 'pay_CF' + String(r.cf_payment_id).replace(/\D/g, ''),
  amount: paise(r.refund_amount), status: r.refund_status === 'SUCCESS' ? 'processed' : ['CANCELLED', 'FAILED'].includes(r.refund_status) ? 'failed' : 'pending' });
export const validPayment = p => p && /^\d{1,30}$/.test(String(p.cf_payment_id)) && ORDER.test(p.order_id || '');
export const validRefund = r => r && /^\d{1,30}$/.test(String(r.cf_refund_id)) && /^\d{1,30}$/.test(String(r.cf_payment_id)) && ORDER.test(r.order_id || '');

// Webhook signature: base64(HMAC-SHA256(secret key, timestamp + raw body)).
export async function verifySignature(env, bytes, timestamp, signature) {
  if (!timestamp || !signature || !/^\d{10,13}$/.test(timestamp)) return false;
  const ms = timestamp.length > 10 ? Number(timestamp) : Number(timestamp) * 1000;
  if (Math.abs(Date.now() - ms) > 15 * 60 * 1000) return false; // reject stale replays
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.CASHFREE_SECRET_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const msg = new Uint8Array([...new TextEncoder().encode(timestamp), ...new Uint8Array(bytes)]);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const expected = btoa(String.fromCharCode(...mac));
  if (expected.length !== signature.length) return false;
  let diff = 0; for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}
