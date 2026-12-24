import { TEST_LABEL } from './http.js';

export const money = p => '₹' + (Number(p || 0) / 100).toFixed(2);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const ist = d => d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) + ' IST' : '';

const TITLES = {
  payment_confirmation: { customer: 'Payment received', owner: 'New paid bill' },
  refund_confirmation: { customer: 'Refund processed', owner: 'Refund processed' },
  payment_failure: { customer: 'Payment not completed', owner: 'Payment attempt failed' }
};

export function subject(n) {
  return `${n.live ? '' : '[TEST] '}${TITLES[n.kind]?.[n.role] || 'Bill update'} · Bill ${n.bill.number}`;
}

function lines(n) {
  const b = n.bill;
  const r = b.restaurant || {};
  const out = [n.live ? '' : TEST_LABEL, r.restaurant_name || r.name || 'Restaurant'].filter(Boolean);
  if (r.address) out.push(r.address);
  if (r.gstin) out.push('GSTIN ' + r.gstin);
  out.push('', `${TITLES[n.kind]?.[n.role] || 'Bill update'} · Bill ${b.number}`);
  if (b.coupons?.length) out.push((b.coupons.length > 1 ? 'Coupons ' : 'Coupon ') + b.coupons.join(', '));
  if (b.customer_name) out.push('Customer ' + b.customer_name);
  out.push('Issued ' + ist(b.created_at), '');
  for (const i of b.items || []) out.push(`${i.qty} × ${i.name} @ ${money(i.unit)} = ${money(i.amount)}`);
  out.push('', 'Subtotal ' + money(b.subtotal));
  if (b.discount) out.push(`Discount${b.discount_name ? ' (' + b.discount_name + ')' : ''} -${money(b.discount)}`);
  for (const t of b.tax_lines || []) out.push(`${t.name} ${(t.rate_bp / 100).toFixed(2)}%${b.tax_inclusive ? ' (included)' : ''} ${money(t.amount)}`);
  out.push('Total ' + money(b.amount_paise));
  if (b.payment) out.push((n.live ? 'Payment ' : 'Test payment ') + b.payment + (b.paid_at ? ' · ' + ist(b.paid_at) : ''));
  if (n.kind === 'refund_confirmation') out.push('Refund ' + (n.refund_id || '') + ' ' + money(n.refund_amount), 'Total refunded ' + money(b.refunded_paise));
  if (n.kind === 'payment_failure') out.push('A payment attempt failed. The bill is still unpaid.' + (b.last_failure?.description ? ' Reason: ' + b.last_failure.description : ''));
  if (!n.live) out.push('', TEST_LABEL);
  if (r.support_email || r.phone) out.push('Support: ' + [r.support_email, r.phone].filter(Boolean).join(' · '));
  if (r.footer) out.push(r.footer);
  return out;
}

export const receiptText = n => lines(n).join('\r\n');

export function receiptHtml(n) {
  const b = n.bill, r = b.restaurant || {};
  const td = 'padding:7px 0;font-size:15px;color:#111';
  const row = (k, v, o = '') => `<tr><td style="${td};${o}">${esc(k)}</td><td style="${td};text-align:right;${o}">${esc(v)}</td></tr>`;
  const rule = '<tr><td colspan="2" style="padding:6px 0"><div style="border-top:1px solid #ddd"></div></td></tr>';
  const head = { payment_confirmation: ['PAYMENT SUCCESSFUL', '#1b7f3b'], refund_confirmation: ['REFUND PROCESSED', '#1b5fa8'],
    payment_failure: ['PAYMENT NOT COMPLETED', '#b00020'] }[n.kind] || ['BILL UPDATE', '#111'];
  const coupons = b.coupons?.length ? b.coupons.join(', ') : '—';
  const items = (b.items || []).map(i => row(`${i.qty} × ${i.name}`, money(i.amount))).join('');
  const taxes = (b.tax_lines || []).map(t => row(`${t.name} ${(t.rate_bp / 100).toFixed(2)}%${b.tax_inclusive ? ' (included)' : ''}`, money(t.amount))).join('');
  const extra = n.kind === 'refund_confirmation' ? row('Refund ' + (n.refund_id || ''), money(n.refund_amount)) + row('Total refunded', money(b.refunded_paise))
    : n.kind === 'payment_failure' ? `<tr><td colspan="2" style="${td};color:#b00020">A payment attempt failed. The bill is still unpaid.</td></tr>` : '';
  const contact = [r.support_email, r.phone].filter(Boolean).join(' · ');
  return `<!doctype html><html><body style="margin:0;background:#f2f2f2;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" style="background:#f2f2f2;padding:24px 0"><tr><td align="center">
<table role="presentation" width="520" style="max-width:520px;width:100%;background:#fff;border-radius:12px;padding:28px">
<tr><td colspan="2" style="font-size:26px;font-weight:bold;color:#111">${esc(r.restaurant_name || r.name || 'Tea Hut by Classic Page')}</td></tr>
${n.live ? '' : `<tr><td colspan="2" style="padding-top:6px;font-weight:bold;color:#b00020">${TEST_LABEL}</td></tr>`}
<tr><td colspan="2" style="padding:10px 0 14px;font-size:18px;font-weight:bold;color:${head[1]}">${head[0]}</td></tr>
${row(b.coupons?.length > 1 ? 'Coupon Nos.' : 'Coupon No.', coupons, 'font-weight:bold;font-size:18px')}
${row('Bill No.', b.number)}${row('Customer Name', b.customer_name || '—')}${row('Paid On', b.paid_at ? ist(b.paid_at) : '—')}
${row('Customer Mobile', b.phone_masked || '—')}${b.customer_address ? row('Address', b.customer_address) : ''}${b.payment ? row('Payment ID', b.payment) : ''}
${rule}${items}${row('Subtotal', money(b.subtotal))}${b.discount ? row('Discount' + (b.discount_name ? ' (' + b.discount_name + ')' : ''), '-' + money(b.discount)) : ''}${taxes}
${rule}${row('Total paid', money(b.amount_paise), 'font-weight:bold;font-size:22px')}${extra}
${rule}<tr><td colspan="2" style="${td};padding-top:10px">Thank you for choosing Tea Hut!</td></tr>
${contact ? `<tr><td colspan="2" style="padding-top:4px;font-size:13px;color:#555">${esc(contact)}</td></tr>` : ''}
${r.address || r.gstin ? `<tr><td colspan="2" style="padding-top:4px;font-size:12px;color:#888">${esc([r.legal_name, r.address, r.gstin && 'GSTIN ' + r.gstin].filter(Boolean).join(' · '))}</td></tr>` : ''}
</table></td></tr></table></body></html>`;
}

// WhatsApp template body parameters (approved Utility template with 4 body variables, in this order).
export const whatsappParams = n => [n.live ? 'Classic Page' : TEST_LABEL, n.bill.number,
  money(n.kind === 'refund_confirmation' ? n.refund_amount : n.bill.amount_paise),
  n.kind === 'refund_confirmation' ? (n.refund_id || '') : (n.bill.payment || '')];
