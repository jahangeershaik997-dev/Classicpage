# Handover — Classic Page restaurant sandbox (branch `feat/restaurant-razorpay-test`)

Status date: 2026-12-18. Nothing on this branch is deployed. `main` and production are unchanged.
Razorpay is **TEST mode only**; live payments are not authorised (account under review).

## What was built

**Payments (restaurant/lib/payments.js, razorpay.js, db.js)**
- Order creation under a database lock with stale-lock reconciliation by Razorpay receipt (bill UUID); a lock is
  released only when Razorpay confirms that no order exists. Fixes bills stuck in `creating` (audit R1).
- 10 s Razorpay / 8 s database / 15 s notification timeouts (R2).
- Payment re-fetched from Razorpay before any confirmation (callback and webhook).
- Webhooks: raw-body HMAC, idempotent by `x-razorpay-event-id`, audit trail in `restaurant.events` (R6);
  `payment.authorized|captured|failed`, `order.paid`, `refund.created|processed|failed`; unknown events recorded and ignored.
- Full and partial refund tracking (R5). A second captured payment or a mismatch is flagged as "needs attention".
- Bill expiry, cancellation and link re-issue (R4). Cron every 5 min recovers stale locks and missed webhooks.
- Rate limiting via Cloudflare Rate Limiting bindings, failing closed (R8). Host allowlist, same-origin check,
  JSON content type, 64 KB body limit, safe customer-facing error messages, no secrets or PII in logs.
- Test-mode enforcement: `RAZORPAY_MODE=test`, `rzp_test_` key, distinct secrets, test DB URL format, and a
  hard refusal if the DB URL equals the production Supabase URL.

**Database (restaurant/migrations/)** — private `restaurant` schema not exposed by the Data API; only
`public.rt_*` SECURITY DEFINER functions, executable by `service_role` only; RLS on all tables; admin functions
re-check the owner. Menu, categories (food/beverage), configurable tax components, configurable and automatic
discounts, itemised bills with unique bill numbers, payments, refunds, events, receipt outbox with retries,
WhatsApp consent with timestamp/source/evidence/opt-out, indexes, versioned migrations and rollback scripts
(D1, D2, D4). The installer refuses to run in the production project.

**Menu (commit 9f8427a requirements)** — Chicken/Paneer/Veg Rice Bowl ₹450 each, tax-inclusive; automatic 10%
off the whole bill for 3+ bowls in any combination. Verified totals: 1=₹450, 2=₹900, 3=₹1,215, 4=₹1,620,
5=₹2,025, 10=₹4,050. No tax rate is seeded (owner configures confirmed rates; the tests use 2.5%+2.5% as a fixture).

**Owner CRM (`/admin`)** — Supabase Auth sign-in (test project), bill builder with automatic offer preview,
private link + QR code + print, bill search by number, status and date filters, pagination, bill detail with
payments/refunds/receipt status/activity, cancel / new link / mark resolved / retry receipt, menu, categories,
taxes, discounts, restaurant identity, daily/weekly/monthly reports, CSV export (formula-injection safe),
WhatsApp consent records.

**Customer checkout (`/restaurant#<token>`)** — black-and-gold design, restaurant identity, bill number,
date/time, items, quantities, unit prices, subtotal, discount name, tax breakdown marked "(included)", total,
Razorpay button, status messages (pending/failed/expired/cancelled/refunded), print and download receipt,
support contact. Strict CSP and security headers (`public/_headers`).

**Notifications** — durable outbox, one row per event/channel/role (no duplicate receipts), leased sends,
exponential backoff, dead-letter + manual retry, allowlist re-checked at send time. Branded HTML + text email via
Titan (customer/owner payment confirmation, refund confirmation, owner-only payment failure). WhatsApp template
sends with env allowlist + env consent + recorded DB consent, delivery-status webhook, STOP opt-out.

**Google Sheets** — `integrations/google-apps-script/RestaurantTest.gs` for a separate TEST spreadsheet: tabs
Restaurant Bills, Bill Items, Payment Transactions, Refunds, Notification Logs, Daily Sales, Monthly Sales,
Payment Reconciliation; duplicate-safe by key; no customer contact data. The production `Code.gs` is unchanged.

**Security fixes in shared files** — `.assetsignore` now excludes `integrations/`, all `*.md`, `restaurant/`,
`tests/`, `node_modules`, `package*.json` and config from the production site (E3; verified locally with
`wrangler dev`: 404). `worker.js`: optional `CUSTOMER_AUTH_SECRET` separates customer PIN/OTP hashing from the
Supabase key with transparent upgrade of existing PINs (E1). The temporary `sendTitan` export was reverted.

