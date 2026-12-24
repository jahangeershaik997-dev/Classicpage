// Restaurant sandbox tests. Database: REAL local PostgreSQL + real migrations (via PostgREST-style shim).
// Cashfree, Supabase Auth, WhatsApp, Apps Script and SMTP: MOCKED. No real network call is possible:
// the harness throws on any unexpected host. These are NOT Cashfree sandbox integration tests.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { database, closeDatabase, setup, sql, OWNER } from './helpers/restaurant-harness.mjs';

let ok = false;
before(async () => { ok = await database(); });
after(closeDatabase);
const t = (name, fn) => test(name, async s => { if (!ok) return s.skip('PostgreSQL unavailable'); await fn(); });

async function openCheckout(h, lines) {
  const b = await h.issue(lines);
  const order = await h.start(b.token);
  assert.equal(order.code, 200, JSON.stringify(order));
  return { b, order };
}

t('rice bowl pricing: INR 450 tax-inclusive, automatic 10% from three bowls (mixed), expected totals', async () => {
  const h = await setup();
  const expected = { 1: 45000, 2: 90000, 3: 121500, 4: 162000, 5: 202500, 10: 405000 };
  for (const [qty, total] of Object.entries(expected)) {
    assert.equal((await h.issue([{ item_id: 3, qty: Number(qty) }])).amount_paise, total, qty + ' bowls');
  }
  const two = await h.customer('restaurant/bill', (await h.issue([{ item_id: 1, qty: 1 }, { item_id: 2, qty: 1 }])).token);
  assert.equal(two.discount, 0); assert.equal(two.amount_paise, 90000);
  const b = await h.issue([{ item_id: 1, qty: 1 }, { item_id: 2, qty: 1 }, { item_id: 3, qty: 1 }]);
  assert.equal(b.amount_paise, 121500);
  const view = await h.customer('restaurant/bill', b.token);
  assert.equal(view.subtotal, 135000); assert.equal(view.discount, 13500); assert.equal(view.tax, 5786);
  assert.equal(view.tax_inclusive, true); assert.equal(view.discount_name, '10% off on 3 or more bowls');
  assert.deepEqual(view.items.map(i => [i.name, i.unit, i.qty]), [['Chicken Rice Bowl', 45000, 1], ['Paneer Rice Bowl', 45000, 1], ['Veg Rice Bowl', 45000, 1]]);
  assert.deepEqual(view.tax_lines.map(x => [x.code, x.amount]), [['CGST', 2893], ['SGST', 2893]]);
  assert.equal(view.restaurant.name, 'Sandbox Kitchen'); assert.match(view.number, /^CP-\d+$/);
  assert.equal(view.token_hash, undefined); assert.equal(view.id, undefined);
  const order = await h.customer('restaurant/pay/start', b.token, { amount: 1, amount_paise: 1, currency: 'USD' });
  assert.equal(h.cfm.orders.get(order.order).order_amount, 1215);   // rupees, from the bill, never from the browser
  assert.equal(h.cfm.orders.get(order.order).order_currency, 'INR');
});

t('valid successful payment via verify, then duplicate webhook is idempotent', async () => {
  const h = await setup({ TEST_NOTIFICATIONS: 'enabled', TEST_CUSTOMER_EMAIL: 'buyer@example.org', TEST_OWNER_EMAIL: 'owner@example.org' });
  const { b, order } = await openCheckout(h);
  const p = h.cfm.pay(order.order);
  const r = await h.verify(b.token);
  assert.equal(r.state, 'paid');
  const ts = String(Math.floor(Date.now() / 1000));
  const hook1 = await h.hook('PAYMENT_SUCCESS_WEBHOOK', { order: { order_id: p.order_id } }, { ts });
  const hook2 = await h.hook('PAYMENT_SUCCESS_WEBHOOK', { order: { order_id: p.order_id } }, { ts });
  assert.equal(hook1.outcome, 'already_paid'); assert.equal(hook2.duplicate, true);
  await h.settle();
  assert.equal(h.sent.mail.length, 2);
  assert.match(h.sent.mail[0].text, /TEST — NO REAL PAYMENT/); assert.match(h.sent.mail[0].html, /TEST — NO REAL PAYMENT/);
  const view = await h.customer('restaurant/bill', b.token);
  assert.equal(view.status, 'paid'); assert.equal(view.payment, p.id);
});

t('verify never trusts the browser: nothing paid at Cashfree keeps the bill pending', async () => {
  const h = await setup();
  const { b, order } = await openCheckout(h);
  assert.equal((await h.verify(b.token)).state, 'pending');
  const other = await h.issue(); const o2 = await h.start(other.token);
  h.cfm.pay(o2.order);                                   // a real payment, but on a different bill's order
  assert.equal((await h.verify(b.token)).state, 'pending');
  assert.equal((await h.bill(b.token)).state, 'pending'); assert.ok(order.order);
});

t('modified webhook body and wrong webhook secret are rejected', async () => {
  const h = await setup();
  const { order } = await openCheckout(h);
  const p = h.cfm.pay(order.order);
  const data = { order: { order_id: p.order_id } };
  assert.equal((await h.hook('PAYMENT_SUCCESS_WEBHOOK', data, { tamper: true })).code, 401);
  assert.equal((await h.hook('PAYMENT_SUCCESS_WEBHOOK', data, { secret: 'not-the-secret-123' })).code, 401);
  assert.equal((await h.hook('PAYMENT_SUCCESS_WEBHOOK', data, { ts: String(Math.floor(Date.now() / 1000) - 3600) })).code, 401); // replay
  assert.equal((await sql(`select count(*)::int c from restaurant.events where source='cashfree_webhook'`)).rows[0].c, 0);
});

