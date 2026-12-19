import { AppError, MESSAGES, fail, timedFetch } from './http.js';
import { DB_TIMEOUT_MS } from './config.js';

// The Worker talks to the restaurant TEST database only through public.rt_* functions (PostgREST RPC).
// Tables are in a private schema that the Data API does not expose.
export async function rpc(env, fn, args = {}) {
  const response = await timedFetch(env.RESTAURANT_TEST_DB_URL + '/rest/v1/rpc/' + fn, {
    method: 'POST',
    headers: {
      apikey: env.RESTAURANT_TEST_DB_SECRET,
      // New-style sb_secret_ keys go in apikey only; a legacy JWT key is also sent as the bearer.
      ...(String(env.RESTAURANT_TEST_DB_SECRET).startsWith('eyJ') ? { Authorization: 'Bearer ' + env.RESTAURANT_TEST_DB_SECRET } : {}),
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify(args)
  }, DB_TIMEOUT_MS, 'service_unavailable');
  if (!response.ok) {
    let message = '';
    try { message = (await response.json())?.message || ''; } catch {}
    if (message === 'forbidden' || response.status === 403) fail('forbidden', 403);
    // Business-rule errors raised by the SQL functions are safe, known codes.
    if (MESSAGES[message] && response.status < 500) throw new AppError(message, message === 'not_found' ? 404 : 400);
    const ITEM_HELP = { sku: 'Item code: use small letters, numbers and dashes only (2-40), e.g. masala-tea.', name: 'Item name: 1 to 80 characters.',
      description: 'Description: at most 200 characters.', price_paise: 'Price must be more than 0.' };
    const itemField = /menu_items_(\w+?)_check/.exec(message)?.[1];
    if (itemField && ITEM_HELP[itemField]) throw new AppError('validation_failed', 400, ITEM_HELP[itemField]);
    if (/menu_items_sku_key|duplicate key.*sku/.test(message)) throw new AppError('validation_failed', 400, 'Another item already uses this item code. Pick a different code.');
    const field = /settings_(\w+?)_check/.exec(message)?.[1] || (/settings_check/.test(message) ? 'coupon_to' : '');
    if (field && FIELD_HELP[field]) throw new AppError('validation_failed', 400, FIELD_HELP[field]);
    if (response.status === 400 && /violates check constraint|invalid input|out of range|null value|syntax/i.test(message)) {
      fail('validation_failed', 400);
    }
    if (response.status === 409) fail('validation_failed', 409);
    console.error('restaurant: database call failed', fn, response.status, message.replace(/"[^"]*@[^"]*"/g, '"…"').slice(0, 160));
    fail('service_unavailable', 503);
  }
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

const FIELD_HELP = {
  phone: 'Phone: use digits only, 6–20 characters (spaces, +, - and brackets allowed).',
  support_email: 'Support email: enter a valid email address such as name@classicpage.in.',
  gstin: 'GSTIN: must be 15 characters (2 digits then 13 letters/digits), or leave it empty.',
  restaurant_name: 'Restaurant name: 2–120 characters.',
  legal_name: 'Legal name: up to 160 characters.', address: 'Address: up to 400 characters.',
  receipt_footer: 'Receipt footer: up to 400 characters.', about_text: 'About us: up to 1000 characters.',
  opening_hours: 'Opening hours: up to 200 characters.', offer_title: 'Offer title: up to 120 characters.',
  coupon_prefix: 'Coupon series letter: 1–3 letters (A–Z).', coupon_limit: 'Coupons in this series: 1 to 1,000,000.',
  bill_validity_minutes: 'Default link validity: 5 to 10080 minutes.',
  coupon_to: 'Coupons until (offer end) must be on or after the start date.'
};
