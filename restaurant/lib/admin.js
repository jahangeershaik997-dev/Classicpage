import { processBroadcasts, broadcastReady } from './notify.js';
import { check, fail, reply, timedFetch, UUID, AppError } from './http.js';
import { DB_TIMEOUT_MS, rateLimit, notificationCandidates } from './config.js';
import { rpc } from './db.js';

// Owner CRM API. Authentication: Supabase Auth of the restaurant TEST project (Bearer access token).
// Authorisation: restaurant.staff, checked here AND again inside every SQL function.
async function actor(env, request) {
  const m = (request.headers.get('authorization') || '').match(/^Bearer\s+([A-Za-z0-9._-]{20,4096})$/);
  if (!m || !env.RESTAURANT_TEST_DB_PUBLISHABLE_KEY) fail('unauthorized', 401);
  const r = await timedFetch(env.RESTAURANT_TEST_DB_URL + '/auth/v1/user', {
    headers: { apikey: env.RESTAURANT_TEST_DB_PUBLISHABLE_KEY, Authorization: 'Bearer ' + m[1] }
  }, DB_TIMEOUT_MS, 'service_unavailable');
  if (r.status === 401 || r.status === 403) fail('unauthorized', 401);
  check(r.ok, 'service_unavailable', 503);
  const user = await r.json();
  check(user && UUID.test(user.id || ''), 'unauthorized', 401);
  const staff = await rpc(env, 'rt_staff_session', { p_actor: user.id });
  if (!staff || staff.role !== 'owner') fail('forbidden', 403);
  return { id: user.id, ...staff };
}

const int = (v, min, max) => { const n = Number(v); check(Number.isInteger(n) && n >= min && n <= max, 'validation_failed'); return n; };
const optInt = (v, min, max) => v === undefined || v === null || v === '' ? null : int(v, min, max);
const str = (v, max, re) => { const s = typeof v === 'string' ? v.trim() : ''; check(s.length <= max && (!re || !s || re.test(s)), 'validation_failed'); return s; };
const say = (v, ok, msg) => { if (!ok(v)) throw new AppError('validation_failed', 400, msg); return v; };
const bool = v => v === undefined ? undefined : v === true;
const date = v => { if (!v) return null; check(/^\d{4}-\d{2}-\d{2}$/.test(v), 'validation_failed'); return v; };
const STATUSES = ['open', 'creating', 'pending', 'paid', 'failed', 'expired', 'revoked', 'refunded', 'partially_refunded'];

function filters(q) {
  const status = q.get('status') || null;
  check(!status || STATUSES.includes(status), 'validation_failed');
  return { q: str(q.get('q') || '', 20, /^[A-Za-z-]*\d+$/) || null, status, from: date(q.get('from')), to: date(q.get('to')) };
}

// CSV with spreadsheet formula injection neutralised.
const cell = v => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
const rupees = p => (Number(p || 0) / 100).toFixed(2);

