# Restaurant sandbox — deployment checklist

Target: Worker `classicpage-restaurant-test` on `https://restaurant-test.classicpage.in`, **Razorpay TEST mode only**.
The production Worker `classicpage`, `classicpage.in`, the production Supabase project and the production Google
Sheet are not touched by any step below. Do not merge this branch into `main` as part of these steps.

Never paste secret values into chat, GitHub, screenshots or documents. Enter them only in the Cloudflare dashboard,
`wrangler secret put`, or a local `.dev.vars` file (git-ignored).

## 0. Before anything

- [ ] Razorpay: account is **under review** — stay in Test Mode. Live activation needs merchant approval with an
      accurate description of the business (restaurant food sales). Do not route any prize-draw sales through this account.
- [ ] Rotate the previously shared test credentials (step 2).

## 1. Supabase (separate, non-production project)

1. Create a new Supabase project, e.g. `classicpage-restaurant-test` (region: Mumbai). **Not** the production project.
2. SQL Editor → run, in order, each file once:
   1. `restaurant/migrations/20261218000100_restaurant_schema.sql`
   2. `restaurant/migrations/20261218000200_restaurant_functions.sql`
   3. `restaurant/migrations/20261218000300_restaurant_seed_rice_bowls.sql`
   The first file refuses to run if it detects the production tables (`orders`/`draws`).
   If the old `restaurant/setup.sql` was ever run in this project, run `restaurant/migrations/rollback/legacy_setup_sql.down.sql` first.
3. Authentication → Users → **Add user** for the owner (email + strong password; disable public sign-ups under
   Authentication → Providers → Email → "Allow new users to sign up" = off).
4. SQL Editor → grant CRM access (replace both values):
   ```sql
   insert into restaurant.staff(user_id, email, display_name, role)
   select id, email, 'Owner', 'owner' from auth.users where email = 'OWNER_EMAIL_HERE';
   ```
5. Project Settings → API keys: note the **Project URL**, the **publishable** key and a **secret** key (server only).
6. Verify: `select name, price_paise from restaurant.menu_items;` returns exactly the three bowls at 45000 paise.

Rollback: run `rollback/20261218000300…down.sql`, `rollback/20261218000200…down.sql`, then
`rollback/20261218000100…down.sql` (destructive — export first), or simply delete the test project.

## 2. Razorpay dashboard (Test Mode)

1. Switch to **Test Mode** (top bar).
2. Account & Settings → API Keys → **Regenerate test key**. The previous pair stops working. Keep the secret private.
3. Account & Settings → Webhooks → **Add new webhook**
   - URL: `https://restaurant-test.classicpage.in/api/razorpay/webhook`
   - Secret: a new random value (≥ 32 characters), different from the key secret.
   - Active events: `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`,
     `refund.created`, `refund.processed`, `refund.failed`.
4. Account & Settings → Payment capture → **Automatic capture** (verify it is on; the code waits for `captured`).
5. Refunds: issue them from the Razorpay dashboard; the sandbox records them automatically via webhooks.

## 3. Cloudflare

Secrets (required — `wrangler deploy` fails if missing):

```
npx wrangler secret put RAZORPAY_KEY_ID          --config wrangler.restaurant.toml   # rzp_test_...
npx wrangler secret put RAZORPAY_KEY_SECRET      --config wrangler.restaurant.toml
npx wrangler secret put RAZORPAY_WEBHOOK_SECRET  --config wrangler.restaurant.toml
npx wrangler secret put RESTAURANT_TEST_DB_URL   --config wrangler.restaurant.toml   # https://<ref>.supabase.co
npx wrangler secret put RESTAURANT_TEST_DB_SECRET --config wrangler.restaurant.toml  # TEST project secret key
```

Plain variables (Worker → Settings → Variables), set when needed:

| Name | Value |
|---|---|
| `RESTAURANT_TEST_DB_PUBLISHABLE_KEY` | TEST project publishable key (needed for CRM sign-in) |
| `TEST_NOTIFICATIONS` | `disabled` (default) → `enabled` only when testing receipts |
| `SMTP_USERNAME` | `sheshu@classicpage.in` |
| `TEST_CUSTOMER_EMAIL`, `TEST_OWNER_EMAIL` | inboxes you control |
| `WA_VERSION`, `WA_PHONE_ID`, `WA_LANGUAGE`, `WA_APPROVED_TEMPLATE`, `WA_REFUND_TEMPLATE` | see §5 |
| `TEST_CUSTOMER_WHATSAPP`, `TEST_OWNER_WHATSAPP` (+ `_CONSENT` copies) | consented test numbers |
| `RESTAURANT_SHEETS_WEBHOOK_URL` | the restaurant Apps Script `/exec` URL (§4) |

Optional secrets: `SMTP_PASSWORD`, `WA_TOKEN`, `WA_APP_SECRET`, `WA_VERIFY_TOKEN`, `RESTAURANT_SHEETS_WEBHOOK_SECRET`.

