# Server code ("back office")

This runs on Cloudflare, never in the customer's browser. Secrets are only used here.

| File | What it does |
|---|---|
| `admin.js` | Every admin action (save item, cash bill, customers, WhatsApp updates…) |
| `payments.js` | Customer orders and Razorpay payment checks |
| `razorpay.js` | Talks to Razorpay |
| `notify.js` | Sends receipts and updates: email, WhatsApp (AiSensy), Google Sheets |
| `templates.js` | Wording of receipt emails and messages |
| `summary.js` | The daily sales email |
| `smtp.js` | Sends email |
| `whatsapp.js` | WhatsApp delivery replies and STOP handling (Meta) |
| `db.js` | Talks to the Supabase database |
| `config.js` | Reads settings and checks which features are switched on |
| `http.js` | Error messages shown to people, and safety helpers |
