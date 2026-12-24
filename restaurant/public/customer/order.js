// Customer order page: pick bowls, enter details, then pay on the bill page (/teahut?pay#<token>).
// Prices and the discount shown here are a preview only; the database computes the real bill.
import { showOffer, pageText } from './offer.js';
const el = id => document.getElementById(id);
const money = n => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format((n || 0) / 100);
const qty = new Map();
let menu = { items: [], discounts: [] }, busy = false;

function message(text, tone = '') { const s = el('status'); s.textContent = text; s.className = tone; }

async function post(path, body) {
  let r;
  try {
    r = await fetch('/api/restaurant/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), cache: 'no-store', signal: AbortSignal.timeout(25000) });
  } catch { throw Error('The connection timed out. Please check your internet and try again.'); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Error(data.message || 'Something went wrong. Please try again.');
  return data;
}

function preview() {
  let count = 0, sub = 0;
  for (const i of menu.items) { const q = qty.get(i.sku) || 0; count += q; sub += q * i.price_paise; }
  let disc = 0, name = '';
  for (const d of menu.discounts) {
    if (count < d.min_quantity) continue;
    const v = d.kind === 'percent' ? Math.floor((sub * d.value + 5000) / 10000) : d.value;
    if (v > disc) { disc = v; name = d.name; }
  }
  const dl = el('totals'); dl.replaceChildren(); dl.hidden = count === 0;
  const rows = [['Subtotal (' + count + (count === 1 ? ' bowl)' : ' bowls)'), money(sub)]];
  if (disc) rows.push([name, '−' + money(disc)]);
  rows.push(['Total', money(sub - disc), 'total']);
  for (const [k, v, cls] of rows) {
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = k; dd.textContent = v; if (cls) dt.className = dd.className = cls; dl.append(dt, dd);
  }
  const more = menu.discounts.length ? Math.max(0, Math.min(...menu.discounts.map(d => d.min_quantity)) - count) : 0;
  const R = menu.restaurant || {};
  const d0 = menu.discounts.reduce((a, d) => !a || d.min_quantity < a.min_quantity ? d : a, null);
  const what = d0 ? (d0.kind === 'percent' ? (d0.value / 100) + '% off the whole bill' : money(d0.value) + ' off') : '';
  el('offer').textContent = !d0 ? '' : disc ? 'You get ' + what + '.' : count && more ? `Add ${more} more for ${what}.` : (R.discount_text || `Order ${d0.min_quantity} or more and get ${what}.`);
  const max = R.max_items || 50, min = R.min_order_paise || 0;
  const closed = R.shop_open === false;
  el('submit').disabled = busy || count === 0 || closed || count > max || sub < min;
  el('submit').textContent = closed ? (R.closed_message || 'Online orders are paused') : count > max ? `Max ${max} items per order` :
    count && sub < min ? 'Minimum order ' + money(min) : count ? 'Continue to pay ' + money(sub - disc) : (R.order_button_text || 'Choose your items');
}

function render() {
  const box = el('menu'); box.replaceChildren();
  for (const i of menu.items) {
    const row = document.createElement('div'); row.className = 'dish';
    const info = document.createElement('div');
    if (i.image_url) { const im = document.createElement('img'); im.src = i.image_url; im.alt = i.name; im.className = 'dishimg'; im.loading = 'lazy'; row.append(im); }
    const n = document.createElement('div'); n.className = 'dname'; n.textContent = i.name + (i.sold_out ? ' · Sold out' : '');
    const p = document.createElement('div'); p.className = 'muted small'; p.textContent = (i.description ? i.description + ' · ' : '') + money(i.price_paise);
    info.append(n, p);
    const step = document.createElement('div'); step.className = 'stepper';
    const minus = document.createElement('button'), out = document.createElement('output'), plus = document.createElement('button');
    minus.type = plus.type = 'button'; minus.className = plus.className = 'ghost small';
    minus.textContent = '−'; plus.textContent = '+';
    minus.setAttribute('aria-label', 'One less ' + i.name); plus.setAttribute('aria-label', 'One more ' + i.name);
    const set = v => { qty.set(i.sku, Math.max(0, Math.min(20, v))); out.textContent = qty.get(i.sku); preview(); };
    minus.onclick = () => set((qty.get(i.sku) || 0) - 1); plus.onclick = () => set((qty.get(i.sku) || 0) + 1);
    out.textContent = qty.get(i.sku) || 0;
    if (i.sold_out) { minus.disabled = plus.disabled = true; row.classList.add('soldout'); }
    step.append(minus, out, plus); row.append(info, step); box.append(row);
  }
  preview();
}

el('form').onsubmit = async e => {
  e.preventDefault();
  if (busy) return;
  const name = el('name').value.trim(), phone = el('phone').value.replace(/\D/g, '').replace(/^91(?=\d{10}$)/, ''), email = el('email').value.trim(), address = el('address').value.trim();
  if (name.length < 2) return message('Please enter your name.', 'bad');
  if (!/^[6-9]\d{9}$/.test(phone)) return message('Please enter a valid 10-digit mobile number.', 'bad');
  if (address.length < 3) return message('Please enter your address (area and city).', 'bad');
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) return message('Please enter a valid email address for your invoice.', 'bad');
  busy = true; preview(); message('Preparing your order…');
  try {
    const lines = [...qty].filter(([, q]) => q > 0).map(([sku, q]) => ({ sku, qty: q }));
    const r = await post('order', { lines, name, phone, email, address, whatsapp: el('wa').checked });
    location.href = '/teahut?pay#' + r.token;
  } catch (err) { busy = false; preview(); message(err.message, 'bad'); }
};

(async () => {
  try {
    const cfg = await (await fetch('/api/restaurant/config', { cache: 'no-store' })).json().catch(() => ({}));
    if (cfg.whatsapp) el('waBox').hidden = false;
    if (cfg.mode === 'live') { document.querySelectorAll('.testonly').forEach(e => e.remove()); document.querySelectorAll('.liveonly').forEach(e => { e.hidden = false; }); }
    menu = await post('menu', {});
    showOffer(menu.restaurant, menu.offers || []); pageText(menu.restaurant || {}, 'order');
    if (menu.restaurant?.shop_open === false) message(menu.restaurant.closed_message || 'Sorry, we are not taking online orders right now.', 'bad');
    render();
  } catch (err) { el('menu').replaceChildren(); message(err.message, 'bad'); }
})();