export async function admin(env, request, url, data, deps) {
  const route = url.pathname.slice('/api/restaurant/admin/'.length);
  const who = await actor(env, request);
  await rateLimit(env.RL_ADMIN, 'admin:' + who.id);
  const a = { p_actor: who.id };
  const get = request.method === 'GET';
  const body = data || {};
  switch (`${request.method} ${route}`) {
    case 'GET session': return reply({ display_name: who.display_name, email: who.email, role: who.role });
    case 'GET catalog': return reply(await rpc(env, 'rt_admin_catalog', a));
    case 'GET offers': return reply(await rpc(env, 'rt_admin_offers', a));
    case 'POST offer': {
      const d = /^\d{4}-\d{2}-\d{2}$/;
      const p = { id: optInt(body.id, 1, 2 ** 53), title: str(body.title, 120), starts_on: str(body.starts_on, 10, d), ends_on: str(body.ends_on, 10, d),
        prize: str(body.prize, 300), steps: str(body.steps, 1500), worth_paise: optInt(body.worth_paise, 0, 1000000000), details: str(body.details, 1000), active: bool(body.active) };
      if (!p.title || !p.starts_on || !p.ends_on) throw new AppError('validation_failed', 400, 'Enter the offer name, start date and end date.');
      if (p.ends_on < p.starts_on) throw new AppError('validation_failed', 400, 'The end date must be on or after the start date.');
      return reply(await rpc(env, 'rt_admin_save_offer', { ...a, p }));
    }
    case 'POST site/image': {
      const img = cleanImage(body.image);
      check(['logo', 'banner'].includes(body.kind), 'validation_failed');
      return reply(await rpc(env, 'rt_admin_site_image', { ...a, p_kind: body.kind, p_image: img }));
    }
    case 'POST item/image': return reply(await rpc(env, 'rt_admin_item_image', { ...a, p_id: optInt(body.id, 1, 2 ** 53), p_image: cleanImage(body.image) }));
    case 'POST item/sold-out': return reply(await rpc(env, 'rt_admin_item_sold_out', { ...a, p_id: optInt(body.id, 1, 2 ** 53), p_sold_out: bool(body.sold_out) === true }));
    case 'GET broadcasts': return reply({ ...(await rpc(env, 'rt_admin_broadcasts', a)), ready: broadcastReady(env) });
    case 'POST broadcast': {
      check(broadcastReady(env), 'whatsapp_not_ready');
      const message = str(body.message, 600); check(message && message.trim().length >= 5, 'validation_failed');
      const r = await rpc(env, 'rt_admin_send_broadcast', { ...a, p_message: message.trim() });
      deps.ctx?.waitUntil?.(processBroadcasts(env).catch(() => console.error('restaurant: broadcast run incomplete')));
      return reply(r, 201);
    }
    case 'GET customers': return reply(await rpc(env, 'rt_admin_customers', a));
    case 'GET customers.csv': {
      const rows = await rpc(env, 'rt_admin_customers', a) || [];
      const head = ['Name', 'Mobile', 'Email', 'Orders', 'Spent INR', 'Cash orders', 'Coupons', 'WhatsApp OK', 'First order (UTC)', 'Last order (UTC)', 'Recent bills'];
      const csv = [head, ...rows.map(r => [r.name, r.phone, r.email, r.orders, rupees(r.spent_paise), r.cash_orders, r.coupons, r.whatsapp ? 'Yes' : 'No', r.first_order, r.last_order, (r.bills || []).join(' ')])]
        .map(r => r.map(cell).join(',')).join('\r\n');
      return new Response('\ufeff' + csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Disposition': 'attachment; filename="customers.csv"', 'X-Content-Type-Options': 'nosniff' } });
    }
    case 'GET coupons.csv': {
      const rows = await rpc(env, 'rt_admin_coupon_export', a) || [];
      const head = ['Coupon', 'Offer', 'Bill', 'Customer', 'Phone', 'Email', 'Bill amount INR', 'Paid (UTC)', 'Coupon given (UTC)'];
      const csv = [head, ...rows.map(r => [r.code, r.offer, r.bill, r.customer, r.phone, r.email, rupees(r.amount_paise), r.paid_at, r.issued_at])]
        .map(r => r.map(cell).join(',')).join('\r\n');
      return new Response('\ufeff' + csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Disposition': 'attachment; filename="coupons.csv"', 'X-Content-Type-Options': 'nosniff' } });
    }
    case 'POST offer/image': {
      return reply(await rpc(env, 'rt_admin_offer_image', { ...a, p_id: optInt(body.id, 1, 2 ** 53), p_image: cleanImage(body.image) }));
    }
    case 'POST offer/delete': return reply(await rpc(env, 'rt_admin_delete_offer', { ...a, p_id: optInt(body.id, 1, 2 ** 53) }));
    case 'GET coupons': return reply(await rpc(env, 'rt_admin_coupon_series', a));
    case 'POST settings': return reply(await rpc(env, 'rt_admin_save_settings', { ...a, p: {
      restaurant_name: str(body.restaurant_name, 120), legal_name: str(body.legal_name, 160), address: str(body.address, 400),
      phone: str(body.phone, 20, /^\+?[0-9 ()-]{6,20}$/), support_email: str(body.support_email, 160),
      gstin: str(body.gstin, 15, /^[0-9]{2}[A-Za-z0-9]{13}$/), prices_include_tax: bool(body.prices_include_tax), bill_validity_minutes: optInt(body.bill_validity_minutes, 5, 10080),
      receipt_footer: str(body.receipt_footer, 400), about_text: str(body.about_text, 1000), opening_hours: str(body.opening_hours, 200),
      hero_title: str(body.hero_title, 120), hero_text: str(body.hero_text, 300), order_title: str(body.order_title, 120), order_text: str(body.order_text, 300), offer_line: str(body.offer_line, 200),
      brand_name: str(body.brand_name, 60), brand_tagline: str(body.brand_tagline, 80),
      theme_accent: str(body.theme_accent, 7, /^#[0-9a-fA-F]{6}$/), theme_bg: str(body.theme_bg, 7, /^#[0-9a-fA-F]{6}$/),
      order_button_text: str(body.order_button_text, 60), discount_text: str(body.discount_text, 160), how_it_works: str(body.how_it_works, 1500),
      shop_open: bool(body.shop_open), closed_message: str(body.closed_message, 200),
      min_order_paise: optInt(body.min_order_paise, 0, 100000000), max_items: optInt(body.max_items, 1, 50),
      coupon_min_bill_paise: optInt(body.coupon_min_bill_paise, 0, 100000000),
      whatsapp_number: str(String(body.whatsapp_number || '').replace(/\D/g, ''), 15, /^[1-9][0-9]{9,14}$/),
      instagram_url: str(body.instagram_url, 300, URL_RE), facebook_url: str(body.facebook_url, 300, URL_RE), maps_url: str(body.maps_url, 300, URL_RE),
      announcement: str(body.announcement, 200),
      terms_text: str(body.terms_text, 20000), privacy_text: str(body.privacy_text, 20000), refund_text: str(body.refund_text, 20000), shipping_text: str(body.shipping_text, 20000),
      daily_summary: bool(body.daily_summary),
      offer_title: str(body.offer_title, 120), coupon_prefix: str(body.coupon_prefix, 3, /^[A-Za-z]{1,3}$/),
      coupon_limit: optInt(body.coupon_limit, 1, 1000000), coupon_from: str(body.coupon_from, 10, /^\d{4}-\d{2}-\d{2}$/), coupon_to: str(body.coupon_to, 10, /^\d{4}-\d{2}-\d{2}$/) } }));
    case 'POST category': return reply(await rpc(env, 'rt_admin_save_category', { ...a, p: {
      id: optInt(body.id, 1, 2 ** 31), name: str(body.name, 60), kind: ['food', 'beverage'].includes(body.kind) ? body.kind : fail('validation_failed'),
      sort: optInt(body.sort, -1000, 1000), active: bool(body.active) } }));
    case 'POST item': return reply(await rpc(env, 'rt_admin_save_item', { ...a, p: {
      id: optInt(body.id, 1, 2 ** 31), category_id: int(body.category_id, 1, 2 ** 31),
      sku: say(str(body.sku, 80).toLowerCase(), v => /^[a-z0-9][a-z0-9-]{1,39}$/.test(v), 'Item code: use small letters, numbers and dashes only (2-40), e.g. masala-tea.'),
      name: say(str(body.name, 80), v => v.length >= 1, 'Item name cannot be empty.'), description: str(body.description, 200),
      price_paise: say(Number(body.price_paise), v => Number.isInteger(v) && v >= 1 && v <= 10000000, 'Price must be more than 0.'), active: bool(body.active) } }));
    case 'POST tax': return reply(await rpc(env, 'rt_admin_save_tax', { ...a, p: {
      id: optInt(body.id, 1, 2 ** 31), code: str(body.code, 20, /^[A-Za-z][A-Za-z0-9_]{1,19}$/), name: str(body.name, 60),
      rate_bp: int(body.rate_bp, 0, 10000), active: bool(body.active), sort: optInt(body.sort, -1000, 1000) } }));
    case 'POST discount': return reply(await rpc(env, 'rt_admin_save_discount', { ...a, p: {
      id: optInt(body.id, 1, 2 ** 31), name: str(body.name, 60), kind: ['percent', 'fixed'].includes(body.kind) ? body.kind : fail('validation_failed'),
      value: int(body.value, 1, 10000000), min_subtotal_paise: optInt(body.min_subtotal_paise, 0, 100000000),
      max_discount_paise: optInt(body.max_discount_paise, 1, 100000000), min_quantity: optInt(body.min_quantity, 1, 999),
      auto_apply: bool(body.auto_apply), active: bool(body.active) } }));
    case 'POST bills': {
      check(Array.isArray(body.lines) && body.lines.length >= 1 && body.lines.length <= 50, 'invalid_lines');
      const issued = await rpc(env, 'rt_admin_issue_bill', { ...a, p: {
        lines: body.lines.map(l => ({ item_id: int(l?.item_id, 1, 2 ** 31), qty: int(l?.qty, 1, 99) })),
        discount_id: optInt(body.discount_id, 1, 2 ** 31), valid_minutes: optInt(body.valid_minutes, 5, 10080),
        table_label: str(body.table_label, 40), note: str(body.note, 200) } });
      return reply({ ...issued, link: url.origin + '/teahut#' + issued.token }, 201);
    }
    case 'POST bill/cash': {
      check(Array.isArray(body.lines) && body.lines.length >= 1 && body.lines.length <= 50, 'invalid_lines');
      const cash = await rpc(env, 'rt_admin_cash_bill', { ...a, p: {
        lines: body.lines.map(l => ({ item_id: int(l?.item_id, 1, 2 ** 31), qty: int(l?.qty, 1, 99) })),
        discount_id: optInt(body.discount_id, 1, 2 ** 31), table_label: str(body.table_label, 40), note: str(body.note, 200),
        customer_name: str(body.customer_name, 80), customer_phone: str(body.customer_phone, 20), customer_email: str(body.customer_email, 160), customer_address: str(body.customer_address, 200),
        cash_received_paise: optInt(body.cash_received_paise, 0, 100000000), whatsapp_consent: body.whatsapp_consent === true }, p_notify: notificationCandidates(env) });
      deps.kick?.(deps.ctx);  // send the receipts now, not at the next 5-minute run
      return reply(cash, 201);
    }
    case 'POST bill/recent':
      return reply(await rpc(env, 'rt_admin_recent_paid', { ...a, p: { phone: str(body.phone, 20) } }));
    case 'GET bills': {
      const f = filters(url.searchParams);
      return reply(await rpc(env, 'rt_admin_bills', { ...a, p: { ...f,
        limit: optInt(url.searchParams.get('limit'), 1, 500) ?? 50, offset: optInt(url.searchParams.get('offset'), 0, 1e6) ?? 0 } }));
    }
    case 'GET bill': {
      const id = url.searchParams.get('id'); check(UUID.test(id || ''), 'validation_failed');
      return reply(await rpc(env, 'rt_admin_bill', { ...a, p_bill: id }));
    }
    case 'POST bill/revoke': check(UUID.test(body.id || ''), 'validation_failed');
      return reply(await rpc(env, 'rt_admin_revoke_bill', { ...a, p_bill: body.id, p_reason: str(body.reason, 200) }));
    case 'POST bill/reissue': {
      check(UUID.test(body.id || ''), 'validation_failed');
      const issued = await rpc(env, 'rt_admin_reissue_link', { ...a, p_bill: body.id, p_valid_minutes: optInt(body.valid_minutes, 5, 10080) });
      return reply({ ...issued, link: url.origin + '/teahut#' + issued.token });
    }
    case 'POST bill/resolve': check(UUID.test(body.id || ''), 'validation_failed');
      return reply(await rpc(env, 'rt_admin_resolve_attention', { ...a, p_bill: body.id, p_note: str(body.note, 200) }));
    case 'POST notification/retry': {
      const result = await rpc(env, 'rt_admin_retry_notification', { ...a, p_id: int(body.id, 1, 2 ** 53) });
      deps.kick?.(deps.ctx);
      return reply(result);
    }
    case 'GET report': {
      const bucket = url.searchParams.get('bucket') || 'day'; check(['day', 'week', 'month'].includes(bucket), 'validation_failed');
      return reply(await rpc(env, 'rt_admin_report', { ...a, p: { bucket, from: date(url.searchParams.get('from')), to: date(url.searchParams.get('to')) } }));
    }
    case 'GET consents': return reply(await rpc(env, 'rt_admin_consents', a));
    case 'POST consent': {
      check(['grant', 'revoke'].includes(body.action) && /^[1-9]\d{7,14}$/.test(body.recipient || ''), 'validation_failed');
      if (body.action === 'grant') check(['customer', 'owner'].includes(body.role) && str(body.source, 120).length >= 3, 'validation_failed');
      return reply(await rpc(env, 'rt_admin_consent', { ...a, p: { action: body.action, recipient: body.recipient, role: body.role || null,
        source: str(body.source, 120), evidence: str(body.evidence, 300), granted_at: body.granted_at && !isNaN(Date.parse(body.granted_at)) ? body.granted_at : null } }));
    }
    case 'GET export.csv': {
      const f = filters(url.searchParams);
      const rows = [];
      for (let offset = 0; offset < 10000; offset += 500) {
        const page = await rpc(env, 'rt_admin_bills', { ...a, p: { ...f, limit: 500, offset } });
        rows.push(...(page?.rows || []));
        if (!page || page.rows.length < 500) break;
      }
      const head = ['Bill', 'Coupons', 'Customer', 'Phone', 'Paid by', 'Status', 'Created (UTC)', 'Paid (UTC)', 'Amount INR', 'Refunded INR', 'Payment ID', 'Table', 'Attention'];
      const csv = [head, ...rows.map(r => [r.number, (r.coupons || []).join(' '), r.customer_name, r.customer_phone, r.status === 'open' || r.status === 'expired' || r.status === 'revoked' ? '' : r.pay_method === 'cash' ? 'Cash' : 'Online', r.status, r.created_at, r.paid_at, rupees(r.amount_paise), rupees(r.refunded_paise),
        r.payment_id, r.table_label, r.needs_attention])].map(r => r.map(cell).join(',')).join('\r\n');
      return new Response('\ufeff' + csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Disposition': 'attachment; filename="restaurant-bills.csv"', 'X-Content-Type-Options': 'nosniff' } });
    }
    default: fail(get ? 'not_found' : 'method_not_allowed', get ? 404 : 405);
  }
}

const URL_RE = /^https:\/\/[^\s<>"]{3,300}$/;
function cleanImage(v) {
  const img = v === '' || v === null || v === undefined ? '' : String(v);
  if (img && !(img.length <= 800000 && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(img)))
    throw new AppError('validation_failed', 400, 'Please choose a JPG, PNG or WebP picture.');
  return img;
}
