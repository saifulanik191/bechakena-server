# BechaKena.com — Marketplace API (Server)

Express.js + MongoDB REST API for **BechaKena.com — Online Buy & Sell
Marketplace**. It handles role-based authorization (JWT verified against Better
Auth's JWKS), seller applications, listing approval, order management, and
Stripe subscription payments (Checkout Session + webhook) for sellers.

> Client repository: `<add your client repository URL>`
> Live website: `<add your BechaKena.com deployment URL>`

## Important Features

- **JWT verification middleware** — every protected route verifies the
  Better Auth-issued JWT via the client's `/api/auth/jwks` endpoint.
  Invalid/expired tokens are rejected with **401**, wrong role with **403**.
- **Server-side role verification** — `verifyRole(...)` guards every protected
  API. Canonical roles are `user` (buyer), `seller`, `admin`; legacy
  `customer`/`vendor` values are normalized server-side until a database
  migration runs. Roles are read from the signed token and re-checked against
  the database, never from the request body.
- **Seller applications** — `POST /seller/apply` lets an existing buyer apply to
  become a seller (`role=seller`, `sellerStatus=pending`). Only an admin can
  approve or reject via `PATCH /admin/users/:id/seller-status`. Pending or
  rejected sellers cannot access seller-only listing APIs.
- **Listing approval workflow** — sellers submit listings as `pending`; only an
  admin can `approve` / `reject` / change status. Public endpoints only ever
  return approved, active listings.
- **Ownership checks** — sellers can only read/update/delete their own listings
  and update orders for their own items; admins can moderate anything.
- **Order rules** — delivery date/address/message are required, admins cannot
  place orders, sellers cannot order their own listings, duplicate active orders
  (same buyer + listing + delivery date) are rejected, and only `pending` orders
  can be accepted/rejected (once) or cancelled by their owner.
- **Stripe subscription payments** — Checkout Session creation lives in the
  Next.js client; this server verifies the payment (`/payments/verify`), receives
  signed **webhooks** (`/payments/webhook`) and only then activates Premium.
  Transaction records are **immutable** (read-only for admins).
- **Free plan limit** — free-plan sellers may publish at most 3 active listings;
  the limit is enforced against the database-backed premium flag, not the JWT.
- **Advanced search & sorting** on public listings:
  `?search=`, `?category=`, `?location=`, `?sort=price|name&order=asc|desc`.
- **CORS restricted** to the configured `CLIENT_URL` in production.

## Technology Stack

- **Runtime:** Node.js (ES modules)
- **Framework:** Express 5
- **Database:** MongoDB (official `mongodb` driver, database name from
  `MONGODB_DB_NAME`, default `bechakena`)
- **Auth:** Better Auth JWTs verified with `jose` (`createRemoteJWKSet` + `jwtVerify`)
- **Payments:** Stripe (`stripe` SDK — Checkout Sessions + webhooks)
- **Other npm packages:** `cors`, `dotenv`

### Phase 04 collections & relationships

The marketplace uses these MongoDB collections (validated with `$jsonSchema` in
`src/models/schemas.js`, except Better Auth's `users` documents):

| Collection | Purpose | Key references / fields |
| --- | --- | --- |
| `users` | Shared buyers/sellers/admins (Better Auth + API) | `role`, `sellerStatus`, `premium`; Better Auth's `session`, `account`, `verification`, `jwks` collections remain additional auth-support collections |
| `categories` | Canonical category list | `name`, unique `slug`, `isActive` |
| `listings` | Product listings | `categoryId -> categories._id`, `sellerId -> users._id`, `title`, `description`, `images`, `price`, `condition`, `location`, `status`, `isFeatured`, `views`, timestamps |
| `orders` | Buyer orders | `buyerId -> users._id`, `sellerId -> users._id`, `listingId -> listings._id`, `amount`, `status`, `paymentStatus`, `shippingAddress`, timestamps |
| `payments` | Immutable Stripe subscription records | `userId -> users._id` (string id), unique `sessionId`, amount/status fields |
| `reviews` | Verified-purchase listing reviews | `listingId -> listings._id`, `sellerId -> users._id`, `buyerId -> users._id`, `orderId -> orders._id`, rating 1–5; unique per buyer+listing |
| `sellerApplications` | Seller application history / approval workflow | `applicantId -> users._id`, `status`, `note`, reviewer/timestamps |

Before Phase 04 the codebase stored listings in `menuItems`, payments in
`transactions`, users in Better Auth's `user` collection, had no `reviews`
collection, and kept seller-application state only as fields on the user
document. Those legacy collections are treated as read-only backups after
migration; the API now reads/writes only the seven canonical collections above.
Response serializers still expose legacy field aliases (`name`, `imageUrl`,
`vendorEmail`, `customerEmail`, `deliveryAddress`, etc.) so existing client
pages keep working.

Run the idempotent migration (dry-run is the default):

```bash
node migrate-phase04.mjs           # report only
node migrate-phase04.mjs --apply   # copy/transform data + create indexes/validators
```

The client's Better Auth config must use `user.modelName = "users"` (already
set in `bechakena-client/src/app/lib/auth.js`).

## Environment Variables

Copy `.env.example` to `.env` and fill in the values. **Never commit `.env`.**
Variable names are unchanged from the previous setup.

| Variable | Description |
| --- | --- |
| `MONGODB_URI` | MongoDB Atlas connection string (same database the client uses) |
| `MONGODB_DB_NAME` | Optional database name (defaults to `bechakena`) |
| `CLIENT_URL` | Next.js client origin — used for CORS and to verify JWTs via `/api/auth/jwks` (e.g. `http://localhost:3000`, production: the live site URL) |
| `STRIPE_SECRET_KEY` | Stripe secret key (server-only, never exposed to the browser) |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook signing secret (`stripe listen --print-secret` locally) |
| `PORT` | Optional, defaults to `8000` |

## Installation & Run Locally

```bash
# 1. Clone and install
git clone <your-server-repository-url>
cd bechakena-server
npm install

# 2. Configure environment
cp .env.example .env
#    → fill MONGODB_URI, CLIENT_URL, STRIPE_* keys

# 3. Start the API (http://localhost:8000)
npm run dev        # or: npm start
```

Then start the client (`bechakena-client`) on `http://localhost:3000`.

Optional — forward Stripe webhooks while testing payments locally:

```bash
stripe listen --forward-to localhost:8000/payments/webhook
```

Optional — seed the canonical marketplace categories (dry run by default; never
deletes existing data):

```bash
node migrate-categories.cjs           # print what would change
node migrate-categories.cjs --apply   # insert missing canonical categories
```

## API Overview

### Public
| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/` | Health check (`Welcome to BechaKena API`) |
| GET | `/menu-items` or `/listings` | Approved listings — `?search&category&categoryId&location&condition&sellerId&featured&minPrice&maxPrice&sort&order` |
| GET | `/menu-items/:id` or `/listings/:id` | Listing details (non-approved only for owner/admin); increments `views` |
| GET | `/categories` | Category names (browse tabs + dropdowns) |
| GET | `/listings/:listingId/reviews` | Public reviews + average rating (no private buyer data) |

### Authenticated (any role, `Authorization: Bearer <jwt>`)
| Method | Route | Purpose |
| --- | --- | --- |
| POST | `/seller/apply` | Buyer applies to become a seller (`pending`) |
| POST | `/orders` | Place an order (role rules enforced) |

| POST | `/listings/:listingId/reviews` | Review a listing after an accepted order (unique per buyer) |
| PUT | `/reviews/:id` | Edit own review |
| DELETE | `/reviews/:id` | Delete own review (admin can moderate any) |

### Seller only (approved sellers)
| Method | Route | Purpose |
| --- | --- | --- |
| POST | `/categories` | Create a category (admin too) |
| POST | `/menu-items` or `/listings` | Submit listing (always `pending`, free-plan limit enforced) |
| GET | `/menu-items/vendor/:email` or `/listings/vendor/:email` | Own listings (owner/admin only) |
| PUT | `/menu-items/:id` or `/listings/:id` | Update own listing / toggle availability |
| DELETE | `/menu-items/:id` or `/listings/:id` | Delete own listing |
| GET | `/orders/vendor/:email` | Orders for own listings (owner/admin only) |
| PUT | `/orders/:id` | Accept/reject a pending order (once) |
| GET | `/payments/subscription-status` | Own plan status |
| POST | `/payments/verify` | Verify own checkout session (server-side) |
| POST | `/payments/cancel-subscription` | Cancel own subscription |

### Buyer orders
| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/orders/customer/:email` | Own orders (owner/admin only) |
| POST | `/orders/:id/cancel` | Cancel own pending order |

### Admin only
| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/admin/stats` | Dashboard counters |
| GET | `/admin/users` | `?search&role&sellerStatus` user list |
| PATCH | `/admin/users/:id/seller-status` | Approve / reject a seller application |
| GET | `/admin/seller-applications` | `?status` seller application queue |
| PATCH | `/admin/seller-applications/:id/status` | Approve / reject by application id |
| GET | `/admin/menu-items` or `/admin/listings` | `?search&status&category` all listings |
| PATCH | `/admin/menu-items/:id/status` or `/admin/listings/:id/status` | Approve / reject / change status / feature |
| DELETE | `/admin/menu-items/:id` or `/admin/listings/:id` | Remove inappropriate listing |
| GET | `/admin/reviews` | `?listingId` moderate reviews |
| GET | `/payments/transactions` or `/payments` | Read-only payment records |

> Route paths that contain `menu`, `customer` or `vendor` are legacy identifiers
> kept unchanged so existing clients and integrations do not break. User-facing
> labels use Listings, Buyers and Sellers.

## Implementation Notes

**Architecture (Phase 04).** `index.js` only wires configuration/middleware and
mounts routers. Code is split into `src/config/` (MongoDB connection,
validators, indexes), `src/models/` (collection shapes, serializers, role
helpers), `src/middleware/` (JWT/role authorization, centralized errors),
`src/services/` (Stripe/payment logic), `src/controllers/`, and `src/routes/`.
All request bodies are validated server-side before touching MongoDB.

**Advanced search & sorting (API query parameters).**
`GET /menu-items` and `GET /listings` accept `search` (matches title or
description with an escaped, case-insensitive regex), `category` (name or id),
`location`, `condition`, `sellerId`, `featured`, `minPrice`/`maxPrice`, and
`sort=price|name|title|newest` with `order=asc|desc`. The Browse Listings page
continues to send its existing query strings.

**JWT / token verification middleware flow.**
1. Client sends `Authorization: Bearer <jwt>` (obtained from Better Auth).
2. `verifyToken` rejects missing tokens with `401`.
3. `jose.createRemoteJWKSet(CLIENT_URL + "/api/auth/jwks")` fetches and caches
   the public keys; `jwtVerify` checks signature, issuer, audience and expiry —
   failures return `401` (never `500`).
4. `verifyRole(...)` then checks the signed `role` claim, reloads the user from
   the database as the source of truth, and blocks pending/rejected sellers
   from seller-only routes. Wrong role → `403`.
5. Handlers re-check **resource ownership** (listing/order belongs to the caller)
   before any update or delete, and all request bodies are validated
   server-side — client-sent IDs/roles are never trusted.

## Deployment

Configured for **Vercel** (`vercel.json` exports the Express app). Set the
environment variables above in the project settings and point `CLIENT_URL`
at the deployed Next.js site so CORS and JWKS verification both work.

Manual changes needed after rebranding:
- Set `CLIENT_URL` (and comma-separated preview origins if needed) to the
  BechaKena.com domain(s).
- Update the Stripe webhook endpoint if the API domain changes.
- Optionally rename the Vercel project / GitHub repository in their dashboards;
  the existing project IDs and env var names do not need to change.
