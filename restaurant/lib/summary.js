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
