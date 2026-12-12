# Grandeur Bath API

Express + MongoDB backend for the Grandeur Bath website (separate repo, local folder `../renia_website`).

## Run it

```bash
cd server
npm install
cp .env.example .env        # then fill in MONGODB_URI, JWT_SECRET, ADMIN_EMAIL, ADMIN_PASSWORD
npm run seed                # dummy products, coupons, website settings and the admin user
npm run dev                 # http://localhost:5000/api
```

No MongoDB yet? Leave `MONGODB_URI` empty and `npm run dev` starts a temporary in-memory database with
the dummy data (admin: `ADMIN_EMAIL` / `ADMIN_PASSWORD` from `.env`, or `admin@grandeurbath.local` /
`admin12345`). Everything is lost when it restarts. Production always needs `MONGODB_URI`.

Then run the website from the parent folder with `npm run dev`. Vite forwards `/api` to port 5000.
In production, set `VITE_API_URL` for the website to the deployed API address. Any website may call the API
unless `CORS_ORIGINS` lists specific addresses.

`npm test` runs the API tests against an in-memory database.

## Deploy on Vercel

`api/index.js` is the serverless entry and `vercel.json` sends every path to it, so no build settings are needed
(Framework Preset: Other). Set the same environment variables as below in Vercel > Settings > Environment Variables,
then redeploy. MongoDB Atlas > Network Access must allow `0.0.0.0/0`, since Vercel has no fixed IP.
Vercel's disk is temporary: uploaded images go to `/tmp` and disappear, so use a Node host or cloud storage for uploads.

## Products from the ERP

Real products come from the company product API (`PRODUCT_API_URL`, default `https://api.gb-itpl.in/api/product/all`,
about 2,000 products). That API is slow (10-15 s, 2 MB), so the website never calls it: `src/productSync.js` copies it
into the `products` collection and the website reads from there.

- **When it syncs:** admin panel > Products > Sync now (`POST /api/admin/products/sync`); on a normal Node server on
  start-up and then every `PRODUCT_SYNC_HOURS` (default 6); on Vercel once a day through the cron in `vercel.json`
  (set `CRON_SECRET` in Vercel). Only one sync runs at a time.
- **Owned by the ERP (overwritten every sync):** name (ALL CAPS names are title-cased), brand, type, colour
  (`CP- Polished Chrome` becomes `Polished Chrome`), MRP, stock (`Product_Fresh_Stock - Product_On_Hold_Qty`), category
  and sub-category (created when missing), series, GST, image and the raw stock figures shown in the admin.
- **Owned by the admin (kept):** website discount and price, show on website, order, description, highlights, photos,
  video, badge. When the ERP changes `Product_show_ecommerce` or `Product_ecom_discount`, that new value is applied.
- New ERP products are shown on the website unless the ERP says `Product_show_ecommerce: false`. Products that leave
  the ERP are hidden, never deleted. Price = MRP minus the website discount (no discount = MRP).
- The first sync hides the demo products, categories and brands from the seed. Demo products whose SKU is a real ERP
  product lose their demo photos, rating and reviews.
- Website orders reduce stock right away, but the next sync sets stock back to the ERP figure, so enter website
  orders in the ERP too.

## Deploy (Render, Railway or any Node host)

- Build command: `npm install`
- Start command: `npm start`
- Node version: 20 or newer
- Health check path: `/api/health`

