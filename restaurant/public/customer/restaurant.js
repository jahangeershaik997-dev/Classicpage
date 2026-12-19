// Customer checkout for a private restaurant bill link (/teahut#<token>; /restaurant#<token> still works). Test or live, as the Worker reports.
const el = id => document.getElementById(id);
const pay = el('pay'), refresh = el('refresh');
let LABEL = 'TEST — NO REAL PAYMENT', live = false;
// Cashfree may send the customer back here without the #token, so the token is kept for this tab only.
const token = (location.hash.slice(1) || (() => { try { return sessionStorage.getItem('teahut_bill') || ''; } catch { return ''; } })()).toLowerCase();
let PROVIDER = 'razorpay';
const money = n => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format((n || 0) / 100);
const when = d => d ? new Date(d).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '';
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
let sdk, bill = null, busy = false;

function message(text, tone = '') { const s = el('status'); s.textContent = text; s.className = tone; }

async function api(path, fields = {}) {
  let response;
  try {
    response = await fetch('/api/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, ...fields }), cache: 'no-store', signal: AbortSignal.timeout(25000) });
  } catch { throw Object.assign(Error(), { message: 'The connection timed out. Check your internet connection and the payment status before paying again.' }); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok && response.status !== 202) throw Object.assign(Error(), { code: data.error, message: data.message || 'Something went wrong. Please try again.' });
  return data;
}

function statusText(b) {
  switch (b.status) {
    case 'paid': return ['Payment received · ' + b.payment, 'good'];
    case 'partially_refunded': return ['Paid · ' + money(b.refunded_paise) + ' refunded', 'good'];
    case 'refunded': return ['This bill was refunded in full.', 'good'];
    case 'failed': return ['Your last payment attempt did not go through' + (b.last_failure?.description ? ': ' + b.last_failure.description : '') + '. You can try again.', 'bad'];
    case 'pending': return ['Payment started. If you already paid, tap "Check payment status" before paying again.', ''];
    case 'creating': return ['Your payment session is being prepared. Please wait a moment.', ''];
    case 'expired': return ['This bill link has expired. Please ask the staff for a new link.', 'bad'];
    case 'revoked': return ['This bill was cancelled by the restaurant. Please ask the staff for help.', 'bad'];
    default: return ['Please review your bill before paying.', ''];
  }
}

function show(b) {
  bill = b;
  const r = b.restaurant || {};
  if (r.name) { el('brand').textContent = r.name.toUpperCase(); document.title = r.name + ' · Bill ' + b.number + (live ? '' : ' · TEST'); }
  el('brandSub').textContent = [r.address, r.gstin && 'GSTIN ' + r.gstin].filter(Boolean).join(' · ');
  el('number').textContent = 'Bill ' + b.number;
  el('issued').textContent = when(b.created_at);
  el('serial').textContent = b.coupons?.length ? (b.coupons.length === 1 ? 'Coupon ' : b.coupons.length + ' coupons: ') + b.coupons.join(', ') : '';
  const body = document.querySelector('tbody');
  body.replaceChildren();
  for (const item of b.items || []) {
    const row = body.insertRow();
    for (const v of [item.name, item.qty, money(item.unit), money(item.amount)]) row.insertCell().textContent = v;
  }
  const rows = [['Subtotal', money(b.subtotal)]];
  if (b.discount) rows.push(['Discount' + (b.discount_name ? ' · ' + b.discount_name : ''), '−' + money(b.discount)]);
  for (const t of b.tax_lines || []) rows.push([`${t.name} ${(t.rate_bp / 100).toFixed(2)}%${b.tax_inclusive ? ' (included)' : ''}`, money(t.amount), b.tax_inclusive ? 'sub' : '']);
  rows.push(['Total payable', money(b.amount_paise), 'total']);
  if (b.refunded_paise) rows.push(['Refunded', money(b.refunded_paise)]);
  const dl = el('totals'); dl.replaceChildren();
  for (const [k, v, cls] of rows) {
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = k; dd.textContent = v; if (cls) dt.className = dd.className = cls;
    dl.append(dt, dd);
  }
  el('taxNote').textContent = b.tax_inclusive ? 'Prices include applicable taxes.' : '';
  el('details').hidden = false;
  const paid = ['paid', 'partially_refunded', 'refunded'].includes(b.status);
  pay.hidden = !b.payable || paid;
  pay.textContent = 'Pay ' + money(b.amount_paise) + (live ? '' : ' · Test mode');
  refresh.hidden = paid || ['expired', 'revoked'].includes(b.status);
  el('print').hidden = el('download').hidden = !paid;
  el('success').hidden = !paid; el('title').textContent = paid ? 'Receipt' : 'Your order';
  if (paid) {
    el('sAmount').textContent = money(b.amount_paise) + ' paid';
    const info = el('sInfo'); info.replaceChildren();
    for (const [k, v] of [['Bill', b.number], ['Paid on', when(b.paid_at)], ['Name', b.customer_name], ['Payment ID', b.payment]]) {
      if (!v) continue; const dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = k; dd.textContent = v; info.append(dt, dd);
    }
    const c = el('sCoupons'); c.hidden = !b.coupons?.length;
    if (b.coupons?.length) c.innerHTML = `<div class="small muted">Your coupon number${b.coupons.length > 1 ? 's' : ''}</div><div class="codes">${b.coupons.map(esc).join(' · ')}</div>`;
  }
  const [text, tone] = statusText(b);
  message(b.status === 'paid' ? '' : text, tone);
  if (paid) el('serial').textContent = '';
  // Save the receipt image to the phone once, automatically, the first time this bill shows as paid.
  if (b.status === 'paid') {
    const k = 'teahut_rcpt_' + b.number;
    let done = false; try { done = localStorage.getItem(k) === '1'; localStorage.setItem(k, '1'); } catch {}
    if (!done) setTimeout(() => el('download').click(), 600);
  }
  const sup = el('support'); sup.replaceChildren();
  if (r.support_email || r.phone) {
    sup.append('Need help? ');
    if (r.support_email) { const a = document.createElement('a'); a.href = 'mailto:' + r.support_email + '?subject=' + encodeURIComponent('Bill ' + b.number); a.textContent = r.support_email; sup.append(a); }
    if (r.support_email && r.phone) sup.append(' · ');
    if (r.phone) { const a = document.createElement('a'); a.href = 'tel:' + r.phone.replace(/[^+\d]/g, ''); a.textContent = r.phone; sup.append(a); }
  } else sup.textContent = 'Need help? Please ask the restaurant staff.';
}

function lock(on) { busy = on; pay.disabled = refresh.disabled = on; }

async function load() {
  if (busy) return;
  lock(true);
  try { show(await api('restaurant/bill')); }
  catch (e) { message(e.message || 'We could not load this bill.', 'bad'); refresh.hidden = false; pay.hidden = true; }
  finally { lock(false); }
}

function loadSDK(src = 'https://checkout.razorpay.com/v1/checkout.js') {
  return sdk ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = resolve;
    script.onerror = () => { sdk = null; reject(Object.assign(Error(), { message: 'The payment window could not load. Check your connection and try again.' })); };
    document.head.append(script);
  });
}


