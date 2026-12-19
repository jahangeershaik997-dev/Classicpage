> **Start with `/TEAHUT_START_HERE.md`** for a plain-English map. Parts of this file are older notes from the test phase.

# Classic Page restaurant sandbox (TEST — NO REAL PAYMENT)

An isolated Cloudflare Worker (`classicpage-restaurant-test`) for itemised restaurant food bills paid through
Razorpay Standard Web Checkout in **test mode only**. It shares nothing with the production `classicpage`
Worker, its draws, coupons, CRM, customers or Google Sheet. Restaurant billing has **no** link to any prize
draw, draw entry, winner selection or coupon.

See `/DEPLOYMENT_CHECKLIST.md` for setup and `/HANDOVER.md` for status and limitations.

## Menu and pricing (seeded by `migrations/20261218000300_restaurant_seed_rice_bowls.sql`)

| Item | Price (tax-inclusive) |
|---|---|
| Chicken Rice Bowl | ₹450 |
| Paneer Rice Bowl | ₹450 |
| Veg Rice Bowl | ₹450 |

Automatic **10% off the whole bill for three or more bowls**, any combination:
1 = ₹450 · 2 = ₹900 · 3 = ₹1,215 · 4 = ₹1,620 · 5 = ₹2,025 · 10 = ₹4,050.

Prices include tax. Tax components (e.g. CGST/SGST) are **not seeded**: the owner configures the confirmed
rates in the CRM. The included tax is then computed as `total × rate / (100 + rate)` and shown on bills and
receipts as "(included)". No GSTIN, address or registration detail is assumed; the owner enters them in the CRM.

## Layout

| Path | Purpose |
|---|---|
| `worker.js` | Worker entry: serves the bundled pages, injects the Titan SMTP socket |
| `app.js` | Router: host/origin/content-type checks, size limits, rate limits, cron |
| `lib/payments.js` | Bill read, order creation with lock + reconciliation, payment verification, Razorpay webhook, scheduled reconciliation |
| `lib/admin.js` | Owner CRM API (Supabase Auth bearer token + `restaurant.staff` owner role) |
| `lib/notify.js` | Durable notification outbox: email, WhatsApp, Sheets |
| `lib/whatsapp.js` | Meta webhook: signature, delivery status, STOP opt-out |
| `lib/razorpay.js`, `lib/db.js` | Provider and database clients with hard timeouts |
| `lib/templates.js`, `lib/smtp.js` | Branded HTML/text receipts, Titan SMTP (copy of production `sendTitan`) |
| `migrations/` | Versioned SQL + `rollback/` scripts |
| `public/` | Customer page (`/restaurant#<token>`), owner CRM (`/admin`), CSS, QR library, security headers |

## API

Customer (same-origin `POST`, JSON, ≤ 64 KB, rate-limited per IP):
`/api/restaurant/bill`, `/api/razorpay/create-order`, `/api/razorpay/verify-payment` — body `{ token, ... }`.

Provider: `POST /api/razorpay/webhook` (raw-body HMAC, `x-razorpay-event-id` idempotency),
`GET|POST /api/whatsapp/webhook` (Meta verify token / `X-Hub-Signature-256`).

Owner CRM (`Authorization: Bearer <Supabase access token>`): `/api/restaurant/admin/{session,catalog,settings,
category,item,tax,discount,bills,bill,bill/revoke,bill/reissue,bill/resolve,notification/retry,report,export.csv,consents,consent}`.

## Payment safety model

* Amounts come only from the database. The browser cannot submit prices.
* Order creation takes a 45-second database lock. A timed-out Razorpay call keeps the lock; the next attempt
  (or the 5-minute cron) looks orders up **by receipt (bill UUID)** and adopts an existing order. The lock is
  released only after Razorpay confirms that no order exists. No order is ever created blindly twice.
* Checkout callbacks are only hints: the signature is verified, then the payment is **re-fetched from Razorpay**
  before any bill is marked paid. Webhooks are verified on the raw body, de-duplicated by event id, and the payment
  or refund is re-fetched too.
* A bill becomes `paid` exactly once (conditional update inside one PostgreSQL transaction). A second captured
  payment, or an amount/currency mismatch, is recorded and flagged as "needs attention" — never silently lost.
* Refunds (`refund.created/processed/failed`) are tracked per refund id; totals are recomputed from processed
  refunds, so replays are harmless. Bills show `partially_refunded` / `refunded`.
* Bills expire (default 120 minutes, configurable) and can be cancelled or given a new link. A payment that was
  already in progress when a bill expired is still honoured.
* Receipts are queued in a durable outbox with one row per (event, channel, role); sends are leased, retried with
  exponential backoff (max 6 tries) and re-checked against the allowlist at send time.

## Tests

`npm install && npm test` (Node 22+). The restaurant suite needs a local PostgreSQL (16 tested); set
`RESTAURANT_TEST_PG` (default `postgres://postgres@localhost:54329/postgres`). Without it those tests skip.
Database tests run the real migrations; Razorpay, Supabase Auth, Meta, Apps Script and SMTP are mocked.
