# Supabase and Worker backend foundation

This branch adds the first server-side order reservation layer. It is intentionally not enabled for live checkout.

## What the migration adds

- A global sequential order number. Odd orders use the first supplied UPI ID (60E1596B75@mairtel); even orders use the second (9951025098-2@ybl). A mixed basket remains one order and one UPI payment route.
- Coupon holds with a database uniqueness constraint and configurable expiry.
- A private RPC, `reserve_order_v1`, that validates the draw, contact fields, coupon codes, agent referral, capacity, and amount, then creates an awaiting-payment order and holds the selected coupons in one database transaction.
- Exact-quantity price tiers so approved bundle prices can be configured in the database.
- A user-role mapping table for future customer, agent, and owner authentication.
- RLS stays enabled. Private tables have no anonymous read/write policies. Only `service_role` can call the reservation RPC.

## Apply the migration manually

After reviewing the branch and merging it, open Supabase SQL Editor and run:

`supabase/migrations/20261213000100_order_backend_foundation.sql`

Run it once. It adds backend structure to the initial tables; it does not insert draw records or enable checkout.

## Required server settings before any API use

The Worker reads `SUPABASE_SECRET_KEY` and `TURNSTILE_SECRET_KEY` as encrypted runtime secrets. Never put either value in `wrangler.toml`, any other committed file, or chat.

The order API requires `ORDER_API_ENABLED=true`, both secrets, and a valid Cloudflare Turnstile response. Keep `ORDER_API_ENABLED` unset or false for now. The checkout UI remains disabled and this endpoint does not verify or collect payment.

## Still required before enabling real orders

- Confirm the applicable draw eligibility and rules.
- Configure an open draw and final ticket counts/pricing; confirm the bulk discount schedule.
- Verify the two UPI IDs and beneficiary names before enabling a real payment link.
- Choose an accepted payment confirmation method. A reservation or UPI app handoff is not payment verification.
- Add authentication and private customer/agent/owner views.
- Implement verified-payment coupon issuance and approved notifications.
- Integrate the frontend only after the backend is reviewed and tested with synthetic data.

## Frontend activation checklist (Supabase + Cloudflare)

Before enabling live checkout in `index.html` (`ORDER_API_FEATURE_ENABLED = true`):

1. **Supabase migration:** Run `supabase/migrations/20261213000100_order_backend_foundation.sql` in the Supabase SQL Editor and insert/open the target draw record(s) with approved pricing tiers.
2. **Cloudflare Worker secrets:** Set `SUPABASE_SECRET_KEY` and `TURNSTILE_SECRET_KEY` as encrypted Worker secrets (`wrangler secret put ...`).
3. **Cloudflare Worker env var:** Set `ORDER_API_ENABLED=true` in the Cloudflare dashboard (keep unset or `false` during prelaunch).
4. **Turnstile widget:** Add the Cloudflare Turnstile site key widget to the checkout form so `cf-turnstile-response` is submitted to `POST /api/orders`.
