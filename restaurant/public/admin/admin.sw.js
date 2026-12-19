// Service worker for the installable CRM app (scope /admin). Always uses the live network: bills and
// payments must never come from a stale cache. When the phone is offline, pages get a short notice.
const OFFLINE = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>Offline</title><body style="background:#090a0c;color:#f6f1e9;font:16px system-ui;padding:32px;text-align:center">' +
  '<h2 style="color:#efd091">No internet</h2><p>The CRM needs a connection. Check Wi-Fi or mobile data, then pull down to retry.</p>';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  if (e.request.mode !== 'navigate') return;   // API calls and files go straight to the network
  e.respondWith(fetch(e.request).catch(() => new Response(OFFLINE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })));
});
