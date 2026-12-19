// Shows the owner's festival offers (CRM Offers tab) that are running now or coming up.
const fmt = d => new Date(d + 'T00:00:00+05:30').toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
const rupees = p => '₹' + (p / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
// Site-wide look from the CRM: brand, logo, banner, colours, announcement, WhatsApp button, footer links.
export function applySite(s = {}, page = '') {
  const q = sel => document.querySelector(sel);
  const brand = q('#brand'), tag = q('header .muted');
  if (brand && s.brand_name) brand.textContent = s.brand_name;
  if (tag && s.brand_tagline) tag.textContent = s.brand_tagline;
  if (s.logo_url && q('header') && !q('#siteLogo')) {
    const im = document.createElement('img'); im.id = 'siteLogo'; im.src = s.logo_url; im.alt = s.brand_name || 'Logo'; q('header').prepend(im);
  }
  if (page === 'home' && s.banner_url && q('.hero') && !q('#siteBanner')) {
    const im = document.createElement('img'); im.id = 'siteBanner'; im.src = s.banner_url; im.alt = ''; q('.hero').prepend(im);
  }
  const hex = v => /^#[0-9a-fA-F]{6}$/.test(v || '') ? v : null;
  const acc = hex(s.theme_accent), bg = hex(s.theme_bg);
  if ((acc || bg) && !q('#siteTheme')) {
    const st = document.createElement('style'); st.id = 'siteTheme';
    st.textContent = (bg ? `body{background:radial-gradient(ellipse at top,${bg}cc,transparent 55%),${bg}}` : '') +
      (acc ? `header,h2,.otitle,.odates,.offer,.offerlink,#siteFooter a{color:${acc}}.button,button[type=submit]:not(.ghost),.hero .button{background:${acc};border-color:${acc}}.offerbanner,article,.panel{border-color:${acc}66}` : '');
    document.head.append(st);
  }
  if (s.announcement && !q('#siteNotice')) {
    const n = document.createElement('div'); n.id = 'siteNotice'; n.textContent = s.announcement; document.body.prepend(n);
  }
  if (s.whatsapp_number && !q('#waButton')) {
    const a = document.createElement('a'); a.id = 'waButton'; a.href = 'https://wa.me/' + s.whatsapp_number + '?text=' + encodeURIComponent('Hi ' + (s.brand_name || 'Tea Hut') + '!');
    a.target = '_blank'; a.rel = 'noopener'; a.textContent = 'Chat on WhatsApp'; document.body.append(a);
  }
  const main = q('main');
  if (main && !q('#siteFooter')) {
    const f = document.createElement('nav'); f.id = 'siteFooter';
    const link = (text, href, ext) => { const a = document.createElement('a'); a.href = href; a.textContent = text; if (ext) { a.target = '_blank'; a.rel = 'noopener'; } f.append(a); };
    if (s.instagram_url) link('Instagram', s.instagram_url, 1);
    if (s.facebook_url) link('Facebook', s.facebook_url, 1);
    if (s.maps_url) link('Google Maps & reviews', s.maps_url, 1);
    const pol = s.policies || {};
    if (pol.terms) link('Terms', '/teahut/terms'); if (pol.privacy) link('Privacy', '/teahut/privacy');
    if (pol.refund) link('Refunds', '/teahut/refund'); if (pol.shipping) link('Delivery', '/teahut/shipping');
    link('Contact us', '/teahut/contact');
    if (f.childElementCount) main.append(f);
  }
}

// Owner's page text from the CRM; empty fields keep the default wording in the page.
export function pageText(s, page) {
  const set = (id, v) => { const e = document.getElementById(id); if (e && v) e.textContent = v; };
  set('heroTitle', page === 'order' ? s.order_title : s.hero_title);
  set('heroText', page === 'order' ? s.order_text : s.hero_text);
  set('offerLine', s.offer_line);
  document.querySelectorAll('.discountText').forEach(e => { if (s.discount_text) e.textContent = s.discount_text; });
  applySite(s, page);
}
export function showOffer(s, offers = []) {
  const box = document.getElementById('offerBanner');
  if (!box) return;
  const list = document.getElementById('offerList');
  if (!offers.length || !list) return;
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  list.replaceChildren(...offers.map(o => {
    const card = document.createElement('div'); card.className = 'offercard';
    const add = (cls, text) => { if (!text) return; const e = document.createElement('div'); e.className = cls; e.textContent = text; card.append(e); };
    if (o.image_url) { const im = document.createElement('img'); im.src = o.image_url; im.alt = o.title; im.className = 'offerimg'; im.loading = 'lazy'; card.append(im); }
    add('otitle', o.title + (o.starts_on > today ? ' · starts soon' : ''));
    add('odates', fmt(o.starts_on) + ' – ' + fmt(o.ends_on));
    add('oprize', o.prize ? 'Win: ' + o.prize + (o.worth_paise != null ? ' (worth ' + rupees(o.worth_paise) + ')' : '') : o.worth_paise != null ? 'Worth ' + rupees(o.worth_paise) : '');
    if (o.id) { const a = document.createElement('a'); a.href = '/offer?id=' + o.id; a.className = 'offerlink'; a.textContent = 'View offer details →'; card.append(a); }
    return card;
  }));
  box.hidden = false;
}

// Offer detail page (/offer?id=N): a plain page for one offer.
if (document.getElementById('offerPage')) (async () => {
  const id = (/[?&]id=(\d+)/.exec(location.search) || [])[1];
  let o, m = {};
  try {
    const r = await fetch('/api/restaurant/menu', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', cache: 'no-store' });
    m = await r.json(); o = (m.offers || []).find(x => String(x.id) === id);
  } catch {}
  if (!o) { document.getElementById('opMissing').hidden = false; return; }
  const el = k => document.getElementById(k);
  document.title = o.title + ' · Tea Hut by Classic Page';
  if (o.image_url) { el('opImg').src = o.image_url; el('opImg').alt = o.title; el('opImg').hidden = false; }
  el('opTitle').textContent = o.title;
  el('opDates').textContent = fmt(o.starts_on) + ' – ' + fmt(o.ends_on);
  el('opPrize').textContent = o.prize ? 'Win: ' + o.prize + (o.worth_paise != null ? ' (worth ' + rupees(o.worth_paise) + ')' : '') : o.worth_paise != null ? 'Worth ' + rupees(o.worth_paise) : '';
  el('opDetails').textContent = o.details || '';
  const steps = (o.steps || m.restaurant?.how_it_works || '').split('\n').map(x => x.trim()).filter(Boolean);
  if (steps.length) el('opSteps').replaceChildren(...steps.map(t => { const li = document.createElement('li'); li.textContent = t; return li; }));
  applySite(m.restaurant || {}, 'offer');
  el('offerPage').hidden = false;
})();

// Policy pages: /teahut/terms, /teahut/privacy, /teahut/refund, /teahut/shipping (text written in the CRM).
if (document.getElementById('policyPage')) (async () => {
  const kind = (/\/teahut\/(terms|privacy|refund|shipping|contact)\/?$/.exec(location.pathname) || [])[1];
  const names = { terms: 'Terms & conditions', privacy: 'Privacy policy', refund: 'Refund & cancellation policy', shipping: 'Shipping & delivery policy', contact: 'Contact us' };
  const el = k => document.getElementById(k);
  if (kind === 'contact') {
    try {
      const m = await fetch('/api/restaurant/menu', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', cache: 'no-store' }).then(r => r.json());
      const s = m.restaurant || {}; applySite(s, 'policy');
      document.title = 'Contact us · ' + (s.brand_name || s.name || 'Tea Hut');
      el('polTitle').textContent = 'Contact us';
      const box = el('polText'); box.textContent = '';
      const row = (label, text, href) => { if (!text) return; const p = document.createElement('p'); const b = document.createElement('b'); b.textContent = label + ': ';
        p.append(b); if (href) { const a = document.createElement('a'); a.href = href; a.textContent = text; p.append(a); } else p.append(text); box.append(p); };
      row('Business', [s.brand_name || s.name, s.legal_name && s.legal_name !== s.name ? '(' + s.legal_name + ')' : ''].filter(Boolean).join(' '));
      row('Address', s.address);
      row('Phone', s.phone, s.phone ? 'tel:' + s.phone.replace(/[^+\d]/g, '') : '');
      row('Email', s.email, s.email ? 'mailto:' + s.email : '');
      row('WhatsApp', s.whatsapp_number ? '+' + s.whatsapp_number : '', s.whatsapp_number ? 'https://wa.me/' + s.whatsapp_number : '');
      row('Opening hours', s.hours);
      row('Map', s.maps_url ? 'Open in Google Maps' : '', s.maps_url);
      if (!box.childElementCount) box.textContent = 'Please visit us at the shop.';
    } catch { el('polText').textContent = 'Please visit us at the shop.'; }
    el('policyPage').hidden = false; return;
  }
  try {
    const [p, m] = await Promise.all([fetch('/api/restaurant/policy/' + kind, { cache: 'no-store' }).then(r => r.json()),
      fetch('/api/restaurant/menu', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', cache: 'no-store' }).then(r => r.json()).catch(() => ({}))]);
    applySite(m.restaurant || {}, 'policy');
    document.title = names[kind] + ' · ' + (p.name || 'Tea Hut');
    el('polTitle').textContent = names[kind];
    el('polText').textContent = p.text || 'This page will be available soon.';
  } catch { el('polText').textContent = 'This page will be available soon.'; }
  el('policyPage').hidden = false;
})();
