const receiptLabel = 'TEST — NO REAL PAYMENT';
const enc = new TextEncoder();
function check(ok, status = 400) {
  if (!ok) throw Object.assign(new Error('Checkout rejected'), { http: status });
}
function reply(data, status = 200) {
  return Response.json(data, {status, headers: {'Cache-Control':'no-store'}});
}
async function signature(secret, bytes, hex) {
  check(typeof hex === 'string' && /^[a-f0-9]{64}$/i.test(hex), 401);
  const key = await crypto.subtle.importKey('raw', enc.encode(secret),
    {name:'HMAC', hash:'SHA-256'}, false, ['verify']);
  const mac = Uint8Array.from(hex.match(/../g), pair => parseInt(pair,16));
  check(await crypto.subtle.verify('HMAC', key, mac, bytes), 401);
}
async function provider(env, path, body) {
  const response = await fetch('https://api.razorpay.com/v1/'+path, {
    method: body ? 'POST':'GET', redirect:'error',
    headers:{Authorization:'Basic '+btoa(env.RAZORPAY_KEY_ID+':'+env.RAZORPAY_KEY_SECRET),
      'Content-Type':'application/json'},
    body: body && JSON.stringify(body)
  });
  check(response.ok,502);
  return response.json();
}
// Conditional PATCH is one PostgreSQL UPDATE. Only the winning caller gets a row.
async function db(env, where, patch) {
  const response = await fetch(env.RESTAURANT_TEST_DB_URL+'/rest/v1/restaurant_test_bills?'+where,{
    method:patch?'PATCH':'GET', redirect:'error',
    headers:{apikey:env.RESTAURANT_TEST_DB_SECRET,Prefer:'return=representation',
      'Content-Type':'application/json','Cache-Control':'no-store'},
    body:patch && JSON.stringify(patch)
  });
  check(response.ok,503);
  const rows = await response.json();
  check(Array.isArray(rows) && rows.length<=1,503);
  return rows[0];
}
function view(b) {
  const {items,subtotal,discount,tax,amount_paise,currency,state}=b;
  return {taxIncluded:b.tax_included===true,number:'TEST-'+b.bill_no,items,subtotal,discount,tax,amount_paise,currency,state,
    receiptLabel, payment:state==='paid'?b.payment_id:undefined};
}
async function create(env,b) {
  const id='id=eq.'+b.id;
  if (b.state==='open') {
    check(await db(env,id+'&state=eq.open',{state:'creating'}),409);
    // A network timeout can hide a successful order. Never create a second one blindly.
    const order=await provider(env,'orders',{amount:b.amount_paise,currency:'INR',
      receipt:b.id,notes:{restaurant_test_bill:b.id},partial_payment:false});
    check(/^order_[a-zA-Z0-9]+$/.test(order.id) && order.amount===b.amount_paise &&
      order.currency==='INR' && order.receipt===b.id && order.status==='created',502);
    b=await db(env,id+'&state=eq.creating',{state:'pending',provider_order:order.id});
    check(b,409);
  }
  check(b.state!=='creating',409);
  return reply({...view(b),...(b.state==='pending'?{key:env.RAZORPAY_KEY_ID,order:b.provider_order}:{})});
}
async function confirm(env,b,payment,ctx,mail) {
  check(/^pay_[a-zA-Z0-9]+$/.test(payment) && b.provider_order);
  if (b.state==='paid') {
    check(b.payment_id===payment,409);
    return reply({state:'paid'});
  }
  const p=await provider(env,'payments/'+payment);
  check(p.id===payment && p.order_id===b.provider_order && p.amount===b.amount_paise &&
    p.currency==='INR' && b.currency==='INR' && !p.amount_refunded,409);
  if (p.status==='failed') return reply({state:'failed'});
  if (p.status!=='captured' || p.captured!==true) return reply({state:'pending'},202);
  const where='id=eq.'+b.id;
  const paid=await db(env,where+'&state=eq.pending&provider_order=eq.'+b.provider_order+
    '&amount_paise=eq.'+b.amount_paise+'&currency=eq.INR',
    {state:'paid',payment_id:payment,paid_at:new Date().toISOString(),delivery:'queued'});
  if (paid) ctx.waitUntil(notify(env,paid,mail).catch(()=>console.error('Test receipt delivery incomplete')));
  else {
    const existing=await db(env,where);
    check(existing?.state==='paid' && existing.payment_id===payment,409);
  }
  return reply({state:'paid'});
}
export async function checkout(request,env,ctx,mail) {
  try {
    const url=new URL(request.url), route=url.pathname;
    check(request.method==='POST',405);
    check(env.RAZORPAY_MODE==='test' && /^rzp_test_[a-zA-Z0-9]+$/.test(env.RAZORPAY_KEY_ID) &&
      env.RAZORPAY_KEY_SECRET && env.RAZORPAY_KEY_SECRET!==env.RAZORPAY_WEBHOOK_SECRET && env.RAZORPAY_WEBHOOK_SECRET && env.RESTAURANT_TEST_DB_SECRET &&
      /^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(env.RESTAURANT_TEST_DB_URL),503);
    check(Number(request.headers.get('content-length')||0)<=65536,413);
    const bytes=await request.arrayBuffer();
    check(bytes.byteLength<=65536,413);
    const hook=route==='/api/razorpay/webhook';
    if (hook) await signature(env.RAZORPAY_WEBHOOK_SECRET,bytes,request.headers.get('x-razorpay-signature'));
    else check(request.headers.get('origin')===url.origin &&
      request.headers.get('content-type')?.startsWith('application/json'),403);
    const data=JSON.parse(new TextDecoder().decode(bytes));
    check(data && typeof data==='object');
    if (hook) {
      if (!['payment.captured','order.paid'].includes(data.event)) return reply({ignored:true});
      const p=data.payload?.payment?.entity;
      check(typeof p?.order_id==='string' && typeof p.id==='string' && /^order_[a-zA-Z0-9]+$/.test(p.order_id));
      const b=await db(env,'provider_order=eq.'+p.order_id);
      if (!b) return reply({ignored:true});
      check(p.amount===b.amount_paise && p.currency==='INR' && p.status==='captured',409);
      const result=await confirm(env,b,p.id,ctx,mail);
      return result.status===202?reply({state:'pending'},503):result;
    }
    check(typeof data.token==='string' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(data.token));
    const digest=await crypto.subtle.digest('SHA-256',enc.encode(data.token));
    const hash=Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('');
    const b=await db(env,'token_hash=eq.'+hash);
    check(b,404);
    if (route==='/api/restaurant/bill') return reply(view(b));
    if (route==='/api/razorpay/create-order') return await create(env,b);
    check(route==='/api/razorpay/verify-payment',404);
    const {razorpay_payment_id:payment,razorpay_order_id:order,razorpay_signature:mac}=data;
    check(b.provider_order && order===b.provider_order && typeof payment==='string' && /^pay_[a-zA-Z0-9]+$/.test(payment));
    await signature(env.RAZORPAY_KEY_SECRET,enc.encode(b.provider_order+'|'+payment),mac);
    return await confirm(env,b,payment,ctx,mail);
  } catch (e) {
    return reply({error:'Unable to validate test checkout'},e.http|| (e instanceof SyntaxError?400:503));
  }
}

