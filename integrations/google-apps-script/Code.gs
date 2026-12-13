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