t('concurrent duplicate callbacks and webhooks confirm once and queue one set of receipts', async () => {
  const h = await setup({ TEST_NOTIFICATIONS: 'enabled', TEST_CUSTOMER_EMAIL: 'buyer@example.org', TEST_OWNER_EMAIL: 'owner@example.org' });
  const { b, order } = await openCheckout(h);
  const p = h.cfm.pay(order.order);
  const results = await Promise.all([h.verify(b.token), h.payHook(p), h.payHook(p),
    h.verify(b.token), h.payHook(p)]);
  for (const r of results) assert.ok([200].includes(r.code), JSON.stringify(r));
  await h.settle();
  const n = (await sql(`select count(*)::int c from restaurant.notifications`)).rows[0].c;
  assert.equal(n, 2); assert.equal(h.sent.mail.length, 2);
  assert.equal((await sql(`select count(*)::int c from restaurant.payments`)).rows[0].c, 1);
});

t('concurrent create-order calls create exactly one provider order', async () => {
  const h = await setup();
  const b = await h.issue();
  const rs = await Promise.all(Array.from({ length: 6 }, () => h.start(b.token)));
  assert.equal(h.cfm.orders.size, 1);
  assert.ok(rs.every(r => r.code === 200 || r.error === 'busy'));
  assert.ok(rs.some(r => r.order));
});

t('incorrect amount or currency at Cashfree is never marked paid and is flagged', async () => {
  for (const [amount, extra] of [[1, {}], [undefined, { payment_currency: 'USD' }]]) {
    const h = await setup();
    const { b, order } = await openCheckout(h);
    h.cfm.pay(order.order, 'SUCCESS', amount, extra);
    const r = await h.verify(b.token);
    assert.equal(r.code, 409, JSON.stringify(extra));
    const row = await h.bill(b.token);
    assert.equal(row.state, 'pending'); assert.ok(row.needs_attention);
  }
});

t('failed payment is recorded, bill stays payable, owner-only failure email', async () => {
  const h = await setup({ TEST_NOTIFICATIONS: 'enabled', TEST_CUSTOMER_EMAIL: 'buyer@example.org', TEST_OWNER_EMAIL: 'owner@example.org' });
  const { b, order } = await openCheckout(h);
  const p = h.cfm.pay(order.order, 'FAILED', undefined, { payment_message: 'Payment declined by bank', error_details: { error_code: 'BAD_REQUEST', error_description: 'Payment declined by bank' } });
  assert.equal((await h.verify(b.token)).state, 'failed');
  assert.equal((await h.payHook(p, 'PAYMENT_FAILED_WEBHOOK')).outcome, 'failed');
  await h.settle();
  const view = await h.customer('restaurant/bill', b.token);
  assert.equal(view.status, 'failed'); assert.equal(view.payable, true); assert.match(view.last_failure.description, /declined/);
  assert.deepEqual(h.sent.mail.map(m => m.to), ['owner@example.org']);
  const p2 = h.cfm.pay(order.order);           // customer retries on the same order and succeeds
  assert.equal((await h.verify(b.token)).state, 'paid');
});

t('cancelled checkout (no payment) leaves the bill pending; reopening reuses the same order', async () => {
  const h = await setup();
  const { b, order } = await openCheckout(h);
  assert.equal((await h.start(b.token)).order, order.order);
  h.cfm.pay(order.order, 'USER_DROPPED');
  assert.notEqual((await h.verify(b.token)).state, 'paid');
  assert.notEqual((await h.bill(b.token)).state, 'paid');
  const p = h.cfm.pay(order.order);
  assert.equal((await h.payHook(p)).outcome, 'paid');
});

t('provider timeout during order creation keeps the lock; recovery adopts the existing order, never duplicates', async () => {
  const h = await setup();
  const b = await h.issue();
  h.cfm.fail['POST orders'] = 'ambiguous';
  const first = await h.start(b.token);
  assert.equal(first.code, 503); assert.equal(first.error, 'provider_unavailable'); assert.match(first.message, /did not respond/);
  delete h.cfm.fail['POST orders'];
  assert.equal((await h.start(b.token)).error, 'busy');   // lock still held
  await sql(`update restaurant.bills set creating_since = now() - interval '2 minutes'`);
  const again = await h.start(b.token);
  assert.equal(again.code, 200); assert.equal(h.cfm.orders.size, 1); assert.equal(again.order, [...h.cfm.orders.keys()][0]);
});

t('scheduled reconciliation: releases a stale lock only when no provider order exists; recovers missed webhooks', async () => {
  const h = await setup({ TEST_NOTIFICATIONS: 'enabled', TEST_OWNER_EMAIL: 'owner@example.org' });
  const b = await h.issue();
  h.cfm.fail['POST orders'] = 'timeout';                       // request never reached the provider
  assert.equal((await h.start(b.token)).code, 503);
  h.cfm.fail['GET orders'] = 'timeout';                        // provider lookup fails: lock must NOT be released
  await sql(`update restaurant.bills set creating_since = now() - interval '2 minutes'`);
  await h.scheduled();
  assert.equal((await h.bill(b.token)).state, 'creating');
  delete h.cfm.fail['GET orders']; delete h.cfm.fail['POST orders'];
  await sql(`update restaurant.bills set creating_since = now() - interval '2 minutes'`);
  await h.scheduled();
  assert.equal((await h.bill(b.token)).state, 'open');
  const o = await h.start(b.token);
  const p = h.cfm.pay(o.order);                                // paid, but browser closed and webhook lost
  await sql(`update restaurant.bills set updated_at = now() - interval '20 minutes'`);
  await h.scheduled(); await h.settle();
  assert.equal((await h.bill(b.token)).state, 'paid'); assert.equal((await h.bill(b.token)).payment_id, p.id);
  assert.equal(h.sent.mail.length, 1);
});

t('database timeout and errors give a clear, safe customer message', async () => {
  const h = await setup();
  const b = await h.issue();
  h.db.fail = 'timeout';
  const r = await h.customer('restaurant/bill', b.token);
  assert.equal(r.code, 503); assert.equal(r.error, 'service_unavailable'); assert.match(r.message, /temporarily unavailable/);
  h.db.fail = 'error';
  const r2 = await h.start(b.token);
  assert.equal(r2.code, 503); assert.doesNotMatch(JSON.stringify(r2), /boom|secret/i);
});

