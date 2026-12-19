# Customer pages

Everything a customer sees. Each page has an `.html` file (the layout) and a `.js` file (what it does).

| File | Web address | What it is |
|---|---|---|
| `home.html` / `home.js` | classicpage.in | Homepage: brand, banner, offers, "Order now" |
| `order.html` / `order.js` | /order | Menu, choose items, enter name and mobile, pay online |
| `restaurant.html` / `restaurant.js` | /restaurant?... | The bill and payment page (Cashfree), then the receipt |
| `offer.html` | /offer?id=… | One festival offer in detail |
| `policy.html` | /teahut/terms, /privacy, /refund, /shipping | Policy pages (text is set in admin) |
| `offer.js` | (shared by the pages above) | Loads brand, logo, colours, offers, WhatsApp button and footer links |

Most wording, prices, photos and colours come from the admin page, not from these files.
