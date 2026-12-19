# Admin / CRM portal (classicpage.in/admin)

| File | What it is |
|---|---|
| `admin.html` | Layout of every admin tab: New bill, Bills, Reports, Menu, Taxes & discounts, Restaurant, Customers, WhatsApp |
| `admin.js` | What the buttons do: login with PIN, make bills, cash payments, edit menu, offers, customers, WhatsApp updates |
| `qr.js` | Draws the QR code for payment links |

The server side of each admin button is in `restaurant/lib/admin.js` (look for `case 'POST ...'`).