Environment variables to set on the host (never commit them):

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `MONGODB_URI` | your MongoDB Atlas connection string (Atlas > Network Access must allow the host, e.g. `0.0.0.0/0`) |
| `JWT_SECRET` | a long random string (different from development) |
| `CORS_ORIGINS` | `*` (default, any website) or a comma separated list, e.g. `https://eshop-grandeurbath-u477.vercel.app,https://www.grandeurbath.com` |
| `WEBSITE_URL` | the website address, used in emails (password reset links) |
| `PUBLIC_API_URL` | this API's own address, used for uploaded image links |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | test keys first, live keys when going live |
| `RAZORPAY_WEBHOOK_SECRET` | after adding the webhook `<PUBLIC_API_URL>/api/payments/razorpay/webhook` in Razorpay |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`, `ADMIN_NOTIFY_EMAIL` | for real emails |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | first admin, created by `npm run seed` |
| `PRODUCT_API_URL`, `PRODUCT_SYNC_HOURS`, `CRON_SECRET` | product sync from the ERP (see Products from the ERP) |

In production the server refuses to start without `MONGODB_URI` and a real `JWT_SECRET`, and online payment
needs Razorpay keys (there is no mock mode). Uploaded images are saved in `UPLOAD_DIR` (default `uploads/`);
on hosts with a temporary disk, attach a persistent disk or they are lost on redeploy.

After the first deploy, run `npm run seed` once against the production database (it only adds what is missing),
then set the website's `VITE_API_URL` to this API's address and redeploy the website.

## Which products the website shows

The admin panel controls this:

- `showOnWebsite` on each product: hidden products never appear on the website or in orders.
- `maxWebsiteProducts` setting: the website shows at most this many allowed products (0 = no limit),
  ordered by `websiteOrder`, then newest first.

The dummy products come from `src/seed/products.js`. When the existing product API is ready, either
sync it into the `products` collection or replace `websiteProducts()` in `src/services.js`.

## Endpoints

All responses are JSON with `ok: true|false`; errors include a `message` for customers.
Send `Authorization: Bearer <token>` for logged-in routes. Guests prove an order is theirs with `?mobile=`.

### Store (public)

| Method | Path | What |
|---|---|---|
| GET | /api/products | Products allowed on the website. Optional: `q, group, cat, brand, type, material, color` (comma lists), `min, max, inStock=1, rating, tag, sort, page, limit`; then also returns `page, pages, facets` |
| GET | /api/products/:id | One product (slug or SKU) |
| GET, POST | /api/products/:id/reviews | Reviews; posting updates the rating |
| GET, POST | /api/products/:id/questions | Questions and answers |
| POST | /api/reviews/:id/helpful | "Helpful" vote on a review; returns the new count |
| POST | /api/products/:id/notify | Out of stock: `{ email }` gets one email when stock is back (admin edit, import, cancel or return) |
| GET | /api/categories | Groups with their sub-categories |
| GET | /api/brands | Brands |
| GET | /api/banners | Home banners `{ hero, side }` (scheduled ones only when live) |
| GET | /api/settings | Free delivery limit, delivery charge, COD limit, GST, return days, top bar text |
| GET | /api/delivery/:pincode | Delivery estimate (blocked pincodes return `ok: false`) |
| GET | /api/coupons | Active coupons |
| POST | /api/coupons/apply | Check a coupon `{ code, subtotal }` |
| POST | /api/enquiries | Contact form or bulk quote (emails the admin) |
| POST | /api/newsletter | Subscribe `{ email }` |

### Account

| Method | Path | What |
|---|---|---|
| POST | /api/auth/signup, /api/auth/login | Returns `{ token, user }` |
| POST | /api/auth/otp/request, /api/auth/otp/verify | Login with a 6 digit code emailed to the account: `{ id }`, then `{ id, code }` (10 minutes, 5 tries) |
| POST | /api/auth/forgot-password | Emails a reset link to `WEBSITE_URL/reset-password?token=...` |
| POST | /api/auth/reset-password | `{ token, password }`, link valid 30 minutes, single use |
| GET, PUT | /api/me | Profile |
| POST | /api/me/password | `{ currentPassword, newPassword }` |
| GET, POST | /api/me/addresses | Saved addresses (up to 10, one default) |
| PATCH, DELETE | /api/me/addresses/:addressId | Edit or remove an address |
| GET, PUT | /api/me/cart | Saved cart and wishlist |

### Orders and payments

| Method | Path | What |
|---|---|---|
| POST | /api/orders | Place order; server recalculates prices, coupon, delivery and stock |
| POST | /api/orders/:id/verify-payment | Confirms a Razorpay payment (signature checked) |
| POST | /api/payments/razorpay/webhook | Razorpay webhook: `payment.captured`, `order.paid`, `refund.processed` |
| GET | /api/orders/mine | My orders |
| GET | /api/orders/track?id=&mobile= | Track an order |
| GET | /api/orders/:id | One order |
| GET | /api/orders/:id/invoice | Printable GST invoice (HTML, CGST/SGST or IGST) |
| POST | /api/orders/:id/cancel | Cancel before shipping; stock returned, online payment refunded |
| POST | /api/orders/:id/return | Return request after delivery, within the return window |

### Admin (role `admin`)

| Method | Path | What |
|---|---|---|
| GET | /api/admin/dashboard | Revenue, orders, status counts, last 30 days, low stock, recent orders |
| GET, PUT | /api/admin/settings | `maxWebsiteProducts`, delivery rules, COD limit, GST, return days, blocked pincodes, top bar text |
| GET, POST | /api/admin/products | All products (filters: `q`, `visible`, `group`), create |
| PATCH, DELETE | /api/admin/products/:id | Edit (incl. `showOnWebsite`, `websiteOrder`), soft delete |
| PATCH | /api/admin/products-visibility | Show or hide many `{ ids, showOnWebsite }` |
| POST | /api/admin/products/import | Upsert up to 2000 products by SKU; new ones stay hidden until allowed |
| POST | /api/admin/uploads | Multipart `files` (JPG, PNG, WEBP, MP4, 5 MB each); returns URLs |
| GET, POST, PATCH, DELETE | /api/admin/categories, /api/admin/brands, /api/admin/banners | Store content |
| GET | /api/admin/orders | Orders (`?status=`) |
| POST | /api/admin/orders/:id/dispatch | `{ mode: 'party_transport' }` (packed, party arranges pickup; status confirmed) or `{ mode: 'freight_to_pay', vehicleNo, driverName, driverPhone, freightAmount }` (status shipped). Emails the party the matching message and returns `message` and `whatsappUrl` |
| PATCH | /api/admin/orders/:id/status | confirmed, shipped, out_for_delivery, delivered, cancelled (emails the customer). Optional `courier`, `awb`, `trackingUrl`, `expectedBy`: shown to the customer and in the email |
| POST | /api/admin/orders/:id/refund | Refund through Razorpay, or record a manual / COD refund |
| GET | /api/admin/returns | Return requests |
| PATCH | /api/admin/returns/:id | approved, rejected, received (stock back), refunded |
| GET, PATCH | /api/admin/users | Customers; block or make admin |
| GET, POST, PATCH, DELETE | /api/admin/coupons | Manage coupons |
| GET, PATCH | /api/admin/enquiries | Enquiries and their status |
| GET | /api/admin/subscribers | Newsletter list |
| GET, PATCH, DELETE | /api/admin/reviews | Moderate reviews |
| GET, PATCH, DELETE | /api/admin/questions | Answer or remove questions |
| GET | /api/admin/logs/api | Every API call: `method, status, errors=1, path, userId, requestId, from, to, page, limit` |
| GET | /api/admin/logs/events | Business events: `name` (or prefix like `order.`), `entityType, entityId, actorId, actorType, requestId, from, to` |
| GET | /api/admin/logs/summary | Event counts, API status counts and slowest routes (default last 7 days) |
| GET | /api/admin/logs/timeline/:type/:id | Full history of one order, product, user, coupon... |

## Events and logs

The backend is event based. Routes do their work and then `emit()` a business event
(`src/events.js`); everything that should happen because of it lives in `src/subscribers.js`:

```
route ──emit('order.placed')──▶ event bus ──▶ save to EventLog
                                         ├──▶ email the customer
                                         └──▶ email the admin   (add SMS, WhatsApp, analytics here)
