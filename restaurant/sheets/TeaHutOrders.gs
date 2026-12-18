/**
 * Tea Hut order tracking for Google Sheets.
 * Paste into the sheet: Extensions > Apps Script > replace everything > Save.
 * Then run `setup` once (it creates the tabs and charts and shows your secret), and Deploy > New deployment > Web app.
 * The website sends each paid order and refund here. Nothing else can write: every request must carry the secret.
 */
const TZ = 'Asia/Kolkata';
const TABS = {
  Orders: ['Date', 'Time', 'Bill', 'Customer', 'Phone', 'Email', 'Items', 'Qty', 'Subtotal Rs', 'Discount Rs', 'Tax Rs', 'Amount Rs', 'Coupons', 'Source', 'Payment ID', 'Status', 'Refunded Rs', 'Paid by'],
  Customers: ['Phone', 'Name', 'Email', 'First order', 'Last order', 'Orders', 'Total spent Rs'],
  Coupons: ['Coupon', 'Offer', 'Bill', 'Customer', 'Phone', 'Date'],
  Refunds: ['Date', 'Time', 'Bill', 'Customer', 'Refund ID', 'Amount Rs'],
  ItemLines: ['Date', 'Bill', 'Item', 'Qty', 'Amount Rs'],
  _keys: ['Key', 'Received']
};

function setup() {
  const ss = SpreadsheetApp.getActive();
  for (const [name, head] of Object.entries(TABS)) {
    const sh = ss.getSheetByName(name) || ss.insertSheet(name);
    sh.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  ss.getSheetByName('_keys').hideSheet();
  ss.getSheetByName('ItemLines').hideSheet();
  // Daily summary and items sold are live formulas over the raw tabs.
  const daily = ss.getSheetByName('Daily') || ss.insertSheet('Daily');
  daily.clear();
  daily.getRange('A1').setFormula('=QUERY(Orders!A2:Q,"select A, count(C), sum(H), sum(L), sum(Q) where C is not null group by A order by A desc label A \'Date\', count(C) \'Orders\', sum(H) \'Items sold\', sum(L) \'Total Rs\', sum(Q) \'Refunded Rs\'",0)');
  daily.getRange('G1:I1').setValues([['Coupons given', 'Cash Rs', 'Online Rs']]).setFontWeight('bold');
  daily.getRange('G2').setFormula('=ARRAYFORMULA(IF(A2:A="",,COUNTIF(Coupons!F2:F,A2:A)))');
  daily.getRange('H2').setFormula('=ARRAYFORMULA(IF(A2:A="",,SUMIFS(Orders!L2:L,Orders!A2:A,A2:A,Orders!R2:R,"Cash")))');
  daily.getRange('I2').setFormula('=ARRAYFORMULA(IF(A2:A="",,SUMIFS(Orders!L2:L,Orders!A2:A,A2:A,Orders!R2:R,"Online")))');
  daily.getRange(1, 1, 1, 9).setFontWeight('bold'); daily.setFrozenRows(1);
  const items = ss.getSheetByName('Items') || ss.insertSheet('Items');
  items.clear();
  items.getRange('A1').setValue('Per day').setFontWeight('bold');
  items.getRange('A2').setFormula('=QUERY(ItemLines!A2:E,"select A, C, sum(D), sum(E) where C is not null group by A, C order by A desc label A \'Date\', C \'Item\', sum(D) \'Qty\', sum(E) \'Amount Rs\'",0)');
  items.getRange('G1').setValue('All time').setFontWeight('bold');
  items.getRange('G2').setFormula('=QUERY(ItemLines!A2:E,"select C, sum(D), sum(E) where C is not null group by C order by sum(D) desc label C \'Item\', sum(D) \'Qty\', sum(E) \'Amount Rs\'",0)');
  // Charts.
  daily.getCharts().forEach(c => daily.removeChart(c)); items.getCharts().forEach(c => items.removeChart(c));
  daily.insertChart(daily.newChart().asColumnChart().addRange(daily.getRange('A1:A60')).addRange(daily.getRange('D1:D60'))
    .setOption('title', 'Daily sales (Rs)').setOption('legend', { position: 'none' }).setOption('hAxis', { direction: -1 }).setPosition(1, 10, 0, 0).build());
  daily.insertChart(daily.newChart().asColumnChart().addRange(daily.getRange('A1:A60')).addRange(daily.getRange('B1:B60'))
    .setOption('title', 'Orders per day').setOption('legend', { position: 'none' }).setOption('hAxis', { direction: -1 }).setPosition(22, 10, 0, 0).build());
  items.insertChart(items.newChart().asPieChart().addRange(items.getRange('G2:H30'))
    .setOption('title', 'Best-selling items (all time)').setPosition(1, 12, 0, 0).build());
  const s1 = ss.getSheetByName('Sheet1'); if (s1 && s1.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(s1);
  ss.setSpreadsheetTimeZone(TZ);
  // Secret shared with the website. Created once; copy it into Cloudflare.
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('SECRET')) props.setProperty('SECRET', Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, ''));
  Logger.log('Setup done. Your secret (copy into Cloudflare as RESTAURANT_SHEETS_WEBHOOK_SECRET): ' + props.getProperty('SECRET'));
}

