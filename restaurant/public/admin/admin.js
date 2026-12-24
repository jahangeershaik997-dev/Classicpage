// Restaurant owner CRM. Auth: Supabase Auth of the restaurant database project; every API call is
// authorised server-side by the Worker and again by the database functions.
const $ = id => document.getElementById(id);
const money = n => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format((n || 0) / 100);
let LABEL = 'TEST — NO REAL PAYMENT';
const when = d => d ? new Date(d).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '—';
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const KEY = 'cp-restaurant-session';
let cfg, session = JSON.parse(sessionStorage.getItem(KEY) || 'null'), catalog, offset = 0;
const PAGE = 50;

function note(text, bad) { const m = $('msg'); m.textContent = text || ''; m.className = 'small ' + (bad ? 'warn' : ''); }

async function auth(grant, body) {
  const r = await fetch(cfg.supabase_url + '/auth/v1/token?grant_type=' + grant, { method: 'POST',
    headers: { apikey: cfg.publishable_key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw Error('Sign-in failed. Check your email and password.');
  const s = await r.json();
  session = { access: s.access_token, refresh: s.refresh_token, until: Date.now() + (s.expires_in - 60) * 1000 };
  sessionStorage.setItem(KEY, JSON.stringify(session));
}

async function api(route, body, method = body === undefined ? 'GET' : 'POST', raw = false) {
  if (session && Date.now() > session.until) { try { await auth('refresh_token', { refresh_token: session.refresh }); } catch { signOut(); throw Error('Session expired. Sign in again.'); } }
  const r = await fetch('/api/restaurant/admin/' + route, { method, cache: 'no-store',
    headers: { Authorization: 'Bearer ' + session?.access, ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
    body: method === 'POST' ? JSON.stringify(body) : undefined });
  if (raw && r.ok) return r;
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) { signOut(); throw Error('Please sign in again.'); }
  if (!r.ok) throw Error(data.message || 'Request failed.');
  return data;
}

// Forgotten PIN: Supabase emails a one-time link back to /admin; the page then asks for a new 6-digit PIN.
async function sendReset() {
  const email = $('email').value.trim();
  if (!email) { $('loginMsg').textContent = 'Type your email above first, then tap "Forgot PIN?".'; return; }
  $('loginMsg').textContent = 'Sending…';
  const r = await fetch(cfg.supabase_url + '/auth/v1/recover?redirect_to=' + encodeURIComponent(location.origin + '/admin'), { method: 'POST',
    headers: { apikey: cfg.publishable_key, 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) }).catch(() => null);
  $('loginMsg').textContent = r && r.ok ? 'If that email belongs to the owner, a reset link is on its way. Open it on this device.'
    : 'Could not send the link right now (at most 2 per hour). Please try again later.';
}

async function savePin(ev) {
  ev.preventDefault();
  const a = $('pin1').value, b = $('pin2').value;
  if (!/^\d{6}$/.test(a)) { $('pinMsg').textContent = 'The PIN must be exactly 6 digits.'; return; }
  if (a !== b) { $('pinMsg').textContent = 'The two PINs do not match.'; return; }
  if (/^(\d)\1{5}$/.test(a) || '0123456789'.includes(a) || '9876543210'.includes(a)) { $('pinMsg').textContent = 'Choose a less obvious PIN (not 111111 or 123456).'; return; }
  const r = await fetch(cfg.supabase_url + '/auth/v1/user', { method: 'PUT',
    headers: { apikey: cfg.publishable_key, Authorization: 'Bearer ' + session.access, 'Content-Type': 'application/json' }, body: JSON.stringify({ password: a }) }).catch(() => null);
  if (!r || !r.ok) { $('pinMsg').textContent = 'The link has expired. Request a new one from the sign-in page.'; return; }
  $('pin1').value = $('pin2').value = '';
  $('setPin').hidden = true; await start();
}

function signOut() { session = null; sessionStorage.removeItem(KEY); $('app').hidden = true; $('login').hidden = false; }

function resetItem() { $('itemForm').reset(); $('itemForm').id.value = ''; $('itemForm').sku.readOnly = false; $('itemFormTitle').textContent = 'Add a new item'; }
let customers = [];
async function loadCustomers() { customers = await api('customers') || []; drawCustomers(); }
function drawCustomers() {
  const q = $('custQ').value.trim().toLowerCase();
  const list = customers.filter(c => !q || [c.name, c.phone, c.email].some(v => String(v || '').toLowerCase().includes(q)));
  $('custCount').textContent = list.length + ' of ' + customers.length + ' customers';
  const td = (label, html) => `<td data-label="${label}"><span>${html}</span></td>`;
  $('custRows').innerHTML = list.map(c => '<tr>' + td('Name', `<b>${esc(c.name || '—')}</b>`)
    + td('Mobile', c.phone ? `<a href="tel:+91${esc(c.phone)}">${esc(c.phone)}</a>` : '—')
    + td('Email', c.email ? `<a href="mailto:${esc(c.email)}">${esc(c.email)}</a>` : '—')
    + td('Orders', `${c.orders}${c.cash_orders ? ` <span class="muted small">(${c.cash_orders} cash)</span>` : ''}`)
    + td('Spent', money(c.spent_paise)) + td('Coupons', c.coupons) + td('WhatsApp', c.whatsapp ? 'Yes' : '—')
    + td('Last order', c.last_order ? new Date(c.last_order).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) : '')
    + td('Recent bills', (c.bills || []).map(esc).join(', ')) + '</tr>').join('') || '<tr><td colspan="9" class="muted">No customers yet.</td></tr>';
}
let bc = null;
async function loadBroadcasts() {
  bc = await api('broadcasts');
  $('bcInfo').innerHTML = bc.ready
    ? `Goes to <b>${bc.audience}</b> people who agreed to WhatsApp messages. ${bc.sent_today}/3 updates sent today.`
    : `<b>Not set up yet.</b> ${bc.audience} people are on the list. Sending starts once the AiSensy API key and the update campaign are added.`;
  $('bcSend').disabled = !bc.ready || bc.sent_today >= 3 || !bc.audience;
  const td = (l, h) => `<td data-label="${l}"><span>${h}</span></td>`;
  $('bcRows').innerHTML = bc.items.map(b => '<tr>' + td('Sent on', when(b.created_at)) + td('Message', esc(b.message)) + td('Delivered', b.sent + ' of ' + b.total)
    + td('Waiting', b.pending) + td('Failed', b.failed) + '</tr>').join('') || '<tr><td colspan="5" class="muted">No updates sent yet.</td></tr>';
}
function tab(name) {
  document.querySelectorAll('[data-panel]').forEach(p => p.hidden = p.dataset.panel !== name);
  document.querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-selected', b.dataset.tab === name));
  note('');
  ({ bills: loadBills, reports: runReport, consents: () => Promise.all([loadConsents(), loadBroadcasts()]), customers: loadCustomers, settings: loadOffers })[name]?.().catch(e => note(e.message, true));
}

const formData = form => Object.fromEntries([...new FormData(form)].filter(([, v]) => !(v instanceof File)).map(([k, v]) => [k, v === 'true' ? true : v === 'false' ? false : v]));
function fill(form, obj) { for (const el of form.elements) if (el.name && el.type !== 'file' && el.type !== 'checkbox') el.value = obj[el.name] ?? (el.tagName === 'SELECT' ? el.options[0]?.value : ''); }
const num = v => v === '' || v === undefined || v === null ? null : Number(v);

async function loadCatalog() {
  catalog = await api('catalog');
  const cats = Object.fromEntries(catalog.categories.map(c => [c.id, c]));
  // cart
  $('cart').innerHTML = catalog.items.filter(i => i.active && cats[i.category_id]?.active).map(i =>
    `<label>${esc(i.name)} · ${money(i.price_paise)}<input type="number" min="0" max="99" value="0" data-item="${i.id}" data-price="${i.price_paise}"></label>`).join('') || '<p class="muted">Add menu items first.</p>';
  $('discount').innerHTML = '<option value="">Automatic (best qualifying offer)</option>' +
    catalog.discounts.filter(d => d.active).map(d => `<option value="${d.id}">${esc(d.name)}</option>`).join('');
  $('cart').oninput = $('discount').onchange = preview; preview();
  // menu
  $('menuRows').innerHTML = catalog.items.map(i => `<tr data-row="${i.id}"><td>${i.image_url ? `<img src="${esc(i.image_url)}" alt="" style="width:48px;border-radius:6px">` : '—'}</td><td><input data-f="name" value="${esc(i.name)}" maxlength="80" style="min-width:150px"><div class="muted small">${esc(i.sku)}</div></td><td>${esc(cats[i.category_id]?.name)}</td><td><input data-f="price" type="number" step="0.01" min="0.01" value="${(i.price_paise / 100).toFixed(2)}" style="width:90px"></td><td><input data-f="active" type="checkbox"${i.active ? ' checked' : ''}></td><td><button class="ghost small" data-sold-out="${i.id}" data-to="${!i.sold_out}" type="button">${i.sold_out ? 'Sold out · make available' : 'Available · mark sold out'}</button></td><td><button class="small" data-quick-item="${i.id}" type="button">Save</button> <button class="ghost small" data-edit-item="${i.id}" type="button">More…</button></td></tr>`).join('');
  $('itemForm').category_id.innerHTML = catalog.categories.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
  $('catList').innerHTML = catalog.categories.map(c => `<button class="ghost small" data-edit-cat="${c.id}" type="button">${esc(c.name)} · ${c.kind}${c.active ? '' : ' (off)'}</button>`).join(' ');
  $('taxList').innerHTML = catalog.taxes.map(t => `<button class="ghost small" data-edit-tax="${t.id}" type="button">${esc(t.code)} ${(t.rate_bp / 100).toFixed(2)}%${t.active ? '' : ' (off)'}</button>`).join(' ') || '<p class="muted">No tax configured.</p>';
  $('discList').innerHTML = catalog.discounts.map(d => `<button class="ghost small" data-edit-disc="${d.id}" type="button">${esc(d.name)}${d.auto_apply ? ' · auto' : ''}${d.active ? '' : ' (off)'}</button>`).join(' ');
  const st = catalog.settings;
  fill($('settingsForm'), { ...st, prices_include_tax: String(st.prices_include_tax), shop_open: String(st.shop_open), daily_summary: String(st.daily_summary),
    min_order_rupees: st.min_order_paise / 100, coupon_min_rupees: st.coupon_min_bill_paise / 100 });
  for (const k of ['logo', 'banner']) { const u = st[k + '_url']; $(k + 'Now').hidden = $(k + 'Remove').hidden = !u; if (u) $(k + 'Now').src = u; }
  try {
    const c = await api('coupons');
    const cur = c.current, left = Math.max(0, cur.limit - cur.issued);
    $('seriesInfo').textContent = `Current series ${cur.prefix}: ${cur.issued} of ${cur.limit} coupons given, ${left} left` +
      (left ? ` (next is ${cur.prefix}${cur.issued + 1})` : ' — series full, enter a new letter to continue') + '.' +
      (c.series.length > 1 ? ' Earlier series: ' + c.series.filter(x => x.prefix !== cur.prefix).map(x => x.prefix + ' (' + x.issued + ')').join(', ') + '.' : '');
  } catch { $('seriesInfo').textContent = ''; }
}

function cartLines() {
  return [...document.querySelectorAll('[data-item]')].map(i => ({ item_id: Number(i.dataset.item), qty: Number(i.value), price: Number(i.dataset.price) }))
    .filter(l => Number.isInteger(l.qty) && l.qty > 0);
}
// Preview only; the server computes the binding amount.
function preview() {
  const lines = cartLines(), qty = lines.reduce((a, l) => a + l.qty, 0), sub = lines.reduce((a, l) => a + l.qty * l.price, 0);
  const pick = $('discount').value ? catalog.discounts.filter(d => String(d.id) === $('discount').value)
    : catalog.discounts.filter(d => d.active && d.auto_apply);
  let best = 0, name = '';
  for (const d of pick) if (qty >= d.min_quantity && sub >= d.min_subtotal_paise) {
    let v = d.kind === 'percent' ? Math.floor((sub * d.value + 5000) / 10000) : d.value;
    v = Math.min(v, d.max_discount_paise || v, sub - 1);
    if (v > best) { best = v; name = d.name; }
  }
  cartTotal = lines.length ? sub - best : 0; showChange();
  $('preview').textContent = lines.length ? `${qty} item(s) · subtotal ${money(sub)}${best ? ' · ' + name + ' −' + money(best) : ''} · estimated total ${money(sub - best)}${catalog.settings.prices_include_tax ? ' (tax included)' : ' + tax'}` : 'Choose quantities to build the bill.';
}

function drawQr(text) {
  const qr = new window.ClassicQR(-1, 1); qr.addData(text); qr.make();
  const n = qr.getModuleCount(), c = $('qr'), s = 6;
  c.width = c.height = (n + 8) * s;
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.fillStyle = '#000';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) g.fillRect((x + 4) * s, (y + 4) * s, s, s);
}

function showIssued(r) {
  $('issued').hidden = false;
  $('issuedNo').textContent = 'Bill CP-' + r.bill_no;
  $('issuedAmt').textContent = (r.amount_paise ? money(r.amount_paise) + ' · ' : '') + 'link valid until ' + when(r.expires_at);
  $('issuedLink').value = r.link;
  drawQr(r.link);
}

let cartTotal = 0;
function showChange() {
  const got = Math.round(Number($('cGot')?.value || 0) * 100);
  $('change').textContent = !cartTotal || !got ? '' : got < cartTotal ? `Short by ${money(cartTotal - got)}` : `Give back ${money(got - cartTotal)}`;
}
async function cashPaid() {
  const lines = cartLines();
  if (!lines.length) return note('Add at least one item.', true);
  const got = $('cGot').value === '' ? null : Math.round(Number($('cGot').value) * 100);
  if ($('cName').value.trim().length < 2) { $('cashBox').open = true; $('cName').focus(); return note('Enter the customer\'s name for the cash bill.', true); }
  if (!/^[6-9]\d{9}$/.test($('cPhone').value.replace(/\D/g, '').replace(/^91(?=\d{10}$)/, ''))) { $('cashBox').open = true; $('cPhone').focus(); return note('Enter the customer\'s 10-digit mobile for the cash bill.', true); }
  if ($('cWa').checked && !/^[6-9]\d{9}$/.test($('cPhone').value.replace(/\D/g, '').replace(/^91(?=\d{10}$)/, ''))) return note('Enter the customer\'s 10-digit mobile for the WhatsApp receipt.', true);
  if ($('cPhone').value.trim()) {
    let dup = [];
    try { dup = (await api('bill/recent', { phone: $('cPhone').value })).rows || []; } catch { dup = []; }
    if (dup.length && !confirm(`WARNING: this mobile already has a paid bill in the last 30 minutes:\n${dup.map(d => `${d.number} · ${money(d.amount_paise)} · ${d.pay_method === 'cash' ? 'cash' : 'online'}`).join('\n')}\n\nMake ANOTHER bill anyway?`)) return;
  }
  if (!confirm(`Mark this bill as PAID IN CASH (about ${money(cartTotal)})?`)) return;
  $('cashPaid').disabled = true;
  try {
    const b = await api('bill/cash', { lines: lines.map(({ item_id, qty }) => ({ item_id, qty })), discount_id: num($('discount').value),
      table_label: $('table').value, note: $('note').value, customer_name: $('cName').value, customer_phone: $('cPhone').value,
      customer_email: $('cEmail').value, customer_address: $('cAddr').value, cash_received_paise: got, whatsapp_consent: $('cWa').checked });
    $('issued').hidden = true;
    const d = $('cashDone'); d.hidden = false;
    d.innerHTML = `<p><b>${esc(b.number)}</b> · <span class="chip paid">paid in cash</span> · <b>${money(b.amount_paise)}</b></p>
      ${b.cash_received_paise != null ? `<p>Received ${money(b.cash_received_paise)} · <b>give back ${money(b.cash_received_paise - b.amount_paise)}</b></p>` : ''}
      ${b.coupons?.length ? `<p>Coupons: <b>${esc(b.coupons.join(', '))}</b></p>` : '<p class="muted small">No coupons for this bill.</p>'}
      <button class="ghost small" type="button" id="cashReceipt">Download / print receipt</button>`;
    $('cashReceipt').onclick = () => receiptDownload(b);
    note('Cash bill saved.');
    document.querySelectorAll('[data-item]').forEach(i => i.value = 0);
    for (const k of ['cName', 'cPhone', 'cAddr', 'cEmail', 'cGot']) $(k).value = ''; $('cWa').checked = false;
    preview();
  } catch (e) { note(e.message, true); } finally { $('cashPaid').disabled = false; }
}

async function issue() {
  const lines = cartLines();
  if (!lines.length) return note('Add at least one item.', true);
  $('issue').disabled = true;
  try {
    const r = await api('bills', { lines: lines.map(({ item_id, qty }) => ({ item_id, qty })), discount_id: num($('discount').value),
      valid_minutes: num($('validity').value), table_label: $('table').value, note: $('note').value });
    showIssued(r); note('Bill created.');
    document.querySelectorAll('[data-item]').forEach(i => i.value = 0); preview();
  } catch (e) { note(e.message, true); } finally { $('issue').disabled = false; }
}

function filterQuery() {
  const p = new URLSearchParams();
  for (const [k, id] of [['q', 'fq'], ['status', 'fstatus'], ['from', 'ffrom'], ['to', 'fto']]) if ($(id).value) p.set(k, $(id).value.trim());
  return p;
}
async function loadBills() {
  const p = filterQuery(); p.set('limit', PAGE); p.set('offset', offset);
  const r = await api('bills?' + p);
  $('count').textContent = `${r.total} bill(s)`;
  $('billRows').innerHTML = r.rows.map(b => `<tr><td>${esc(b.number)}${b.coupons?.length ? '<div class="small">Coupons <b>' + esc(b.coupons.join(', ')) + '</b></div>' : ''}${b.customer_name ? '<div class="small">' + esc(b.customer_name) + (b.customer_phone ? ' · ' + esc(b.customer_phone) : '') + '</div>' : ''}${b.table_label ? '<div class="muted small">' + esc(b.table_label) + '</div>' : ''}${b.needs_attention ? '<div class="warn small">⚠ ' + esc(b.needs_attention) + '</div>' : ''}</td>
    <td><span class="chip ${esc(b.status)}">${esc(b.status.replace('_', ' '))}</span>${b.paid_at ? `<div class="small">${b.pay_method === 'cash' ? '💵 Cash' : '💳 Online'}</div>` : ''}</td><td>${when(b.created_at)}</td><td>${money(b.amount_paise)}</td>
    <td>${b.refunded_paise ? money(b.refunded_paise) : '—'}</td><td class="small">${Object.entries(b.notifications || {}).map(([k, v]) => `<span class="chip ${esc(k)}">${esc(k)} ${v}</span>`).join(' ') || '—'}</td>
    <td><button class="ghost small" data-bill="${b.id}" type="button">Open</button></td></tr>`).join('') || '<tr><td colspan="7" class="muted">No bills match.</td></tr>';
  $('prev').disabled = offset === 0; $('next').disabled = offset + PAGE >= r.total;
}

async function openBill(id) {
  const b = await api('bill?id=' + id);
  const unpaid = !['paid', 'partially_refunded', 'refunded'].includes(b.status);
  $('detailBody').innerHTML = `<h2>${esc(b.number)} <span class="chip ${esc(b.status)}">${esc(b.status)}</span></h2>
  <p class="muted small">Created ${when(b.created_at)} · expires ${when(b.expires_at)}${b.paid_at ? ' · paid ' + when(b.paid_at) : ''}${b.revoked_at ? ' · cancelled: ' + esc(b.revoke_reason || '') : ''}</p>
  ${b.needs_attention ? `<p class="warn">⚠ ${esc(b.needs_attention)} <button class="ghost small" data-resolve="${b.id}" type="button">Mark resolved</button></p>` : ''}
  <table>${b.items.map(i => `<tr><td>${i.qty} × ${esc(i.name)}</td><td>${money(i.amount)}</td></tr>`).join('')}
  <tr><td>Subtotal</td><td>${money(b.subtotal)}</td></tr>${b.discount ? `<tr><td>Discount · ${esc(b.discount_name)}</td><td>−${money(b.discount)}</td></tr>` : ''}
  ${b.tax_lines.map(t => `<tr><td>${esc(t.name)} ${(t.rate_bp / 100).toFixed(2)}%${b.tax_inclusive ? ' (incl.)' : ''}</td><td>${money(t.amount)}</td></tr>`).join('')}
  <tr><td><b>Total</b></td><td><b>${money(b.amount_paise)}</b></td></tr>${b.refunded_paise ? `<tr><td>Refunded</td><td>${money(b.refunded_paise)}</td></tr>` : ''}</table>
  ${b.pay_method === 'cash' ? `<p><span class="chip paid">💵 Paid in cash</span>${b.cash_received_paise != null ? ' · received ' + money(b.cash_received_paise) + ' · change ' + money(b.cash_received_paise - b.amount_paise) : ''}</p>` : ''}
  <h2>Payments</h2>${b.payments.map(p => `<p class="small"><span class="chip ${esc(p.status)}">${esc(p.status)}</span> ${esc(p.payment_id)} · ${money(p.amount_paise)} · ${esc(p.method || '')} ${p.error_description ? '· ' + esc(p.error_description) : ''}</p>`).join('') || '<p class="muted small">None yet.</p>'}
  <h2>Refunds</h2>${b.refunds.map(r => `<p class="small"><span class="chip ${esc(r.status === 'processed' ? 'refunded' : r.status)}">${esc(r.status)}</span> ${esc(r.refund_id)} · ${money(r.amount_paise)}</p>`).join('') || '<p class="muted small">None. Refunds are issued from the Cashfree dashboard and tracked here automatically.</p>'}
  <h2>Receipts</h2>${b.notifications.map(n => `<p class="small"><span class="chip ${esc(n.status)}">${esc(n.status)}</span> ${esc(n.kind.replace('_', ' '))} · ${esc(n.channel)} → ${esc(n.role)} ${esc(n.recipient)} · tries ${n.attempts}${n.last_error ? ' · ' + esc(n.last_error) : ''} ${['failed', 'dead'].includes(n.status) ? `<button class="ghost small" data-retry="${n.id}" type="button">Retry</button>` : ''}</p>`).join('') || '<p class="muted small">None.</p>'}
  <h2>Activity</h2><div class="small muted">${b.events.map(e => `${when(e.at)} · ${esc(e.source)} · ${esc(e.type)} · ${esc(e.outcome || '')}`).join('<br>')}</div>
  <div class="actions" style="margin-top:16px">${unpaid && !b.revoked_at ? `<button data-reissue="${b.id}" type="button">New private link + QR</button><button class="ghost" data-revoke="${b.id}" type="button">Cancel bill</button>` : ''}
  <button class="ghost" data-receipt type="button">Download receipt</button></div>`;
  $('detailBody').dataset.bill = JSON.stringify(b);
  $('detail').showModal();
}

function receiptDownload(b) {
  const lines = [b.pay_method === 'cash' ? '' : LABEL, b.restaurant?.name || 'Tea Hut by Classic Page', 'Bill ' + b.number + ' · ' + when(b.created_at), '',
    ...b.items.map(i => `${i.qty} × ${i.name} @ ${money(i.unit)} = ${money(i.amount)}`), '', 'Subtotal ' + money(b.subtotal),
    ...(b.discount ? ['Discount (' + b.discount_name + ') -' + money(b.discount)] : []),
    ...b.tax_lines.map(t => `${t.name} ${(t.rate_bp / 100).toFixed(2)}%${b.tax_inclusive ? ' (included)' : ''} ${money(t.amount)}`),
    'Total ' + money(b.amount_paise), b.pay_method === 'cash' && b.paid_at ? 'Paid in cash' + (b.cash_received_paise != null ? ' · received ' + money(b.cash_received_paise) + ' · change ' + money(b.cash_received_paise - b.amount_paise) : '') : b.payment_id ? (LABEL ? 'Test payment ' : 'Payment ') + b.payment_id : 'Unpaid',
    b.coupons?.length ? 'Coupons: ' + b.coupons.join(', ') : '', b.refunded_paise ? 'Refunded ' + money(b.refunded_paise) : '',
    '', LABEL].filter((v, i, all) => v || (i > 0 && i < all.length - 1));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([lines.join('\r\n')], { type: 'text/plain' }));
  a.download = 'receipt-' + b.number + '.txt'; document.body.append(a); a.click(); a.remove();
}

