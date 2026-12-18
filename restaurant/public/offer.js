// Shows the owner's festival offers (CRM Offers tab) that are running now or coming up.
const fmt = d => new Date(d + 'T00:00:00+05:30').toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
const rupees = p => '₹' + (p / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
// Owner's page text from the CRM; empty fields keep the default wording in the page.
export function pageText(s, page) {
  const set = (id, v) => { const e = document.getElementById(id); if (e && v) e.textContent = v; };
  set('heroTitle', page === 'order' ? s.order_title : s.hero_title);
  set('heroText', page === 'order' ? s.order_text : s.hero_text);
  set('offerLine', s.offer_line);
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
  let o;
  try {
    const r = await fetch('/api/restaurant/menu', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', cache: 'no-store' });
    o = ((await r.json()).offers || []).find(x => String(x.id) === id);
  } catch {}
  if (!o) { document.getElementById('opMissing').hidden = false; return; }
  const el = k => document.getElementById(k);
  document.title = o.title + ' · Tea Hut by Classic Page';
  if (o.image_url) { el('opImg').src = o.image_url; el('opImg').alt = o.title; el('opImg').hidden = false; }
  el('opTitle').textContent = o.title;
  el('opDates').textContent = fmt(o.starts_on) + ' – ' + fmt(o.ends_on);
  el('opPrize').textContent = o.prize ? 'Win: ' + o.prize + (o.worth_paise != null ? ' (worth ' + rupees(o.worth_paise) + ')' : '') : o.worth_paise != null ? 'Worth ' + rupees(o.worth_paise) : '';
  el('opDetails').textContent = o.details || '';
  el('offerPage').hidden = false;
})();