export function receipt(b) {
  const money=n=>'INR '+(n/100).toFixed(2);
  return [receiptLabel,'Bill TEST-'+b.bill_no,...b.items.map(i=>i.qty+' × '+i.name+'  '+money(i.unit*i.qty)),
    'Subtotal '+money(b.subtotal),'Discount '+money(b.discount),(b.tax_included?'Tax included ':'Tax ')+money(b.tax),
    'Total '+money(b.amount_paise),'Test payment '+b.payment_id].join('\n');
}
async function notify(env,b,mail) {
  const report={};
  const enabled=env.TEST_NOTIFICATIONS==='enabled';
  for(const role of ['CUSTOMER','OWNER']) {
    const prefix='TEST_'+role+'_';
    const address=env[prefix+'EMAIL'], phone=env[prefix+'WHATSAPP'];
    report[role+'_email']=report[role+'_wa']='disabled';
    if(enabled && address && /^[^\s,;<>@]+@[^\s,;<>@]+$/.test(address)) {
      try {report[role+'_email']=await mail(env,address,'TEST receipt '+b.bill_no,receipt(b))}
      catch {report[role+'_email']='error'}
    }
    if(enabled && /^[1-9]\d{7,14}$/.test(phone) && env[prefix+'WHATSAPP_CONSENT']===phone &&
      env.WA_TOKEN && /^\d+$/.test(env.WA_PHONE_ID) && /^v\d+\.\d+$/.test(env.WA_VERSION) &&
      env.WA_APPROVED_TEMPLATE && env.WA_LANGUAGE) {
      const values=[receiptLabel,'TEST-'+b.bill_no,'INR '+(b.amount_paise/100).toFixed(2),b.payment_id];
      try {
        const response=await fetch('https://graph.facebook.com/'+env.WA_VERSION+'/'+env.WA_PHONE_ID+'/messages',{
          method:'POST',redirect:'error',headers:{Authorization:'Bearer '+env.WA_TOKEN,'Content-Type':'application/json'},
          body:JSON.stringify({messaging_product:'whatsapp',to:phone,type:'template',template:{
            name:env.WA_APPROVED_TEMPLATE,language:{code:env.WA_LANGUAGE},
            components:[{type:'body',parameters:values.map(text=>({type:'text',text}))}]}})
        });
        report[role+'_wa']=response.ok?'accepted':'error';
      } catch {report[role+'_wa']='error'}
    }
  }
  await db(env,'id=eq.'+b.id+'&delivery=eq.queued',{delivery:'processed',delivery_report:report});
}