```

- **Event log** (`EventLog` collection): one document per event with who did it (guest, customer, admin or
  system), what it was about (`entity`, e.g. order GB12345678), details, and `before`/`after` values for
  admin edits. The full list of event names is `EVENTS` in `src/events.js` and is returned by
  `/api/admin/logs/summary`.
- **API log** (`ApiLog` collection): one document per API call with method, path, route pattern, status,
  time taken, IP, user, query and (for writes) the request body.
- Every response has an `X-Request-Id` header. The same id is on the API log and on every event that
  request caused, so one id shows the whole story. Send your own `X-Request-Id` to trace a call end to end.
- Passwords, tokens, signatures and similar fields are replaced with `[redacted]` before anything is stored.
- MongoDB deletes old logs automatically: API logs after `API_LOG_DAYS` (90), events after
  `EVENT_LOG_DAYS` (365).
- Logging and event handlers never slow down or break a response. On shutdown the server waits for
  them to finish.

## Email

Order placed, order status changes, return updates and password reset emails go to customers; new orders and
enquiries go to `ADMIN_NOTIFY_EMAIL`. Set `SMTP_*` in `.env`; without `SMTP_HOST` the emails are printed
in the server console instead. A failed email never blocks an order.

## Payments

With `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` set, online orders create a Razorpay order and the
website opens Razorpay Checkout; the payment is accepted only after the signature check. Without keys,
online payment runs in test mode in development and is refused in production.
Add a webhook in the Razorpay dashboard pointing to `/api/payments/razorpay/webhook` with `RAZORPAY_WEBHOOK_SECRET`,
so payments are confirmed even if the customer closes the browser. Cancelled or returned paid orders are
refunded through Razorpay automatically.
