// Shows the owner's festival offers (CRM Offers tab) that are running now or coming up.
const fmt = d => new Date(d + 'T00:00:00+05:30').toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
const rupees = p => '₹' + (p / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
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
    add('small pre', o.details);
    return card;
  }));
  box.hidden = false;
}
