import { connect } from "cloudflare:sockets";

function validMailbox(value) {
  return typeof value === "string" && value.length <= 160 &&
    /^[a-z0-9_+.%'-]+@[a-z0-9.-]+\.[a-z]{2,63}$/i.test(value) && !value.includes("..");
}

async function sendTitan(env, to = "sheshu@classicpage.in", subject = "CRM email test", body = "Your staff portal submitted this test through Titan.") {
  if (!validMailbox(to) || /[\r\n]/.test(subject)) return "invalid-address";
  const address = "sheshu@classicpage.in";
  if (env.SMTP_USERNAME !== address || !env.SMTP_PASSWORD) return "check-smtp-settings";
  let socket, timer, stage = "connect";
  try {
    socket = connect({hostname:"smtpout.secureserver.net", port:465}, {secureTransport:"on"});
    socket.closed.catch(() => {});
    const reader = socket.readable.getReader();
    const writer = socket.writable.getWriter();
    const enc = new TextEncoder(), dec = new TextDecoder();
    const base64 = value => {
      const bytes=enc.encode(value);
      let binary="";
      for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
      return btoa(binary);
    };
    let buffer = "";
    async function step(label, command, expected) {
      stage = label;
      if (command !== null) await writer.write(enc.encode(command + "\r\n"));
      for (;;) {
        while (!buffer.includes("\n")) {
          const chunk = await reader.read();
          if (chunk.done) throw Error();
          buffer += dec.decode(chunk.value);
          if (buffer.length > 16384) throw Error();
        }
        const end = buffer.indexOf("\n");
        const line = buffer.slice(0,end).trimEnd();
        buffer = buffer.slice(end+1);
        if (line.slice(0,3) !== String(expected)) {
          if (/^\d{3}/.test(line)) stage += "-" + line.slice(0,3);
          throw Error();
        }
        if (line[3] !== "-") return;
      }
    }
    async function send() {
      await step("connect", null, 220);
      await step("hello", "EHLO classicpage.in", 250);
      await step("auth", "AUTH LOGIN", 334);
      await step("username", base64(address), 334);
      await step("password", base64(env.SMTP_PASSWORD), 235);
      await step("sender", "MAIL FROM:<"+address+">", 250);
      await step("recipient", "RCPT TO:<"+to+">", 250);
      await step("data", "DATA", 354);
      await step("submission", [
        "From: Classic Page <"+address+">", "To: "+to,
        "Date: "+new Date().toUTCString(), "Message-ID: <"+crypto.randomUUID()+"@classicpage.in>",
        "Subject: Classic Page - "+subject, "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "",
        ...base64(body).match(/.{1,76}/g), "."
      ].join("\r\n"), 250);
      return "accepted";
    }
    return await Promise.race([send(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error()), 15000);
    })]);
  } catch {
    return "smtp-" + stage;
  } finally {
    clearTimeout(timer);
    socket?.close().catch(() => {});
  }
}

const ALLOWED_ORIGINS = new Set([
  "https://classicpage.in",
  "https://www.classicpage.in"
]);

function jsonResponse(body, status, origin = "") {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Vary": "Origin"
  });
  if (ALLOWED_ORIGINS.has(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function safeError(message) {
  const errors = {
    invalid_request: [400, "Please check the details and try again."],
    invalid_coupon_code: [400, "One or more coupon numbers are invalid."],
    duplicate_coupon: [400, "Remove repeated coupon numbers."],
    draw_not_open: [409, "This draw is not open for reservations."],
    capacity_reached: [409, "This draw has reached its coupon limit."],
    coupon_unavailable: [409, "One or more selected coupons are no longer available."],
    invalid_agent_code: [400, "The agent referral code is invalid."],
    payment_route_not_configured: [503, "The payment route is not configured."],
    invalid_price_configuration: [503, "Pricing is not configured for this draw."]
  };
  return errors[message] || [502, "The order could not be reserved. Please try again later."];
}

async function verifyTurnstile(token, secret, request) {
  const form = new URLSearchParams({ secret, response: token });
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) form.set("remoteip", ip);

  const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form
  });
  if (!response.ok) return false;

  const result = await response.json();
  return result.success === true &&
    (result.hostname === "classicpage.in" || result.hostname === "www.classicpage.in");
}


async function serviceJson(env, path, init = {}) {
  const baseUrl = env.SUPABASE_URL.endsWith("/") ? env.SUPABASE_URL.slice(0, -1) : env.SUPABASE_URL;
  const headers = new Headers(init.headers || {});
  headers.set("apikey", env.SUPABASE_SECRET_KEY);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  return fetch(baseUrl + path, { ...init, headers });
}

async function authenticatedActor(request, env) {
  const authorization = request.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match || !env.SUPABASE_PUBLISHABLE_KEY || !env.SUPABASE_SECRET_KEY) return null;

  const baseUrl = env.SUPABASE_URL.endsWith("/") ? env.SUPABASE_URL.slice(0, -1) : env.SUPABASE_URL;
  const authResponse = await fetch(baseUrl + "/auth/v1/user", {
    headers: {
      "apikey": env.SUPABASE_PUBLISHABLE_KEY,
      "Authorization": "Bearer " + match[1]
    }
  });
  if (!authResponse.ok) return null;
  const user = await authResponse.json();
  if (!user || typeof user.id !== "string") return null;

  const roleResponse = await serviceJson(
    env,
    "/rest/v1/user_roles?select=role,agent_id,customer_id&user_id=eq." + encodeURIComponent(user.id) + "&limit=1"
  );
  if (!roleResponse.ok) return null;
  const roles = await roleResponse.json();
  if (!Array.isArray(roles) || !roles.length) return null;
  if(roles[0].role==="agent"){
    const res=await serviceJson(env,"/rest/v1/agents?select=agent_code&active=eq.true&id=eq."+roles[0].agent_id+"&auth_user_id=eq."+user.id);
    if(!res.ok)return null;
    const [agent]=await res.json();
    if(!agent)return null;
    roles[0].agent_code=agent.agent_code;
  }
  return { user, ...roles[0] };
}

