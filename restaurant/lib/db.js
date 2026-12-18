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
    if (response.status === 400 && /violates check constraint|invalid input|out of range|null value/i.test(message)) {
      fail('validation_failed', 400);
    }
    if (response.status === 409) fail('validation_failed', 409);
    console.error('restaurant: database call failed', fn, response.status);
    fail('service_unavailable', 503);
  }
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}
