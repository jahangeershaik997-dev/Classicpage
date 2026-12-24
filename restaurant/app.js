import { check, errorReply, fail, parseJson, readBody, reply } from './lib/http.js';
import { aisensyConfigured, paymentProvider, checkHost, checkJson, checkOrigin, paymentMode, rateLimit, requireDbConfig, requirePaymentConfig } from './lib/config.js';
import { cashfreeWebhook, createOrder, placeOrder, readBill, readMenu, reconcile, verifyCashfree } from './lib/payments.js';
import { processOutbox, processBroadcasts } from './lib/notify.js';
import { whatsappWebhook } from './lib/whatsapp.js';
import { admin } from './lib/admin.js';
import { rpc } from './lib/db.js';
import { dailySummary, failureAlert } from './lib/summary.js';
import { geoReport, trackVisit } from './lib/geo.js';

const CUSTOMER = { '/api/restaurant/menu': readMenu, '/api/restaurant/order': placeOrder, '/api/restaurant/bill': readBill,
  '/api/restaurant/pay/start': createOrder, '/api/restaurant/pay/verify': verifyCashfree };

// deps: { sendMail(env, message) } — injected so tests never open sockets.
export function createApp(deps) {
  const kick = (env, ctx) => ctx?.waitUntil?.(processOutbox(env, deps).catch(() => () => console.error('restaurant: outbox run incomplete')));
  return {
    async fetch(request, env, ctx) {
      const url = new URL(request.url);
      const d = { ...deps, ctx, kick: c => kick(env, c || ctx) };
      try {
        checkHost(url, env);
        const route = url.pathname;
        if (route === '/api/restaurant/config') {
          requireDbConfig(env);
          return reply({ supabase_url: env.RESTAURANT_TEST_DB_URL, publishable_key: env.RESTAURANT_TEST_DB_PUBLISHABLE_KEY || null, mode: paymentMode(env), provider: paymentProvider(env), whatsapp: env.NOTIFICATIONS === 'enabled' && aisensyConfigured(env) });
        }
        if (route === '/api/whatsapp/webhook') {
          requireDbConfig(env);
          check(['GET', 'POST'].includes(request.method), 'method_not_allowed', 405);
          return await whatsappWebhook(env, request, url, request.method === 'POST' ? await readBody(request) : null);
        }
        if (route.startsWith('/api/restaurant/admin/')) {
          requireDbConfig(env);
          check(['GET', 'POST'].includes(request.method), 'method_not_allowed', 405);
          let data = null;
          if (request.method === 'POST') { checkOrigin(request, url); checkJson(request); data = parseJson(await readBody(request, /\/(offer|site|item)\/image$/.test(route) ? 900000 : undefined)); }
          else if (request.headers.get('origin')) checkOrigin(request, url);
          return await admin(env, request, url, data, d);
        }
        if (route === '/api/restaurant/cashfree/webhook') {
          check(request.method === 'POST', 'method_not_allowed', 405);
          requirePaymentConfig(env);
          return await cashfreeWebhook(env, request, await readBody(request), ctx, d);
        }
        const img = /^\/api\/restaurant\/(offer-image|item-image|site-image)\/(\d{1,15}|logo|banner)$/.exec(route);
        if (img) {
          check(request.method === 'GET', 'method_not_allowed', 405);
          requireDbConfig(env);
          const kind = img[1] === 'site-image' ? img[2] : img[1].replace('-image', '');
          check(img[1] === 'site-image' ? !/^\d/.test(img[2]) : /^\d/.test(img[2]), 'not_found', 404);
          const data = await rpc(env, 'rt_public_image', { p_kind: kind, p_id: /^\d/.test(img[2]) ? Number(img[2]) : null });
          const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(data || '');
          if (!m) fail('not_found', 404);
          const bin = Uint8Array.from(atob(m[2]), c => c.charCodeAt(0));
          return new Response(bin, { headers: { 'Content-Type': m[1], 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' } });
        }
        const pol = /^\/api\/restaurant\/policy\/(terms|privacy|refund|shipping)$/.exec(route);
        if (pol) {
          check(request.method === 'GET', 'method_not_allowed', 405);
          requireDbConfig(env);
          return reply(await rpc(env, 'rt_public_policy', { p_kind: pol[1] }));
        }
        const rep = /^\/api\/restaurant\/report\/(visitors|orders)\.csv$/.exec(route);
        if (rep) {
          check(request.method === 'GET', 'method_not_allowed', 405);
          requireDbConfig(env);
          return await geoReport(env, url, rep[1]);
        }
        const handler = CUSTOMER[route];
        if (!handler) fail('not_found', 404);
        check(request.method === 'POST', 'method_not_allowed', 405);
        requirePaymentConfig(env);
        checkOrigin(request, url);
        checkJson(request);
        const ip = request.headers.get('cf-connecting-ip') || 'unknown';
        await rateLimit(env.RL_CUSTOMER, (route === '/api/restaurant/bill' || route === '/api/restaurant/menu' ? 'read:' : route === '/api/restaurant/order' ? 'order:' : 'pay:') + ip);
        const data = parseJson(await readBody(request));
        if (route === '/api/restaurant/menu') ctx?.waitUntil?.(trackVisit(env, request).catch(() => {}));
        return await handler(env, data, ctx, d, request);
      } catch (e) {
        return errorReply(e);
      }
    },
    // Cron: reconcile stuck orders / missed webhooks, then retry due notifications.
    async scheduled(_event, env, ctx) {
      try { requirePaymentConfig(env); } catch { return; }
      const d = { ...deps, ctx, kick: () => {} };
      const failed = [];
      const step = async (name, fn) => { try { await fn(); } catch { failed.push(name); console.error('restaurant: ' + name + ' run incomplete'); } };
      await step('payment check (reconcile)', () => reconcile(env, ctx, d));
      await step('receipt sending', () => processOutbox(env, deps, 20));
      await step('WhatsApp updates', () => processBroadcasts(env));
      await step('daily sales email', () => dailySummary(env, deps));
      try { await failureAlert(env, deps, failed); } catch { console.error('restaurant: failure alert not sent'); }
    }
  };
}
