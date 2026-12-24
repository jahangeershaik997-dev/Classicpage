// Approximate visitor location from Cloudflare's own IP lookup (request.cf). Nothing here stores an IP address.
import { check, fail, sha256Hex } from './http.js';
import { rpc } from './db.js';

const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|monitor|curl|wget|python|headless/i;
const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u001f",]/g, ' ').trim().slice(0, n);

export function geoOf(request) {
  const c = request?.cf || {};
  return { city: clean(c.city, 80), region: clean(c.region, 80), country: clean(c.country, 2).toUpperCase() };
}

// Counts one unique visitor per day (IST) per device: the key is a one-way hash of day + IP + browser + a secret.
export async function trackVisit(env, request) {
  const ua = request.headers.get('user-agent') || '';
  if (!ua || BOT.test(ua) || !env.REPORT_KEY) return;
  const day = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  const h = await sha256Hex([day, request.headers.get('cf-connecting-ip') || '', ua, env.REPORT_KEY].join('|'));
  await rpc(env, 'rt_track_visit', { p: { h, ...geoOf(request) } });
}

export async function setBillGeo(env, request, tokenHash) {
  const g = geoOf(request);
  if (g.country) await rpc(env, 'rt_set_bill_geo', { p_token_hash: tokenHash, p: g });
}

// GET /api/restaurant/report/visitors.csv?k=REPORT_KEY — read by the Google Sheet with IMPORTDATA.
export async function geoReport(env, url, kind) {
  const key = env.REPORT_KEY || '', k = url.searchParams.get('k') || '';
  check(key.length >= 32, 'not_found', 404);
  const a = new TextEncoder().encode(key), b = new TextEncoder().encode(k);
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ (b[i % (b.length || 1)] || 0);
  if (diff) fail('not_found', 404);
  const head = kind === 'visitors' ? ['Date', 'City', 'State', 'Country', 'Visitors', 'Paid orders'] : ['Bill', 'City', 'State', 'Country'];
  const rows = (await rpc(env, 'rt_geo_report', { p_kind: kind })) || [];
  const csv = [head, ...rows].map(r => r.map(v => typeof v === 'number' ? v : '"' + String(v ?? '').replace(/"/g, '""') + '"').join(',')).join('\n');
  return new Response(csv + '\n', { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}
