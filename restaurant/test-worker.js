import { sendTitan } from '../worker.js';
import { checkout } from './checkout.js';
export default {
  fetch(request, env, ctx) {
    return checkout(request, env, ctx, sendTitan);
  }
};
