/**
 * Classic Page Sheets/email webhook.
 * Bound to the private owner spreadsheet. Deploy as a Web App that executes as the owner.
 * Configure CLASSICPAGE_WEBHOOK_SECRET and CLASSICPAGE_OWNER_EMAIL in Script Properties.
 */
const HEADERS = [
  "order_id", "order_code", "order_number", "status", "draw_number", "draw_title",
  "buyer_name", "buyer_mobile", "buyer_email", "agent_code", "quantity", "amount_inr",
  "upi_id", "payment_reference", "coupon_codes", "held_coupon_codes",
  "purchase_latitude", "purchase_longitude", "purchase_accuracy_m", "location_captured_at",
  "payment_uri", "order_created_at", "payment_verified_at", "last_email_event", "last_email_status"
];

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    const payload = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    const props = PropertiesService.getScriptProperties();
    const expected = props.getProperty("CLASSICPAGE_WEBHOOK_SECRET");
    const ownerEmail = props.getProperty("CLASSICPAGE_OWNER_EMAIL");
    if (!expected || payload.secret !== expected || !ownerEmail) return output({ ok: false }, 403);
    if(payload.event==="internal_payment_test")return paymentCheck(payload,props);
    if (!["order_pending", "payment_verified"].includes(payload.event) ||
        typeof payload.order_id !== "string" || typeof payload.order_code !== "string") {
      return output({ ok: false }, 400);
    }

    lock.waitLock(10000);
    const spreadsheet = SpreadsheetApp.openById(props.getProperty("CLASSICPAGE_SHEET_ID"));
    if (!spreadsheet) return output({ ok: false, error: "spreadsheet-not-bound" }, 500);
    const sheet = spreadsheet.getSheetByName("Orders") || spreadsheet.insertSheet("Orders");
    ensureHeaders(sheet);

    const rowNumber = findOrderRow(sheet, payload.order_id);
    const priorStatus = rowNumber ? String(sheet.getRange(rowNumber, 4).getValue()) : "";
    const priorEmailEvent = rowNumber ? String(sheet.getRange(rowNumber, 24).getValue()) : "";
    const priorEmailStatus = rowNumber ? String(sheet.getRange(rowNumber, 25).getValue()) : "";
    if (payload.mail_result) {
      if (rowNumber && priorEmailEvent === payload.event && priorEmailStatus === "TITAN QUEUED") {
        sheet.getRange(rowNumber, 25).setValue(safeCell(payload.mail_result));
      }
      return output({ok:true});
    }
    if (priorEmailEvent === payload.event || (priorStatus === "CONFIRMED · OWNER VERIFIED" && payload.event === "order_pending")) {
      return output({ok:true, duplicate:true});
    }
    if (rowNumber) {
      const original = sheet.getRange(rowNumber, 7, 1, 3).getDisplayValues()[0];
      [payload.buyer_name, payload.buyer_mobile, payload.buyer_email] = original;
    } else if (payload.event === "payment_verified") {
      payload.buyer_email = "";
    }
    const confirmed = payload.event === "payment_verified";
    const row = [
      safeCell(payload.order_id),
      safeCell(payload.order_code),
      Number(payload.order_number) || "",
      confirmed ? "CONFIRMED · OWNER VERIFIED" : "PENDING · PAYMENT NOT VERIFIED",
      Number(payload.draw_number) || "",
      safeCell(payload.draw_title),
      safeCell(payload.buyer_name),
      safeCell(payload.buyer_mobile),
      safeCell(payload.buyer_email),
      safeCell(payload.agent_code),
      Number(payload.quantity) || 0,
      (Number(payload.amount_paise) || 0) / 100,
      safeCell(payload.upi_id),
      safeCell(payload.payment_reference),
      safeCell((payload.coupon_codes || []).join(",")),
      safeCell((payload.held_coupon_codes || []).join(",")),
      numberOrBlank(payload.location_latitude),
      numberOrBlank(payload.location_longitude),
      numberOrBlank(payload.location_accuracy_m),
      safeCell(payload.location_captured_at),
      safeCell(payload.payment_uri),
      safeCell(payload.created_at),
      confirmed ? safeCell(payload.verified_at) : "",
      payload.event,
      "TITAN QUEUED"
    ];

    if (confirmed) recordTickets(spreadsheet,row);
    if (rowNumber) sheet.getRange(rowNumber, 1, 1, HEADERS.length).setValues([row]);
    else sheet.appendRow(row);

    SpreadsheetApp.flush();
    return output({ok:true, titan:true, recipient:payload.buyer_email || ""});
  } catch (error) {
    return output({ ok: false, error: "webhook-processing-failed" }, 500);
  } finally {
    try { lock.releaseLock(); } catch (ignored) {}
  }
}

function ensureHeaders(sheet) {
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
    sheet.setFrozenRows(1);
  }
}

function findOrderRow(sheet, orderId) {
  if (sheet.getLastRow() < 2) return 0;
  const found = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1)
    .createTextFinder(orderId).matchEntireCell(true).findNext();
  return found ? found.getRow() : 0;
}

