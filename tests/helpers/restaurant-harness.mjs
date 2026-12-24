// Test harness for the restaurant sandbox.
// - Database: a REAL local PostgreSQL with the real migrations, reached through a PostgREST-compatible
//   fetch shim (POST /rest/v1/rpc/<fn>). This exercises the actual SQL, locks and constraints.
// - Razorpay, Supabase Auth, Meta WhatsApp, Apps Script and SMTP are FAKES (mocked providers).
// Set RESTAURANT_TEST_PG (default postgres://postgres@localhost:54329/postgres). Tests skip if unreachable.
import pg from 'pg';
import { createHmac } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createApp } from '../../restaurant/app.js';

const ADMIN_URL = process.env.RESTAURANT_TEST_PG || 'postgres://postgres@localhost:54329/postgres';
const DB_NAME = 'restaurant_test_' + process.pid;
export const ORIGIN = 'https://restaurant-test.classicpage.in';
export const OWNER = '00000000-0000-4000-8000-0000000000aa';
export const STRANGER = '00000000-0000-4000-8000-0000000000bb';
export const sign = (secret, value) => createHmac('sha256', secret).update(value).digest('hex');

let pool, available;
export async function database() {
  if (available !== undefined) return available;
  try {
    const admin = new pg.Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 2000 });
    await admin.connect();
    await admin.query(`drop database if exists ${DB_NAME}`);
    await admin.query(`create database ${DB_NAME}`);
    for (const r of ['anon', 'authenticated', 'service_role']) {
      await admin.query(`do $$ begin create role ${r} nologin; exception when duplicate_object then null; end $$`);
    }
    await admin.end();
    const url = new URL(ADMIN_URL); url.pathname = '/' + DB_NAME;
    pool = new pg.Pool({ connectionString: url.href, max: 12 });
    const dir = new URL('../../restaurant/migrations/', import.meta.url);
    for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) await pool.query(readFileSync(new URL(f, dir), 'utf8'));
    process.on('exit', () => {});
    available = true;
  } catch (e) {
    available = false;
    if (process.env.RESTAURANT_TEST_REQUIRE_DB) throw e;   // CI: a missing database must fail the run, not skip it
    console.log('# PostgreSQL unavailable, database-backed tests skipped:', e.code || e.message);
  }
  return available;
}
export async function closeDatabase() {
  if (!pool) return;
  await pool.end();
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect(); await admin.query(`drop database if exists ${DB_NAME}`); await admin.end();
}
export const sql = (text, params) => pool.query(text, params);

// PostgREST-like RPC: named arguments, JSON result, Postgres errors mapped like PostgREST does.
async function rpcShim(fn, args, asRole = 'service_role') {
  if (!/^rt_[a-z_]+$/.test(fn)) return Response.json({ message: 'not found' }, { status: 404 });
  const keys = Object.keys(args);
  const params = keys.map(k => args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k]);
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(`set local role ${asRole}`);
    const r = await client.query(`select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`, params);
    await client.query('commit');
    const v = r.rows[0].r;
    return new Response(v === null || v === '' ? 'null' : JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
  } catch (e) {
    await client.query('rollback').catch(() => {});
    const status = e.code === '42501' ? 403 : e.code === '23505' ? 409 : e.code?.startsWith('22') || e.code?.startsWith('23') || e.code === 'P0001' ? 400 : 500;
    return Response.json({ code: e.code, message: e.message }, { status });
  } finally { client.release(); }
}