t('expired and revoked bills cannot open checkout; paid-after-open still confirms', async () => {
  const h = await setup();
  const b = await h.issue();
  await sql(`update restaurant.bills set expires_at = now() - interval '1 minute'`);
  const e = await h.start(b.token);
  assert.equal(e.code, 410); assert.equal(e.error, 'expired');
  const b2 = await h.issue();
  assert.equal((await h.adminCall('bill/revoke', { id: (await h.bill(b2.token)).id, reason: 'Wrong table' })).outcome, 'revoked');
  const r = await h.start(b2.token);
  assert.equal(r.error, 'revoked'); assert.equal((await h.customer('restaurant/bill', b2.token)).status, 'revoked');
  const b3 = await h.issue();
  const o = await h.start(b3.token);
  await sql(`update restaurant.bills set expires_at = now() - interval '1 minute' where provider_order = $1`, [o.order]);
  h.cfm.pay(o.order);
  assert.equal((await h.verify(b3.token)).state, 'paid'); // money taken must be honoured
  assert.equal((await h.adminCall('bill/revoke', { id: (await h.bill(b3.token)).id })).code, 400);
});

t('partial then full refund tracking, replay-safe, one refund receipt per refund', async () => {
  const h = await setup({ TEST_NOTIFICATIONS: 'enabled', TEST_CUSTOMER_EMAIL: 'buyer@example.org' });
  const { b, order } = await openCheckout(h);
  const p = h.cfm.pay(order.order);
  await h.verify(b.token); await h.settle();
  const r1 = h.cfm.refund(p, 100);
  assert.equal((await h.refundHook(r1)).outcome, 'processed');
  await new Promise(r => setTimeout(r, 1100));
  assert.equal((await h.refundHook(r1)).outcome, 'processed'); // a later delivery of the same refund
  let view = await h.customer('restaurant/bill', b.token);
  assert.equal(view.status, 'partially_refunded'); assert.equal(view.refunded_paise, 10000);
  const r2 = h.cfm.refund(p, 2430 - 100, 'PENDING');
  assert.equal((await h.refundHook(r2)).outcome, 'pending');
  r2.refund_status = 'SUCCESS';
  await new Promise(r => setTimeout(r, 1100));
  await h.refundHook(r2);
  view = await h.customer('restaurant/bill', b.token);
  assert.equal(view.status, 'refunded'); assert.equal(view.refunded_paise, 243000);
  await h.settle();
  assert.equal(h.sent.mail.filter(m => /Refund/.test(m.subject)).length, 2);
  assert.equal((await sql(`select status from restaurant.payments`)).rows[0].status, 'refunded');
});

t('notification retry with backoff, then success; disabled channel is skipped, not sent', async () => {
  const h = await setup({ TEST_NOTIFICATIONS: 'enabled', TEST_OWNER_EMAIL: 'owner@example.org' });
  h.setMail('smtp-connect');
  const { b, order } = await openCheckout(h);
  h.cfm.pay(order.order);
  await h.verify(b.token); await h.settle();
  let n = (await sql(`select * from restaurant.notifications`)).rows[0];
  assert.equal(n.status, 'failed'); assert.equal(n.attempts, 1); assert.ok(n.next_attempt_at > new Date());
  h.setMail('accepted');
  await sql(`update restaurant.notifications set next_attempt_at = now()`);
  await h.scheduled();
  n = (await sql(`select * from restaurant.notifications`)).rows[0];
  assert.equal(n.status, 'sent'); assert.equal(n.attempts, 2); assert.equal(h.sent.mail.length, 2);
  // owner turns notifications off: queued items are skipped at send time
  const b2 = await h.issue(); const o2 = await h.start(b2.token);
  delete h.env.TEST_NOTIFICATIONS;
  h.env.TEST_NOTIFICATIONS = 'enabled'; h.setMail('accepted');
  await sql(`update restaurant.notifications set status='sent'`);
  h.cfm.pay(o2.order); await h.verify(b2.token);
  h.env.TEST_NOTIFICATIONS = 'disabled';
  await h.settle();
  assert.equal((await sql(`select status from restaurant.notifications order by id desc limit 1`)).rows[0].status, 'skipped');
  // owner can manually retry a dead notification
  await sql(`update restaurant.notifications set status='dead' where id=1`);
  assert.equal((await h.adminCall('notification/retry', { id: 1 })).outcome, 'queued');
});

t('WhatsApp needs allowlist + env consent + recorded DB consent; STOP opts out; delivery statuses tracked', async () => {
  const wa = { WA_TOKEN: 'tok', WA_PHONE_ID: '123', WA_VERSION: 'v21.0', WA_LANGUAGE: 'en', WA_APPROVED_TEMPLATE: 'restaurant_receipt',
    WA_APP_SECRET: 'app-secret-0123456789', TEST_NOTIFICATIONS: 'enabled',
    TEST_OWNER_WHATSAPP: '919900000001', TEST_OWNER_WHATSAPP_CONSENT: '919900000001',
    TEST_CUSTOMER_WHATSAPP: '919900000002', TEST_CUSTOMER_WHATSAPP_CONSENT: '919900000002' };
  const h = await setup(wa);
  await h.adminCall('consent', { action: 'grant', recipient: '919900000001', role: 'owner', source: 'Signed staff consent form' });
  const { b, order } = await openCheckout(h);
  h.cfm.pay(order.order);
  await h.verify(b.token); await h.settle();
  assert.deepEqual(h.sent.wa.map(m => m.to), ['919900000001']);          // customer has no DB consent -> skipped
  assert.equal(h.sent.wa[0].template.components[0].parameters[0].text, 'TEST — NO REAL PAYMENT');
  const statuses = (await sql(`select recipient, status from restaurant.notifications where channel='whatsapp' order by id`)).rows;
  assert.deepEqual(statuses.map(s => s.status).sort(), ['accepted', 'skipped']);
  const { createHmac } = await import('node:crypto');
  const send = async payload => {
    const raw = JSON.stringify(payload);
    return h.request('/api/whatsapp/webhook', { raw, headers: { origin: null,
      'x-hub-signature-256': 'sha256=' + createHmac('sha256', wa.WA_APP_SECRET).update(raw).digest('hex') } });
  };
  const status = await send({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '123' }, statuses: [{ id: 'wamid.1', status: 'delivered' }] } }] }] });
  assert.equal(status.statuses, 1);
  assert.equal((await sql(`select status from restaurant.notifications where provider_message_id='wamid.1'`)).rows[0].status, 'delivered');
  const stop = await send({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '123' }, messages: [{ from: '919900000001', type: 'text', text: { body: 'STOP' } }] } }] }] });
  assert.equal(stop.opt_outs, 1);
  assert.ok((await sql(`select revoked_at from restaurant.consents`)).rows[0].revoked_at);
  const forged = await h.request('/api/whatsapp/webhook', { raw: '{}', headers: { origin: null, 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) } });
  assert.equal(forged.code, 401);
});

