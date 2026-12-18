// Production CustomerVault (worker.js) PIN/OTP secret separation (audit E1). Pure unit test, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../worker.js', import.meta.url), 'utf8').replace(/^import \{ connect \} from "cloudflare:sockets";$/m, 'const connect = () => { throw Error("no sockets in tests"); };');
const { CustomerVault } = await import('data:text/javascript,' + encodeURIComponent(src));

function vault(env) {
  const data = new Map();
  const storage = { get: async k => Array.isArray(k) ? new Map(k.map(x => [x, data.get(x)])) : structuredClone(data.get(k)),
    put: async (k, v) => { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) data.set(a, b); else data.set(k, structuredClone(v)); } };
  const v = new CustomerVault({ storage, blockConcurrencyWhile: f => f() }, env);
  return { v, data, call: b => v.handle(b) };
}
const id = 'a'.repeat(64), mobile = '9876543210';

test('legacy PINs keep working after CUSTOMER_AUTH_SECRET is added, upgrade to v2, survive Supabase key rotation', async () => {
  const env = { SUPABASE_SECRET_KEY: 'legacy-supabase-key' };
  const { call, data } = vault(env);
  const { code } = await call({ action: 'request', id });
  const first = await call({ action: 'verify', id, mobile, pin: '1234', code });
  assert.ok(first.device);
  assert.equal(data.get('auth').pinKey, 'legacy');
  env.CUSTOMER_AUTH_SECRET = 'c'.repeat(40);                       // deploy with the new secret
  assert.ok((await call({ action: 'login', id, mobile, pin: '1234', token: first.device })).session);
  assert.equal(data.get('auth').pinKey, 'v2');                     // upgraded transparently
  env.SUPABASE_SECRET_KEY = 'rotated-supabase-key';                // rotating the Supabase key no longer breaks PINs
  assert.ok((await call({ action: 'login', id, mobile, pin: '1234', token: first.device })).session);
  assert.match((await call({ action: 'login', id, mobile, pin: '9999', token: first.device })).error, /PIN/);
});

test('OTP issued before the secret change still verifies; new OTPs use v2', async () => {
  const env = { SUPABASE_SECRET_KEY: 'legacy-supabase-key' };
  const { call, data } = vault(env);
  const { code } = await call({ action: 'request', id });
  env.CUSTOMER_AUTH_SECRET = 'd'.repeat(40);
  assert.ok((await call({ action: 'verify', id, mobile, pin: '4321', code })).session);
  assert.equal(data.get('auth').pinKey, 'v2');
  const bad = await call({ action: 'verify', id, mobile, pin: '4321', code: '000000' });
  assert.match(bad.error, /Request a new email code/);
});