## Changed files (vs 9f8427a)

```
.assetsignore                                  DEPLOYMENT_CHECKLIST.md (new)   HANDOVER.md (new)
package.json, package-lock.json (new, dev dependency pg for tests only)
worker.js                                      wrangler.restaurant.toml
integrations/google-apps-script/RestaurantTest.gs (new)
restaurant/README.md  restaurant/app.js (new)  restaurant/test-worker.js
restaurant/lib/{admin,config,db,http,notify,payments,razorpay,smtp,templates,whatsapp}.js (new)
restaurant/migrations/20261218000100_restaurant_schema.sql (new)
restaurant/migrations/20261218000200_restaurant_functions.sql (new)
restaurant/migrations/20261218000300_restaurant_seed_rice_bowls.sql (new)
restaurant/migrations/rollback/*.down.sql (new, 4 files)
restaurant/public/{restaurant.html,restaurant.js} (rewritten), {restaurant.css,admin.html,admin.js,qr.js,_headers} (new)
tests/restaurant.test.mjs (rewritten), tests/restaurant-page.test.mjs, tests/customer-auth.test.mjs,
tests/helpers/restaurant-harness.mjs (new)
removed: restaurant/checkout.js, restaurant/setup.sql, restaurant/upgrade-bowls.sql, restaurant/discount-from-three.sql
```

## Test results

`npm test` → 27 passed, 0 failed (Node 22, PostgreSQL 16).

| Kind | What is real | What is mocked |
|---|---|---|
| `tests/restaurant.test.mjs` (23) | Worker code, all SQL migrations/functions/locks/constraints/grants on a real PostgreSQL | Razorpay API, Supabase Auth, PostgREST transport (shim), Meta, Apps Script, SMTP, rate limiter |
| `tests/restaurant-page.test.mjs` (2) | Customer page script | DOM, fetch, Razorpay widget |
| `tests/customer-auth.test.mjs` (2) | Production CustomerVault PIN/OTP logic | Durable Object storage |

Also checked manually: `wrangler deploy --dry-run` for both configs; `wrangler dev` (local) for asset exclusion,
headers and fail-closed behaviour without secrets. **No test has run against a real Razorpay sandbox, a real
Supabase project, Titan, Meta or Google.** Those are the first steps in DEPLOYMENT_CHECKLIST.md.

## Remaining limitations / known gaps

1. Not yet verified against the real Razorpay test API (receipt lookup `GET /orders?receipt=`, webhook payloads),
   real Supabase PostgREST/Auth, Titan HTML mail rendering, Meta templates, Apps Script redirects.
2. Real-browser testing on iPhone Safari, Android Chrome, Edge and tablets is still required (layout is responsive
   and uses safe-area insets, but was only checked by code review and the fake-DOM test).
3. The CSP may need extra Razorpay hosts if the test checkout reports a blocked frame/script — check the browser
   console during the first sandbox payment.
4. Refunds are initiated in the Razorpay dashboard (tracked automatically); there is no refund button in the CRM.
5. Only the `owner` role exists; no cashier role. Customer email/phone are not collected; receipts go only to
   allowlisted test recipients.
6. Pending-order reconciliation scans at most 20 bills per run and stops after 3 days.
7. Not addressed (outside restaurant scope, production only): E2 draw-6 hard-coding, E5 order linking by
   mobile+email, E6 Sheets redirect handling inconsistency, D5 untracked production tables.
8. GST invoice compliance (GSTIN, HSN/SAC, invoice series) needs the restaurant's confirmed registration details
   and professional advice before any real use.

## Manual tasks for the owner

1. Rotate Razorpay test keys and create the webhook (checklist §2).
2. Create the separate Supabase test project, run the 3 migrations, add the owner user and staff row (§1).
3. Add Cloudflare secrets/vars to `classicpage-restaurant-test` only, then deploy with `wrangler.restaurant.toml` (§3).
4. Enter genuine restaurant details and confirmed tax rates in the CRM (or leave tax unconfigured).
5. Optional: Titan password, test inboxes, separate test spreadsheet + Apps Script, Meta WhatsApp setup (§4–6).
6. Run the verification list in §3, on iPhone Safari and Android Chrome too.
7. Before any live activation: Razorpay merchant approval with an accurate business description, legal/tax review.