t('unauthorised access: no token, invalid token, non-staff user, admin SQL re-checks actor', async () => {
  const h = await setup();
  assert.equal((await h.request('/api/restaurant/admin/catalog', { method: 'GET' })).code, 401);
  assert.equal((await h.adminCall('catalog', undefined, 'GET', 'invalid-access-token-0123456789')).code, 401);
  assert.equal((await h.adminCall('catalog', undefined, 'GET', 'stranger-access-token-0123456789')).code, 403);
  await sql(`update restaurant.staff set active=false`);
  assert.equal((await h.adminCall('catalog')).code, 403);
  await assert.rejects(sql(`set role anon; select rt_admin_catalog($1)`, [OWNER]).finally(() => sql('reset role')));
  await assert.rejects(sql(`set role service_role; select count(*) from restaurant.bills`).finally(() => sql('reset role')));
});

t('owner CRM: menu, taxes, discounts, settings, bills, search/filter, report, CSV export', async () => {
  const h = await setup();
  assert.equal((await h.adminCall('category', { name: 'Desserts', kind: 'food' })).outcome, 'saved');
  const item = await h.adminCall('item', { category_id: 2, sku: 'kheer', name: 'Rice kheer', price_paise: 9000 });
  assert.equal(item.outcome, 'saved');
  assert.equal((await h.adminCall('item', { id: item.id, category_id: 2, sku: 'kheer', name: 'Rice kheer', price_paise: 9500, active: false })).outcome, 'saved');
  assert.equal((await h.adminCall('bills', { lines: [{ item_id: item.id, qty: 1 }] })).error, 'invalid_item_or_quantity');
  assert.equal((await h.adminCall('bills', { lines: [{ item_id: 1, qty: 1 }, { item_id: 1, qty: 2 }] })).error, 'duplicate_item');
  assert.equal((await h.adminCall('bills', { lines: [{ item_id: 1, qty: 1 }], discount_id: 1 })).error, 'discount_minimum_not_met');
  assert.equal((await h.adminCall('bills', { lines: [{ item_id: 4, qty: 1 }] })).error, 'invalid_item_or_quantity'); // no other items exist
  assert.equal((await h.adminCall('tax', { code: 'CGST', name: 'CGST', rate_bp: 250 })).code, 409); // duplicate code
  assert.equal((await h.adminCall('settings', { restaurant_name: 'Sandbox Kitchen', gstin: 'not-a-gstin' })).code, 400);
  assert.equal((await h.adminCall('settings', { restaurant_name: 'Sandbox Kitchen', support_email: 'help@example.org', bill_validity_minutes: 60 })).outcome, 'saved');
  const cat = await h.adminCall('catalog');
  assert.equal(cat.items.find(i => i.sku === 'kheer').price_paise, 9500); assert.equal(cat.settings.bill_validity_minutes, 60);
  const issued = await h.issue([{ item_id: 1, qty: 1 }], { table_label: '=HYPERLINK("x")' });
  assert.match(issued.link, /^https:\/\/restaurant-test\.classicpage\.in\/teahut#[0-9a-f-]{36}$/);
  const o = await h.start(issued.token);
  h.cfm.pay(o.order);
  await h.verify(issued.token);
  await h.issue();
  assert.equal((await h.adminCall('bills?status=paid')).total, 1);
  assert.equal((await h.adminCall('bills?status=open')).total, 1);
  assert.equal((await h.adminCall('bills?q=CP-1')).rows[0].bill_no, 1);
  assert.equal((await h.adminCall('catalog')).items.filter(i => i.active).map(i => i.name).sort().join(),
    'Chicken Rice Bowl,Paneer Rice Bowl,Veg Rice Bowl'); // no juices, tea, dosa or idli
  const today = new Date().toISOString().slice(0, 10);
  assert.equal((await h.adminCall(`bills?from=${today}&to=${today}`)).total >= 0, true);
  const detail = await h.adminCall('bill?id=' + (await h.bill(issued.token)).id);
  assert.equal(detail.payments.length, 1); assert.ok(detail.events.length >= 2);
  for (const bucket of ['day', 'week', 'month']) assert.equal((await h.adminCall('report?bucket=' + bucket)).rows[0].gross_paise, 45000);
  const csv = await h.adminCall('export.csv');
  assert.match(csv.text, /"'=HYPERLINK/); assert.doesNotMatch(csv.text, /TEST/);
  const re = await h.adminCall('bill/reissue', { id: (await sql(`select id from restaurant.bills where state='open'`)).rows[0].id });
  assert.match(re.token, /^[0-9a-f-]{36}$/);
});

t('wrong origin, wrong host, wrong content type and oversized requests are rejected', async () => {
  const h = await setup();
  const b = await h.issue();
  assert.equal((await h.request('/api/restaurant/bill', { body: { token: b.token }, headers: { origin: 'https://evil.example' } })).code, 403);
  assert.equal((await h.request('/api/restaurant/bill', { body: { token: b.token }, headers: { origin: null } })).code, 403);
  assert.equal((await h.request('/api/restaurant/bill', { body: { token: b.token }, headers: { 'content-type': 'text/plain' } })).code, 415);
  assert.equal((await h.request('/api/restaurant/bill', { raw: JSON.stringify({ token: b.token, pad: 'x'.repeat(70000) }) })).code, 413);
  assert.equal((await h.request('/api/restaurant/cashfree/webhook', { raw: 'x'.repeat(70000), headers: { origin: null } })).code, 413);
  const res = await h.app.fetch(new Request('https://classicpage.in/api/restaurant/bill', { method: 'POST', body: '{}',
    headers: { origin: 'https://classicpage.in', 'content-type': 'application/json' } }), h.env, h.ctx);
  assert.equal(res.status, 403);
  assert.equal((await h.request('/api/restaurant/bill', { method: 'GET' })).code, 405);
  assert.equal((await h.customer('restaurant/bill', 'not-a-token')).code, 404);
});

t('rate limiting on customer endpoints', async () => {
  const h = await setup({ customerLimit: 3 });
  const b = await h.issue();
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await h.customer('restaurant/bill', b.token)).code);
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
  delete h.env.RL_CUSTOMER;
  assert.equal((await h.customer('restaurant/bill', b.token)).code, 503); // missing limiter fails closed
});