Already in `wrangler.restaurant.toml`: `RAZORPAY_MODE=test`, `ALLOWED_HOSTS`, `PRODUCTION_SUPABASE_URL` guard,
custom domain route, rate-limit bindings `RL_CUSTOMER` (30/min/IP) and `RL_ADMIN` (120/min/user), cron `*/5 * * * *`.

Deploy (from this branch, only this config):

```
npm test
npx wrangler deploy --config wrangler.restaurant.toml
```

The custom domain `restaurant-test.classicpage.in` is created automatically (DNS + certificate) in the
`classicpage.in` zone. It is a separate hostname; `classicpage.in` and `/dashboard` are unaffected.

### Deployment verification

- [ ] `https://restaurant-test.classicpage.in/restaurant` loads with the TEST banner.
- [ ] `https://restaurant-test.classicpage.in/admin` → sign in as owner → menu shows only the three ₹450 bowls.
- [ ] Create bills with 1, 2, 3, 4, 5, 10 bowls → totals ₹450 / ₹900 / ₹1,215 / ₹1,620 / ₹2,025 / ₹4,050.
- [ ] Open a link → pay with a Razorpay **test** card/UPI → bill shows Paid; CRM shows the payment.
- [ ] Close the checkout without paying → bill stays unpaid; reopen and pay → one order only (Razorpay → Orders).
- [ ] Fail a payment (test failure card) → CRM shows `failed`; customer can retry.
- [ ] Close the browser right after paying → within 5 minutes the webhook/cron marks it Paid.
- [ ] Razorpay → Webhooks → the event list shows 200 responses; replaying an event returns `duplicate`.
- [ ] Partial refund in Razorpay → bill `partially_refunded`; refund the rest → `refunded`.
- [ ] Expired link and cancelled bill show a clear message and no Pay button.
- [ ] `https://classicpage.in` and `https://classicpage.in/dashboard` still work exactly as before.

### Rollback

- Cloudflare → Workers → `classicpage-restaurant-test` → Deployments → roll back to the previous version, or
  `npx wrangler delete --config wrangler.restaurant.toml` to remove the Worker and its custom domain.
- Disable the Razorpay test webhook.
- Production is never affected, so no production rollback is required.

## 4. Google Sheets (separate TEST spreadsheet)

1. Create a **new** spreadsheet, e.g. "Restaurant sandbox reports (TEST)". Do not use the production sheet
   `1c3oV66F…kOgxo`.
2. Extensions → Apps Script → paste `integrations/google-apps-script/RestaurantTest.gs`.
3. Project Settings → Script properties: `RESTAURANT_WEBHOOK_SECRET` (new random ≥ 32 chars), `RESTAURANT_SHEET_ID`.
4. Deploy → New deployment → Web app → Execute as **Me**, access **Anyone** → copy the `/exec` URL.
5. Worker: `RESTAURANT_SHEETS_WEBHOOK_URL` (var) and `RESTAURANT_SHEETS_WEBHOOK_SECRET` (secret, same value).
   The Worker refuses to use the production `SHEETS_WEBHOOK_URL`.
6. Optional: add a time trigger for `rebuildRestaurantReports` (Daily/Monthly Sales, Payment Reconciliation).

## 5. WhatsApp (Meta WhatsApp Business Cloud API) — optional

1. Meta Business Manager → WhatsApp → create/verify the business, add a phone number → note **Phone number ID**.
2. Create a **System User** permanent token with `whatsapp_business_messaging` → `WA_TOKEN` (secret).
3. Message templates → create **Utility** templates and wait for approval:
   - payment receipt (`WA_APPROVED_TEMPLATE`), 4 body variables: `{{1}}` test label, `{{2}}` bill number,
     `{{3}}` amount, `{{4}}` payment id;
   - refund receipt (`WA_REFUND_TEMPLATE`), same 4 variables with refund amount and refund id.
   Set `WA_LANGUAGE` to the template language code (e.g. `en`) and `WA_VERSION` (e.g. `v21.0`).
4. App → WhatsApp → Configuration → Webhook: URL `https://restaurant-test.classicpage.in/api/whatsapp/webhook`,
   verify token = `WA_VERIFY_TOKEN` (secret), subscribe to `messages`. App secret → `WA_APP_SECRET` (secret).
5. Consent: for each test number, set `TEST_*_WHATSAPP` and `TEST_*_WHATSAPP_CONSENT` to the same digits, **and**
   record the opt-in (source + evidence) in CRM → WhatsApp consent. Replying STOP revokes it automatically.

## 6. Email (Titan)

- `SMTP_USERNAME=sheshu@classicpage.in`, `SMTP_PASSWORD` secret (use a fresh mailbox/app password),
  `TEST_CUSTOMER_EMAIL`, `TEST_OWNER_EMAIL`, then `TEST_NOTIFICATIONS=enabled`. Only these addresses ever receive mail.

## 7. Production Worker change on this branch (only when this branch is eventually merged)

`worker.js` now supports a separate `CUSTOMER_AUTH_SECRET` (≥ 32 random chars) for customer PIN/OTP hashing.
Existing PINs keep working and are upgraded at the next login. Add the secret to the **production** Worker
*before* or *with* that deployment; never remove it afterwards. Without it, behaviour is unchanged.
