import { check, fail } from './http.js';

export const LOCK_SECONDS = 45;          // order-creation lock lifetime (> provider timeout + DB time)
export const PROVIDER_TIMEOUT_MS = 10000;
export const DB_TIMEOUT_MS = 8000;
export const SEND_TIMEOUT_MS = 15000;

// RAZORPAY_MODE ("test" or "live") must match the key: a test key can never run as live, or the reverse.
// Which payment gateway takes customer payments: 'cashfree' or (default) 'razorpay'.
export const paymentProvider = env => env.PAYMENT_PROVIDER === 'cashfree' ? 'cashfree' : 'razorpay';
export const paymentMode = env => paymentProvider(env) === 'cashfree' ? (env.CASHFREE_MODE === 'live' ? 'live' : 'test')
  : env.RAZORPAY_MODE === 'live' ? 'live' : 'test';

// Test keys only work in test mode and live keys only in live mode, so a mix-up cannot take real money by accident.
export function cashfreeConfigured(env) {
  const mode = env.CASHFREE_MODE;
  return (mode === 'test' || mode === 'live') && typeof env.CASHFREE_APP_ID === 'string' && /^[A-Za-z0-9]{10,80}$/.test(env.CASHFREE_APP_ID) &&
    typeof env.CASHFREE_SECRET_KEY === 'string' && env.CASHFREE_SECRET_KEY.startsWith(mode === 'live' ? 'cfsk_ma_prod_' : 'cfsk_ma_test_') &&
    env.CASHFREE_SECRET_KEY.length >= 24;
}

export function requirePaymentConfig(env) {
  if (paymentProvider(env) === 'cashfree') { if (!(cashfreeConfigured(env) && requireDbConfig(env, false))) fail('not_configured', 503); return; }
  const mode = env.RAZORPAY_MODE;
  const ok = (mode === 'test' || mode === 'live') &&
    new RegExp('^rzp_' + mode + '_[A-Za-z0-9]+$').test(env.RAZORPAY_KEY_ID || '') &&
    typeof env.RAZORPAY_KEY_SECRET === 'string' && env.RAZORPAY_KEY_SECRET.length >= 8 &&
    typeof env.RAZORPAY_WEBHOOK_SECRET === 'string' && env.RAZORPAY_WEBHOOK_SECRET.length >= 8 &&
    env.RAZORPAY_KEY_SECRET !== env.RAZORPAY_WEBHOOK_SECRET &&
    requireDbConfig(env, false);
  if (!ok) fail('not_configured', 503);
}

export function requireDbConfig(env, raise = true) {
  const ok = /^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(env.RESTAURANT_TEST_DB_URL || '') &&
    typeof env.RESTAURANT_TEST_DB_SECRET === 'string' && env.RESTAURANT_TEST_DB_SECRET.length >= 16 &&
    // Hard stop: never point the sandbox at the production Classic Page project.
    !(env.PRODUCTION_SUPABASE_URL && env.RESTAURANT_TEST_DB_URL === env.PRODUCTION_SUPABASE_URL);
  if (!ok && raise) fail('not_configured', 503);
  return ok;
}

