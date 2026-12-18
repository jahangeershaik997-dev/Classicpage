# Tea Hut by Classic Page — handover (18 Dec 2026)

Live site: https://classicpage.in · CRM: https://classicpage.in/admin
Code: GitHub `jahangeershaik997-dev/Classicpage`, branch `feat/restaurant-razorpay-test` (not merged into `main`).
No passwords or keys are stored in this file or in the repository.

## What is live

| Area | Details |
|---|---|
| Homepage `/` | Brand, offers box (cards with pictures, side by side on laptops), heading and wording, About us, Contact, footer links, WhatsApp button, announcement bar |
| Order page `/order` | Choose items (photos, sold-out greyed out), 10% off on 3+ automatically, name/phone/email, then pay |
| Bill & payment `/teahut#token` | Razorpay Standard Checkout, receipt with coupon numbers on screen and download |
| Offer pages `/offer?id=N` | One page per offer: picture, dates, prize and worth, how it works, Order now |
| Policy pages | `/teahut/terms`, `/teahut/privacy`, `/teahut/refund`, `/teahut/shipping`; text written in the CRM |
| CRM `/admin` | Sign in with email + 6-digit PIN (Forgot PIN? emails a reset link). Tabs: New bill, Bills (CSV), Reports, Menu (photos, sold out), Taxes & discounts, Restaurant (all site settings + Festival offers), WhatsApp consent |
| Coupons | 1 coupon per item on paid bills of ₹450 or more (amount editable), only on days an active offer runs (or always if no offers exist). Series letter and count set in the CRM (A1…A10000, then B…). Coupon list download |
| Google Sheet | Paid orders and refunds go to the owner's sheet: Orders, Customers (with phone/email), Coupons, Refunds, Daily, Items, charts. Script: `restaurant/sheets/TeaHutOrders.gs`. Verified working with order CP-17 |
| Cash payments | CRM New bill → **Paid in cash** (optional name/phone/email, cash received → change). No customer pay link or invoice; receipt in CRM. Coupons, owner email and Google Sheet as usual. Cash/Online shown in Bills, CSV, Reports, sheet (Paid by column, Daily Cash/Online) and daily email. Online customers can only pay online |
| Daily sales email | Optional, switched on in CRM; sent after 9:30 PM IST (needs working email) |

### Where things run
- **Cloudflare Worker `classicpage-restaurant`**: all Tea Hut pages and APIs (code in `restaurant/`, config `wrangler.restaurant.toml`, pages bundled into the code at build time). Cron every 5 minutes: payment reconciliation, email/sheet retries, daily summary.
- **Cloudflare Worker `classicpage`** (main site worker): forwards `/`, `/order`, `/offer`, `/teahut…`, `/restaurant…`, `/admin…`, `/api/restaurant/…`, `/api/razorpay/…` to the restaurant worker through a service binding. The live copy is newer than `worker.js` in the repo (the repo copy is not in sync).
- **Supabase project `classicpage`** (ref `yhdlzgtlldkpjbnyqvjl`): schema `restaurant`, all access through `public.rt_*` functions (service role only). Migrations: `restaurant/migrations/` (0100 → 1500, all applied).
- **Razorpay**: TEST keys. Site shows "TEST — NO REAL PAYMENT".
- **Email**: Titan SMTP as sheshu@classicpage.in.

### Secrets on `classicpage-restaurant` (names only)
RESTAURANT_TEST_DB_URL, RESTAURANT_TEST_DB_SECRET, RESTAURANT_TEST_DB_PUBLISHABLE_KEY, RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET, SMTP_PASSWORD, RESTAURANT_SHEETS_WEBHOOK_URL, RESTAURANT_SHEETS_WEBHOOK_SECRET.
Vars: RAZORPAY_MODE=test, ALLOWED_HOSTS=classicpage.in, NOTIFICATIONS=enabled, OWNER_EMAIL / SMTP_USERNAME = sheshu@classicpage.in.

## To do before / after handover

1. **Emails**: receipt emails failed with SMTP 535 (wrong password). Owner updated SMTP_PASSWORD; CP-17 emails are queued for retry. Confirm they are marked sent (table `restaurant.notifications`). If still 535, enable SMTP/third-party access in Titan.
2. **Go live with real payments**: owner completes Razorpay KYC, creates LIVE keys, puts them in RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET; then set `RAZORPAY_MODE="live"` in `wrangler.restaurant.toml` and deploy; add Razorpay webhook `https://classicpage.in/api/razorpay/webhook` (events payment.captured, payment.failed, order.paid, refund.processed) with a new secret saved as RAZORPAY_WEBHOOK_SECRET; do one real ₹450 payment.
3. **Delete test data** before going live: test bills (CP-1 … CP-17), coupons, test offers; reset coupon series to A from 1. Clear test rows from the Google Sheet.
4. **Fill real content in CRM**: real address/phone (sample values are showing), about text, policy pages (Razorpay asks for them), real Christmas and Sankranti offers with pictures.
5. **Security clean-up** (values were pasted in chat): rotate the Razorpay test secret; revoke the Supabase access token that was pasted; change the Sheets SECRET (Apps Script → Project Settings → Script Properties, and the same value in Cloudflare); change production worker plain-text SMTP_PASSWORD / TURNSTILE_SECRET_KEY to secret type.
6. **Housekeeping**: delete unused worker `classicpage-restaurant-test`; sync repo `worker.js` with the live `classicpage` worker; decide whether to merge `feat/restaurant-razorpay-test` into `main`.
7. **Small gaps**: `/order,` and `/teahut.` (links copied with punctuation) 404 because the main worker's forwarding regex does not trim them; Supabase auth `site_url` is still localhost (reset links use the allow-listed `/admin` redirect).
8. **Google Sheet script update**: re-paste `restaurant/sheets/TeaHutOrders.gs`, run `setup` again, then Deploy → Manage deployments → Edit → New version (adds Paid by and Cash/Online columns).
9. **Optional next**: Pending-orders tab in the sheet; copy past paid orders into the sheet; WhatsApp notifications.

## Deploy notes
- Restaurant worker: `npx wrangler deploy -c wrangler.restaurant.toml` (build step bundles `restaurant/public/*`).
- Database change: add a new file in `restaurant/migrations/` and run it on the Supabase project (SQL editor). Supabase rejects UPDATE without WHERE through the API: always add `where id` for the single settings row.
- Tests: `node --test tests/restaurant.test.mjs` (needs local PostgreSQL on port 54329; 27 tests pass).

## WhatsApp receipts (AiSensy)
- Cash bills: tick "Customer agreed to get the receipt on WhatsApp" in the CRM cash box (needs mobile). Online orders: customer ticks "Send my receipt and coupon numbers on WhatsApp".
- Only sent with recorded consent (restaurant.consents), to 91 + the bill's mobile. Migration 20261218001700 (applied).
- Needs in AiSensy: Utility template `teahut_receipt` with {{1}} name, {{2}} bill no, {{3}} items, {{4}} total, {{5}} coupons; API campaign `teahut_receipt_api` set Live.
- Needs in Cloudflare (worker classicpage-restaurant): secret `AISENSY_API_KEY`. `AISENSY_CAMPAIGN` is in wrangler.restaurant.toml. Until the key exists the WhatsApp tick box stays hidden.
- Owner mailbox copy needs the SMTP 535 fix.
