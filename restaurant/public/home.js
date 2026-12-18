// About & Contact homepage. Every detail comes from the owner's settings in the CRM; nothing is filled in here.
import { showOffer, pageText } from './offer.js';
const el = id => document.getElementById(id);
(async () => {
  try {
    const cfg = await (await fetch('/api/restaurant/config', { cache: 'no-store' })).json().catch(() => ({}));
    if (cfg.mode === 'live') document.querySelectorAll('.testonly').forEach(e => e.remove());
    const r = await fetch('/api/restaurant/menu', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', cache: 'no-store' });
    const m = await r.json(); const s = m.restaurant || {};
    showOffer(s, m.offers || []); pageText(s, 'home');
    if (s.about) { el('about').textContent = s.about; el('aboutBox').hidden = false; }
    const rows = [];
    if (s.address) rows.push(['Address', s.address, 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(s.address)]);
    if (s.phone) rows.push(['Phone', s.phone, 'tel:' + s.phone.replace(/[^+\d]/g, '')]);
    if (s.email) rows.push(['Email', s.email, 'mailto:' + s.email]);
    if (s.hours) rows.push(['Hours', s.hours]);
    const dl = el('contact');
    for (const [k, v, href] of rows) {
      const dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = k;
      if (href) { const a = document.createElement('a'); a.href = href; a.textContent = v; if (href.startsWith('https:')) { a.target = '_blank'; a.rel = 'noopener'; } dd.append(a); } else dd.textContent = v;
      dl.append(dt, dd);
    }
    el('noContact').hidden = rows.length > 0;
    el('legal').textContent = '© ' + new Date().getFullYear() + ' ' + (s.legal_name || s.name || 'Tea Hut by Classic Page');
  } catch { el('noContact').hidden = false; }
})();