async function runReport() {
  const p = new URLSearchParams({ bucket: $('bucket').value });
  if ($('rfrom').value) p.set('from', $('rfrom').value); if ($('rto').value) p.set('to', $('rto').value);
  const r = await api('report?' + p);
  const sum = k => r.rows.reduce((a, x) => a + Number(x[k] || 0), 0);
  $('kpis').innerHTML = [['Paid bills', sum('paid_bills')], ['Gross', money(sum('gross_paise'))], ['Cash', money(sum('cash_paise'))], ['Online', money(sum('online_paise'))], ['Refunded', money(sum('refunded_paise'))],
    ['Net', money(sum('net_paise'))], ['Needs attention', r.open_attention]].map(([k, v]) => `<div class="kpi">${k}<b>${v}</b></div>`).join('');
  $('reportRows').innerHTML = r.rows.map(x => `<tr><td>${esc(x.period)}</td><td>${x.paid_bills}</td><td>${money(x.gross_paise)}</td><td>${money(x.cash_paise)}</td><td>${money(x.online_paise)}</td><td>${money(x.discount_paise)}</td><td>${money(x.tax_paise)}</td><td>${money(x.refunded_paise)}</td><td>${money(x.net_paise)}</td></tr>`).join('') || '<tr><td colspan="9" class="muted">No paid bills in this range.</td></tr>';
}