refresh.onclick = async () => { if (PROVIDER === 'cashfree' && bill?.state === 'pending') { lock(true); try { await api('restaurant/pay/verify'); } catch {} lock(false); } await load(); };
el('print').onclick = () => window.print();
el('download').onclick = () => {
  if (!bill) return;
  const b = bill, r = b.restaurant || {}, W = 720, pad = 48;
  const lines = [];
  const add = (l, rgt = '', o = {}) => lines.push({ l, r: rgt, ...o });
  add(r.name || 'Tea Hut by Classic Page', '', { size: 34, bold: true, gap: 50 });
  if (!live) add('TEST - NO REAL PAYMENT', '', { size: 20, bold: true, color: '#b00020' });
  add('PAYMENT SUCCESSFUL', '', { size: 24, bold: true, color: '#1b7f3b', gap: 44 });
  add('Bill', b.number); add('Paid on', when(b.paid_at));
  if (b.customer_name) add('Name', b.customer_name);
  add('Payment ID', b.payment, { size: 18 });
  add('', '', { rule: true });
  for (const i of b.items || []) add(i.qty + ' x ' + i.name, money(i.amount));
  add('Subtotal', money(b.subtotal));
  if (b.discount) add('Discount' + (b.discount_name ? ' (' + b.discount_name + ')' : ''), '-' + money(b.discount));
  for (const t of b.tax_lines || []) add(t.name + ' ' + (t.rate_bp / 100).toFixed(2) + '%' + (b.tax_inclusive ? ' (incl.)' : ''), money(t.amount), { size: 18 });
  add('', '', { rule: true });
  add('Total paid', money(b.amount_paise), { size: 30, bold: true, gap: 50 });
  if (b.refunded_paise) add('Refunded', money(b.refunded_paise));
  if (b.coupons?.length) { add('', '', { rule: true }); add('Coupon number' + (b.coupons.length > 1 ? 's' : ''), '', { size: 20 }); add(b.coupons.join('  '), '', { size: 32, bold: true, gap: 50 }); }
  const contact = [r.support_email, r.phone].filter(Boolean).join('  ·  ');
  if (contact) { add('', '', { rule: true }); add(contact, '', { size: 18, color: '#555' }); }
  const H = pad * 2 + lines.reduce((h, x) => h + (x.rule ? 24 : x.gap || 38), 0);
  const cv = document.createElement('canvas'); cv.width = W * 2; cv.height = H * 2;
  const g = cv.getContext('2d'); g.scale(2, 2); g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
  let y = pad;
  for (const x of lines) {
    if (x.rule) { g.strokeStyle = '#ddd'; g.beginPath(); g.moveTo(pad, y + 8); g.lineTo(W - pad, y + 8); g.stroke(); y += 24; continue; }
    const h = x.gap || 38; y += h * 0.75;
    g.font = (x.bold ? 'bold ' : '') + (x.size || 22) + 'px Arial, sans-serif'; g.fillStyle = x.color || '#111';
    g.textAlign = 'left'; g.fillText(x.l, pad, y, x.r ? W - pad * 2 - 260 : W - pad * 2);
    if (x.r) { g.textAlign = 'right'; g.fillText(x.r, W - pad, y, 300); }
    y += h * 0.25;
  }
  cv.toBlob(blob => {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'TeaHut-receipt-' + b.number + '.png';
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }, 'image/png');
};