async function parseJson(request) {
  if (!(request.headers.get("Content-Type") || "").toLowerCase().includes("application/json")) return null;
  try {
    const raw = await request.text();
    if (raw.length > 32000) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function randomAgentCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, byte => alphabet[byte % alphabet.length]).join("");
}

async function syncOrderToSheet(env, orderId, couponCodes, verifiedReference, event, extra = {}) {
  if (!env.SHEETS_WEBHOOK_URL || !env.SHEETS_WEBHOOK_SECRET) return "not-configured";
  try {
    const orderResponse = await serviceJson(env, "/rest/v1/orders?id=eq." + encodeURIComponent(orderId) + "&select=id,order_code,order_number,customer_id,agent_id,draw_id,quantity,amount_paise,payment_upi_id,created_at,purchase_latitude,purchase_longitude,purchase_accuracy_m,location_captured_at&limit=1");
    if (!orderResponse.ok) return "failed";
    const [order] = await orderResponse.json();
    if (!order) return "failed";

    const heldResponse = event === "order_pending"
      ? await serviceJson(env, "/rest/v1/order_coupon_holds?order_id=eq." + encodeURIComponent(order.id) + "&select=series_letter,coupon_number&order=series_letter.asc,coupon_number.asc")
      : new Response("[]", { status: 200 });
    if (!heldResponse.ok) return "failed";
    const heldRows = await heldResponse.json();
    const heldCouponCodes = Array.isArray(heldRows)
      ? heldRows.map(row => row.series_letter + String(row.coupon_number).padStart(3, "0"))
      : [];

    const [customerResponse, drawResponse, agentResponse] = await Promise.all([
      serviceJson(env, "/rest/v1/customers?id=eq." + encodeURIComponent(order.customer_id) + "&select=full_name,mobile,email&limit=1"),
      serviceJson(env, "/rest/v1/draws?id=eq." + encodeURIComponent(order.draw_id) + "&select=draw_number,title&limit=1"),
      order.agent_id
        ? serviceJson(env, "/rest/v1/agents?id=eq." + encodeURIComponent(order.agent_id) + "&select=agent_code,display_name&limit=1")
        : Promise.resolve(new Response("[]", { status: 200 }))
    ]);
    if (!customerResponse.ok || !drawResponse.ok || !agentResponse.ok) return "failed";
    const [customer] = await customerResponse.json();
    const [draw] = await drawResponse.json();
    const [agent] = await agentResponse.json();

    const payload = {
        secret: env.SHEETS_WEBHOOK_SECRET,
        event,
        order_status: event === "payment_verified" ? "confirmed" : "awaiting_payment",
        payment_uri: extra.paymentUri || "",
        order_id: order.id,
        order_code: order.order_code,
        order_number: order.order_number,
        draw_number: draw?.draw_number ?? "",
        draw_title: draw?.title ?? "",
        buyer_name: extra.fullName ?? customer?.full_name ?? "",
        buyer_mobile: extra.mobile ?? customer?.mobile ?? "",
        buyer_email: extra.email ?? customer?.email ?? "",
        agent_code: agent?.agent_code ?? "",
        quantity: order.quantity,
        amount_paise: order.amount_paise,
        upi_id: order.payment_upi_id,
        payment_reference: verifiedReference,
        coupon_codes: couponCodes,
        held_coupon_codes: heldCouponCodes,
        created_at: order.created_at,
        verified_at: event === "payment_verified" ? new Date().toISOString() : "",
        location_latitude: order.purchase_latitude ?? "",
        location_longitude: order.purchase_longitude ?? "",
        location_accuracy_m: order.purchase_accuracy_m ?? "",
        location_captured_at: order.location_captured_at ?? ""
    };
    const post = async data => {
      const response = await fetch(env.SHEETS_WEBHOOK_URL, {
        method: "POST", headers: {"Content-Type":"application/json"}, body:JSON.stringify(data)
      });
      if (!response.ok) throw Error();
      return response.json();
    };
    const result = await post(payload);
    if (!result?.ok) return "failed";
    if (!result.titan) return result.duplicate ? "already-synced" : "legacy-sheet-webhook";
    const notify = async () => {
      const owner = "sheshu@classicpage.in";
      const verified = event === "payment_verified";
      const subject = verified ? "Payment verified" : "Registration received - payment pending";
      const tickets = verified ? couponCodes : heldCouponCodes;
      const body = [
        "Classic Page", subject, "",
        "Draw: " + payload.draw_number,
        "Order reference: " + order.order_code,
        (verified ? "Confirmed tickets: " : "Reserved numbers: ") + (tickets.join(", ") || "See order details"),
        ...(verified ? tickets.map((number,i) => "Receipt " + number + " | Ticket " + number + " | INR " +
          ((Math.floor(order.amount_paise/order.quantity)+(i<order.amount_paise%order.quantity?1:0))/100).toFixed(2)) : []),
        "Quantity: " + order.quantity,
        "Amount: INR " + (order.amount_paise / 100).toFixed(2),
        verified ? "The owner has verified your payment." :
          "This is a temporary reservation. Payment has not been verified. If already paid, please do not pay again.",
        verified ? "" : "Reservation expires: " + new Date(extra.expires).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"}) + " IST",
        "", "Questions? Reply to this email."
      ].join("\r\n");
      const recipient = String(result.recipient || "").trim().toLowerCase();
      const [seller, buyer] = await Promise.all([
        sendTitan(env, owner, subject, body),
        recipient === owner ? "same inbox" : validMailbox(recipient) ? sendTitan(env, recipient, subject, body) : "missing address"
      ]);
      const update = await post({secret:payload.secret, event, order_id:order.id, order_code:order.order_code,
        mail_result:"Owner: "+seller+" | Buyer: "+buyer});
      if (!update?.ok) throw Error();
    };
    extra.ctx.waitUntil(notify().catch(() => console.error("Titan notification status unavailable")));
    return "sheet-synced-email-queued";
  } catch {
    return "failed";
  }
}