export async function setup(overrides = {}) {
  await sql(`truncate restaurant.notifications, restaurant.events, restaurant.refunds, restaurant.payments, restaurant.bill_items,
    restaurant.bills, restaurant.menu_items, restaurant.categories, restaurant.tax_components, restaurant.discounts,
    restaurant.consents, restaurant.staff restart identity cascade`);
  await sql('truncate restaurant.coupons'); await sql(`update restaurant.settings set coupon_prefix='A', coupon_limit=10000, coupon_from=null, coupon_to=null`);
  await sql(`update restaurant.settings set restaurant_name='Sandbox Kitchen', support_email='help@example.org', bill_validity_minutes=120`);
  await sql(`insert into restaurant.staff values ($1,'owner@example.org','Owner','owner',true)`, [OWNER]);
  // The real seed migration: 1 Chicken, 2 Paneer, 3 Veg Rice Bowl (INR 450, tax-inclusive) + automatic 10% on 3+ bowls.
  await sql(readFileSync(new URL('../../restaurant/migrations/20261218000300_restaurant_seed_rice_bowls.sql', import.meta.url), 'utf8'));
  // Test-only tax configuration (not a real rate assumption): 2.5% + 2.5%, included in prices.
  await sql(`insert into restaurant.tax_components(code,name,rate_bp,sort) values ('CGST','CGST',250,1),('SGST','SGST',250,2)`);

  const env = {
    CASHFREE_MODE: 'test', CASHFREE_APP_ID: 'TEST1234567890abcdef', CASHFREE_SECRET_KEY: 'cfsk_ma_test_' + crypto.randomUUID().replace(/-/g, ''),
    RESTAURANT_TEST_DB_URL: 'https://sandbox.supabase.co',
    RESTAURANT_TEST_DB_SECRET: 'db-secret-' + crypto.randomUUID(), RESTAURANT_TEST_DB_PUBLISHABLE_KEY: 'sb_publishable_fixture',
    ALLOWED_HOSTS: 'restaurant-test.classicpage.in', SMTP_USERNAME: 'sheshu@classicpage.in', SMTP_PASSWORD: 'x',
    ...overrides
  };
  const limits = {};
  const limiter = max => ({ limit: async ({ key }) => ({ success: (limits[key] = (limits[key] || 0) + 1) <= max }) });
  env.RL_CUSTOMER ??= limiter(overrides.customerLimit || 1000);
  env.RL_ADMIN ??= limiter(1000);

  const sent = { mail: [], wa: [], sheets: [] };
  const cfm = { orders: new Map(), payments: new Map(), refunds: new Map(), calls: [], fail: {}, n: 0 };
  // cfm.pay(order, 'SUCCESS' | 'FAILED' | 'USER_DROPPED' | 'PENDING', amountRupees?, extra?) -> payment (p.id is our pay_CF id)
  cfm.pay = (order, status = 'SUCCESS', amount, extra = {}) => { const p = { cf_payment_id: 5000 + (++cfm.n), order_id: order, payment_status: status,
    payment_amount: amount ?? cfm.orders.get(order).order_amount, payment_currency: 'INR', payment_group: 'upi', ...extra };
    Object.defineProperty(p, 'id', { get: () => 'pay_CF' + p.cf_payment_id });
    cfm.payments.set(order, [...(cfm.payments.get(order) || []), p]); return p; };
  cfm.refund = (p, rupees, status = 'SUCCESS') => { const r = { cf_refund_id: 900 + (++cfm.n), refund_id: 'r' + cfm.n, cf_payment_id: p.cf_payment_id,
    order_id: p.order_id, refund_amount: rupees, refund_status: status };
    cfm.refunds.set(p.order_id, [...(cfm.refunds.get(p.order_id) || []).filter(x => x.cf_refund_id !== r.cf_refund_id), r]); return r; };
  const db = { fail: null };
  const tokens = { 'owner-access-token-0123456789': OWNER, 'stranger-access-token-0123456789': STRANGER };

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (url.origin === env.RESTAURANT_TEST_DB_URL) {
      if (url.pathname === '/auth/v1/user') {
        const id = tokens[(init.headers?.Authorization || '').slice(7)];
        return id ? Response.json({ id, email: 'x@example.org' }) : Response.json({ msg: 'bad jwt' }, { status: 401 });
      }
      if (db.fail === 'timeout') throw new DOMException('timeout', 'TimeoutError');
      if (db.fail === 'error') return Response.json({ message: 'boom' }, { status: 500 });
      if (init.headers?.apikey !== env.RESTAURANT_TEST_DB_SECRET) return Response.json({ message: 'bad key' }, { status: 401 });
      return rpcShim(url.pathname.split('/').pop(), body || {});
    }
    if (url.origin === 'https://sandbox.cashfree.com' || url.origin === 'https://api.cashfree.com') {
      if (url.origin !== 'https://sandbox.cashfree.com') throw new Error('LIVE CASHFREE USED IN TEST');
      if (init.headers?.['x-client-secret'] !== env.CASHFREE_SECRET_KEY || init.headers?.['x-api-version'] !== '2023-08-01') return Response.json({ code: 'auth' }, { status: 401 });
      const path = url.pathname.replace('/pg/', ''); cfm.calls.push(method + ' ' + path);
      const mode = cfm.fail[method + ' ' + path.split('/')[0]];
      if (mode === 'timeout') throw new DOMException('timeout', 'TimeoutError');
      if (method === 'POST' && path === 'orders') {
        if (cfm.orders.has(body.order_id)) return Response.json({ code: 'order_already_exists' }, { status: 409 });
        const o = { order_id: body.order_id, order_amount: body.order_amount, order_currency: body.order_currency, order_status: 'ACTIVE',
          payment_session_id: 'session_' + body.order_id, customer_details: body.customer_details, order_meta: body.order_meta };
        cfm.orders.set(o.order_id, o);
        if (mode === 'ambiguous') throw new DOMException('timeout', 'TimeoutError'); // created, but the reply was lost
        return Response.json(o);
      }
      let m;
      if ((m = path.match(/^orders\/([\w]+)$/))) return cfm.orders.has(m[1]) ? Response.json(cfm.orders.get(m[1])) : Response.json({}, { status: 404 });
      if ((m = path.match(/^orders\/([\w]+)\/payments$/))) return Response.json(cfm.payments.get(m[1]) || []);
      if ((m = path.match(/^orders\/([\w]+)\/refunds$/))) return Response.json(cfm.refunds.get(m[1]) || []);
      return Response.json({}, { status: 400 });
    }
    if (url.hostname === 'graph.facebook.com') {
      sent.wa.push(body);
      return Response.json({ messages: [{ id: 'wamid.' + sent.wa.length }] });
    }
    if (url.hostname === 'script.google.com') { sent.sheets.push(body); return Response.json({ ok: true }); }
    if (url.hostname === 'backend.aisensy.com') { (sent.aisensy ||= []).push(body); return Response.json({ submitted_message_id: 'ais-' + sent.aisensy.length }); }
    throw new Error('Unexpected network call: ' + url.origin);
  };

  let mailResult = 'accepted';
  const app = createApp({ sendMail: async (_env, m) => { sent.mail.push(m); return typeof mailResult === 'function' ? mailResult() : mailResult; } });
  const jobs = [];
  const ctx = { waitUntil: p => jobs.push(p) };
  const settle = async () => { while (jobs.length) await jobs.shift(); };

  async function request(path, { method = 'POST', body, headers = {}, raw, cf } = {}) {
    const h = { origin: ORIGIN, 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9', ...headers };
    for (const k of Object.keys(h)) if (h[k] === null) delete h[k];
    const req = new Request(ORIGIN + path, { method, headers: h, body: method === 'GET' ? undefined : raw ?? JSON.stringify(body ?? {}) });
    if (cf) Object.defineProperty(req, 'cf', { value: cf });
    const res = await app.fetch(req, env, ctx);
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = { text }; }
    return { code: res.status, headers: res.headers, ...json };
  }
  const adminCall = (route, body, method = body === undefined ? 'GET' : 'POST', token = 'owner-access-token-0123456789') =>
    request('/api/restaurant/admin/' + route, { method, body, headers: { authorization: 'Bearer ' + token } });
  async function issue(lines = [{ item_id: 1, qty: 2 }, { item_id: 2, qty: 4 }], extra = {}) {
    const r = await adminCall('bills', { lines, ...extra });
    if (r.code !== 201) throw new Error('issue failed ' + JSON.stringify(r));
    return r;
  }
  const customer = (path, token, fields = {}) => request('/api/' + path, { body: { token, ...fields } });
  const start = token => customer('restaurant/pay/start', token);
  const verify = token => customer('restaurant/pay/verify', token);
  // Signed Cashfree webhook. type: PAYMENT_SUCCESS_WEBHOOK | PAYMENT_FAILED_WEBHOOK | PAYMENT_USER_DROPPED_WEBHOOK | REFUND_STATUS_WEBHOOK
  async function hook(type, data, { tamper = false, ts = String(Math.floor(Date.now() / 1000)), secret } = {}) {
    const raw = JSON.stringify({ type, data, event_time: new Date(Number(ts) * 1000).toISOString() });
    return request('/api/restaurant/cashfree/webhook', { raw: raw + (tamper ? ' ' : ''), headers: { origin: null, 'x-webhook-timestamp': ts,
      'x-webhook-signature': createHmac('sha256', secret || env.CASHFREE_SECRET_KEY || 'unset').update(ts + raw).digest('base64') } });
  }
  const payHook = (p, type = 'PAYMENT_SUCCESS_WEBHOOK') => hook(type, { order: { order_id: p.order_id }, payment: { cf_payment_id: p.cf_payment_id } });
  const refundHook = r => hook('REFUND_STATUS_WEBHOOK', { refund: { cf_refund_id: r.cf_refund_id, cf_payment_id: r.cf_payment_id, order_id: r.order_id } });
  const bill = async token => (await sql(`select * from restaurant.bills where token_hash = encode(sha256(convert_to($1,'UTF8')),'hex')`, [token])).rows[0];
  return { app, env, ctx, settle, request, adminCall, issue, customer, start, verify, hook, payHook, refundHook, cfm, sent, db, bill,
    setMail: v => { mailResult = v; }, scheduled: () => app.scheduled({}, env, ctx) };
}
