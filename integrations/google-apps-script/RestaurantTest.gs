/**
 * Classic Page RESTAURANT SANDBOX reporting (TEST — NO REAL PAYMENT).
 *
 * Deploy this as a SEPARATE Apps Script project bound to a SEPARATE test spreadsheet.
 * Do NOT paste it into the production Code.gs project, and do NOT point it at the production
 * spreadsheet. It only writes to its own tabs and never reads or edits other sheets.
 *
 * Script properties (Project Settings → Script properties):
 *   RESTAURANT_WEBHOOK_SECRET  same value as the Worker secret RESTAURANT_SHEETS_WEBHOOK_SECRET (>= 16 chars)
 *   RESTAURANT_SHEET_ID        ID of the dedicated TEST spreadsheet
 *
 * Deploy → New deployment → Web app → Execute as: Me, Who has access: Anyone.
 * Put the /exec URL in the Worker variable RESTAURANT_SHEETS_WEBHOOK_URL.
 * Duplicate deliveries are ignored using the "key" column of the Log tab.
 * No customer names, phone numbers or emails are sent or stored.
 */
const TABS = {
  'Restaurant Bills': ['Key', 'Bill', 'Status', 'Created', 'Paid', 'Subtotal', 'Discount', 'Tax (incl.)', 'Total', 'Refunded', 'Payment ID', 'Label'],
  'Bill Items': ['Key', 'Bill', 'Item', 'Category', 'Qty', 'Unit', 'Amount'],
  'Payment Transactions': ['Key', 'Bill', 'Payment ID', 'Amount', 'Paid', 'Label'],
  'Refunds': ['Key', 'Bill', 'Refund ID', 'Amount', 'Total refunded', 'Recorded'],
  'Notification Logs': ['Key', 'Kind', 'Bill', 'Received'],
  'Daily Sales': ['Date (IST)', 'Paid bills', 'Gross', 'Refunded', 'Net'],
  'Monthly Sales': ['Month (IST)', 'Paid bills', 'Gross', 'Refunded', 'Net'],
  'Payment Reconciliation': ['Bill', 'Payment ID', 'Sheet amount', 'Refunded', 'Status', 'Checked']
};
const LABEL = 'TEST — NO REAL PAYMENT';

function doPost(e) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return json({ ok: false, error: 'busy' });
  try {
    const props = PropertiesService.getScriptProperties();
    const secret = props.getProperty('RESTAURANT_WEBHOOK_SECRET');
    let p;
    try { p = JSON.parse(e.postData.contents); } catch (err) { return json({ ok: false, error: 'bad-json' }); }
    if (!secret || secret.length < 16 || p.secret !== secret || p.type !== 'restaurant_test') return json({ ok: false, error: 'forbidden' });
    const book = SpreadsheetApp.openById(props.getProperty('RESTAURANT_SHEET_ID'));
    const t = name => ensure(book, name);
    const key = String(p.key || '').slice(0, 120);
    const log = t('Notification Logs');
    if (!key || log.getRange(1, 1, Math.max(log.getLastRow(), 1), 1).getValues().some(r => r[0] === key)) return json({ ok: true, duplicate: true });
    const b = p.bill || {};
    const rupees = v => Math.round(Number(v || 0)) / 100;
    if (p.kind === 'payment_confirmation') {
      t('Restaurant Bills').appendRow([key, b.number, b.status, b.created_at, b.paid_at, rupees(b.subtotal), rupees(b.discount), rupees(b.tax), rupees(b.amount), rupees(b.refunded), b.payment_id, LABEL].map(safe));
      (p.items || []).forEach(i => t('Bill Items').appendRow([key, b.number, i.name, i.category, i.qty, rupees(i.unit), rupees(i.amount)].map(safe)));
      t('Payment Transactions').appendRow([key, b.number, b.payment_id, rupees(b.amount), b.paid_at, LABEL].map(safe));
    } else if (p.kind === 'refund_confirmation' && p.refund) {
      t('Refunds').appendRow([key, b.number, p.refund.id, rupees(p.refund.amount), rupees(b.refunded), new Date()].map(safe));
    }
    log.appendRow([key, p.kind, b.number, new Date()].map(safe));
    return json({ ok: true });
  } catch (err) {
    return json({ ok: false, error: 'webhook-processing-failed' });
  } finally { lock.releaseLock(); }
}

/** Run manually (or on a time trigger) to rebuild Daily/Monthly Sales and the reconciliation tab. */
function rebuildRestaurantReports() {
  const book = SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty('RESTAURANT_SHEET_ID'));
  const bills = ensure(book, 'Restaurant Bills').getDataRange().getValues().slice(1);
  const refunds = ensure(book, 'Refunds').getDataRange().getValues().slice(1);
  const refundedByBill = {};
  refunds.forEach(r => { refundedByBill[r[1]] = (refundedByBill[r[1]] || 0) + Number(r[3] || 0); });
  const tz = 'Asia/Kolkata', day = {}, month = {};
  bills.forEach(r => {
    if (!r[4]) return;
    const d = new Date(r[4]), ref = refundedByBill[r[1]] || 0;
    [[day, Utilities.formatDate(d, tz, 'yyyy-MM-dd')], [month, Utilities.formatDate(d, tz, 'yyyy-MM')]].forEach(([agg, k]) => {
      agg[k] = agg[k] || [k, 0, 0, 0, 0]; agg[k][1]++; agg[k][2] += Number(r[8] || 0); agg[k][3] += ref; agg[k][4] += Number(r[8] || 0) - ref;
    });
  });
  write(ensure(book, 'Daily Sales'), Object.values(day).sort());
  write(ensure(book, 'Monthly Sales'), Object.values(month).sort());
  write(ensure(book, 'Payment Reconciliation'), bills.map(r => [r[1], r[10], r[8], refundedByBill[r[1]] || 0,
    (refundedByBill[r[1]] || 0) >= Number(r[8] || 0) ? 'refunded' : (refundedByBill[r[1]] ? 'partially refunded' : 'paid'), new Date()]));
}

function ensure(book, name) {
  let s = book.getSheetByName(name);
  if (!s) { s = book.insertSheet(name); s.appendRow(TABS[name]); s.setFrozenRows(1); }
  return s;
}
function write(sheet, rows) {
  sheet.getRange(2, 1, Math.max(sheet.getLastRow() - 1, 1), sheet.getLastColumn() || 1).clearContent();
  if (rows.length) sheet.getRange(2, 1, rows.length, rows[0].length).setValues(rows.map(r => r.map(safe)));
}
function safe(v) { const s = v instanceof Date || typeof v === 'number' ? v : String(v == null ? '' : v); return typeof s === 'string' && /^[=+\-@]/.test(s) ? "'" + s : s; }
function json(body) { return ContentService.createTextOutput(JSON.stringify(body)).setMimeType(ContentService.MimeType.JSON); }
