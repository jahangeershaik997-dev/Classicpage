# Prompt for an outside AI review (ChatGPT / Claude / Cline)

Copy everything below the line into the AI tool. If the tool can read GitHub, give it
access to the repo `jahangeershaik997-dev/Classicpage`, branch `feat/restaurant-razorpay-test`.
If it cannot, attach the files listed under "Key files" (never attach `.env` files, keys or passwords).

---

You are a senior software architect and security reviewer. Review my project honestly and in detail.
I am a non-technical restaurant owner, so explain findings in simple words, then give the technical fix.

## The project
Restaurant ordering + billing website for **Tea Hut by Classic Page** (Kukatpally, Hyderabad, India),
live at **https://classicpage.in** (pages: `/`, `/order`, `/teahut`, `/offer`, `/admin`).
Pickup only, no delivery. Small volume (tens to hundreds of orders a day).

## Architecture
- **Hosting:** Cloudflare Workers.
  - Worker `classicpage` (root `worker.js`, `wrangler.toml`): main site; forwards restaurant paths
    (`/api/restaurant/*`, `/`, `/order`, `/teahut`, `/offer`, `/admin`, …) to the second worker.
  - Worker `classicpage-restaurant` (`restaurant/worker.js`, `restaurant/app.js`, `wrangler.restaurant.toml`):
    all restaurant logic. Static pages are bundled into `restaurant/generated-assets.js`
    by `restaurant/scripts/build-assets.mjs` from `restaurant/public/{admin,customer,shared}`.
  - A cron trigger every 5 minutes runs reconcile, the notification outbox and WhatsApp broadcasts.
- **Database:** Supabase Postgres, schema `restaurant`. Business logic lives mostly in SQL functions
  (`public.rt_*`, security definer) called through PostgREST RPC with a service key from the worker.
  23 migrations in `restaurant/migrations/` (rollbacks in `restaurant/migrations/rollback/`).
  Tables include settings, menu_items, categories, bills, bill_items, payments, refunds, coupons,
  offers, notifications (durable outbox with leases and dedupe keys), events (webhook/audit log),
  staff, whatsapp consent, broadcasts, broadcast_sends.
- **Payments:** Cashfree Payment Gateway (live, API version 2023-08-01) in `restaurant/lib/cashfree.js`
  and `restaurant/lib/payments.js`: create order, JS SDK checkout modal, `/api/restaurant/pay/verify`
  polling, webhook `/api/restaurant/cashfree/webhook` (HMAC-SHA256 signature, 15-minute replay window),
  refunds via webhook. Razorpay code is still present (`restaurant/lib/razorpay.js`) behind
  `PAYMENT_PROVIDER`. Cash bills can be marked paid by staff in admin.
- **Customer flow:** menu → order (name, phone, optional email) → bill page with token in URL →
  pay → receipt on screen with automatic PNG download (canvas) and print/PDF.
- **Coupons:** one coupon per bowl on paid bills above a minimum amount; numbering rolls
  A1–A1000, B1–B1000 … up to 10,000 (SQL trigger `restaurant._issue_coupons`).
- **Notifications** (`restaurant/lib/notify.js`, outbox in DB, retries, max attempts):
  email receipts through GoDaddy/Titan SMTP over raw TCP sockets (`restaurant/lib/smtp.js`);
  WhatsApp receipts through AiSensy API campaigns (also older direct Meta Cloud API code);
  Google Sheets order log through an Apps Script webhook (`restaurant/sheets/`).
- **Admin** (`/admin`, `restaurant/lib/admin.js`, `restaurant/public/admin/`): PIN login for staff,
  roles (owner/staff), new bill, bills, reports, menu editing (inline), taxes & discounts,
  restaurant settings/site editor, customers list + CSV, coupon export, WhatsApp consent list,
  bulk consent import, "Send update" WhatsApp broadcast (3 per day).
- **Security in place:** secrets only in Cloudflare secrets; CSP and other headers in
  `restaurant/public/_headers`; allowed hosts check; rate limits; webhook signature checks;
  security-definer SQL with owner/staff checks; constant-time comparisons.
- **Tests:** `node --test tests/*.mjs`. 38 tests against a local Postgres with mocked Cashfree,
  Razorpay, AiSensy, Meta, Sheets and SMTP (`tests/helpers/restaurant-harness.mjs`), plus Playwright
  page tests.
- **Deploy:** manual `npx wrangler deploy -c wrangler.restaurant.toml`; migrations applied by hand.
  No CI/CD yet.

## Key files
`worker.js`, `wrangler.toml`, `wrangler.restaurant.toml`, `restaurant/app.js`, `restaurant/worker.js`,
`restaurant/lib/*.js`, `restaurant/migrations/*.sql`, `restaurant/public/**`,
`restaurant/public/_headers`, `tests/*.mjs`, `tests/helpers/restaurant-harness.mjs`,
`TEAHUT_START_HERE.md`, `TEAHUT_HANDOVER.md`.

## What I want from you
1. **Bugs and risks:** list real problems, ranked by severity (critical/high/medium/low), each with
   file + line, what can go wrong for a customer or for my money, and the exact fix.
   Focus on: payment correctness (double charge, paid-but-not-marked, refunds, webhook replays,
   amount tampering), security (auth on admin, PIN brute force, token guessing, injection, CSP,
   secrets), data loss, and Indian legal basics (GST invoice details, DPDP privacy, WhatsApp opt-in).
2. **Better approach:** where the architecture is more complex or fragile than needed for a small
   restaurant, and what simpler or more reliable design you would use. Be specific.
3. **What to add next:** features that would bring the most value for a small pickup restaurant
   (for customers and for the owner), ordered by value vs effort.
4. **Operations:** backups, monitoring/alerts, CI/CD, test coverage gaps, staging vs production.
5. **Rating:** score out of 10 for each of: security, payment reliability, code quality,
   architecture, testing, UX (customer), UX (admin), operations/DevOps, documentation — plus an overall score.
6. **Path to 9/10:** a concrete, ordered checklist of the changes needed to reach 9/10 overall,
   with rough effort for each (hours/days).

Rules: do not invent files or functions you have not seen; say "not checked" when unsure.
Do not ask me for secrets or keys. Keep the explanation for each finding short.