async function rows(env, path) {
  const response = await serviceJson(env, "/rest/v1/" + path);
  if (!response.ok) throw Error("database-unavailable");
  return response.json();
}
const ticketCode = (letter,n) => letter + String(n).padStart(3,"0");
async function issuedTickets(env,id) {
  const codes = [];
  for(let offset=0;offset<=10000;offset+=500){
    const batch=await rows(env,"coupons?order_id=eq."+encodeURIComponent(id)+"&select=coupon_letter,coupon_number&order=coupon_letter.asc,coupon_number.asc&limit=500&offset="+offset);
    for(const r of batch) codes.push(ticketCode(r.coupon_letter,r.coupon_number));
    if(batch.length<500) break;
  }
  return codes;
}
async function inventory(env,url) {
  const page=Number(url.searchParams.get("page"));
  if(!Number.isInteger(page)||page<0||page>99)return jsonResponse({error:"bad-page"},400);
  const [d]=await rows(env,"draws?draw_number=eq.6&select=id,status,ticket_price&limit=1");
  if(!d)throw Error();
  const open=d.status==="open" && d.ticket_price===499 && env.ORDER_API_ENABLED==="true" &&
    env.MANUAL_REVIEW_ENABLED==="true" && !!env.TURNSTILE_SECRET_KEY && !!env.TURNSTILE_SITE_KEY;
  if(!open)return jsonResponse({mode:d.status==="draft"?"test":"closed",held:[],sold:[]});
  const letter=String.fromCharCode(65+Math.floor(page/10)), start=page%10*100+1;
  const filter="?select=coupon_number&draw_id=eq."+d.id+"&coupon_number=gte."+start+"&coupon_number=lt."+(start+100);
  const [held,sold]=await Promise.all([
    rows(env,"order_coupon_holds"+filter+"&series_letter=eq."+letter+"&expires_at=gt."+new Date().toISOString()),
    rows(env,"coupons"+filter+"&coupon_letter=eq."+letter)
  ]);
  const code=r=>ticketCode(letter,r.coupon_number);
  return jsonResponse({mode:"live",siteKey:env.TURNSTILE_SITE_KEY,held:held.map(code),sold:sold.map(code)});
}
async function receiptStatus(request,env,origin) {
  if(request.method!=="POST"||!ALLOWED_ORIGINS.has(origin))return jsonResponse({error:"forbidden"},403,origin);
  const b=await parseJson(request);
  if(![b?.orderId,b?.key].every(v=>typeof v==="string"&&/^[0-9a-f-]{36}$/i.test(v)))return jsonResponse({error:"invalid"},400,origin);
  const [o]=await rows(env,"orders?id=eq."+b.orderId+"&idempotency_key=eq."+b.key+"&select=id,amount_paise,quantity,order_status,payment_status,reservation_expires_at");
  if(!o)return jsonResponse({error:"unavailable"},404,origin);
  if(o.order_status==="confirmed"&&o.payment_status==="verified"){
    const codes=await issuedTickets(env,o.id);
    if(codes.length!==o.quantity)throw Error();
    return jsonResponse({state:"confirmed",codes,amount:o.amount_paise},200,origin);
  }
  return jsonResponse({state:o.order_status==="awaiting_payment"&&Date.parse(o.reservation_expires_at)>Date.now()?"pending":"expired"},200,origin);
}


async function paymentTest(request,env,origin){
  if(request.method!=="POST"||!ALLOWED_ORIGINS.has(origin))return jsonResponse({error:"forbidden"},403,origin);
  let issue="Owner session check failed. Sign in again.";
  try{
    const actor=await authenticatedActor(request,env);
    if(actor?.role!=="owner")return jsonResponse({error:"owner-only"},403,origin);
    const b=await parseJson(request);
    if(!['create','status','verify'].includes(b?.action))return jsonResponse({error:"invalid-action"},400,origin);
    const owner="sheshu@classicpage.in";
    const payload={action:b.action};
    if(!env.SHEETS_WEBHOOK_SECRET?.trim())return jsonResponse({error:"Missing SHEETS_WEBHOOK_SECRET in Cloudflare."},503,origin);
    const endpoint=env.SHEETS_WEBHOOK_URL?.trim()||"";
    if(!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(endpoint))return jsonResponse({error:"Check SHEETS_WEBHOOK_URL in Cloudflare. Use the deployed Apps Script /exec URL."},503,origin);
    issue="Unable to load the first UPI route from Supabase.";
    if(b.action==="create"){
      const email=String(b.email||"").trim().toLowerCase();
      if(!validMailbox(email)||!/^\w[\w.+-]*@[\w.-]+$/.test(email)||email===owner)return jsonResponse({error:"Enter a separate test inbox you control."},400,origin);
      const [route]=await rows(env,"payment_route_settings?select=upi_id&route=eq.odd&limit=1");
      if(!route?.upi_id)throw Error();
      Object.assign(payload,{email,payee:route.upi_id,id:"CPTEST"+crypto.randomUUID().replaceAll("-","").slice(0,16)});
    }
    if(b.action==="verify"){
      if(b.matched!==true||b.amount!==100||typeof b.ref!=="string"||!/^\d{12}$/.test(b.ref))return jsonResponse({error:"Check the ₹1 credit and 12-digit UPI reference."},400,origin);
      Object.assign(payload,{matched:true,amount:100,id:b.id,ref:b.ref});
    }
    async function post(data){
      issue="Apps Script connection failed. Check the active web app deployment.";
      let res=await fetch(endpoint,{redirect:"manual",method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({...data,event:"internal_payment_test",secret:env.SHEETS_WEBHOOK_SECRET})});
      if([301,302,303,307,308].includes(res.status)){
        const dest=new URL(res.headers.get("Location")||"/",endpoint);
        issue="Apps Script redirected to sign-in. Check web app access and the deployed /exec URL.";
        if(dest.origin!=="https://script.googleusercontent.com"||![302,303].includes(res.status))throw Error();
        issue="Could not retrieve Apps Script result. Check Executions.";
        res=await fetch(dest.href,{method:"GET",redirect:"manual"});
      }
      issue="Apps Script HTTP "+res.status+". Check deployment access and /exec URL.";
      if(!res.ok)throw Error();
      issue="Apps Script did not return JSON. Check deployment permissions and doPost execution logs.";
      const value=await res.json();
      issue=value?.error==="webhook-processing-failed"?"Sheet operation failed. Check CLASSICPAGE_SHEET_ID and spreadsheet editor access.":"Webhook rejected. Check deployed version, matching webhook secrets and CLASSICPAGE_OWNER_EMAIL.";
      if(!value?.ok)throw Error();
      issue="Unexpected Apps Script result. Check the deployed Code.gs version.";
      if(!["empty","PENDING","OWNER VERIFIED"].includes(value.state))throw Error();
      return value;
    }
    let test=await post(payload);
    if(b.action==="verify"&&test.notify&&test.state==="OWNER VERIFIED"){
      issue="Verification recorded. Check email delivery in Payment Tests.";
      const message="Classic Page internal test "+test.id+"\nOwner confirmed INR 1.00 against the bank statement. No ticket or draw entry was issued.";
      const [ownerResult,buyerResult]=await Promise.all([owner,test.email].map(to=>sendTitan(env,to,"INR 1 internal payment test",message)));
      test=await post({action:"report",id:test.id,ownerResult,buyerResult});
    }
    if(test.state==="PENDING"){
      const params=new URLSearchParams({pa:test.payee,am:"1.00",cu:"INR",tr:test.id,tn:"Internal payment test"});
      test.uri="upi://pay?"+params;
    }
    return jsonResponse(test,200,origin);
  }catch{return jsonResponse({error:issue+" Do not pay twice."},503,origin)}
}


