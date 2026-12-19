// Entry point for the restaurant Worker (wrangler.restaurant.toml): serves the bundled pages,
// everything else goes to the app.
import { connect } from 'cloudflare:sockets';
import { createApp } from './app.js';
import { sendMail } from './lib/smtp.js';
import { FILES, HEADERS } from './generated-assets.js';

const app = createApp({ sendMail: (env, message) => sendMail(env, connect, message) });
const ALIASES = { '/': '/home.html', '/order': '/order.html', '/offer': '/offer.html', '/teahut/terms': '/policy.html', '/teahut/privacy': '/policy.html', '/teahut/refund': '/policy.html', '/teahut/shipping': '/policy.html', '/teahut/contact': '/policy.html', '/teahut': '/restaurant.html', '/teahut/': '/restaurant.html', '/restaurant': '/restaurant.html', '/restaurant/': '/restaurant.html', '/admin': '/admin.html', '/admin/': '/admin.html' };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // A link copied with trailing punctuation ("/admin." or "/order,") goes to the real page.
    const trimmed = url.pathname.replace(/[.,;:!?)\]'"]+$/, '');
    if (trimmed !== url.pathname && ALIASES[trimmed]) return Response.redirect(url.origin + trimmed + url.search + url.hash, 301);
    const file = FILES[ALIASES[url.pathname] || url.pathname];
    if (file && (request.method === 'GET' || request.method === 'HEAD')) {
      file.body ??= Uint8Array.from(atob(file.b64), c => c.charCodeAt(0));   // images are bundled as base64
      return new Response(request.method === 'HEAD' ? null : file.body, {
        headers: { ...HEADERS, ...((file === FILES['/order.html'] || file === FILES['/home.html'] || file === FILES['/offer.html'] || file === FILES['/policy.html']) ? { 'X-Robots-Tag': 'all' } : {}), 'Content-Type': file.type, 'Cache-Control': file.type.startsWith('text/html') ? 'no-store' : 'public, max-age=300' }
      });
    }
    return app.fetch(request, env, ctx);
  },
  scheduled: app.scheduled
};