t('unknown webhook events are recorded and ignored; unknown orders ignored', async () => {
  const h = await setup();
  const r = await h.hook('DISPUTE_CREATED_WEBHOOK', { dispute: { id: 'd1' } });
  assert.equal(r.ignored, true);
  assert.equal((await sql(`select outcome from restaurant.events where source='cashfree_webhook'`)).rows[0].outcome, 'ignored');
  assert.equal((await h.hook('PAYMENT_SUCCESS_WEBHOOK', { order: { order_id: 'order_CF' + '0'.repeat(32) + 'A1' } })).ignored, true);
});

t('wrong mode or missing credentials refuse every payment route; no Cashfree call is made', async () => {
  for (const bad of [{ CASHFREE_SECRET_KEY: 'cfsk_ma_prod_0123456789abcdef0123456789' }, { CASHFREE_MODE: 'live' }, { CASHFREE_MODE: undefined },
    { CASHFREE_APP_ID: undefined }, { CASHFREE_SECRET_KEY: 'short' },
    { RESTAURANT_TEST_DB_URL: 'https://evil.example.com' },
    { PRODUCTION_SUPABASE_URL: 'https://sandbox.supabase.co' }]) {
    const h = await setup();
    const b = await h.issue();
    Object.assign(h.env, bad);
    for (const k of Object.keys(bad)) if (bad[k] === undefined) delete h.env[k];
    const r = await h.start(b.token);
    assert.equal(r.code, 503, JSON.stringify(bad)); assert.equal(r.error, 'not_configured');
    assert.equal((await h.hook('PAYMENT_SUCCESS_WEBHOOK', { order: { order_id: 'x' } })).code, 503);
    assert.equal(h.cfm.calls.length, 0);
  }
});

t('failure alert: owner gets one email listing problems, at most every 15 minutes, nothing when all is well', async () => {
  const h = await setup({ OWNER_EMAIL: 'owner@example.org' });
  await h.scheduled(); await h.settle();
  assert.equal(h.sent.mail.length, 0);                                   // nothing wrong: no email
  const { b, order } = await openCheckout(h);
  h.cfm.pay(order.order); await h.verify(b.token);
  await h.payHook(h.cfm.pay(order.order));                               // second captured payment: needs attention
  await sql(`update restaurant.settings set alerts_checked_at = now() - interval '20 minutes'`);
  await h.scheduled(); await h.settle();
  const alerts = h.sent.mail.filter(m => /^Alert:/.test(m.subject));
  assert.equal(alerts.length, 1); assert.equal(alerts[0].to, 'owner@example.org');
  assert.match(alerts[0].text, /needs attention: Second captured payment/);
  await h.payHook(h.cfm.pay(order.order));
  await h.scheduled(); await h.settle();                                  // within 15 minutes: no second alert
  assert.equal(h.sent.mail.filter(m => /^Alert:/.test(m.subject)).length, 1);
});

t('second captured payment on a paid bill is flagged for refund, not lost', async () => {
  const h = await setup();
  const { b, order } = await openCheckout(h);
  h.cfm.pay(order.order);
  await h.verify(b.token);
  const second = h.cfm.pay(order.order);
  assert.equal((await h.payHook(second)).outcome, 'already_paid');   // the bill stays paid; the extra payment is flagged below
  assert.match((await h.bill(b.token)).needs_attention, /Second captured payment/);
  assert.equal((await h.adminCall('report?bucket=day')).open_attention, 1);
});

t('online order: customer places an order, pays, gets serial A1 and an email; owner is emailed too', async () => {
  const h = await setup({ NOTIFICATIONS: 'enabled', OWNER_EMAIL: 'owner@example.org' });
  const menu = await h.request('/api/restaurant/menu', { body: {} });
  assert.deepEqual(menu.items.map(i => [i.sku, i.price_paise]), [['chicken-rice-bowl', 45000], ['paneer-rice-bowl', 45000], ['veg-rice-bowl', 45000]]);
  assert.equal(menu.discounts[0].min_quantity, 3);
  const bad = await h.request('/api/restaurant/order', { body: { lines: [{ sku: 'chicken-rice-bowl', qty: 1 }], name: 'A', phone: '123', email: 'x' } });
  assert.equal(bad.code, 400); assert.equal(bad.error, 'invalid_customer');
  const noAddr = await h.request('/api/restaurant/order', { body: { lines: [{ sku: 'chicken-rice-bowl', qty: 1 }], name: 'Ravi', phone: '9876543210', email: 'ravi@example.org' } });
  assert.equal(noAddr.code, 400); assert.equal(noAddr.error, 'invalid_address');
  const unknown = await h.request('/api/restaurant/order', { body: { lines: [{ sku: 'lucky-ticket', qty: 1 }], name: 'Ravi', phone: '9876543210', email: 'ravi@example.org', address: 'Vaddeswaram, Vijayawada' } });
  assert.equal(unknown.code, 400);
  const o = await h.request('/api/restaurant/order', { body: { lines: [{ sku: 'chicken-rice-bowl', qty: 2 }, { sku: 'veg-rice-bowl', qty: 1 }],
    name: 'Ravi Kumar', phone: '+91 98765 43210', email: 'Ravi@Example.org', address: ' Benz  Circle,\n Vijayawada ', amount_paise: 1 } });
  assert.equal(o.code, 201); assert.equal(o.amount_paise, 121500);
  const row = await h.bill(o.token);
  assert.equal(row.source, 'online'); assert.equal(row.customer_phone, '9876543210'); assert.equal(row.customer_email, 'ravi@example.org');
  assert.equal(row.customer_address, 'Benz Circle, Vijayawada');
  assert.equal(row.serial_no, null);
  const order = await h.start(o.token);
  h.cfm.pay(order.order);
  const r = await h.verify(o.token);
  assert.equal(r.state, 'paid');
  const view = await h.customer('restaurant/bill', o.token);
  assert.deepEqual(view.coupons, ['A1', 'A2', 'A3']); assert.equal(view.customer_name, 'Ravi Kumar'); assert.equal(view.customer_email, undefined);
  await h.settle();
  assert.deepEqual(h.sent.mail.map(m => m.to).sort(), ['owner@example.org', 'ravi@example.org']);
  const listed = await h.adminCall('bills');
  assert.deepEqual(listed.rows[0].coupons, ['A1', 'A2', 'A3']); assert.equal(listed.rows[0].customer_name, 'Ravi Kumar');
});

