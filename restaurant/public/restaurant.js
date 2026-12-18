const el=id=>document.getElementById(id);
const pay=el('pay'), refresh=el('refresh'), message=text=>el('status').textContent=text;
const token=location.hash.slice(1);
const money=n=>new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format(n/100);
let sdk, paid=false, busy=false;
async function api(path,fields={}) {
  const response=await fetch('/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({token,...fields}),cache:'no-store',signal:AbortSignal.timeout(20000)});
  if(!response.ok) throw Error('Request failed');
  return response.json();
}
function show(b) {
  el('number').textContent='Bill '+b.number;
  const body=document.querySelector('tbody');
  body.replaceChildren();
  for(const item of b.items){
    const row=body.insertRow();
    for(const v of [item.name,item.qty,money(item.unit),money(item.unit*item.qty)])row.insertCell().textContent=v;
  }
  document.querySelectorAll('dd').forEach((cell,i)=>cell.textContent=money([b.subtotal,-b.discount,b.tax,b.amount_paise][i]));
  el('taxLabel').textContent=b.taxIncluded?'Tax included':'Tax';
  el('details').hidden=false;
  paid=b.state==='paid';
  pay.hidden=paid||b.state==='creating';
  refresh.hidden=paid;
  el('print').hidden=!paid;
  pay.textContent='Pay '+money(b.amount_paise)+' · Test';
  message(paid?'Test payment confirmed · '+b.payment:b.state==='creating'?'Order creation pending. Contact staff if this persists.':
    b.state==='pending'?'Payment pending. If you already tried paying, check status before retrying.':'Review your bill before opening Razorpay.');
}
async function load(){
  if(busy||paid)return;
  busy=true;pay.disabled=refresh.disabled=true;
  try{show(await api('restaurant/bill'))}
  catch{message('Cannot read this bill. Check your private bill link or retry.');refresh.hidden=false;pay.hidden=true}
  finally{busy=false;pay.disabled=refresh.disabled=false}
}
function loadSDK(){
  return sdk??=new Promise((resolve,reject)=>{
    const script=document.createElement('script');
    script.src='https://checkout.razorpay.com/v1/checkout.js';
    script.onload=resolve;script.onerror=()=>{sdk=null;reject(Error('SDK unavailable'))};
    document.head.append(script);
  });
}
refresh.onclick=load;
el('print').onclick=()=>window.print();
pay.onclick=async()=>{
  if(busy||paid)return;
  busy=true;pay.disabled=refresh.disabled=true;
  let settled=false,failed=false;
  function unlock(){busy=false;pay.disabled=refresh.disabled=false}
  try {
    await loadSDK();
    const b=await api('razorpay/create-order');
    if(b.state==='paid'){show(b);unlock();return}
    message('Waiting for Razorpay test checkout…');
    const widget=new window.Razorpay({
      key:b.key,order_id:b.order,amount:b.amount_paise,currency:'INR',name:'Classic Page',
      description:'TEST — NO REAL PAYMENT · '+b.number,theme:{color:'#b78b40'},retry:{enabled:false},
      modal:{ondismiss(){
        if(settled)return;
        if(!failed)message('Checkout cancelled. Check status before retrying.');
        unlock();
      }},
      handler:async result=>{
        if(settled)return;
        settled=true;
        message('Checking payment with Razorpay…');
        try{
          const verified=await api('razorpay/verify-payment',{
            razorpay_order_id:result.razorpay_order_id,razorpay_payment_id:result.razorpay_payment_id,
            razorpay_signature:result.razorpay_signature});
          if(verified.state==='paid'){unlock();await load();return}
          message(verified.state==='failed'?'Payment failed.':'Capture pending. Check status before retrying.');
        }catch{message('Verification pending. Check status before retrying.')}
        unlock();
      }
    });
    widget.on('payment.failed',()=>{if(!settled){failed=true;message('Test payment failed. Check status before retrying.');unlock()}});
    widget.open();
  }catch{unlock();message('Could not open checkout. Check bill status before retrying.')}
};
if(!/^[a-f0-9-]{36}$/.test(token))message('Open the private test bill link from your restaurant.');
else load();