pay.onclick = async () => {
  if (busy || !bill?.payable) return;
  lock(true);
  let settled = false;
  const unlock = () => lock(false);
  try {
    if (PROVIDER === 'cashfree') return await payCashfree(unlock);
    await loadSDK();
    const b = await api('razorpay/create-order');
    if (!b.order) { show(b); unlock(); return; }
    message(live ? 'Opening Razorpay checkout…' : 'Opening the Razorpay test checkout…');
    const widget = new window.Razorpay({
      key: b.key, order_id: b.order, amount: b.amount_paise, currency: 'INR',
      name: (b.restaurant && b.restaurant.name) || 'Tea Hut by Classic Page', description: (LABEL ? LABEL + ' · ' : '') + 'Bill ' + b.number,
      theme: { color: '#b78b40' }, retry: { enabled: false },
      modal: { ondismiss() { if (settled) return; message('Payment window closed. No payment was taken unless you completed it. Tap "Check payment status" before trying again.'); unlock(); } },
      handler: async result => {
        if (settled) return;
        settled = true;
        message('Confirming your payment with Razorpay…');
        try {
          const v = await api('razorpay/verify-payment', { razorpay_order_id: result.razorpay_order_id,
            razorpay_payment_id: result.razorpay_payment_id, razorpay_signature: result.razorpay_signature });
          unlock();
          if (v.state === 'paid') { await load(); return; }
          message(v.state === 'failed' ? 'The payment did not go through. You can try again.' : 'Payment is still being confirmed. Tap "Check payment status" in a minute.', v.state === 'failed' ? 'bad' : '');
        } catch (e) { unlock(); message(e.message || 'We could not confirm the payment yet. Tap "Check payment status" before paying again.', 'bad'); }
      }
    });
    widget.on('payment.failed', response => {
      if (settled) return;
      message('Payment attempt failed' + (response?.error?.description ? ': ' + response.error.description : '') + '. You can try again.', 'bad');
    });
    widget.open();
  } catch (e) { unlock(); message(e.message || 'Could not open checkout. Check the payment status before trying again.', 'bad'); }
};

// Cashfree: open its payment window, then ask our server to confirm with Cashfree (the window's answer is only a hint).
async function payCashfree(unlock) {
  const b = await api('restaurant/pay/start');
  if (!b.session) { show(b); unlock(); return; }
  try { sessionStorage.setItem('teahut_bill', token); } catch {}
  await loadSDK('https://sdk.cashfree.com/js/v3/cashfree.js');
  message(live ? 'Opening secure payment…' : 'Opening the Cashfree test payment…');
  const result = await window.Cashfree({ mode: b.cf_mode }).checkout({ paymentSessionId: b.session, redirectTarget: '_modal' });
  message('Confirming your payment…');
  await confirmCashfree(result?.error && !result?.paymentDetails ? 'closed' : 'done');
  unlock();
}

async function confirmCashfree(how) {
  for (let i = 0; i < 4; i++) {
    try {
      const v = await api('restaurant/pay/verify');
      if (v.state === 'paid') { await load(); return true; }
      if (v.state === 'failed') { await load(); message('The payment did not go through. You can try again.', 'bad'); return false; }
    } catch {}
    if (how === 'closed') break;
    await new Promise(r => setTimeout(r, 2500));
  }
  await load();
  if (!['paid'].includes(bill?.status)) message(how === 'closed' ? 'Payment window closed. No payment was taken unless you completed it. Tap "Check payment status" before trying again.'
    : 'Payment is still being confirmed. Tap "Check payment status" in a minute.');
  return false;
}

if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(token)) message('Please open the private bill link you received from the restaurant.', 'bad');
else modeThenLoad();

// Live mode removes every test label; until the Worker confirms it, the page keeps them.
async function modeThenLoad() {
  try { const c = await (await fetch('/api/restaurant/config', { cache: 'no-store' })).json(); live = c.mode === 'live'; PROVIDER = c.provider === 'cashfree' ? 'cashfree' : 'razorpay'; } catch {}
  if (live) {
    LABEL = '';
    document.querySelectorAll('.testonly').forEach(e => e.remove());
    document.querySelectorAll('.liveonly').forEach(e => { e.hidden = false; });
  }
  if (!location.hash && token) history.replaceState(null, '', location.pathname + '#' + token);
  if (PROVIDER === 'cashfree' && /[?&]cf_return\b/.test(location.search || '')) {
    history.replaceState(null, '', location.pathname + '#' + token); message('Confirming your payment…'); await confirmCashfree('done'); return;
  }
  await load();
  // Coming straight from the order page: open the payment window once.
  if (/[?&]pay\b/.test(location.search || '') && bill?.payable && !pay.hidden) { history.replaceState(null, '', location.pathname + location.hash); pay.click(); }
}