t('coupons: one per bowl inside the offer dates, none outside them', async () => {
  const h = await setup();
  const payBowls = async n => {
    const o = await h.request('/api/restaurant/order', { body: { lines: [{ sku: 'paneer-rice-bowl', qty: n }], name: 'Asha', phone: '9123456789', email: 'asha@example.org', address: 'Vaddeswaram, Vijayawada' } });
    const order = await h.start(o.token);
    h.cfm.pay(order.order);
    await h.verify(o.token);
    return (await h.customer('restaurant/bill', o.token)).coupons;
  };
  await sql(`update restaurant.settings set coupon_from = (now() at time zone 'Asia/Kolkata')::date + 1, coupon_to = null`);
  assert.deepEqual(await payBowls(2), []);
  await sql(`update restaurant.settings set coupon_from = (now() at time zone 'Asia/Kolkata')::date - 1, coupon_to = (now() at time zone 'Asia/Kolkata')::date`);
  assert.deepEqual(await payBowls(1), ['A1']);
  assert.deepEqual(await payBowls(5), ['A2', 'A3', 'A4', 'A5', 'A6']);
  await sql(`update restaurant.settings set coupon_from = null, coupon_to = null`);
});

t('coupon series: owner switches A to B with a limit; each series numbers from 1 and stops at its limit', async () => {
  const h = await setup();
  const payBowls = async n => {
    const o = await h.request('/api/restaurant/order', { body: { lines: [{ sku: 'veg-rice-bowl', qty: n }], name: 'Asha', phone: '9123456789', email: 'asha@example.org', address: 'Vaddeswaram, Vijayawada' } });
    const order = await h.start(o.token);
    h.cfm.pay(order.order);
    await h.verify(o.token);
    return (await h.customer('restaurant/bill', o.token)).coupons;
  };
  assert.deepEqual(await payBowls(2), ['A1', 'A2']);
  const saved = await h.adminCall('settings', { coupon_prefix: 'b', coupon_limit: 3 });
  assert.equal(saved.outcome, 'saved');
  assert.deepEqual(await payBowls(2), ['B1', 'B2']);
  assert.deepEqual(await payBowls(2), ['B3']);       // series B holds 3 coupons
  assert.deepEqual(await payBowls(1), []);            // full until a new series is chosen
  const info = await h.adminCall('coupons');
  assert.deepEqual(info.current, { prefix: 'B', limit: 3, issued: 3 });
  await h.adminCall('settings', { coupon_prefix: 'A', coupon_limit: 10000 });
  assert.deepEqual(await payBowls(1), ['A3']);        // back to A continues after A2, never reuses a code
});

t('cash payment: owner marks a bill paid in cash; coupons issued, no customer invoice, cash shown in reports', async () => {
  const h = await setup();
  const r = await h.adminCall('bill/cash', { lines: [{ item_id: 1, qty: 3 }], customer_name: 'Ravi', customer_phone: '+91 98765 43210',
    customer_email: 'ravi@example.org', cash_received_paise: 150000 });
  assert.equal(r.code, 201, JSON.stringify(r));
  assert.equal(r.status, 'paid'); assert.equal(r.pay_method, 'cash'); assert.equal(r.amount_paise, 121500);
  assert.equal(r.cash_received_paise, 150000); assert.equal(r.coupons.length, 3);
  assert.equal(r.customer_phone, '9876543210');
  const roles = (await sql(`select role from restaurant.notifications where bill_id = $1`, [r.id])).rows.map(x => x.role);
  assert.ok(!roles.includes('customer'), 'no customer invoice for cash bills');
  const dup = await h.adminCall('bill/recent', { phone: '98765 43210' });
  assert.equal(dup.code, 200); assert.deepEqual(dup.rows.map(x => x.number), [r.number]);
  assert.deepEqual((await h.adminCall('bill/recent', { phone: '9123456789' })).rows, []);
  const low = await h.adminCall('bill/cash', { lines: [{ item_id: 1, qty: 1 }], cash_received_paise: 10000 });
  assert.equal(low.code, 400); assert.equal(low.error, 'cash_too_low');
  const rep = await h.adminCall('report?bucket=day');
  assert.equal(rep.rows.at(-1).cash_paise, 121500); assert.equal(rep.rows.at(-1).online_paise, 0);
  const list = await h.adminCall('bills');
  assert.equal(list.rows[0].pay_method, 'cash');
});

