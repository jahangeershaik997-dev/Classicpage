# Classic Page backend: owner/agent access, manual payment review, Sheets and email

This feature branch is not deployed. It adds authenticated owner/agent endpoints, manual payment approval, optional consent-based location, and a Google Apps Script webhook for a private Sheets log and email copies. The public checkout remains gated by `ORDER_API_ENABLED`.

## Data and access

- `user_roles` maps Supabase Auth users to owner/agent/customer roles.
- Worker endpoints validate the Supabase Auth access token, then check `user_roles` server-side before privileged actions.
- Owner summary contains totals and per-agent aggregates. Agent order history is limited to that agent and omits buyer contact/location fields.
- Owner order queue is the only dashboard response containing buyer details and optional purchase coordinates.
- Owner can create agents by email. Supabase Auth generates a one-time invite link; the agent sets their own password. The owner shares that link securely.
- RLS remains enabled. The Worker secret key is never sent to the browser or included in source.

## Supabase migrations

The original backend foundation migration `20261213000100_order_backend_foundation.sql` was already run in this project and its key tables/functions/columns were verified. Do not rerun it.

After reviewing this branch, run these migrations in Supabase SQL Editor, in order:

1. `20261213000200_dashboard_auth_helpers.sql`
2. `20261213000300_location_and_owner_order_queue.sql`

Then create the owner account in Supabase Auth (email/password). Copy that account's user UUID and run this once in SQL Editor, replacing the placeholder:

```sql
insert into public.user_roles(user_id, role)
values ('OWNER-AUTH-USER-UUID-HERE'::uuid, 'owner')
on conflict (user_id) do update
set role = 'owner', agent_id = null, customer_id = null;
```

Do not share the password or API secret in chat. Agent accounts are invited through the authenticated owner endpoint.

## Worker routes

- `GET /api/session` — authenticated user and role.
- `GET /api/dashboard/summary?drawNumber=5` — owner or agent aggregates.
- `GET /api/owner/orders?drawNumber=5&status=awaiting_payment` — owner-only detailed queue.
- `GET /api/agent/orders?drawNumber=5` — that agent's own order list without buyer PII.
- `POST /api/owner/agents` — owner-only Auth invite and agent/referral record creation. JSON: `{ "displayName": "...", "email": "..." }`.
- `POST /api/owner/orders/{orderId}/verify-payment` — owner-only manual approval. JSON requires `paymentReference`, exact `amountPaise`, and `checkedBankStatement: true`. This means the owner has checked their UPI/bank statement; UPI redirect/QR itself is not verification.
- `POST /api/orders` — existing reservation endpoint. It remains closed unless `ORDER_API_ENABLED=true`, Turnstile is configured, and the public UI is deliberately enabled.

Order UPI routing comes from the server-assigned sequential order number: odd uses `60E1596B75@mairtel`; even uses `9951025098-2@ybl`. The API returns a UPI intent URI; the buyer chooses an installed UPI app or scans the displayed QR. The order stays pending until the owner manually checks the payment and approves it. Coupon numbers issue only after that approval.

The order API now requires a buyer email for copies to both buyer and owner. Purchase GPS is optional: the browser should request it only after a clear consent checkbox. If permission is denied, checkout should continue without coordinates. The sheet contains precise coordinates and must be restricted to the owner.

## Google Sheets and email setup

1. Create a private Google Sheet owned by the business account.
2. Open **Extensions → Apps Script**, paste `integrations/google-apps-script/Code.gs` into the bound project.
3. In Apps Script **Project Settings → Script Properties**, add:
   - `CLASSICPAGE_WEBHOOK_SECRET`: a long random secret used only by the Worker and script.
   - `CLASSICPAGE_OWNER_EMAIL`: seller's notification email.
4. Deploy as a **Web app**, execute as the owner, and allow access to anyone. The random webhook secret is checked by the script; keep it private and rotate it if exposed.
5. Add Worker secrets `SHEETS_WEBHOOK_URL` (the web app URL) and `SHEETS_WEBHOOK_SECRET` (same random secret). Keep `SUPABASE_SECRET_KEY` and `TURNSTILE_SECRET_KEY` as encrypted Worker secrets too.
6. The script creates an `Orders` tab. It inserts a pending order once, then updates that row after manual payment approval. It emails the owner and buyer copies at order placement and confirmation when Apps Script quotas allow.

The sheet stores buyer contact details and, only with consent, precise GPS coordinates. Restrict spreadsheet sharing to the owner. Consumer Gmail Apps Script email limits can constrain volume; check the current Google Apps Script quota page before launch.

## Not live yet

The frontend login/dashboard still needs to be wired to these routes. The current dashboard PR is a visual prototype, not authenticated access. Before a live launch, apply migrations 002/003, bootstrap the owner, configure the Sheet web app and Worker secrets, finish the frontend integration and privacy wording, verify invite email delivery, and review the deployed configuration. Do not enable the public order API until those steps are complete.
