// Owner's daily sales email (CRM Restaurant tab → Daily sales email). Sent once per India day after 21:30.
import { rpc } from './db.js';
import { emailConfigured } from './config.js';
const rupees = p => '₹' + (Number(p || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export async function dailySummary(env, deps) {
  if (!emailConfigured(env) || !env.OWNER_EMAIL) return;
  const s = await rpc(env, 'rt_daily_summary_due', {});
  if (!s) return;
  const lines = [`${s.name || 'Tea Hut'} — sales for ${s.date}`, '', `Paid orders: ${s.paid_bills}`, `Items sold: ${s.items}`,
    `Total received: ${rupees(s.gross_paise)}`, `  Cash: ${rupees(s.cash_paise)}`, `  Online: ${rupees(s.online_paise)}`, `Coupons given: ${s.coupons}`, `Online orders placed: ${s.online_orders}`, '',
    'Open the CRM for details: https://classicpage.in/admin'];
  const esc = t => String(t).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  await deps.sendMail(env, { to: env.OWNER_EMAIL, subject: `Daily sales ${s.date}: ${rupees(s.gross_paise)} from ${s.paid_bills} orders`,
    text: lines.join('\n'), html: '<div style="font-family:Arial,sans-serif">' + lines.map(l => l ? '<p style="margin:4px 0">' + esc(l) + '</p>' : '<br>').join('') + '</div>' });
}

// Failure alert to the owner (at most one email per 15 minutes): payment problems, messages that failed,
// and cron steps that crashed (workerErrors). Nothing is sent when everything worked.
export async function failureAlert(env, deps, workerErrors = []) {
  if (!emailConfigured(env) || !env.OWNER_EMAIL) return;
  let s = await rpc(env, 'rt_failure_alerts_due', {}).catch(() => null);
  if (!s && !workerErrors.length) return;
  s ||= { items: [] };
  const items = [...workerErrors.map(w => ({ what: 'Background job failed: ' + w })), ...(s.items || [])];
  const ist = t => t ? new Date(t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true }) : '';
  const lines = [`${s.name || 'Classic Page'}: ${items.length} problem${items.length === 1 ? '' : 's'} need a look`, '',
    ...items.map(i => `• ${ist(i.at)} ${i.what}${i.ref ? ' (' + i.ref + ')' : ''}`.replace('•  ', '• ')), '',
    'Open the CRM: https://classicpage.in/admin', 'Payments: Cashfree dashboard → Transactions.'];
  const esc = t => String(t).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  await deps.sendMail(env, { to: env.OWNER_EMAIL, subject: `Alert: ${items.length} problem${items.length === 1 ? '' : 's'} at ${s.name || 'Classic Page'}`,
    text: lines.join('\n'), html: '<div style="font-family:Arial,sans-serif">' + lines.map(l => l ? '<p style="margin:4px 0">' + esc(l) + '</p>' : '<br>').join('') + '</div>' });
}
