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

## Owner & Agent Dashboard UI Prototype (`dashboard.html`)

`dashboard.html` is a static, black-and-gold UI prototype with no fake data and no live Supabase/API connections. Before connecting it to production:

1. **Authentication & RLS:** Require Supabase Auth with `user_roles` (`owner` vs `agent`) enforced via Row-Level Security (RLS) or authenticated Worker endpoints. Frontend role switching is for layout preview only.
2. **Future Owner Endpoints/Queries:**
   - `GET /api/owner/summary?draw=<drawNumber>` — aggregate order count, confirmed coupon count, total sales (`amount_paise`), and active agent count for the selected draw.
   - `GET /api/owner/agents?draw=<drawNumber>` — per-agent order count, confirmed coupon count, and total sales.
3. **Future Agent Endpoint/Query:**
   - `GET /api/agent/summary` — scoped to the authenticated agent's `agent_code` from `user_roles`, returning their referral link, confirmed order count, coupons sold, and total sales.
