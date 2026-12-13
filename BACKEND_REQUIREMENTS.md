# Classic Page Enterprise CRM — Backend Requirements

The current Worker (`worker.js`) provides:
- `GET /api/config`
- `GET /api/session`
- `GET /api/dashboard/summary`
- `GET /api/owner/orders`
- `GET /api/agent/orders`
- `POST /api/owner/agents`
- `POST /api/owner/orders/{orderId}/verify-payment`

To support the remaining Enterprise CRM sections without client-side workarounds, please implement the following authenticated endpoints:

1. **Server-side Pagination, Sorting & Date Filtering (`GET /api/owner/orders`, `GET /api/agent/orders`)**
   - Query params: `page`, `pageSize`, `sort`, `fromDate`, `toDate`, `agentCode`, `status`, `q`.
   - Return `{ orders, totalCount, page, pageSize }`.

2. **Dedicated Customer Directory (`GET /api/owner/customers`)**
   - Owner-only. Returns aggregated customer records (`name`, `mobile`, `email`, `totalOrders`, `totalCoupons`, `totalSpentPaise`, `associatedAgent`, `consentLocation`).

3. **Coupons Inventory & Lookup (`GET /api/owner/coupons`)**
   - Owner-only. Filterable by `drawNumber`, `status` (`available`, `held`, `confirmed`), and `code`.

4. **Draw Management (`GET /api/owner/draws`, `PATCH /api/owner/draws/{drawNumber}`)**
   - Owner-only. Update draw status (`open`, `closed`), capacity, and pricing tiers.

5. **Analytics & Time-Series Trends (`GET /api/owner/analytics/trends`)**
   - Owner-only. Returns daily revenue, daily order counts, draw-wise comparison, and consented location-wise breakdown.

6. **Staff Profile & Settings (`GET /api/session` enrichment, `PATCH /api/profile`)**
   - Return `display_name` and `email` in `/api/session` so the topbar displays the logged-in user's name.

7. **Unified Ticket Numbering (`GET /api/owner/orders`, `GET /api/agent/orders`, `POST /api/orders`)**
   - Include `coupon_codes` (array of strings, e.g. `["A001"]` or `["A001", "A002", "A003"]`) on every order object returned by `/api/owner/orders` and `/api/agent/orders`, while preserving internal `order_id` (UUID), sequential `order_code`, and odd/even UPI routing.

8. **Email Receipts (`POST /api/owner/orders/{orderId}/verify-payment`)**
   - Trigger an approved transactional email receipt to `buyer_email` only after manual payment verification succeeds, listing the confirmed `coupon_codes`, draw title, and amount paid.
