// GoDaddy Professional Email (Titan) SMTP sender, via smtpout.secureserver.net for the restaurant sandbox, with HTML + text parts.
// Based on the production sendTitan() helper in /worker.js, copied so production code is not changed.
// `connect` is injected (cloudflare:sockets in the Worker, a fake in tests).
import { validEmail } from './config.js';

const SENDER = 'sheshu@classicpage.in';

export async function sendMail(env, connect, { to, subject, text, html }) {
  if (!validEmail(to) || /[\r\n]/.test(subject)) return 'invalid-address';
  if (env.SMTP_USERNAME !== SENDER || !env.SMTP_PASSWORD) return 'check-smtp-settings';
  let socket, timer, stage = 'connect';
  try {
    socket = connect({ hostname: 'smtpout.secureserver.net', port: 465 }, { secureTransport: 'on' });
    socket.closed?.catch(() => {});
    const reader = socket.readable.getReader();
    const writer = socket.writable.getWriter();
    const enc = new TextEncoder(), dec = new TextDecoder();
    const b64 = value => {
      const bytes = enc.encode(value);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return btoa(bin);
    };
    const wrap = v => b64(v).match(/.{1,76}/g).join('\r\n');
    let buffer = '';
    async function step(label, command, expected) {
      stage = label;
      if (command !== null) await writer.write(enc.encode(command + '\r\n'));
      for (;;) {
        while (!buffer.includes('\n')) {
          const chunk = await reader.read();
          if (chunk.done) throw Error();
          buffer += dec.decode(chunk.value);
          if (buffer.length > 16384) throw Error();
        }
        const end = buffer.indexOf('\n');
        const line = buffer.slice(0, end).trimEnd();
        buffer = buffer.slice(end + 1);
        if (line.slice(0, 3) !== String(expected)) {
          if (/^\d{3}/.test(line)) stage += '-' + line.slice(0, 3);
          throw Error();
        }
        if (line[3] !== '-') return;
      }
    }
    const boundary = 'cp-' + crypto.randomUUID();
    async function send() {
      await step('connect', null, 220);
      await step('hello', 'EHLO classicpage.in', 250);
      await step('auth', 'AUTH LOGIN', 334);
      await step('username', b64(SENDER), 334);
      await step('password', b64(env.SMTP_PASSWORD), 235);
      await step('sender', 'MAIL FROM:<' + SENDER + '>', 250);
      await step('recipient', 'RCPT TO:<' + to + '>', 250);
      await step('data', 'DATA', 354);
      await step('submission', [
        'From: Classic Page <' + SENDER + '>', 'To: ' + to,
        'Date: ' + new Date().toUTCString(), 'Message-ID: <' + crypto.randomUUID() + '@classicpage.in>',
        'Subject: =?UTF-8?B?' + b64(subject) + '?=', 'MIME-Version: 1.0',
        'Auto-Submitted: auto-generated',
        'Content-Type: multipart/alternative; boundary="' + boundary + '"', '',
        '--' + boundary, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap(text), '',
        '--' + boundary, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', wrap(html), '',
        '--' + boundary + '--', '.'
      ].join('\r\n'), 250);
      return 'accepted';
    }
    return await Promise.race([send(), new Promise((_, reject) => { timer = setTimeout(() => reject(Error()), 15000); })]);
  } catch {
    return 'smtp-' + stage;
  } finally {
    clearTimeout(timer);
    socket?.close?.().catch?.(() => {});
  }
}