function doPost(e) {
  const out = o => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
  let d;
  try { d = JSON.parse(e.postData.contents); } catch (err) { return out({ ok: false, error: 'bad json' }); }
  const secret = PropertiesService.getScriptProperties().getProperty('SECRET');
  if (!secret || d.secret !== secret) return out({ ok: false, error: 'unauthorized' });
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const ss = SpreadsheetApp.getActive(), keys = ss.getSheetByName('_keys');
    if (!keys) return out({ ok: false, error: 'run setup first' });
    const key = String(d.key || '');
    if (key && keys.getRange('A:A').createTextFinder(key).matchEntireCell(true).findNext()) return out({ ok: true, duplicate: true });
    if (d.kind === 'payment_confirmation') addOrder(ss, d);
    else if (d.kind === 'refund_confirmation') addRefund(ss, d);
    else return out({ ok: true, ignored: d.kind });
    keys.appendRow([key, new Date()]);
    return out({ ok: true });
  } finally { lock.releaseLock(); }
}

const rs = p => Math.round(Number(p || 0)) / 100;
const day = iso => Utilities.formatDate(iso ? new Date(iso) : new Date(), TZ, 'yyyy-MM-dd');
const time = iso => Utilities.formatDate(iso ? new Date(iso) : new Date(), TZ, 'HH:mm');
const txt = v => { const s = String(v == null ? '' : v); return /^[=+\-@]/.test(s) ? "'" + s : s; }; // no formulas from outside

function addOrder(ss, d) {
  const b = d.bill || {}, c = d.customer || {}, items = d.items || [], coupons = d.coupons || [];
  const date = day(b.paid_at), qty = items.reduce((a, i) => a + Number(i.qty || 0), 0);
  ss.getSheetByName('Orders').appendRow([date, time(b.paid_at), txt(b.number), txt(c.name), txt(c.phone), txt(c.email),
    txt(items.map(i => i.qty + ' x ' + i.name).join(', ')), qty, rs(b.subtotal), rs(b.discount), rs(b.tax), rs(b.amount),
    txt(coupons.map(k => k.code).join(' ')), txt(c.source || ''), txt(b.payment_id || d.payment_id || ''), 'Paid', 0, c.pay_method === 'cash' ? 'Cash' : 'Online']);
  const lines = ss.getSheetByName('ItemLines');
  items.forEach(i => lines.appendRow([date, txt(b.number), txt(i.name), Number(i.qty || 0), rs(i.amount)]));
  const cs = ss.getSheetByName('Coupons');
  coupons.forEach(k => cs.appendRow([txt(k.code), txt(k.offer || ''), txt(b.number), txt(c.name), txt(c.phone), date]));
  if (c.phone) {
    const sh = ss.getSheetByName('Customers');
    const hit = sh.getRange('A:A').createTextFinder(String(c.phone)).matchEntireCell(true).findNext();
    if (hit && hit.getRow() > 1) {
      const r = hit.getRow(), v = sh.getRange(r, 1, 1, 7).getValues()[0];
      sh.getRange(r, 2, 1, 6).setValues([[txt(c.name || v[1]), txt(c.email || v[2]), v[3], date, Number(v[5] || 0) + 1, Number(v[6] || 0) + rs(b.amount)]]);
    } else sh.appendRow([txt(c.phone), txt(c.name), txt(c.email), date, date, 1, rs(b.amount)]);
  }
}

function addRefund(ss, d) {
  const b = d.bill || {}, r = d.refund || {};
  ss.getSheetByName('Refunds').appendRow([day(), time(), txt(b.number), txt((d.customer || {}).name), txt(r.id), rs(r.amount)]);
  const sh = ss.getSheetByName('Orders');
  const hit = sh.getRange('C:C').createTextFinder(String(b.number)).matchEntireCell(true).findNext();
  if (hit && hit.getRow() > 1) {
    const full = Number(b.refunded || 0) >= Number(b.amount || 0);
    sh.getRange(hit.getRow(), 16, 1, 2).setValues([[full ? 'Refunded' : 'Part refunded', rs(b.refunded)]]);
  }
}