t('whatsapp receipts: only with consent, to the bill customer mobile, via AiSensy', async () => {
  const h = await setup();
  h.env.NOTIFICATIONS = 'enabled'; h.env.AISENSY_API_KEY = 'test-aisensy-key-0123456789abcdef'; h.env.AISENSY_CAMPAIGN = 'teahut_receipt_api';
  h.env.AISENSY_RECEIPT_ADDRESS = 'yes';
  const yes = await h.adminCall('bill/cash', { lines: [{ item_id: 1, qty: 1 }], customer_name: 'Ravi', customer_phone: '9876543210',
    customer_address: 'Gandhi Nagar, Vijayawada', whatsapp_consent: true });
  assert.equal(yes.code, 201, JSON.stringify(yes));
  const no = await h.adminCall('bill/cash', { lines: [{ item_id: 1, qty: 1 }], customer_name: 'Asha', customer_phone: '9123456789' });
  const wa = async id => (await sql(`select recipient, status from restaurant.notifications where bill_id = $1 and channel = 'whatsapp'`, [id])).rows;
  assert.deepEqual(await wa(yes.id), [{ recipient: '919876543210', status: 'sent' }]);   // sent straight away, no 5-minute wait
  assert.deepEqual((await wa(no.id)).map(r => r.status), ['skipped']);   // no consent recorded: never sent
  const needPhone = await h.adminCall('bill/cash', { lines: [{ item_id: 1, qty: 1 }], whatsapp_consent: true });
  assert.equal(needPhone.code, 400);
  await h.scheduled(); await h.settle();
  const p = h.sent.aisensy.find(m => m.campaignName === 'teahut_receipt_api').templateParams;
  assert.equal(p.length, 9); assert.equal(p[2], 'Ravi'); assert.equal(p[5], 'Gandhi Nagar, Vijayawada'); assert.match(p[8], /^₹/);
});

t('customer list groups paid bills by mobile, newest first, owner only', async () => {
  const h = await setup();
  for (const name of ['Ravi', 'Ravi K']) {
    const r = await h.adminCall('bill/cash', { lines: [{ item_id: 1, qty: 1 }], customer_name: name, customer_phone: '9876543210' });
    assert.equal(r.code, 201);
  }
  await h.adminCall('bill/cash', { lines: [{ item_id: 2, qty: 1 }], customer_name: 'Sita', customer_phone: '9123456789' });
  const r = await h.adminCall('customers'); assert.equal(r.code, 200);
  const list = Object.keys(r).filter(k => /^\d+$/.test(k)).map(k => r[k]);
  assert.equal(list.length, 2);
  const ravi = list.find(c => c.phone === '9876543210');
  assert.equal(ravi.orders, 2); assert.equal(ravi.cash_orders, 2); assert.equal(ravi.name, 'Ravi K'); assert.equal(ravi.bills.length, 2);
  const csv = (await h.adminCall('customers.csv')).text; assert.match(csv, /Ravi K/);
  assert.equal((await h.adminCall('coupons.csv')).code, 200);
  assert.equal((await h.adminCall('customers', undefined, 'GET', 'stranger-token')).code >= 400, true);
});

t('whatsapp updates: only to consented customers, 3 per day, needs AiSensy update campaign', async () => {
  const h = await setup();
  for (const n of ['919876543210', '919123456789', '918888888888']) await sql(`insert into restaurant.consents(channel, recipient, role, granted_at, source) values ('whatsapp',$1,'customer',now(),'group')`, [n]);
  await sql(`update restaurant.consents set revoked_at = now() where recipient = '918888888888'`);
  assert.equal((await h.adminCall('broadcast', { message: 'Sankranti offer today!' })).error, 'whatsapp_not_ready');
  h.env.AISENSY_API_KEY = 'test-aisensy-key-0123456789abcdef'; h.env.AISENSY_CAMPAIGN = 'teahut_receipt_api'; h.env.AISENSY_UPDATE_CAMPAIGN = 'teahut_update_api';
  const info = await h.adminCall('broadcasts'); assert.equal(info.audience, 2); assert.equal(info.ready, true);
  assert.equal((await h.adminCall('broadcast', { message: 'hi' })).code, 400);
  const r = await h.adminCall('broadcast', { message: 'Sankranti offer today!' }); assert.equal(r.code, 201); assert.equal(r.total, 2);
  await h.settle();
  assert.equal(h.sent.aisensy.length, 2);
  // a send still queued when the customer replies STOP is skipped, never sent
  await sql(`update restaurant.broadcast_sends set status = 'queued', attempts = 0, next_attempt_at = now() where recipient = '919123456789'`);
  await sql(`update restaurant.consents set revoked_at = now() where recipient = '919123456789'`);
  await h.scheduled(); await h.settle();
  const sends = await sql(`select recipient, status from restaurant.broadcast_sends order by recipient`);
  assert.deepEqual(sends.rows.map(x => [x.recipient, x.status]), [['919123456789', 'skipped'], ['919876543210', 'sent']]);
  assert.equal(h.sent.aisensy.length, 2); assert.equal(h.sent.aisensy[0].campaignName, 'teahut_update_api');
  assert.deepEqual(h.sent.aisensy[0].templateParams, ['there', 'Sankranti offer today!']);
  await h.adminCall('broadcast', { message: 'second update' }); await h.adminCall('broadcast', { message: 'third update' });
  assert.equal((await h.adminCall('broadcast', { message: 'fourth update' })).error, 'broadcast_limit');
  const list = await h.adminCall('broadcasts'); assert.equal(list.sent_today, 3); assert.equal(list.items.at(-1).sent, 1);
});

const cfHook = (h, type, data, opts) => h.hook(type, data, opts);