let offers = [];
const day = d => new Date(d + 'T00:00:00+05:30').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
async function loadOffers() {
  offers = await api('offers');
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  $('offerRows').innerHTML = offers.map(o => {
    const status = !o.active ? 'Hidden' : o.ends_on < today ? 'Ended' : o.starts_on > today ? 'Upcoming' : 'Running now';
    return `<tr><td>${o.image_url ? `<img src="${esc(o.image_url)}" alt="" style="width:64px;border-radius:6px">` : '—'}</td><td>${esc(o.title)}</td><td>${day(o.starts_on)} – ${day(o.ends_on)}</td><td>${esc(o.prize || '—')}</td><td>${o.worth_paise != null ? money(o.worth_paise) : '—'}</td><td>${status}</td><td>${o.coupons}</td>
      <td><button class="ghost small" data-edit-offer="${o.id}" type="button">Edit</button> <button class="ghost small" data-del-offer="${o.id}" type="button">Delete</button></td></tr>`;
  }).join('') || '<tr><td colspan="7" class="muted">No offers yet. Add one below.</td></tr>';
}
function resetOffer() { $('offerForm').reset(); $('offerForm').id.value = ''; $('offerFormTitle').textContent = 'Add an offer'; $('offerPreview').hidden = true; }
// Shrink the chosen picture in the browser (max 1200px, JPEG) so it uploads fast and loads fast for customers.
async function shrink(file) {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error('Please choose a JPG, PNG or WebP picture.');
  const bmp = await createImageBitmap(file);
  for (const [max, q] of [[1200, 0.82], [1000, 0.72], [800, 0.62], [600, 0.55]]) {
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const url = c.toDataURL('image/jpeg', q);
    if (url.length <= 600000) return url;
  }
  throw new Error('That picture is too large. Please choose a smaller one.');
}