function numberOrBlank(value) {
  if (value === "" || value === null || value === undefined) return "";
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : "";
}

function safeCell(value) {
  if (value === null || value === undefined) return "";
  const text = String(value);
  return /^[=+\-@]/.test(text) ? "'" + text : text;
}

function output(body, status) {
  return ContentService.createTextOutput(JSON.stringify(body))
    .setMimeType(ContentService.MimeType.JSON);
}


// A confirmed purchase is one Orders row and one Tickets row per receipt.
// Rebuilds are safe to repeat and preserve existing rows.
function recordTickets(book,row) {
  if(row[3]!=="CONFIRMED · OWNER VERIFIED")return;
  const codes=String(row[14]).split(",").filter(Boolean);
  if(codes.length!==Number(row[10]) || new Set(codes).size!==codes.length ||
      codes.some(c=>!/^([A-Z])([0-9]{3}|1000)$/.test(c))) throw Error("Invalid receipt list");
  const sheet=book.getSheetByName("Tickets") || book.insertSheet("Tickets");
  if(sheet.getLastRow()===0){
    sheet.appendRow(["draw","ticket_number","receipt_number","order_code","customer","amount_inr","status","verified_at","order_id"]);
    sheet.setFrozenRows(1);
  }
  const last=sheet.getLastRow(), seen=new Set();
  if(last>1) for(const r of sheet.getRange(2,1,last-1,2).getValues()) seen.add(r[0]+":"+r[1]);
  const total=Math.round(Number(row[11])*100);
  const items=[];
  codes.forEach((code,i)=>{
    if(seen.has(row[4]+":"+code))return;
    const unit=Math.floor(total/codes.length)+(i<total%codes.length?1:0);
    items.push([row[4],code,code,safeCell(row[1]),safeCell(row[6]),unit/100,"SOLD",row[22],row[0]]);
  });
  if(!items.length)return;
  if(last+items.length>sheet.getMaxRows())sheet.insertRowsAfter(sheet.getMaxRows(),last+items.length-sheet.getMaxRows());
  sheet.getRange(last+1,1,items.length,9).setValues(items);
  sheet.getRange(last+1,6,items.length,1).setNumberFormat('0.00');
}
function rebuildTicketReport(){
  const lock=LockService.getScriptLock();
  lock.waitLock(15000);
  try{
    const book=SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty("CLASSICPAGE_SHEET_ID"));
    const orders=book.getSheetByName("Orders");
    if(orders&&orders.getLastRow()>1)orders.getRange(2,1,orders.getLastRow()-1,25).getValues().forEach(r=>recordTickets(book,r));
    SpreadsheetApp.flush();
  }finally{lock.releaseLock()}
}

// One stand-alone bank reconciliation test. Never creates ticket or sales rows.
function paymentCheck(p,props){
  const lock=LockService.getScriptLock();
  lock.waitLock(10000);
  try{
    const book=SpreadsheetApp.openById(props.getProperty('CLASSICPAGE_SHEET_ID'));
    const sheet=book.getSheetByName('Payment Tests')||book.insertSheet('Payment Tests');
    if(!sheet.getLastRow())sheet.appendRow(['Test ID','Created','INR','Payee','Test buyer email','Status','Reference','Owner verified at','Owner email result','Buyer email result']);
    if(sheet.getLastRow()===1){
      if(p.action!=='create')return output({ok:true,state:'empty'});
      if(!/^CPTEST[0-9a-f]{16}$/.test(p.id)||!/^\w[\w.-]*@[\w.-]+$/.test(p.payee)||!/^\w[\w.+-]*@[\w.-]+$/.test(p.email))return output({ok:false});
      sheet.appendRow([p.id,new Date(),1,p.payee,p.email,'PENDING','','','','']);
    }
    const n=sheet.getLastRow();
    const r=sheet.getRange(n,1,1,10).getValues()[0];
    if(r[2]!==1||!/^CPTEST[0-9a-f]{16}$/.test(r[0]))return output({ok:false});
    let notify=false;
    if(p.action==='verify'){
      if(p.id!==r[0]||p.matched!==true||p.amount!==100||!/^\d{12}$/.test(p.ref))return output({ok:false});
      if(r[5]==='PENDING'){
        r[5]='OWNER VERIFIED';r[6]=p.ref;r[7]=new Date();r[8]=r[9]='QUEUED';
        sheet.getRange(n,7).setNumberFormat('@');
        sheet.getRange(n,6,1,5).setValues([r.slice(5)]);
        notify=true;
      }
    }
    if(p.action==='report'&&p.id===r[0]&&r[5]==='OWNER VERIFIED'){
      r[8]=safeCell(p.ownerResult);r[9]=safeCell(p.buyerResult);
      sheet.getRange(n,9,1,2).setValues([r.slice(8)]);
    }
    SpreadsheetApp.flush();
    return output({ok:true,id:r[0],payee:r[3],email:r[4],state:r[5],ownerResult:r[8],buyerResult:r[9],notify});
  }finally{lock.releaseLock()}
}
