// Entry point for the isolated restaurant TEST Worker (wrangler.restaurant.toml).
import { connect } from 'cloudflare:sockets';
import { createApp } from './app.js';
import { sendMail } from './lib/smtp.js';

export default createApp({ sendMail: (env, message) => sendMail(env, connect, message) });
