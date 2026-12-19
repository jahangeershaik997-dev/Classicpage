# Tea Hut website: start here

This is the map of the Tea Hut code, written for non-programmers. Open this repo in VS Code, then use this page to find things.

> Only the `restaurant/` folder is Tea Hut. Other files in the top folder (index.html, dashboard.html, worker.js…)
> belong to the older Classic Page site. Leave them alone unless you mean to change that site.

## The two sides of the website

| Who uses it | Web address | Files are in |
|---|---|---|
| **Customers** (menu, order, pay, offers) | classicpage.in, /order, /offer, /teahut/... | `restaurant/public/customer/` |
| **You, the owner** (CRM / admin) | classicpage.in/admin | `restaurant/public/admin/` |
| **Both** (colours, fonts, layout) | every page | `restaurant/public/shared/restaurant.css` |

Every folder has a `README.md` saying what each file does.

## Where things are

```
restaurant/
├── public/              What people see in the browser
│   ├── customer/        Customer pages (homepage, order, offers, bill/payment, policy pages)
│   ├── admin/           The admin / CRM portal
│   └── shared/          The stylesheet used by both sides
├── lib/                 The "back office" code on the server (payments, emails, WhatsApp, admin actions)
├── migrations/          Database changes, applied one by one in date order
├── sheets/              The Google Sheets script (copy it into Apps Script)
├── app.js               Sends every web request to the right code
└── worker.js            Turns web addresses (/order, /admin…) into pages
tests/                   Automatic checks; run them before every change goes live
TEAHUT_HANDOVER.md       What is live, what is left to do, where the secrets go
```

## Common changes, and where to make them

| I want to… | Do it in |
|---|---|
| Change prices, items, offers, text, logo, colours, opening status | **The admin page**, no code needed |
| Change how the homepage looks | `restaurant/public/customer/home.html` + `home.js` |
| Change the order page | `restaurant/public/customer/order.html` + `order.js` |
| Change the payment / bill page | `restaurant/public/customer/restaurant.html` + `restaurant.js` |
| Change the admin screens | `restaurant/public/admin/admin.html` + `admin.js` |
| Change colours or spacing everywhere | `restaurant/public/shared/restaurant.css` |
| Change the receipt email or WhatsApp message text | `restaurant/lib/templates.js`, `restaurant/lib/notify.js` |

## How a change goes live

1. Edit the file in VS Code.
2. Run the checks: `node --test tests/*.mjs` (the database tests need the local test database).
3. Publish: `npx wrangler deploy -c wrangler.restaurant.toml` (needs Cloudflare access).
4. Save it to GitHub: commit and push on the branch `feat/restaurant-razorpay-test`.

Moving files between these folders does not change any web address: pages are served by file name only.
Two files must never have the same name, even in different folders. The build stops and tells you if they do.

## Never put in the code

Passwords, API keys or secrets (Razorpay, Supabase, AiSensy, email password, Sheets secret).
They are stored in Cloudflare under **Workers & Pages → classicpage-restaurant → Settings → Variables and Secrets**.
