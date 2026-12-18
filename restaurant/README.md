# Classic Page restaurant sandbox

This is a separate test Worker and page in the existing repository. The original Worker only exports its existing mail helper for reuse. The default configuration does not mount the restaurant routes. No sales, CRM, customer login, Sheets or draw data is used. Only people with a private bill link can read that bill or open checkout. Issue links through the test SQL editor. Anyone with a link can see the bill, so treat the link as private. It does not expire automatically.

## Setup

1. In Razorpay Test Mode, revoke the previously shared key pair and generate a fresh pair. Use a new, distinct webhook signing secret. Never supply live credentials.
2. In a separate, empty Supabase project, run restaurant/setup.sql once as the database administrator. Use its HTTPS project URL and server-only Supabase secret key. For a sandbox already initialized with the original tea menu, run restaurant/upgrade-bowls.sql instead of setup.sql. If you applied the four-bowl threshold, run restaurant/discount-from-three.sql once to restore the three-bowl threshold for future bills. Bills snapshot prices when issued. Chicken, paneer and veg rice bowls are INR 450 each including tax. Three or more bowls in any combination get 10% off the whole bill. The included test tax is calculated as 5/105 of the discounted total. Replace test assumptions with the restaurant's own approved rules before any future release.
3. Create a local ignored .dev.vars file in the repository root. Set RESTAURANT_TEST_DB_URL (no trailing slash), RESTAURANT_TEST_DB_SECRET, RAZORPAY_KEY_ID (rzp_test_ prefix), RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET. RAZORPAY_MODE is pinned to test in wrangler.restaurant.toml. Do not load the production environment. For a hosted sandbox, configure corresponding secrets on the isolated test Worker only.
4. Run node --test tests/restaurant.test.mjs with Node 24 and then npx wrangler dev --config wrangler.restaurant.toml --port 8787. Use this configuration only. No production deployment is required.
5. In the test SQL editor issue a private bill link using the following query.

~~~sql
select 'http://localhost:8787/restaurant#' ||
  public.issue_restaurant_test_bill('{"chicken":1,"paneer":1,"veg":1}'::jsonb)::text as private_link;
~~~

Open the result in your browser. Expect INR 1350 subtotal, 135 discount, 57.86 included tax and 1215 total. Try closing Checkout first. Reopen the same bill and complete the sandbox flow. Use Check payment status to fetch the latest stored result. Paid bills have a printable TEST — NO REAL PAYMENT receipt.

6. For webhook testing, use an isolated HTTPS test origin or a tunnel exposing only POST /api/razorpay/webhook. Register payment.captured and order.paid under Test Mode with the same webhook secret. Use automatic capture in the sandbox. Check that a dropped browser callback still results in a paid bill. If capture is delayed and no webhook arrives, the bill remains pending. Inspect Razorpay test events and replay the signed event before attempting payment again.

## Optional test receipts

Sending defaults to off. Only enable TEST_NOTIFICATIONS=enabled after setting the intended test recipients. Addresses and numbers are read only from Worker configuration. Never supply actual customer contact lists.

- Email uses the existing Titan sender. Set SMTP_USERNAME to sheshu@classicpage.in, SMTP_PASSWORD to a fresh mailbox secret, and TEST_CUSTOMER_EMAIL and/or TEST_OWNER_EMAIL to authorized inboxes.
- WhatsApp requires WA_VERSION (supported Graph API version with leading v), WA_PHONE_ID, WA_TOKEN, WA_LANGUAGE and WA_APPROVED_TEMPLATE. Use an approved utility template with four body placeholders in order for the test warning, bill number, INR amount and payment ID. Only use consented test numbers in international digits without +. Set TEST_CUSTOMER_WHATSAPP and TEST_OWNER_WHATSAPP individually. After recording each recipient's opt-in, set the corresponding TEST_CUSTOMER_WHATSAPP_CONSENT or TEST_OWNER_WHATSAPP_CONSENT to that same number. Remove it if consent is withdrawn. Approval and consent must be verified by the operator.
- Only the winning paid transition attempts notification. Check delivery_report for disabled, accepted or errors. Acceptance does not guarantee inbox delivery. If delivery stays queued or errors, review provider logs before manual follow-up. No automatic resend on payment replay.

## Operations

POST /api/restaurant/bill and /api/razorpay/create-order accept a JSON token. POST /api/razorpay/verify-payment takes that token and the three Razorpay callback fields. The browser cannot submit prices. Webhooks use the raw body. The database serializes competing updates through conditional PATCH requests and unique order and payment IDs.

If order creation fails after the creating lock, inspect the Razorpay test order using its receipt (bill UUID). Reconcile the correct test order ID, amount and currency before setting provider_order and state pending together in the test database. Only reset to open if no provider order exists and the request has finished. This intentionally avoids creating duplicate orders on ambiguous network failures.

Run the local mocks without credentials. Also run the following in the test database after setup to validate the example calculation. The SQL rolls back the test bill.

~~~sql
begin;
do $$
declare t uuid; b public.restaurant_test_bills;
begin
 t := public.issue_restaurant_test_bill('{"chicken":1,"paneer":1,"veg":1}');
 select * into strict b from public.restaurant_test_bills
 where token_hash=encode(sha256(convert_to(t::text,'UTF8')),'hex');
 if b.amount_paise<>121500 or b.tax<>5786 or b.discount<>13500 then
   raise exception 'Unexpected totals';
 end if;
 for n in 1..4 loop
   t := public.issue_restaurant_test_bill(jsonb_build_object('veg',n));
   select * into strict b from public.restaurant_test_bills
   where token_hash=encode(sha256(convert_to(t::text,'UTF8')),'hex');
   if b.amount_paise <> (array[45000,90000,121500,162000])[n] then
     raise exception 'Wrong price for % bowls', n;
   end if;
 end loop;
end $$;
rollback;
~~~