async function loadConsents() {
  const rows = await api('consents');
  const td = (l, h) => `<td data-label="${l}"><span>${h}</span></td>`;
  $('consentRows').innerHTML = rows.map(c => '<tr>' + td('Number', `<b>${esc(c.recipient)}</b>`) + td('Role', esc(c.role)) + td('Agreed on', when(c.granted_at))
    + td('How', esc(c.source)) + td('Stopped', c.revoked_at ? when(c.revoked_at) + ' · ' + esc(c.revoke_source || '') : '—')
    + td('', c.revoked_at ? '' : `<button class="ghost small" data-revoke-consent="${esc(c.recipient)}" type="button">Stop messages</button>`) + '</tr>').join('') || '<tr><td colspan="6" class="muted">No consent recorded.</td></tr>';
}

async function save(route, body, done = 'Saved.') {
  try { await api(route, body); note(done); await loadCatalog(); } catch (e) { note(e.message, true); }
}

function wire() {
  document.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => tab(b.dataset.tab));
  $('signout').onclick = signOut;
  $('issue').onclick = () => { $('cashDone').hidden = true; issue(); };
  $('cashPaid').onclick = cashPaid; $('cGot').oninput = showChange;
  $('copyLink').onclick = () => navigator.clipboard?.writeText($('issuedLink').value).then(() => note('Link copied.'));
  $('printQr').onclick = () => { const w = window.open('', '_blank', 'noopener=no'); if (!w) return;
    w.document.write(`<title>${esc($('issuedNo').textContent)}</title><p style="font:bold 18px Arial;text-align:center">${esc($('issuedNo').textContent)}${LABEL ? '<br>' + LABEL : ''}</p><img style="display:block;margin:auto;width:300px" src="${$('qr').toDataURL()}">`);
    w.document.close(); w.print(); };
  $('search').onclick = () => { offset = 0; loadBills().catch(e => note(e.message, true)); };
  $('prev').onclick = () => { offset = Math.max(0, offset - PAGE); loadBills().catch(e => note(e.message, true)); };
  $('next').onclick = () => { offset += PAGE; loadBills().catch(e => note(e.message, true)); };
  $('csv').onclick = async () => {
    try { const r = await api('export.csv?' + filterQuery(), undefined, 'GET', true);
      const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = 'restaurant-bills.csv';
      document.body.append(a); a.click(); a.remove(); } catch (e) { note(e.message, true); } };
  $('runReport').onclick = () => runReport().catch(e => note(e.message, true));
  $('closeDetail').onclick = () => $('detail').close();
  document.body.addEventListener('click', async ev => {
    const t = ev.target.closest('button'); if (!t) return;
    const d = t.dataset;
    try {
      if (d.bill) await openBill(d.bill);
      else if (d.retry) { await api('notification/retry', { id: Number(d.retry) }); note('Queued for retry.'); $('detail').close(); }
      else if (d.revoke) { const reason = prompt('Reason for cancelling this bill?'); if (reason === null) return;
        await api('bill/revoke', { id: d.revoke, reason }); note('Bill cancelled.'); $('detail').close(); loadBills(); }
      else if (d.reissue) { const r = await api('bill/reissue', { id: d.reissue, valid_minutes: num($('validity').value) });
        $('detail').close(); tab('new'); showIssued(r); note('New link created. The previous link no longer works.'); }
      else if (d.resolve) { await api('bill/resolve', { id: d.resolve, note: prompt('Resolution note (e.g. refunded in Cashfree)') || '' }); $('detail').close(); loadBills(); }
      else if ('receipt' in d) receiptDownload(JSON.parse($('detailBody').dataset.bill));
      else if (d.editItem) { const i = catalog.items.find(x => String(x.id) === d.editItem); fill($('itemForm'), { ...i, price: (i.price_paise / 100).toFixed(2), active: String(i.active) }); $('itemForm').sku.readOnly = true;
        $('itemFormTitle').textContent = 'Editing: ' + i.name; $('itemForm').scrollIntoView({ behavior: 'smooth' }); }
      else if (d.quickItem) { const i = catalog.items.find(x => String(x.id) === d.quickItem), row = t.closest('tr'), v = f => row.querySelector(`[data-f="${f}"]`);
        const price = Number(v('price').value); if (!v('name').value.trim() || !(price > 0)) return note('Enter a name and a price above 0.', true);
        await api('item', { id: i.id, category_id: i.category_id, sku: i.sku, name: v('name').value.trim(), description: i.description || '',
          price_paise: Math.round(price * 100), active: v('active').checked });
        note('Saved: ' + v('name').value.trim()); await loadCatalog(); }
      else if (d.editCat) { const c = catalog.categories.find(x => String(x.id) === d.editCat); fill($('catForm'), { ...c, active: String(c.active) }); }
      else if (d.editTax) { const x = catalog.taxes.find(y => String(y.id) === d.editTax); fill($('taxForm'), { ...x, active: String(x.active) }); $('taxForm').code.readOnly = true; }
      else if (d.editDisc) { const x = catalog.discounts.find(y => String(y.id) === d.editDisc); fill($('discForm'), { ...x, active: String(x.active), auto_apply: String(x.auto_apply) }); }
      else if (d.soldOut) { await api('item/sold-out', { id: Number(d.soldOut), sold_out: d.to === 'true' }); note(d.to === 'true' ? 'Marked sold out.' : 'Available again.'); await loadCatalog(); }
      else if (d.editOffer) { const o = offers.find(x => String(x.id) === d.editOffer);
        fill($('offerForm'), { ...o, worth: o.worth_paise != null ? o.worth_paise / 100 : '', active: String(o.active) });
        $('offerFormTitle').textContent = 'Edit offer: ' + o.title;
        $('offerPreview').hidden = !o.image_url; if (o.image_url) $('offerPreview').src = o.image_url; $('offerForm').scrollIntoView({ behavior: 'smooth' }); }
      else if (d.delOffer) { if (!confirm('Delete this offer?')) return;
        const r = await api('offer/delete', { id: Number(d.delOffer) });
        note(r.outcome === 'turned_off' ? 'This offer already has coupons, so it was hidden instead of deleted.' : 'Offer deleted.'); await loadOffers(); }
      else if (d.revokeConsent) { await api('consent', { action: 'revoke', recipient: d.revokeConsent }); loadConsents(); }
    } catch (e) { note(e.message, true); }
  });
  $('itemForm').onsubmit = async ev => { ev.preventDefault(); const f = formData(ev.target);
    try { const file = ev.target.photo.files[0]; const pic = file ? await shrink(file) : null;
      const r = await api('item', { id: num(f.id), category_id: num(f.category_id), sku: f.sku, name: f.name, description: f.description,
        price_paise: Math.round(Number(f.price) * 100), active: f.active });
      if (pic || f.remove_photo) await api('item/image', { id: r.id, image: pic || '' });
      note('Item saved.'); resetItem(); await loadCatalog(); } catch (e) { note(e.message, true); } };
  $('itemNew').onclick = resetItem;
  $('custQ').oninput = drawCustomers;
  $('custCsv').onclick = async () => {
    try { const r = await api('customers.csv', undefined, 'GET', true);
      const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = 'customers.csv';
      document.body.append(a); a.click(); a.remove(); } catch (e) { note(e.message, true); } };
  $('catForm').onsubmit = ev => { ev.preventDefault(); const f = formData(ev.target); save('category', { id: num(f.id), name: f.name, kind: f.kind, active: f.active }).then(() => ev.target.reset()); };
  $('taxForm').onsubmit = ev => { ev.preventDefault(); const f = formData(ev.target);
    save('tax', { id: num(f.id), code: f.code, name: f.name, rate_bp: num(f.rate_bp), active: f.active }).then(() => { ev.target.reset(); ev.target.code.readOnly = false; }); };
  $('discForm').onsubmit = ev => { ev.preventDefault(); const f = formData(ev.target);
    save('discount', { id: num(f.id), name: f.name, kind: f.kind, value: num(f.value), min_quantity: num(f.min_quantity),
      min_subtotal_paise: num(f.min_subtotal_paise), auto_apply: f.auto_apply, active: f.active }).then(() => ev.target.reset()); };
  $('settingsForm').onsubmit = ev => { ev.preventDefault(); const f = formData(ev.target);
    const paise = v => v === '' || v == null ? null : Math.round(Number(v) * 100);
    const { min_order_rupees, coupon_min_rupees, ...rest } = f;
    save('settings', { ...rest, bill_validity_minutes: num(f.bill_validity_minutes), coupon_limit: num(f.coupon_limit), max_items: num(f.max_items),
      min_order_paise: paise(min_order_rupees), coupon_min_bill_paise: paise(coupon_min_rupees) }, 'Saved. Your website is updated.'); };
  for (const k of ['logo', 'banner']) {
    $(k + 'File').onchange = async ev => { const file = ev.target.files[0]; if (!file) return;
      try { note('Uploading ' + k + '…'); await api('site/image', { kind: k, image: await shrink(file) }); ev.target.value = ''; note(k === 'logo' ? 'Logo saved.' : 'Banner saved.'); await loadCatalog(); }
      catch (e) { note(e.message, true); } };
    $(k + 'Remove').onclick = async () => { if (!confirm('Remove the ' + k + '?')) return;
      try { await api('site/image', { kind: k, image: '' }); note('Removed.'); await loadCatalog(); } catch (e) { note(e.message, true); } };
  }
  $('couponCsv').onclick = async () => {
    try { const r = await api('coupons.csv', undefined, 'GET', true);
      const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = 'coupons.csv';
      document.body.append(a); a.click(); a.remove(); } catch (e) { note(e.message, true); } };
  $('offerNew').onclick = resetOffer;
  $('offerForm').onsubmit = async ev => { ev.preventDefault(); const f = formData(ev.target);
    try { const file = ev.target.picture.files[0]; const pic = file ? await shrink(file) : null;
      const saved = await api('offer', { id: num(f.id), title: f.title, starts_on: f.starts_on, ends_on: f.ends_on, prize: f.prize, details: f.details, steps: f.steps,
        worth_paise: f.worth === '' ? null : Math.round(Number(f.worth) * 100), active: f.active });
      if (pic || f.remove_picture) await api('offer/image', { id: saved.id, image: pic || '' });
      note('Offer saved. It now shows on the customer website.'); resetOffer(); await loadOffers(); } catch (e) { note(e.message, true); } };
  $('consentForm').onsubmit = async ev => { ev.preventDefault(); const f = formData(ev.target);
    try { await api('consent', { action: 'grant', ...f }); ev.target.reset(); note('Consent recorded.'); loadConsents(); } catch (e) { note(e.message, true); } };
  $('bcMsg').oninput = () => { $('bcCount').textContent = $('bcMsg').value.length; };
  $('bcForm').onsubmit = async ev => { ev.preventDefault(); const m = $('bcMsg').value.trim();
    if (!bc?.ready) return note('WhatsApp updates are not set up yet.', true);
    if (!confirm(`Send this update to ${bc.audience} people on WhatsApp?\n\n"${m}"`)) return;
    $('bcSend').disabled = true;
    try { const r = await api('broadcast', { message: m }); $('bcMsg').value = ''; $('bcCount').textContent = 0;
      note(`Sending to ${r.total} people. Refresh this tab in a minute to see delivery.`); } catch (e) { note(e.message, true); }
    loadBroadcasts().catch(() => {}); };
  $('bulkConsent').onsubmit = async ev => { ev.preventDefault();
    const nums = [...new Set($('bulkNums').value.split(/[\n,;]+/).map(x => x.replace(/\D/g, '')).filter(Boolean)
      .map(x => x.length === 10 ? '91' + x : x.length === 11 && x[0] === '0' ? '91' + x.slice(1) : x))];
    const good = nums.filter(x => /^91[6-9]\d{9}$/.test(x)), bad = nums.filter(x => !good.includes(x));
    if (!good.length) return note('No valid Indian mobile numbers found.', true);
    if (!confirm(`Add ${good.length} numbers as agreed to WhatsApp messages?` + (bad.length ? `\n${bad.length} skipped (not valid mobiles).` : ''))) return;
    let done = 0, failed = 0;
    for (const n of good) { try { await api('consent', { action: 'grant', recipient: n, role: 'customer', source: $('bulkSource').value.trim(), evidence: 'bulk add by owner' }); done++; } catch { failed++; }
      $('bulkMsg').textContent = `Adding… ${done + failed}/${good.length}`; }
    $('bulkMsg').textContent = `Added ${done}.` + (failed ? ` ${failed} failed.` : '') + (bad.length ? ` Skipped: ${bad.join(', ')}` : '');
    if (!failed) $('bulkNums').value = ''; loadConsents(); };
  $('loginForm').onsubmit = async ev => {
    ev.preventDefault(); $('loginMsg').textContent = 'Signing in…';
    try { await auth('password', { email: $('email').value.trim(), password: $('password').value }); $('password').value = ''; await start(); }
    catch (e) { $('loginMsg').textContent = e.message; }
  };
}