t('cashfree: start payment, confirm only from Cashfree, paid once, coupons and receipts as usual', async () => {
  const h = await setup();
  const placed = await h.request('/api/restaurant/order', { body: { lines: [{ sku: 'chicken-rice-bowl', qty: 1 }], name: 'Ravi', phone: '9876543210', email: 'ravi@example.org', address: 'Vaddeswaram, Vijayawada' } });
  assert.equal(placed.code, 201); const b = { token: placed.token };
  const start = await h.customer('restaurant/pay/start', b.token);
  assert.equal(start.code, 200); assert.equal(start.provider, 'cashfree'); assert.equal(start.cf_mode, 'sandbox');
  assert.match(start.order, /^order_CF[0-9a-f]{32}A1$/); assert.equal(start.session, 'session_' + start.order);
  const o = h.cfm.orders.get(start.order);
  assert.equal(o.order_amount, 450); assert.equal(o.customer_details.customer_phone, '9876543210');
  assert.equal(o.order_meta.return_url, 'https://restaurant-test.classicpage.in/teahut?cf_return=1');
  // Asking again gives the same order, not a second one.
  const again = await h.customer('restaurant/pay/start', b.token); assert.equal(again.order, start.order);
  assert.equal(h.cfm.calls.filter(c => c === 'POST orders').length, 1);
  // Nothing paid yet: verify keeps it pending.
  assert.equal((await h.customer('restaurant/pay/verify', b.token)).state, 'pending');
  // A dropped attempt, then a successful one.
  h.cfm.pay(start.order, 'USER_DROPPED'); const p = h.cfm.pay(start.order, 'SUCCESS');
  const v = await h.customer('restaurant/pay/verify', b.token); assert.equal(v.state, 'paid');
  const row = await h.bill(b.token); assert.equal(row.state, 'paid'); assert.equal(row.payment_id, 'pay_CF' + p.cf_payment_id);
  // The webhook later is harmless; a tampered one is refused.
  assert.equal((await cfHook(h, 'PAYMENT_SUCCESS_WEBHOOK', { order: { order_id: start.order }, payment: { cf_payment_id: p.cf_payment_id } }, { tamper: true })).code, 401);
  const w = await cfHook(h, 'PAYMENT_SUCCESS_WEBHOOK', { order: { order_id: start.order }, payment: { cf_payment_id: p.cf_payment_id } });
  assert.equal(w.code, 200); assert.equal(w.outcome, 'already_paid');
  // Old timestamp (replay) is refused.
  assert.equal((await cfHook(h, 'PAYMENT_SUCCESS_WEBHOOK', { order: { order_id: start.order } }, { ts: String(Math.floor(Date.now() / 1000) - 3600) })).code, 401);
});

t('cashfree: webhook alone marks paid; wrong amount is never paid; refunds recorded', async () => {
  const h = await setup();
  const b = await h.issue([{ item_id: 1, qty: 1 }]);
  const start = await h.customer('restaurant/pay/start', b.token);
  assert.equal(h.cfm.orders.get(start.order).customer_details.customer_phone, '9999999999'); // walk-in bill without mobile
  const p = h.cfm.pay(start.order, 'SUCCESS');
  const w = await cfHook(h, 'PAYMENT_SUCCESS_WEBHOOK', { order: { order_id: start.order }, payment: { cf_payment_id: p.cf_payment_id } });
  assert.equal(w.outcome, 'paid'); assert.equal((await h.bill(b.token)).state, 'paid');
  h.cfm.refunds.set(start.order, [{ cf_refund_id: 777, refund_id: 'r1', cf_payment_id: p.cf_payment_id, order_id: start.order, refund_amount: 450, refund_status: 'SUCCESS' }]);
  const rf = await cfHook(h, 'REFUND_STATUS_WEBHOOK', { refund: { cf_refund_id: 777, cf_payment_id: p.cf_payment_id, order_id: start.order } });
  assert.equal(rf.code, 200); assert.equal((await h.customer('restaurant/bill', b.token)).status, 'refunded');

  const b2 = await h.issue([{ item_id: 1, qty: 1 }]);
  const s2 = await h.customer('restaurant/pay/start', b2.token);
  h.cfm.pay(s2.order, 'SUCCESS', 1);
  const v2 = await h.customer('restaurant/pay/verify', b2.token);
  assert.equal(v2.code, 409); assert.notEqual((await h.bill(b2.token)).state, 'paid');
});

t('coupon rollover: series of 3 roll A1-A3 then B1-B3 up to the total limit', async () => {
  const h = await setup();
  await sql(`update restaurant.settings set coupon_series_size = 3, coupon_limit = 6, coupon_prefix = 'A' where id`);
  const payBowls = async n => {
    const o = await h.request('/api/restaurant/order', { body: { lines: [{ sku: 'veg-rice-bowl', qty: n }], name: 'Asha', phone: '9123456789', email: 'asha@example.org', address: 'Vaddeswaram, Vijayawada' } });
    const order = await h.start(o.token);
    h.cfm.pay(order.order);
    await h.verify(o.token);
    return (await h.customer('restaurant/bill', o.token)).coupons;
  };
  assert.deepEqual(await payBowls(2), ['A1', 'A2']);
  assert.deepEqual((await payBowls(3)).sort(), ['A3', 'B1', 'B2']);
  assert.deepEqual(await payBowls(3), ['B3']);
  assert.deepEqual(await payBowls(1), []);
});

t('visitor locations: one count per visitor per day, order location, CSV feeds need the key', async () => {
  const h = await setup();
  h.env.REPORT_KEY = 'k'.repeat(40);
  const cf = { city: 'Hyderabad', region: 'Telangana', country: 'IN' };
  const ua = { 'user-agent': 'Mozilla/5.0 (iPhone)' };
  for (let i = 0; i < 3; i++) await h.request('/api/restaurant/menu', { cf, headers: ua });
  await h.request('/api/restaurant/menu', { cf, headers: { ...ua, 'cf-connecting-ip': '203.0.113.10' } });
  await h.request('/api/restaurant/menu', { cf, headers: { 'user-agent': 'Googlebot/2.1' } });
  const o = await h.request('/api/restaurant/order', { cf, headers: ua, body: { lines: [{ sku: 'veg-rice-bowl', qty: 1 }], name: 'Asha', phone: '9123456789', email: 'asha@example.org', address: 'Ameerpet, Hyderabad' } });
  assert.equal(o.code, 201);
  await h.settle();
  const order = await h.start(o.token); h.cfm.pay(order.order); await h.verify(o.token);
  const bad = await h.request('/api/restaurant/report/visitors.csv?k=wrong', { method: 'GET' });
  assert.equal(bad.code, 404);
  const v = await h.request('/api/restaurant/report/visitors.csv?k=' + h.env.REPORT_KEY, { method: 'GET' });
  assert.equal(v.code, 200);
  const lines = v.text.trim().split('\n');
  assert.equal(lines[0], '"Date","City","State","Country","Visitors","Paid orders"');
  assert.match(lines[1], /"Hyderabad","Telangana","IN",2,1$/);
  const ord = await h.request('/api/restaurant/report/orders.csv?k=' + h.env.REPORT_KEY, { method: 'GET' });
  assert.match(ord.text, /"CP-\d+","Hyderabad","Telangana","IN"/);
  assert.ok(!/Asha|9123456789/.test(v.text + ord.text), 'no personal details in the feeds');
});
