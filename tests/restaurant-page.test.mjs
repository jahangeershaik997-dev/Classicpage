// Customer checkout page logic in a minimal fake DOM (MOCKED browser + mocked API). Not a real-browser test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function page(bill) {
  const nodes = {};
  const node = () => ({ hidden: true, textContent: '', className: '', children: [], append(...c) { this.children.push(...c); },
    replaceChildren() { this.children = []; }, insertRow() { const r = node(); r.insertCell = () => node(); return r; }, remove() {}, click() {} });
  const el = id => nodes[id] ??= node();
  const calls = []; let options, result = { error: { message: 'closed' } };
  const context = { Intl, AbortSignal, URL, Blob, setTimeout, console, location: { hash: '#' + crypto.randomUUID() }, window: {},
    document: { title: '', getElementById: el, querySelector: () => el('tbody'), head: { append: s => s.onload() }, body: node(), createElement: () => node() },
    fetch: async path => { calls.push(path);
      const body = path.includes('pay/start') ? { ...bill, state: 'pending', order: 'order_CF1', session: 'sess_1', cf_mode: 'sandbox' }
        : path.includes('pay/verify') ? { state: 'pending' } : bill;
      return new Response(JSON.stringify(body), { status: 200 }); } };
  context.window.Cashfree = o => ({ checkout: async c => { options = { ...o, ...c }; return result; } });
  vm.runInNewContext(readFileSync(new URL('../restaurant/public/customer/restaurant.js', import.meta.url), 'utf8'), context);
  return { el, calls, opts: () => options };
}
const bill = { number: 'TEST-7', status: 'open', state: 'open', payable: true, created_at: new Date().toISOString(), tax_inclusive: true,
  items: [{ name: 'Veg Rice Bowl', qty: 3, unit: 45000, amount: 135000 }], subtotal: 135000, discount: 13500,
  discount_name: '10% off on 3 or more bowls', tax: 5786, tax_lines: [{ name: 'CGST', rate_bp: 250, amount: 2893 }, { name: 'SGST', rate_bp: 250, amount: 2893 }],
  amount_paise: 121500, restaurant: { name: 'Sandbox Kitchen', support_email: 'help@example.org' } };

test('shows itemised bill with inclusive tax; closing the payment window never shows a receipt', async () => {
  const p = page(bill);
  await new Promise(r => setTimeout(r, 20));
  assert.match(p.el('pay').textContent, /1,215\.00/);
  assert.equal(p.el('pay').hidden, false);
  const totals = p.el('totals').children.map(c => c.textContent);
  assert.ok(totals.some(t => /CGST 2\.50% \(included\)/.test(t)));
  assert.ok(totals.some(t => /10% off on 3 or more bowls/.test(t)));
  await p.el('pay').onclick();                       // customer closes the Cashfree window without paying
  assert.equal(p.opts().paymentSessionId, 'sess_1'); assert.equal(p.opts().mode, 'sandbox');
  assert.match(p.el('status').textContent, /closed/);
  assert.ok(p.calls.some(c => c.includes('pay/verify')));   // the server is asked; the window's answer is never trusted
  assert.equal(p.el('print').hidden, true); assert.equal(p.el('download').hidden, true); assert.equal(p.el('success').hidden, true);
});

test('paid bill shows receipt actions and no pay button', async () => {
  const p = page({ ...bill, status: 'paid', state: 'paid', payable: false, payment: 'pay_1', paid_at: new Date().toISOString() });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(p.el('pay').hidden, true); assert.equal(p.el('print').hidden, false); assert.equal(p.el('download').hidden, false);
  assert.equal(p.el('success').hidden, false); assert.equal(p.el('title').textContent, 'Receipt');
  assert.match(p.el('sAmount').textContent, /1,215\.00 paid/);
  assert.ok(p.el('sInfo').children.some(c => c.textContent === 'pay_1'));
});
