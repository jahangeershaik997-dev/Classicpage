import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {checkout,receipt} from '../restaurant/checkout.js';

const token=crypto.randomUUID(),origin='https://local.test';
const sign=(secret,value)=>createHmac('sha256',secret).update(value).digest('hex');
function setup(){
 const env={RAZORPAY_MODE:'test',RAZORPAY_KEY_ID:'rzp_test_fixture',RAZORPAY_KEY_SECRET:crypto.randomUUID(),
 RAZORPAY_WEBHOOK_SECRET:crypto.randomUUID(),RESTAURANT_TEST_DB_URL:'https://sandbox.supabase.co',RESTAURANT_TEST_DB_SECRET:crypto.randomUUID()};
 const b={id:crypto.randomUUID(),bill_no:1,items:[{name:'Veg Rice Bowl',unit:45000,qty:3}],subtotal:135000,discount:13500,tax:5786,tax_included:true,
 amount_paise:121500,currency:'INR',state:'open',token_hash:createHash('sha256').update(token).digest('hex')};
 const payment={id:'pay_123',order_id:'order_123',amount:121500,currency:'INR',status:'captured',captured:true};
 const jobs=[],orders=[],emails=[],wa=[];
 global.fetch=async(url,init)=>{
   const body=init.body&&JSON.parse(init.body);
   if(url.startsWith(env.RESTAURANT_TEST_DB_URL)){
     for(const [k,v] of new URL(url).searchParams)if(String(b[k])!==v.slice(3))return Response.json([]);
     if(body)Object.assign(b,body);
     return Response.json([b]);
   }
   if(url.endsWith('/orders')){
     orders.push(body);
     return Response.json({...body,id:'order_123',status:'created'});
   }
   if(url.endsWith('/payments/pay_123'))return Response.json(payment);
   if(url.endsWith('/messages')){wa.push(body);return Response.json({})}
   throw Error('Unexpected route');
 };
 async function call(path,fields={},mac){
   const raw=typeof fields==='string'?fields:JSON.stringify({token,...fields});
   const r=await checkout(new Request(origin+'/api/'+path,{method:'POST',headers:{origin,'Content-Type':'application/json',
   'x-razorpay-signature':mac||''},body:raw}),env,{waitUntil:p=>jobs.push(p)},async(e,to,s,msg)=>{emails.push({to,msg});return 'accepted'});
   return {code:r.status,...await r.json()};
 }
 const create=()=>call('razorpay/create-order',{amount:1,amount_paise:1,currency:'USD'});
 const verify=(over={})=>call('razorpay/verify-payment',{razorpay_order_id:'order_123',razorpay_payment_id:'pay_123',
 razorpay_signature:sign(env.RAZORPAY_KEY_SECRET,'order_123|pay_123'),...over});
 const hook=(tamper=false,event='payment.captured')=>{
   const raw=JSON.stringify({event,payload:{payment:{entity:payment}}},null,2);
   return call('razorpay/webhook',raw+(tamper?' ':''),sign(env.RAZORPAY_WEBHOOK_SECRET,raw));
 };
 return {env,b,create,verify,hook,orders,emails,wa,jobs,payment,call};
}
test('test-only credentials, private bill and server pricing',async()=>{
 const {call,create,orders,env}=setup();
 assert.equal((await call('restaurant/bill',{token:crypto.randomUUID()})).code,404);
 const view=await call('restaurant/bill');
 assert.equal(view.receiptLabel,'TEST — NO REAL PAYMENT');assert(!view.token_hash);assert.equal(view.taxIncluded,true);assert.match(receipt({...view,bill_no:1,tax_included:true}),/Total INR 1215.00/);
 await Promise.all([create(),create()]);await create();
 assert.equal(orders.length,1);assert.equal(orders[0].amount,121500);assert.equal(orders[0].currency,'INR');
 env.RAZORPAY_KEY_ID='rzp_live_invalid';assert.equal((await create()).code,503);
});
test('reject bad signatures, substituted orders, modified webhook bytes',async()=>{
 const {create,b,verify,hook}=setup();await create();
 assert.equal((await verify({razorpay_signature:'0'.repeat(64)})).code,401);
 assert.equal((await verify({razorpay_order_id:'order_fake'})).code,400);
 assert.equal((await hook(true)).code,401);
 assert.equal(b.state,'pending');
});
test('tampered payment amount, currency, order and payment association',async()=>{
 for(const change of [{amount:1},{currency:'USD'},{order_id:'order_else'},{id:'pay_else'},{amount_refunded:1}]){
   const {payment,b,create,verify}=setup();await create();Object.assign(payment,change);
   assert.equal((await verify()).code,409);assert.equal(b.state,'pending');
 }
});
test('failed, uncaptured, then captured by webhook with notifications off',async()=>{
 const {payment,create,verify,hook,b,jobs,emails,wa}=setup();await create();
 payment.status='failed';payment.captured=false;assert.equal((await verify()).state,'failed');
 assert.equal((await hook(false,'payment.failed')).ignored,true);
 payment.status='authorized';assert.equal((await verify()).code,202);assert.equal(b.state,'pending');
 payment.status='captured';payment.captured=true;
 assert.equal((await hook()).state,'paid');await Promise.all(jobs);
 assert.equal(emails.length+wa.length,0);assert.match(receipt(b),/TEST — NO REAL PAYMENT/);
});
test('concurrent callback and webhook retries issue one set of allowlisted receipts',async()=>{
 const {env,b,create,verify,hook,jobs,emails,wa}=setup();await create();
 Object.assign(env,{TEST_NOTIFICATIONS:'enabled',TEST_OWNER_EMAIL:'owner@example.org',TEST_CUSTOMER_EMAIL:'buyer@example.org',
 TEST_OWNER_WHATSAPP:'12345678901',TEST_CUSTOMER_WHATSAPP:'12345678902',TEST_OWNER_WHATSAPP_CONSENT:'12345678901',
 WA_PHONE_ID:'123',WA_TOKEN:crypto.randomUUID(),WA_VERSION:'v1.0',WA_LANGUAGE:'en',WA_APPROVED_TEMPLATE:'fixture'});
 for(const result of await Promise.all([verify(),hook(),hook(),verify()]))assert.equal(result.state,'paid');
 assert.equal((await create()).state,'paid');await Promise.all(jobs);
 assert.equal(jobs.length,1);assert.equal(emails.length,2);assert.equal(wa.length,1);
 assert.equal(wa[0].to,env.TEST_OWNER_WHATSAPP);assert.equal(b.payment_id,'pay_123');
});
test('modal dismissal and failure cannot generate a receipt',async()=>{
 const nodes={},el=id=>nodes[id]??={hidden:true,replaceChildren(){}};
 const calls=[];let options,fail;
 const context={Intl,AbortSignal,location:{hash:'#'+token},window:{Razorpay:class{
 constructor(o){options=o}open(){}on(_,fn){fail=fn}}},
 document:{getElementById:el,querySelector:el,querySelectorAll:()=>[],createElement:()=>({}),head:{append:s=>s.onload()}},
 fetch:async path=>{calls.push(path);return Response.json({state:'open',items:[]})}};
 vm.runInNewContext(readFileSync(new URL('../restaurant/public/restaurant.js',import.meta.url),'utf8'),context);
 await new Promise(r=>setImmediate(r));await el('pay').onclick();options.modal.ondismiss();
 assert.match(el('status').textContent,/cancelled/);
 await el('pay').onclick();fail();options.modal.ondismiss();
 assert.match(el('status').textContent,/failed/);assert(el('print').hidden);
 assert(!calls.some(c=>c.includes('verify-payment')));
});