export function allowedHosts(env) {
  return String(env.ALLOWED_HOSTS || 'restaurant-test.classicpage.in').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

// Requests are served only on the sandbox host(s). Browser API calls must come from the same origin.
export function checkHost(url, env) {
  check(allowedHosts(env).includes(url.hostname.toLowerCase()), 'forbidden', 403);
}
export function checkOrigin(request, url) {
  check(request.headers.get('origin') === url.origin, 'forbidden', 403);
}
export function checkJson(request) {
  check((request.headers.get('content-type') || '').toLowerCase().startsWith('application/json'), 'bad_request', 415);
}

// Cloudflare Workers Rate Limiting bindings. Missing binding = refuse (fail closed).
export async function rateLimit(binding, key) {
  if (!binding || typeof binding.limit !== 'function') fail('not_configured', 503);
  let outcome;
  try { outcome = await binding.limit({ key }); } catch { fail('service_unavailable', 503); }
  if (!outcome?.success) fail('rate_limited', 429);
}

const EMAIL = /^[a-z0-9_+.%'-]+@[a-z0-9.-]+\.[a-z]{2,63}$/i;
const PHONE = /^[1-9]\d{7,14}$/;
export const validEmail = v => typeof v === 'string' && v.length <= 160 && EMAIL.test(v) && !v.includes('..');

// Notification candidates come ONLY from explicitly allowlisted Worker configuration.
// WhatsApp also requires a matching *_CONSENT variable here AND an active consent record in the database.
// NOTIFICATIONS=enabled (live use): each paid order's own customer email ('@customer', resolved in the database)
// and the owner mailbox in OWNER_EMAIL.
export function notificationCandidates(env) {
  const out = [];
  if (env.NOTIFICATIONS === 'enabled' && emailConfigured(env)) {
    out.push({ channel: 'email', role: 'customer', recipient: '@customer' });
    const owner = String(env.OWNER_EMAIL || '').trim().toLowerCase();
    if (validEmail(owner)) out.push({ channel: 'email', role: 'owner', recipient: owner });
  }
  if (env.TEST_NOTIFICATIONS === 'enabled') {
    for (const role of ['customer', 'owner']) {
      const R = role.toUpperCase();
      const email = String(env[`TEST_${R}_EMAIL`] || '').trim().toLowerCase();
      if (validEmail(email)) out.push({ channel: 'email', role, recipient: email });
      const phone = String(env[`TEST_${R}_WHATSAPP`] || '').trim();
      if (PHONE.test(phone) && env[`TEST_${R}_WHATSAPP_CONSENT`] === phone && whatsappConfigured(env)) {
        out.push({ channel: 'whatsapp', role, recipient: phone });
      }
    }
  }
  if (env.NOTIFICATIONS === 'enabled' && aisensyConfigured(env)) out.push({ channel: 'whatsapp', role: 'customer', recipient: '@customer_whatsapp' });
  if (sheetsConfigured(env)) out.push({ channel: 'sheets', role: 'report', recipient: 'restaurant-test-sheet' });
  return out;
}

// Re-checked at send time, so disabling a channel or removing a recipient stops pending sends.
export function stillAllowed(env, n) {
  if (n.channel === 'email' && n.role === 'customer' && env.NOTIFICATIONS === 'enabled' && emailConfigured(env) &&
      validEmail(n.recipient)) return true; // resolved in the database from the bill's own customer email
  if (n.channel === 'whatsapp' && n.role === 'customer' && env.NOTIFICATIONS === 'enabled' && aisensyConfigured(env) &&
      /^91[6-9]\d{9}$/.test(n.recipient)) return true; // the bill's own customer mobile, with recorded consent
  return notificationCandidates(env).some(c => c.channel === n.channel && c.role === n.role && c.recipient === n.recipient);
}

export function whatsappConfigured(env) {
  return !!(env.WA_TOKEN && /^\d+$/.test(env.WA_PHONE_ID || '') && /^v\d+\.\d+$/.test(env.WA_VERSION || '') &&
    /^[a-z0-9_]{1,512}$/.test(env.WA_APPROVED_TEMPLATE || '') && /^[a-z]{2,3}(_[A-Z]{2})?$/.test(env.WA_LANGUAGE || ''));
}
export function sheetsConfigured(env) {
  return /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(env.RESTAURANT_SHEETS_WEBHOOK_URL || '') &&
    typeof env.RESTAURANT_SHEETS_WEBHOOK_SECRET === 'string' && env.RESTAURANT_SHEETS_WEBHOOK_SECRET.length >= 16 &&
    env.RESTAURANT_SHEETS_WEBHOOK_URL !== env.SHEETS_WEBHOOK_URL; // never the production reporting webhook
}

export const emailConfigured = env => validEmail(String(env.SMTP_USERNAME || '')) && typeof env.SMTP_PASSWORD === 'string' && env.SMTP_PASSWORD.length > 0;

// WhatsApp receipts through AiSensy: API key (secret) + the API campaign linked to the approved template.
export function aisensyConfigured(env) {
  return typeof env.AISENSY_API_KEY === 'string' && env.AISENSY_API_KEY.length >= 20 && /^[\w-]{1,100}$/.test(env.AISENSY_CAMPAIGN || '');
}
