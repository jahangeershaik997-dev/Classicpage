// Shared HTTP helpers for the restaurant sandbox Worker. No secrets or personal data are ever logged.
export const TEST_LABEL = 'TEST — NO REAL PAYMENT';
export const MAX_BODY = 65536;

// Customer-facing messages. Codes are stable; text is what people read.
export const MESSAGES = {
  bad_request: 'Something in this request was not valid. Refresh the page and try again.',
  not_found: 'We could not find this bill. Please check the private link you received from the restaurant.',
  expired: 'This bill link has expired. Please ask the restaurant staff for a new link.',
  revoked: 'This bill has been cancelled by the restaurant. Please ask the staff for help.',
  paid: 'This bill is already paid.',
  busy: 'Your payment session is being prepared. Please wait a few seconds and try again.',
  provider_unavailable: 'The payment service did not respond. Nothing has been charged twice. Please wait a minute and check the payment status.',
  service_unavailable: 'The billing service is temporarily unavailable. Please try again in a minute.',
  verification_failed: 'We could not verify this payment. If money was debited, it will be confirmed automatically or refunded. Please contact the restaurant.',
  payment_mismatch: 'This payment does not match the bill. The restaurant has been alerted. Please contact the staff.',
  rate_limited: 'Too many attempts. Please wait a minute and try again.',
  forbidden: 'You do not have access to this action.',
  unauthorized: 'Please sign in again.',
  method_not_allowed: 'This action is not supported.',
  too_large: 'The request was too large.',
  not_configured: 'Online ordering is not available right now. Please try again later.',
  cash_too_low: 'Cash received is less than the bill total.',
  broadcast_limit: 'You already sent 3 updates today. Try again tomorrow.',
  whatsapp_not_ready: 'WhatsApp updates are not set up yet (AiSensy key and update campaign needed).',
  shop_closed: 'Sorry, we are not taking online orders right now. Please check back soon.',
  sold_out: 'Sorry, one of the items you chose is sold out. Please remove it and try again.',
  too_many_items: 'That is more items than we can take in one online order. Please reduce the quantity.',
  below_minimum: 'Your order is below the minimum order amount. Please add a little more.',
  invalid_address: 'Please enter your address (area and city).',
  invalid_customer: 'Please enter your name, a 10-digit mobile number and a valid email address.',
  invalid_item_or_quantity: 'Check the selected items and quantities (1–99, active items only).',
  duplicate_item: 'Each item can appear only once. Change its quantity instead.',
  invalid_discount: 'That discount is not available.',
  discount_minimum_not_met: 'The bill does not meet this discount’s minimum amount.',
  invalid_validity: 'Link validity must be between 5 minutes and 7 days.',
  not_revocable: 'Only unpaid, active bills can be cancelled.',
  not_reissuable: 'Only unpaid, active bills can get a new link.',
  not_retryable: 'Only failed notifications can be retried.',
  invalid_lines: 'Add between 1 and 50 items to the bill.',
  validation_failed: 'Some details are not valid. Please check the form.'
};

export class AppError extends Error {
  constructor(code, status = 400, detail) { super(code); this.code = code; this.status = status; this.detail = detail; }
}
export const fail = (code, status) => { throw new AppError(code, status); };
export const check = (ok, code = 'bad_request', status = 400) => { if (!ok) fail(code, status); };

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY'
};

export function reply(data, status = 200, extra = {}) {
  return Response.json(data, { status, headers: { ...SECURITY_HEADERS, ...extra } });
}

export function errorReply(e) {
  if (e instanceof AppError) {
    return reply({ error: e.code, message: e.detail || MESSAGES[e.code] || MESSAGES.bad_request }, e.status);
  }
  if (e instanceof SyntaxError) return reply({ error: 'bad_request', message: MESSAGES.bad_request }, 400);
  // Never log the error object: it could include provider responses. Log a fixed category only.
  console.error('restaurant: unexpected failure');
  return reply({ error: 'service_unavailable', message: MESSAGES.service_unavailable }, 503);
}

// fetch with a hard deadline. Timeouts surface as AppError(timeoutCode, 503).
export async function timedFetch(url, init, ms, timeoutCode = 'provider_unavailable') {
  try {
    // Workers' fetch has no redirect: 'error'; take redirects manually and refuse them.
    const response = await fetch(url, { redirect: 'manual', ...init, signal: AbortSignal.timeout(ms) });
    if (!init.redirect && response.status >= 300 && response.status < 400) throw new TypeError('redirect refused');
    return response;
  } catch (e) {
    // Name only (e.g. TimeoutError, TypeError): never the message, which can carry provider details.
    console.error('restaurant: outbound request failed', new URL(url).hostname, e?.name || 'Error');
    fail(timeoutCode, 503);
  }
}

export async function readBody(request, max = MAX_BODY) {
  check(Number(request.headers.get('content-length') || 0) <= max, 'too_large', 413);
  const bytes = new Uint8Array(await request.arrayBuffer());
  check(bytes.byteLength <= max, 'too_large', 413);
  return bytes;
}

export const parseJson = bytes => {
  const data = JSON.parse(new TextDecoder().decode(bytes));
  check(data && typeof data === 'object' && !Array.isArray(data));
  return data;
};

const enc = new TextEncoder();
export async function sha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', typeof text === 'string' ? enc.encode(text) : text);
  return [...new Uint8Array(d)].map(n => n.toString(16).padStart(2, '0')).join('');
}

// Constant-time HMAC-SHA256 verification of a hex signature.
export async function verifyHmac(secret, bytes, hex) {
  if (typeof hex !== 'string' || !/^[a-f0-9]{64}$/i.test(hex) || !secret) return false;
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const mac = Uint8Array.from(hex.match(/../g), p => parseInt(p, 16));
  return crypto.subtle.verify('HMAC', key, mac, typeof bytes === 'string' ? enc.encode(bytes) : bytes);
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