async function start() {
  try {
    const me = await api('session');
    $('who').textContent = 'Signed in as ' + me.display_name + ' (' + me.role + ')';
    $('login').hidden = true; $('app').hidden = false;
    await loadCatalog(); tab('new');
  } catch (e) { signOut(); $('loginMsg').textContent = e.message === 'You do not have access to this action.' ? 'This account is not a restaurant owner.' : e.message; }
}

(async () => {
  wire();
  try { cfg = await (await fetch('/api/restaurant/config', { cache: 'no-store' })).json(); } catch {}
  if (cfg?.mode === 'live') { LABEL = ''; document.querySelectorAll('.testonly').forEach(e => e.remove()); }
  $('forgot').onclick = sendReset; $('pinForm').onsubmit = savePin;
  const h = new URLSearchParams(location.hash.slice(1));
  if (h.get('type') === 'recovery' && h.get('access_token')) {
    session = { access: h.get('access_token'), refresh: h.get('refresh_token'), until: Date.now() + (Number(h.get('expires_in')) - 60) * 1000 };
    sessionStorage.setItem(KEY, JSON.stringify(session));
    history.replaceState(null, '', location.pathname);
    $('login').hidden = true; $('setPin').hidden = false; return;
  }
  if (!cfg?.publishable_key) { $('login').hidden = false; $('loginMsg').textContent = 'The sandbox is not configured yet (missing RESTAURANT_TEST_DB_PUBLISHABLE_KEY).'; return; }
  if (session) start(); else $('login').hidden = false;
})();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/admin.sw.js', { scope: '/admin' }).catch(() => {});
