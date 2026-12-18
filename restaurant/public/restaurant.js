// Customer checkout for a private restaurant bill link (/teahut#<token>; /restaurant#<token> still works). Test or live, as the Worker reports.
const el = id => document.getElementById(id);
const pay = el('pay'), refresh = el('refresh');
let LABEL = 'TEST — NO REAL PAYMENT', live = false;
const token = location.hash.slice(1).toLowerCase();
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
  const [text, tone] = statusText(b);
  message(text, tone);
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

function loadSDK() {
  return sdk ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.onload = resolve;
    script.onerror = () => { sdk = null; reject(Object.assign(Error(), { message: 'The payment window could not load. Check your connection and try again.' })); };
    document.head.append(script);
  });
}

function receiptHtml(b) {
  const r = b.restaurant || {};
  const line = (k, v) => `<tr><td>${esc(k)}</td><td style="text-align:right">${esc(v)}</td></tr>`;
  return `<!doctype html><meta charset="utf-8"><title>Receipt ${esc(b.number)}</title>
<body style="font-family:Arial,sans-serif;max-width:520px;margin:24px auto;color:#111">
${LABEL ? `<p style="border:2px solid #000;text-align:center;font-weight:bold;padding:6px">${LABEL}</p>` : ''}
<h2 style="margin:0">${esc(r.name || 'Tea Hut by Classic Page')}</h2><p>${esc([r.legal_name, r.address, r.gstin && 'GSTIN ' + r.gstin].filter(Boolean).join(' · '))}</p>
<p>Bill ${esc(b.number)}${b.coupons?.length ? '<br>Coupon' + (b.coupons.length > 1 ? 's' : '') + ' <b>' + esc(b.coupons.join(', ')) + '</b>' : ''}${b.customer_name ? '<br>Customer ' + esc(b.customer_name) : ''}<br>Issued ${esc(when(b.created_at))}<br>Paid ${esc(when(b.paid_at))}<br>${live ? 'Payment' : 'Test payment'} ${esc(b.payment)}</p>
<table style="width:100%;border-collapse:collapse">${(b.items || []).map(i => line(i.qty + ' × ' + i.name + ' @ ' + money(i.unit), money(i.amount))).join('')}
${line('Subtotal', money(b.subtotal))}${b.discount ? line('Discount' + (b.discount_name ? ' · ' + b.discount_name : ''), '-' + money(b.discount)) : ''}
${(b.tax_lines || []).map(t => line(`${t.name} ${(t.rate_bp / 100).toFixed(2)}%${b.tax_inclusive ? ' (included)' : ''}`, money(t.amount))).join('')}
<tr><td><b>Total paid</b></td><td style="text-align:right"><b>${esc(money(b.amount_paise))}</b></td></tr>
${b.refunded_paise ? line('Refunded', money(b.refunded_paise)) : ''}</table>
<p>${esc([r.support_email, r.phone].filter(Boolean).join(' · '))}</p><p>${esc(r.footer || '')}</p>
${LABEL ? `<p style="border:2px solid #000;text-align:center;font-weight:bold;padding:6px">${LABEL}</p>` : ''}</body>`;
}

refresh.onclick = load;
el('print').onclick = () => window.print();
el('download').onclick = () => {
  if (!bill) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([receiptHtml(bill)], { type: 'text/html' }));
  a.download = 'receipt-' + bill.number + '.html';
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
};

pay.onclick = async () => {
  if (busy || !bill?.payable) return;
  lock(true);
  let settled = false;
  const unlock = () => lock(false);
  try {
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

if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(token)) message('Please open the private bill link you received from the restaurant.', 'bad');
else modeThenLoad();

// Live mode removes every test label; until the Worker confirms it, the page keeps them.
async function modeThenLoad() {
  try { live = (await (await fetch('/api/restaurant/config', { cache: 'no-store' })).json()).mode === 'live'; } catch {}
  if (live) {
    LABEL = '';
    document.querySelectorAll('.testonly').forEach(e => e.remove());
    document.querySelectorAll('.liveonly').forEach(e => { e.hidden = false; });
  }
  await load();
  // Coming straight from the order page: open the payment window once.
  if (/[?&]pay\b/.test(location.search || '') && bill?.payable && !pay.hidden) { history.replaceState(null, '', location.pathname + location.hash); pay.click(); }
}
