import { check, fail, reply, verifyHmac } from './http.js';
import { rpc } from './db.js';

const OPT_OUT = /^\s*(stop|unsubscribe|opt[\s-]?out|cancel|quit|end)\s*[.!]*\s*$/i;

// GET: Meta verification handshake. POST: X-Hub-Signature-256 over the raw body with the app secret.
export async function whatsappWebhook(env, request, url, bytes) {
  if (request.method === 'GET') {
    check(env.WA_VERIFY_TOKEN && env.WA_VERIFY_TOKEN.length >= 16, 'not_configured', 503);
    const challenge = url.searchParams.get('hub.challenge') || '';
    if (url.searchParams.get('hub.mode') !== 'subscribe' || url.searchParams.get('hub.verify_token') !== env.WA_VERIFY_TOKEN ||
        !/^[A-Za-z0-9_-]{1,100}$/.test(challenge)) fail('forbidden', 403);
    return new Response(challenge, { headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } });
  }
  check(env.WA_APP_SECRET && env.WA_APP_SECRET.length >= 16, 'not_configured', 503);
  const header = request.headers.get('x-hub-signature-256') || '';
  if (!header.startsWith('sha256=') || !await verifyHmac(env.WA_APP_SECRET, bytes, header.slice(7))) fail('unauthorized', 401);
  const data = JSON.parse(new TextDecoder().decode(bytes));
  const result = { statuses: 0, opt_outs: 0 };
  for (const entry of Array.isArray(data?.entry) ? data.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const v = change?.value || {};
      if (v.metadata?.phone_number_id && String(v.metadata.phone_number_id) !== String(env.WA_PHONE_ID)) continue;
      for (const s of Array.isArray(v.statuses) ? v.statuses : []) {
        if (typeof s?.id !== 'string' || !['sent', 'delivered', 'read', 'failed'].includes(s.status)) continue;
        await rpc(env, 'rt_wa_status', { p_provider_id: s.id.slice(0, 200), p_status: s.status,
          p_error: s.status === 'failed' ? String(s.errors?.[0]?.title || 'failed').slice(0, 100) : null });
        result.statuses++;
      }
      for (const m of Array.isArray(v.messages) ? v.messages : []) {
        const text = m?.type === 'text' ? m.text?.body : m?.type === 'button' ? m.button?.text : '';
        if (typeof m?.from === 'string' && /^[1-9]\d{7,14}$/.test(m.from) && OPT_OUT.test(String(text || ''))) {
          await rpc(env, 'rt_wa_opt_out', { p_recipient: m.from, p_source: 'whatsapp:inbound-stop' });
          result.opt_outs++;
        }
      }
    }
  }
  return reply({ ok: true, ...result });
}
