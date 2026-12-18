import { TEST_LABEL } from './http.js';

export const money = p => 'INR ' + (Number(p || 0) / 100).toFixed(2);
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
  const row = (k, v, strong) => `<tr><td style="padding:6px 0;color:#bcb6ab">${esc(k)}</td><td style="padding:6px 0;text-align:right;${strong ? 'color:#f7d692;font-size:18px;font-weight:600' : 'color:#f6f1e9'}">${esc(v)}</td></tr>`;
  const items = (b.items || []).map(i => `<tr><td style="padding:8px 0;border-bottom:1px solid #2b2b2b">${esc(i.qty)} × ${esc(i.name)}</td><td style="padding:8px 0;border-bottom:1px solid #2b2b2b;text-align:right">${esc(money(i.amount))}</td></tr>`).join('');
  const taxes = (b.tax_lines || []).map(t => row(`${t.name} ${(t.rate_bp / 100).toFixed(2)}%${b.tax_inclusive ? ' (included)' : ''}`, money(t.amount))).join('');
  const extra = n.kind === 'refund_confirmation' ? row('Refund ' + (n.refund_id || ''), money(n.refund_amount)) + row('Total refunded', money(b.refunded_paise))
    : n.kind === 'payment_failure' ? `<tr><td colspan="2" style="padding:10px 0;color:#f0a4a4">A payment attempt failed. The bill is still unpaid.</td></tr>` : '';
  return `<!doctype html><html><body style="margin:0;background:#090a0c;font-family:Arial,sans-serif;color:#f6f1e9">
<table role="presentation" width="100%" style="background:#090a0c;padding:24px 0"><tr><td align="center">
<table role="presentation" width="560" style="max-width:560px;width:100%;background:#141518;border:1px solid #51442c;border-radius:14px;padding:24px">
<tr><td style="text-align:center;color:#edce90;letter-spacing:4px;font-family:Georgia,serif">${esc(r.restaurant_name || r.name || 'RESTAURANT')}</td></tr>
${n.live ? '' : `<tr><td style="text-align:center;padding:8px;background:#3a2a12;color:#ffd98a;font-weight:bold;border-radius:6px;margin:12px 0">${TEST_LABEL}</td></tr>`}
<tr><td style="padding-top:14px"><h1 style="font-family:Georgia,serif;font-weight:normal;margin:0 0 4px">${esc(TITLES[n.kind]?.[n.role] || 'Bill update')}</h1>
<div style="color:#ecd09a;font-size:13px">Bill ${esc(b.number)} · ${esc(ist(b.created_at))}</div>${b.coupons?.length ? `<div style="margin-top:10px;font-size:18px;color:#f7d692">${b.coupons.length > 1 ? 'Coupons' : 'Coupon'} <b>${esc(b.coupons.join(', '))}</b></div>` : ''}${b.customer_name ? `<div style="color:#bcb6ab;font-size:13px">Customer ${esc(b.customer_name)}</div>` : ''}</td></tr>
<tr><td><table width="100%" style="margin-top:16px;border-collapse:collapse;font-size:14px">${items}</table>
<table width="100%" style="margin-top:12px;font-size:14px">${row('Subtotal', money(b.subtotal))}${b.discount ? row('Discount' + (b.discount_name ? ' (' + b.discount_name + ')' : ''), '-' + money(b.discount)) : ''}${taxes}${row('Total', money(b.amount_paise), true)}${b.payment ? row(n.live ? 'Payment' : 'Test payment', b.payment) : ''}${extra}</table></td></tr>
<tr><td style="padding-top:16px;font-size:12px;color:#9a948a">${esc([r.legal_name, r.address, r.gstin && 'GSTIN ' + r.gstin].filter(Boolean).join(' · '))}<br>${esc([r.support_email, r.phone].filter(Boolean).join(' · '))}<br>${esc(r.footer || '')}${n.live ? '' : `<br><strong style="color:#ffd98a">${TEST_LABEL}</strong>`}</td></tr>
</table></td></tr></table></body></html>`;
}

// WhatsApp template body parameters (approved Utility template with 4 body variables, in this order).
export const whatsappParams = n => [n.live ? 'Classic Page' : TEST_LABEL, n.bill.number,
  money(n.kind === 'refund_confirmation' ? n.refund_amount : n.bill.amount_paise),
  n.kind === 'refund_confirmation' ? (n.refund_id || '') : (n.bill.payment || '')];
