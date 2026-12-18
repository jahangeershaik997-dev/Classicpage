// Shows the owner's offer (title and coupon dates from the CRM) while it is current or upcoming.
const fmt = d => new Date(d + 'T00:00:00+05:30').toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
export function showOffer(s) {
  const box = document.getElementById('offerBanner');
  if (!box || !s) return;
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  if (!s.coupon_from && !s.coupon_to && !s.offer_title) return;
  if (s.coupon_to && s.coupon_to < today) return; // offer over
  document.getElementById('offerTitle').textContent = s.offer_title || 'Offers';
  document.getElementById('offerDates').textContent = s.coupon_from && s.coupon_to ? fmt(s.coupon_from) + ' – ' + fmt(s.coupon_to)
    : s.coupon_from ? 'From ' + fmt(s.coupon_from) : s.coupon_to ? 'Until ' + fmt(s.coupon_to) : '';
  box.hidden = false;
}
