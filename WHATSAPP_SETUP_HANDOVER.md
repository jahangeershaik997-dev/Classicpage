# WhatsApp receipts – setup handover (AiSensy)

Hand this file to any helper. No code changes are needed; the website is already built.
Never paste API keys or passwords into chat or GitHub.

## What the site already does
- After a paid bill with a mobile number, the site calls AiSensy's API campaign
  `teahut_receipt_api` and sends the receipt to the customer's WhatsApp.
- Admin → WhatsApp consent → "Send update" uses campaign `teahut_update_api`.
- Sender number: +91 90144 53141 ("classic page").

## Plan
- AiSensy **PRO (₹3,200/month)** – first plan that includes "Project APIs" (needed for automatic sending).
  BASIC does not include API. PREMIUM is not needed.
- Add wallet credit in AiSensy for Meta's per-message charges.

## Steps
1. Connect +91 90144 53141 in AiSensy using **WhatsApp Business App coexistence**
   (keeps the phone app working). Wait for "Connected".
2. With the real number selected, create template **teahut_receipt**
   - Category: Utility, Language: English, Type: Text
   - Body (exactly 5 variables, this order):
     `Hi {{1}}, thanks for your order at Tea Hut! Bill {{2}}: {{3}}. Total paid {{4}}. Coupons: {{5}}. Thank you!`
   - Samples: Ravi / CP-28 / 1 x Any Rice Bowls / Rs 450 / A1023
3. Create template **teahut_update**
   - Category: Marketing, Body (2 variables):
     `Hi {{1}}, {{2}} – Tea Hut. Reply STOP to stop these messages.`
   - Samples: Ravi / Fresh samosas are ready today
4. After approval: Campaigns → API Campaign → create
   - `teahut_receipt_api` using teahut_receipt
   - `teahut_update_api` using teahut_update
   (names must match exactly)
5. Copy the API key (Manage → API Key) **after** the real number is connected.
6. Cloudflare → Workers → classicpage-restaurant → Settings → Variables and Secrets →
   Add `AISENSY_API_KEY`, type Secret → Deploy.
7. Test: make a ₹1 bill on classicpage.in with your own mobile number; the receipt should
   arrive on WhatsApp. Admin → WhatsApp consent should show "Ready".

## If something fails
- Check `restaurant.notifications` (channel whatsapp) `last_error` in Supabase.
- Template variable count must be exactly 5 (receipt) and 2 (update).