// Private customer data is scoped to the exact mobile + checkout email.
// No customer record is ever selected by a mutable contact field alone.
async function customerDigest(text,secret){
  const enc=new TextEncoder(), bytes=enc.encode(text);
  const value=secret?await crypto.subtle.sign("HMAC",await crypto.subtle.importKey("raw",enc.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]),bytes):await crypto.subtle.digest("SHA-256",bytes);
  return [...new Uint8Array(value)].map(n=>n.toString(16).padStart(2,"0")).join("");
}
function sameDigest(a,b){
  if(!a||!b||a.length!==64||b.length!==64)return false;
  let diff=0;for(let i=0;i<64;i++)diff|=a.charCodeAt(i)^b.charCodeAt(i);
  return diff===0;
}
function accountCookie(name,val,seconds){
  return "__Host-cp-"+name+"="+val+"; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age="+seconds;
}
async function accountId(mobile,email){return customerDigest("classic.customer.1:"+mobile+":"+email)}
async function accountCall(env,id,data){
  const ns=env.CUSTOMER_VAULT;
  const res=await ns.get(ns.idFromName(id)).fetch("https://private.local/",{method:"POST",body:JSON.stringify(data)});
  if(!res.ok)throw Error("vault");
  return res.json();
}
export class CustomerVault {
  constructor(ctx,env){this.ctx=ctx;this.env=env}
  async fetch(request){
    const b=await request.json();
    const result=await this.ctx.blockConcurrencyWhile(()=>this.handle(b));
    return Response.json(result);
  }
  async handle(b){
    const s=this.ctx.storage,now=Date.now();
    if(b.action==="link"){
      const key="order:"+b.orderId;
      if(!await s.get(key)){
        const count=(await s.get("count")||0)+1;
        await s.put({[key]:count,["entry:"+count]:b.orderId,count});
      }
      return {ok:true};
    }
    if(b.action==="limit"){
      let window=await s.get("limit");
      if(!window||window.until<=now)window={until:now+3600000,count:0};
      if(++window.count>b.max)return {error:"Please wait before requesting more codes."};
      await s.put("limit",window);return {ok:true}
    }
    const auth=await s.get("auth")||{};
    // Customer OTP/PIN hashes use CUSTOMER_AUTH_SECRET when set (v2), separate from the Supabase key.
    // Hashes made with the legacy key keep working and are upgraded to v2 at the next successful PIN login.
    const modern=typeof this.env.CUSTOMER_AUTH_SECRET==="string"&&this.env.CUSTOMER_AUTH_SECRET.length>=32?this.env.CUSTOMER_AUTH_SECRET:null;
    const keyFor=tag=>tag==="v2"?modern:this.env.SUPABASE_SECRET_KEY;
    const current=modern?"v2":"legacy";
    if(b.action==="request"){
      if(auth.sent>now-60000)return {error:"Wait one minute before requesting another code."};
      const code=String(100000+crypto.getRandomValues(new Uint32Array(1))[0]%900000);
      Object.assign(auth,{sent:now,remaining:5,otp:await customerDigest(b.id+":otp:"+code,keyFor(current)),otpKey:current});
      await s.put("auth",auth);
      return {code}
    }
    if(b.action==="verify"||b.action==="login"){
      const pinWith=tag=>customerDigest(b.id+":pin:"+b.mobile+":"+b.pin,keyFor(tag));
      const pin=await pinWith(current);
      if(b.action==="verify"){
        if(!auth.otp||auth.sent+600000<=now||auth.remaining<=0||!keyFor(auth.otpKey))return {error:"Request a new email code."};
        if(!sameDigest(auth.otp,await customerDigest(b.id+":otp:"+b.code,keyFor(auth.otpKey)))){
          auth.remaining--;await s.put("auth",auth);return {error:"Incorrect email code."}
        }
        delete auth.otp;delete auth.otpKey;
        auth.device=crypto.randomUUID();auth.deviceUntil=now+30*86400000;auth.pin=pin;auth.pinKey=current;
      }else{
        if(!auth.device||auth.deviceUntil<=now||auth.device!==b.token)return {error:"Verify your email on this device first."};
        if(!keyFor(auth.pinKey))return {error:"Verify your email on this device first."};
        if(!sameDigest(auth.pin,auth.pinKey===current?pin:await pinWith(auth.pinKey))){
          auth.failed=(auth.failed||0)+1;
          if(auth.failed>=5)delete auth.device;
          await s.put("auth",auth);return {error:"Check your mobile number and PIN or verify your email again."}
        }
      }
      if(auth.pinKey!==current&&current==="v2"){auth.pin=pin;auth.pinKey=current}
      auth.failed=0;auth.session=crypto.randomUUID();auth.until=now+3600000;
      await s.put("auth",auth);return {device:auth.device,session:auth.session};
    }
    if(!auth.session||auth.session!==b.token||auth.until<=now)return {error:"sign-in"};
    if(b.action==="logout"||b.action==="lock"){
      delete auth.session;
      if(b.action==="logout")delete auth.device;
      await s.put("auth",auth);return {ok:true}
    }
    if(b.action!=="history")return {error:"invalid"};
    const count=await s.get("count")||0, keys=[];
    for(let n=count-b.offset;n>0&&keys.length<8;n--)keys.push("entry:"+n);
    const entries=keys.length?await s.get(keys):new Map();
    return {count,ids:keys.map(k=>entries.get(k)).filter(Boolean)};
  }
}
async function customerPortal(request,env,origin){
  if(request.method!=="POST"||!ALLOWED_ORIGINS.has(origin))return jsonResponse({error:"forbidden"},403);
  const b=await parseJson(request),action=b?.action;
  if(!["request","verify","login","history","lock","logout"].includes(action))return jsonResponse({error:"invalid"},400);
  const mobile=String(b.mobile||"").trim(),email=String(b.email||"").trim().toLowerCase();
  const cookie=name=>((request.headers.get("Cookie")||"").split(/;\s*/).find(c=>c.startsWith("__Host-cp-"+name+"="))||"").split("=")[1]||"";
  let [id,token]=cookie(action==="login"?"device":"session").split(".");
  const respond=data=>jsonResponse(data,200,origin);
  if(action==="request"||action==="verify"){
    if(!/^[6-9]\d{9}$/.test(mobile)||!validMailbox(email))return respond({error:"Check your mobile and email."});
    id=await accountId(mobile,email);
  }
  if(!/^[a-f0-9]{64}$/.test(id))return respond({error:action==="login"?"Verify your email on this device first.":"sign-in"});
  if(action==="request"){
    if(!b.challenge||!await verifyTurnstile(b.challenge,env.TURNSTILE_SECRET_KEY,request))return respond({error:"Complete the security check and try again."});
    for(const [scope,max] of [["email:"+email,5],["ip:"+(request.headers.get("CF-Connecting-IP")||"unknown"),20]]){
      const limited=await accountCall(env,await customerDigest(scope),{action:"limit",max});
      if(limited.error)return respond(limited);
    }
    const r=await accountCall(env,id,{action,id});
    if(r.error)return respond(r);
    const outcome=await sendTitan(env,email,"Customer sign-in code","Your Classic Page sign-in code is "+r.code+". It expires in 10 minutes. Mobile ending "+mobile.slice(-4)+". Do not share it. If you did not request this, ignore this email.");
    return respond(outcome==="accepted"?{ok:true}:{error:"Could not send the code. Try again in a minute."});
  }
  if(action==="login"||action==="verify"){
    if(!/^[6-9]\d{9}$/.test(mobile)||!/^\d{4}$/.test(b.pin)||action==="verify"&&!/^\d{6}$/.test(b.code))return respond({error:"Check mobile, PIN and code."});
    const r=await accountCall(env,id,{action,id,mobile,token,pin:b.pin,code:b.code});
    if(r.error)return respond(r);
    const response=respond({ok:true});
    response.headers.append("Set-Cookie",accountCookie("session",id+"."+r.session,3600));
    if(action==="verify")response.headers.append("Set-Cookie",accountCookie("device",id+"."+r.device,2592000));
    return response;
  }
  const offset=Number.isSafeInteger(b.offset)&&b.offset>=0?b.offset:0;
  const r=await accountCall(env,id,{action,token,offset});
  if(action==="lock"||action==="logout"){
    const response=respond({ok:true});
    for(const name of (action==="lock"?["session"]:["session","device"]))response.headers.append("Set-Cookie",accountCookie(name,"",0));
    return response;
  }
  if(r.error)return respond(r);
  if(!r.ids.length)return respond({count:r.count,orders:[]});
  const orders=await rows(env,"orders?id=in.("+r.ids.join(",")+")&select=id,order_code,quantity,amount_paise,created_at,order_status,payment_status,reservation_expires_at,draws(draw_number)&order=created_at.desc");
  const result=[];
  for(const o of orders){
    const verified=o.order_status==="confirmed"&&o.payment_status==="verified";
    const expired=o.order_status==="awaiting_payment"&&Date.parse(o.reservation_expires_at)<=Date.now();
    const codes=verified?await issuedTickets(env,o.id):[];
    result.push({reference:o.order_code,draw:o.draws?.draw_number,quantity:o.quantity,amount:o.amount_paise,date:o.created_at,status:verified?"verified":expired?"expired":o.order_status,codes});
  }
  return respond({count:r.count,orders:result});
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Restaurant billing runs in its own Worker (wrangler.restaurant.toml), reached through a service binding.
    if (env.RESTAURANT && /^\/(restaurant(\.|\/|$)|admin(\.|\/|$)|qr\.js$|api\/(restaurant|razorpay|whatsapp)\/)/.test(url.pathname)) {
      return env.RESTAURANT.fetch(request);
    }
    const origin = request.headers.get("Origin") || (request.method==="GET"?url.origin:"");
    try {
      if(url.pathname==="/api/tickets" && request.method==="GET")return await inventory(env,url);
      if(url.pathname==="/api/receipt")return await receiptStatus(request,env,origin);
    }catch{return jsonResponse({error:"try-again"},503,origin)}
    if(url.pathname==="/api/customer"){
      try{return await customerPortal(request,env,origin)}
      catch{return jsonResponse({error:"Account service unavailable."},503,origin)}
    }
    if(url.pathname==="/api/config") return jsonResponse({url:env.SUPABASE_URL,key:env.SUPABASE_PUBLISHABLE_KEY,siteKey:env.TURNSTILE_SITE_KEY,open:!!(env.ORDER_API_ENABLED==="true"&&env.TURNSTILE_SITE_KEY&&env.TURNSTILE_SECRET_KEY&&env.SUPABASE_SECRET_KEY)},200);

    if (url.pathname === "/api/health") {
      if (request.method !== "GET") {
        return jsonResponse({ ok: false, status: "method-not-allowed" }, 405, origin);
      }

      const supabaseUrl = env.SUPABASE_URL;
      const publishableKey = env.SUPABASE_PUBLISHABLE_KEY;
      if (!supabaseUrl || !publishableKey) {
        return jsonResponse({ ok: false, status: "configuration-needed" }, 503, origin);
      }

      try {
        const baseUrl = supabaseUrl.endsWith("/") ? supabaseUrl.slice(0, -1) : supabaseUrl;
        const response = await fetch(
          baseUrl + "/rest/v1/draws?select=id&status=eq.open&limit=1",
          { headers: { apikey: publishableKey } }
        );
        return jsonResponse(
          { ok: response.ok, status: response.ok ? "connected" : "database-error" },
          response.ok ? 200 : 502,
          origin
        );
      } catch {
        return jsonResponse({ ok: false, status: "database-unreachable" }, 502, origin);
      }
    }


    if (url.pathname === "/api/session" || url.pathname === "/api/dashboard/summary") {
      if (request.method !== "GET") return jsonResponse({ error: "method-not-allowed" }, 405, origin);
      if (!ALLOWED_ORIGINS.has(origin)) return jsonResponse({ error: "origin-not-allowed" }, 403, origin);
      try {
        const actor = await authenticatedActor(request, env);
        if (!actor) return jsonResponse({ error: "authentication-required" }, 401, origin);
        if (url.pathname === "/api/session") {
          return jsonResponse({
            user_id: actor.user.id,
            email: actor.user.email || null,
            role: actor.role,
            agent_code:actor.agent_code, agent_id: actor.agent_id || null
          }, 200, origin);
        }
        if (!["owner", "agent"].includes(actor.role)) {
          return jsonResponse({ error: "dashboard-access-denied" }, 403, origin);
        }
        const drawText = url.searchParams.get("drawNumber");
        const drawNumber = drawText === null || drawText === "" ? null : Number(drawText);
        if (drawNumber !== null && (!Number.isInteger(drawNumber) || drawNumber < 1 || drawNumber > 999)) {
          return jsonResponse({ error: "invalid-draw-number" }, 400, origin);
        }
        const response = await serviceJson(env, "/rest/v1/rpc/cp_dashboard_summary_v1", {
          method: "POST",
          body: JSON.stringify({ p_actor_id: actor.user.id, p_draw_number: drawNumber })
        });
        if (!response.ok) return jsonResponse({ error: "dashboard-unavailable" }, 502, origin);
        return jsonResponse(await response.json(), 200, origin);
      } catch {
        return jsonResponse({ error: "dashboard-unavailable" }, 502, origin);
      }
    }

    if (url.pathname === "/api/agent/orders") {
      if (request.method !== "GET") return jsonResponse({ error: "method-not-allowed" }, 405, origin);
      if (!ALLOWED_ORIGINS.has(origin)) return jsonResponse({ error: "origin-not-allowed" }, 403, origin);
      try {
        const actor = await authenticatedActor(request, env);
        if (!actor) return jsonResponse({ error: "authentication-required" }, 401, origin);
        if (actor.role !== "agent") return jsonResponse({ error: "agent-access-required" }, 403, origin);
        const drawText = url.searchParams.get("drawNumber");
        const drawNumber = drawText === null || drawText === "" ? null : Number(drawText);
        if (drawNumber !== null && (!Number.isInteger(drawNumber) || drawNumber < 1 || drawNumber > 999)) {
          return jsonResponse({ error: "invalid-draw-number" }, 400, origin);
        }
        const response = await serviceJson(env, "/rest/v1/rpc/cp_agent_order_list_v1", {
          method: "POST",
          body: JSON.stringify({ p_actor_id: actor.user.id, p_draw_number: drawNumber })
        });
        if (!response.ok) return jsonResponse({ error: "agent-orders-unavailable" }, 502, origin);
        return jsonResponse({ orders: await response.json() }, 200, origin);
      } catch {
        return jsonResponse({ error: "agent-orders-unavailable" }, 502, origin);
      }
    }

    if (url.pathname === "/api/owner/payment-test")return paymentTest(request,env,origin);
    if (url.pathname === "/api/owner/email-test") {
      if (request.method !== "POST") return jsonResponse({ error: "method-not-allowed" }, 405, origin);
      if (!ALLOWED_ORIGINS.has(origin)) return jsonResponse({ error: "origin-not-allowed" }, 403, origin);
      try {
        const actor = await authenticatedActor(request, env);
        if (!actor) return jsonResponse({ error: "authentication-required" }, 401, origin);
        if (actor.role !== "owner") return jsonResponse({ error: "owner-access-required" }, 403, origin);
        const status = await sendTitan(env);
        return status === "accepted" ? jsonResponse({status}, 200, origin)
          : jsonResponse({error: status}, 502, origin);
      } catch {
        return jsonResponse({error:"owner-check-failed"}, 503, origin);
      }
    }

    if (url.pathname === "/api/owner/orders") {
      if (request.method !== "GET") return jsonResponse({ error: "method-not-allowed" }, 405, origin);
      if (!ALLOWED_ORIGINS.has(origin)) return jsonResponse({ error: "origin-not-allowed" }, 403, origin);
      try {
        const actor = await authenticatedActor(request, env);
        if (!actor) return jsonResponse({ error: "authentication-required" }, 401, origin);
        if (actor.role !== "owner") return jsonResponse({ error: "owner-access-required" }, 403, origin);
        const drawText = url.searchParams.get("drawNumber");
        const status = url.searchParams.get("status");
        const drawNumber = drawText === null || drawText === "" ? null : Number(drawText);
        if (drawNumber !== null && (!Number.isInteger(drawNumber) || drawNumber < 1 || drawNumber > 999)) {
          return jsonResponse({ error: "invalid-draw-number" }, 400, origin);
        }
        const allowedStatuses = new Set(["awaiting_payment", "payment_claimed", "confirmed", "expired", "cancelled", "refunded"]);
        if (status && !allowedStatuses.has(status)) return jsonResponse({ error: "invalid-status" }, 400, origin);
        const response = await serviceJson(env, "/rest/v1/rpc/cp_owner_order_queue_v1", {
          method: "POST",
          body: JSON.stringify({ p_actor_id: actor.user.id, p_draw_number: drawNumber, p_status: status || null })
        });
        if (!response.ok) return jsonResponse({ error: "order-queue-unavailable" }, 502, origin);
        return jsonResponse({ orders: await response.json() }, 200, origin);
      } catch {
        return jsonResponse({ error: "order-queue-unavailable" }, 502, origin);
      }
    }

    if (url.pathname === "/api/owner/agents") {
      if (request.method !== "POST") return jsonResponse({ error: "method-not-allowed" }, 405, origin);
      if (!ALLOWED_ORIGINS.has(origin)) return jsonResponse({ error: "origin-not-allowed" }, 403, origin);
      try {
        const actor = await authenticatedActor(request, env);
        if (!actor) return jsonResponse({ error: "authentication-required" }, 401, origin);
        if (actor.role !== "owner") return jsonResponse({ error: "owner-access-required" }, 403, origin);
        const body = await parseJson(request);
        const displayName = typeof body?.displayName === "string" ? body.displayName.trim() : "";
        const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
        if (displayName.length < 2 || displayName.length > 80 || email.length > 160 ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return jsonResponse({ error: "invalid-agent-details" }, 400, origin);
        }
        const code = randomAgentCode();
        const invite = await serviceJson(env, "/auth/v1/admin/generate_link?redirect_to=https%3A%2F%2Fclassicpage.in%2Fdashboard", {
          method: "POST",
          body: JSON.stringify({
            type: "invite",
            email,
            options: { data: { classicpage_role: "agent" } }
          })
        });
        if (!invite.ok) return jsonResponse({ error: "agent-invite-failed" }, 502, origin);
        const inviteData = await invite.json();
        const authUserId = inviteData?.user?.id ?? inviteData?.id;
        if (typeof authUserId !== "string") return jsonResponse({ error: "agent-invite-failed" }, 502, origin);

        const created = await serviceJson(env, "/rest/v1/rpc/cp_create_agent_v1", {
          method: "POST",
          body: JSON.stringify({
            p_actor_id: actor.user.id,
            p_auth_user_id: authUserId,
            p_display_name: displayName,
            p_agent_code: code
          })
        });
        if (!created.ok) {
          return jsonResponse({ error: "agent-record-creation-failed" }, 502, origin);
        }
        const agent = await created.json();
        return jsonResponse({
          agent,
          email,
          invite_link: typeof inviteData.action_link === "string" ? inviteData.action_link : null,
          note: "Share the one-time invite link securely. The agent must set their own password."
        }, 201, origin);
      } catch {
        return jsonResponse({ error: "agent-invite-failed" }, 502, origin);
      }
    }

    const verifyMatch = url.pathname.match(/^\/api\/owner\/orders\/([0-9a-f-]{36})\/verify-payment$/i);
    if (verifyMatch) {
      if(env.MANUAL_REVIEW_ENABLED!=="true")return jsonResponse({error:"review-disabled"},503);
      if (request.method !== "POST") return jsonResponse({ error: "method-not-allowed" }, 405, origin);
      if (!ALLOWED_ORIGINS.has(origin)) return jsonResponse({ error: "origin-not-allowed" }, 403, origin);
      try {
        const actor = await authenticatedActor(request, env);
        if (!actor) return jsonResponse({ error: "authentication-required" }, 401, origin);
        if (actor.role !== "owner") return jsonResponse({ error: "owner-access-required" }, 403, origin);
        const body = await parseJson(request);
        const reference = typeof body?.paymentReference === "string" ? body.paymentReference.trim() : "";
        const amountPaise = Number(body?.amountPaise);
        if (body?.checkedBankStatement !== true || reference.length < 4 || reference.length > 160 ||
            !Number.isInteger(amountPaise) || amountPaise < 1) {
          return jsonResponse({ error: "manual-verification-confirmation-required" }, 400, origin);
        }
        const orderId = verifyMatch[1];
        const finalized = await serviceJson(env, "/rest/v1/rpc/finalize_verified_order_v1", {
          method: "POST",
          body: JSON.stringify({
            p_order_id: orderId,
            p_provider_reference: reference,
            p_verified_amount_paise: amountPaise
          })
        });
        if (!finalized.ok) return jsonResponse({ error: "payment-verification-failed" }, 409, origin);
        const result = await finalized.json();
        // Read the stored numbers, including series boundaries such as A1000.
        result.coupon_codes = await issuedTickets(env,orderId);
        if(!result.coupon_codes.length) return jsonResponse({error:"payment-recorded-retry-receipts"},503,origin);
        const sheetSync = await syncOrderToSheet(env, orderId, result.coupon_codes || [], reference, "payment_verified", {ctx});
        return jsonResponse({
          ...result,
          verification_method: "owner_manual_statement_review",
          sheet_sync: sheetSync
        }, 200, origin);
      } catch {
        return jsonResponse({ error: "payment-verification-failed" }, 502, origin);
      }
    }

    if (url.pathname === "/api/orders") {
      if (request.method === "OPTIONS") {
        if (!ALLOWED_ORIGINS.has(origin)) return jsonResponse({ error: "origin-not-allowed" }, 403, origin);
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Methods": "POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
            "Access-Control-Max-Age": "600",
            "Vary": "Origin"
          }
        });
      }

      if (request.method !== "POST") {
        return jsonResponse({ error: "method-not-allowed" }, 405, origin);
      }
      if (!ALLOWED_ORIGINS.has(origin)) {
        return jsonResponse({ error: "origin-not-allowed" }, 403, origin);
      }
      if (env.ORDER_API_ENABLED !== "true") {
        return jsonResponse({ error: "checkout-closed" }, 503, origin);
      }
      if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY || !env.TURNSTILE_SECRET_KEY) {
        return jsonResponse({ error: "backend-configuration-needed" }, 503, origin);
      }
      if (!(request.headers.get("Content-Type") || "").toLowerCase().includes("application/json")) {
        return jsonResponse({ error: "json-required" }, 415, origin);
      }

      const contentLength = Number(request.headers.get("Content-Length") || 0);
      if (contentLength > 512000) {
        return jsonResponse({ error: "request-too-large" }, 413, origin);
      }

      let body;
      try {
        const raw = await request.text();
        if (raw.length > 512000) return jsonResponse({ error: "request-too-large" }, 413, origin);
        body = JSON.parse(raw);
      } catch {
        return jsonResponse({ error: "invalid-json" }, 400, origin);
      }

      const fullName = typeof body.fullName === "string" ? body.fullName.trim() : "";
      const mobile = typeof body.mobile === "string" ? body.mobile.trim() : "";
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const drawNumber = Number(body.drawNumber);
      const couponCodes = Array.isArray(body.couponCodes)
        ? body.couponCodes.map(code => typeof code === "string" ? code.trim().toUpperCase() : "")
        : [];
      const agentCode = typeof body.agentCode === "string" && body.agentCode.trim()
        ? body.agentCode.trim().toUpperCase()
        : null;
      const idempotencyKey = typeof body.idempotencyKey === "string"
        ? body.idempotencyKey.trim()
        : "";
      const turnstileToken = typeof body.turnstileToken === "string"
        ? body.turnstileToken.trim()
        : "";
      const location = body.location && typeof body.location === "object" &&
        body.location.consent === true ? body.location : null;
      const latitude = location && Number.isFinite(location.latitude) ? location.latitude : null;
      const longitude = location && Number.isFinite(location.longitude) ? location.longitude : null;
      const accuracyM = location && Number.isFinite(location.accuracyM) ? location.accuracyM : null;
      const locationValid = latitude === null && longitude === null && accuracyM === null
        ? true
        : latitude !== null && latitude >= -90 && latitude <= 90 &&
          longitude !== null && longitude >= -180 && longitude <= 180 &&
          accuracyM !== null && accuracyM >= 0 && accuracyM <= 100000;

      if (
        fullName.length < 2 || fullName.length > 80 ||
        !/^[6-9][0-9]{9}$/.test(mobile) ||
        !validMailbox(email) ||
        !Number.isInteger(drawNumber) || drawNumber < 1 || drawNumber > 999 ||
        couponCodes.length < 1 || couponCodes.length > 10000 ||
        couponCodes.some(code => !/^[A-Z][0-9]{1,4}$/.test(code)) ||
        new Set(couponCodes).size !== couponCodes.length ||
        (agentCode && !/^[A-Z0-9_-]{2,32}$/.test(agentCode)) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey) ||
        !turnstileToken ||
        !locationValid
      ) {
        return jsonResponse({ error: "invalid-request" }, 400, origin);
      }

      let captchaValid = false;
      try {
        captchaValid = await verifyTurnstile(turnstileToken, env.TURNSTILE_SECRET_KEY, request);
      } catch {
        captchaValid = false;
      }
      if (!captchaValid) return jsonResponse({ error: "captcha-failed" }, 403, origin);

      try {
        const baseUrl = env.SUPABASE_URL.endsWith("/") ? env.SUPABASE_URL.slice(0, -1) : env.SUPABASE_URL;
        const response = await fetch(baseUrl + "/rest/v1/rpc/reserve_order_v1", {
          method: "POST",
          headers: {
            apikey: env.SUPABASE_SECRET_KEY,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            p_idempotency_key: idempotencyKey,
            p_draw_number: drawNumber,
            p_full_name: fullName,
            p_mobile: mobile,
            p_email: email || null,
            p_coupon_codes: couponCodes,
            p_agent_code: agentCode
          })
        });

        if (!response.ok) {
          let message = "";
          try {
            const failure = await response.json();
            message = typeof failure.message === "string" ? failure.message : "";
          } catch {}
          const [status, friendly] = safeError(message);
          return jsonResponse({ error: friendly }, status, origin);
        }

        const result = await response.json();
        if (
          !result ||
          !["odd", "even"].includes(result.payment_route) ||
          typeof result.payment_upi_id !== "string" ||
          !/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/.test(result.payment_upi_id) ||
          !Number.isInteger(result.amount_paise) ||
          typeof result.order_code !== "string" ||
          typeof result.order_id !== "string" ||
          !/^[0-9a-f-]{36}$/i.test(result.order_id)
        ) {
          return jsonResponse({ error: "payment-route-unavailable" }, 502, origin);
        }

        // Only the first reservation response includes coupon_codes. Never relink on replay.
        if(Array.isArray(result.coupon_codes)&&result.coupon_codes.length&&drawNumber===6){
          const account=await accountId(mobile,email);
          const link=()=>accountCall(env,account,{action:"link",orderId:result.order_id});
          try{await link()}catch{ctx.waitUntil(link().catch(()=>console.error("Order history link unavailable")))}
        }
        let locationStored = false;
        if (result.order_id && latitude !== null && env.SUPABASE_SECRET_KEY) {
          const locationResponse = await serviceJson(
            env,
            "/rest/v1/orders?id=eq." + encodeURIComponent(result.order_id),
            {
              method: "PATCH",
              headers: { "Prefer": "return=minimal" },
              body: JSON.stringify({
                purchase_latitude: latitude,
                purchase_longitude: longitude,
                purchase_accuracy_m: accuracyM,
                location_captured_at: new Date().toISOString()
              })
            }
          );
          locationStored = locationResponse.ok;
        }

        const paymentUri = new URL("upi://pay");
        paymentUri.searchParams.set("pa", result.payment_upi_id);
        paymentUri.searchParams.set("am", (result.amount_paise / 100).toFixed(2));
        paymentUri.searchParams.set("cu", "INR");
        paymentUri.searchParams.set("tr", result.order_code);
        paymentUri.searchParams.set("tn", "Classic Page " + result.order_code);

        const sheetSync = result.order_id && result.order_status === "awaiting_payment" && Date.parse(result.reservation_expires_at) > Date.now()
          ? await syncOrderToSheet(env, result.order_id, [], "", "order_pending", { ctx, email, fullName, mobile, expires:result.reservation_expires_at, paymentUri: paymentUri.toString() })
          : "not-configured";

        return jsonResponse({
          ...result,
          payment_uri: paymentUri.toString(),
          payment_note: "Payment is pending until the owner checks the UPI/bank statement.",
          location_recorded: locationStored,
          sheet_sync: sheetSync
        }, 201, origin);
      } catch {
        return jsonResponse({ error: "order-service-unavailable" }, 502, origin);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
