# Kweli: what you see is what you get

A white-label sales site for land companies and apartment developers, hosted for many companies at
once (one tenant per company, each on its own address and brand). Buyers explore
projects in 3D, walk through real 3D captures of apartments, see exactly what is still
free, book a free viewing or site visit, and reserve by paying the booking fee with
M-Pesa. Staff run the pipeline from lead to title deed. ("Kweli" is a working name.)

## Run it

```sh
npm install
npm start            # see the addresses it prints
npm test             # includes the tenant-isolation tests
npm run seed         # wipe and reload the two demo companies (other tenants are untouched)
```

| Address | What |
|---|---|
| `http://savanna.localhost:4300` (and plain `localhost:4300`) | Savanna Homes (test): the original demo |
| `http://mlima.localhost:4300` | Mlima Estates (test): a second demo company |
| `<site>/admin.html` | Staff area. Demo staff: `owner@<tenant>.test`, `sales@…`, `viewer@…` with `DEMO_STAFF_PASSWORD` |
| `http://kweli.localhost:4300/start.html` | Onboarding: a new company signs up and gets `<slug>.localhost` |
| `http://kweli.localhost:4300/super.html` | Super-admin: companies, usage, suspend, invoices, domains, Clik platform, audit log (`SUPERADMIN_PASSWORD`) |

Browsers send `*.localhost` to your own machine, so nothing needs setting up. Settings live in `.env`
(see `.env.example`).

## Tenants

- **Which tenant:** from the hostname. A custom domain or `<slug>.<KWELI_BASE_DOMAIN>` (table
  `tenant_hosts`), else `<slug>.<KWELI_BASE_DOMAIN>` by slug, else `localhost` → `KWELI_DEFAULT_TENANT`.
  `KWELI_PLATFORM_HOST` is Kweli's own site (onboarding, super-admin), never a tenant.
- **Isolation:** every table has `tenant_id`; every query filters on it; composite foreign keys
  `(tenant_id, id)` stop a row pointing at another tenant's row even if a query were wrong.
  `test/tenants.test.js` tries cross-tenant reads and writes through every route and expects them to fail.
- **Branding:** per tenant in `tenants.brand` (name, logo, colours, contacts, Paybill, legal footer,
  site-visit days and pickup points). Owners edit it under Settings. `brand.json` only seeds Savanna.
- **Staff:** per tenant, roles `owner` (settings, team, Clik), `sales` (works the pipeline), `viewer`
  (read-only). Passwords are scrypt hashes; sessions are server-side and end on suspension.
- **Storage:** Postgres. With no `DATABASE_URL`, Kweli runs an embedded Postgres (PGlite) in `data/pg`,
  and tests use one in memory. Set `DATABASE_URL` for a real Postgres server.
- **Media** (logos, photos; `src/media.js`): local disk under `MEDIA_DIR` (default `data/media`), served
  at `/media/<tenant>/<file>` on that company's host only. `MEDIA_STORE=s3` puts them in any
  S3-compatible bucket (`S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`,
  `S3_SECRET_ACCESS_KEY`, `S3_PUBLIC_URL`); requests are signed with AWS Signature V4, no SDK. Uploads
  are checked by their bytes (PNG, JPEG, WebP, SVG; 5 MB) and stored once per content.
- **Custom domains** (`src/domains.js`): an owner adds `homes.example.co.ke` under Settings → Web
  addresses, sets a TXT record `_kweli-verify.<domain>` and a CNAME to `<slug>.<KWELI_BASE_DOMAIN>`, then
  presses Check. Only verified domains route. Kweli makes no DNS changes and issues no certificates:
  the TLS proxy in front (e.g. Caddy `on_demand_tls` with
  `ask http://<platform host>/api/platform/domain-check`) gets a 200 only for verified domains.
- **Plans and billing** (`src/billing.js`, `config/plans.json`): Starter, Growth and Scale with limits
  on projects, listings, team, media and own domains. A new company gets a 14-day trial of the
  default plan. When it ends, Kweli records the first month's invoice; an invoice left unpaid 7 days
  past issue suspends the site (staff can still sign in to see it). Payment happens outside Kweli; the
  super-admin marks the invoice paid and the site comes back. The run is hourly and idempotent. The two
  demo companies are complimentary.
- **Audit log** (`src/audit.js`): sign-ins (and failed ones), team, brand, Clik, deal stage and payment,
  domain, plan, media and super-admin actions, with who, when and from where. Never passwords, keys or
  tokens. Owners see theirs under Activity; the super-admin sees all.

## Apartments and walk-throughs

- An apartment project (`kind = 'apartments'`) is drawn as a block in 3D: every unit is a box
  on its floor, coloured by availability. The sidebar shows the floor grid (stacking plan);
  "Cut away floors above" opens the building at the chosen floor.
- "See the view from floor N" puts the camera on that unit's balcony.
- "Walk through it" opens `tour.html?unit=…`, the captured walk-through for that unit:
  - `kind: "splat"`: a 3D gaussian-splat scan (`.sog`, `.spz`, `.ply`). Buyers walk freely:
    drag to look, W A S D or the arrow keys, double-click a spot. Named stops in `stations`.
  - `kind: "pano"`: 360° photos per room, joined by hotspots. Cheaper to capture.
- Tours live in `public/tours/<id>.json` with their files. `scope: "show"` means a show
  apartment shared by a unit type. `scope: "unit"` means a scan of that exact unit: the true
  "what you see is what you get" listing.
- Reserve and Book a viewing inside the tour go straight into the normal sales pipeline.

### Capturing a real listing

- **3D scan (best):** about 300–600 phone or camera photos (or a video) walked through the
  finished unit, processed into a gaussian splat (for example with Polycam, Luma, Postshot or
  nerfstudio), then cleaned and compressed to `.sog` or `.spz` (for example in SuperSplat).
  Aim for under 30 MB.
- **360° photos:** one shot per room with a 360 camera; add hotspots in the tour JSON.

### Photoreal city around the building (optional)

Set `GOOGLE_MAPS_API_KEY` in `.env` to show Google Photorealistic 3D Tiles: real buildings,
trees and the real view from each floor. Use a browser key with only the Map Tiles API
enabled, restricted to the site's own address. Google's terms require their attribution to
stay visible (Cesium shows it). Without a key the map is the flat satellite globe.

### Demo assets and licences

| File | What | Licence |
|---|---|---|
| `public/tours/apartment.sog` | Real apartment scan, "SA3D_R&D_XP47" by Stéphane Agullo, sa3d.fr | CC BY 4.0, credit shown in the tour |
| `public/tours/lythwood_*.jpg` | Lythwood Lounge and Room 360° photos by Greg Zaal, Poly Haven | CC0 |

Both are stand-ins from outside Kenya, labelled as such in the tour. Jacaranda Court and all
the estates are fictional.

## How a sale flows

| Stage | How it gets there |
|---|---|
| Site visit booked | Buyer books a free visit (Mon–Sat, pickup point) |
| Visited site | Staff mark the visit attended |
| Paying booking fee | Buyer clicks Reserve; plot is held 15 minutes while M-Pesa is approved |
| Reserved (deposit due) | Booking fee paid; plot held for the project's reservation period |
| Deposit paid / instalments | Deposit reached; plot shows as sold; sale agreement goes out |
| Paid in full | Price + title fee paid |
| Title processing → Title issued | Staff move it along |
| Lost / expired | Checkout abandoned, deposit deadline missed, or staff mark it lost |

Money moves deals forward automatically: STK Push callbacks, Paybill payments where
the buyer types the booking reference as the account number, or bank/cash payments
staff record by hand. Expired holds and reservations are released every 30 seconds.

## Clik (deals, consent and chat)

Kweli hands buyers and tenants over to [Clik](https://clik.money) through Clik's partner API
(`src/clik.js`). Every tenant is its own business on Clik with its own key, stored encrypted
(AES-256-GCM, `KWELI_SECRET_KEY`; in development a key is made once in `data/secret.key`). All tenants
use the one Clik host in `CLIK_URL`.

- **Connect your business to Clik** (Clik PR #686, `src/clik-platform.js`, on with `CLIK_PLATFORM_KEY`,
  a Kweli key with the `platform:manage` scope): Kweli opens a link session
  (`POST /api/v1/platform/link-sessions`), the owner approves it on Clik and comes back to
  `/clik/platform/return`. Kweli never trusts that URL's query: it reads the session, stores the
  business's key (shown once, encrypted at once) and syncs listings. If that one-time read was lost,
  Kweli asks for a new key (`rotate-key`). Settings has "Check the link now" for an owner who came back
  another way. Disconnecting revokes the business on Clik; the super-admin's suspend and unsuspend
  suspend and resume it on Clik too.
- **Or paste a key** under Settings → Clik. On first start, `CLIK_API_KEY` from `.env` (the single-site
  setup) becomes Savanna's key.
- **Webhooks** (`src/clik-webhooks.js`): set Kweli's endpoint on Clik to
  `https://<platform host>/api/clik/webhooks` and its signing secret in `CLIK_WEBHOOK_SECRET` (several,
  comma-separated, while rotating). Kweli checks `Clik-Signature` (HMAC-SHA256 of `t.body`, 5-minute
  window) on the raw body, stores each event id once (a retry or replay is a no-op), routes it to the
  company by its `biz_…`, then reads the deal or listing back from Clik with that company's key. Deal
  events move the company's pipeline forward (agreed → reserved, active → deposit paid, completed → paid
  in full, cancelled or expired → lost) and the plot follows; listing events update its status. Events
  that fail are retried every minute, up to 5 times.

- **Listings.** On start (and on `POST /api/admin/clik/sync`) every plot and unit is sent to
  `POST /api/v1/listings`: plots as `land_sale`; apartments, houses, shops and offices for sale as
  `property_sale`; anything with a `rent_monthly` as `long_rental`; anything with a `nightly_rate` as
  `short_stay`. Kweli stores each listing's Clik id and link; the drawer then shows **Commit with Clik**
  (land, and homes or units for sale once Clik returns a `commit_url` for them, PR #687), **Rent with
  Clik** (to let) or **Book with Clik** (by the night, from `book_url`). No link, no button. Sending
  the same data again changes nothing.
- **Connect with Clik.** `/clik/connect` starts a consent request (`POST /api/v1/connect-sessions`) and
  sends the customer to Clik, who chooses what to share. Clik only returns to an https site, so set
  `PUBLIC_BASE_URL` in production; staff read the outcome from `GET /api/admin/clik/customers`.
- **Offers and chat (staff, owner or sales).** `POST /api/admin/clik/offers` `{ plotId, customer, options, drafting_mode }`
  offers a connected customer a deal (`POST /api/v1/deals`); it lands in their Clik as a draft and
  nothing is paid. `GET|POST /api/admin/clik/deals/:id/messages` reads and posts on the deal's chat;
  `GET /api/admin/clik/plots/:id/deals` and `GET /api/admin/clik/deals/:id` read deals back.

A test key only reaches Clik test accounts and test listings, and no money moves.

### Demo: Kweli with the Clik sandbox

```bash
npm run demo -- --reset   # Kweli on :4300 and the Clik sandbox on http://clik.localhost:4400 (console: /sim)
npm run demo:setup        # in a second terminal: link both companies, play deals into place
```

The demo has its own database and sandbox state under `data/demo/` and never touches a real Clik.
Staff sign in with **Sign in with Clik** as *Njeri Mwangi (test)* (Mlima) or *Baraka Mutua (test)*
(Savanna); buyers at `/account.html` as *Wanjiru Kamau (test)* and the other test people. The
password logins still work (`DEMO_STAFF_PASSWORD`, or the one kept in `data/demo/staff-password`).
The sandbox console moves a deal on (approve, propose, record the search, pay, advance, chat), and
Kweli follows through signed webhooks. What each screen uses from Clik is in
[docs/clik-integration.md](docs/clik-integration.md).

## Data

`src/seed.js` creates two fictional companies. Mlima (test) has all four kinds of project: land, an
apartment block, houses (Lanet Gardens: for sale, to let, one by the night) and shops and offices.

A real company signs up at `/start.html` and adds a first project of any kind:
- **Lay out:** rows of plots from a few numbers (a placeholder).
- **Import a CSV:** one row per plot or unit, with the surveyor's outline (`"lon lat; lon lat; …"`), and
  for houses and commercial units `property_type`, `rent_monthly` and `nightly_rate`.
- **Draw on the map:** trace plots, roads and the boundary on satellite imagery. Corners snap to
  neighbouring corners and edges; a rectangle tool takes two frontage corners and a depth; corners can
  be dragged. A layout or CSV can be taken onto the map to adjust. The server measures every outline
  and refuses ones that cross themselves or overlap (`public/shapes.js`).

Outlines should still be checked against the surveyor's plan before selling.

## Going live checklist

- **Money goes through Clik.** In production, buyers reserve and pay through Clik only (decision SC-1):
  Kweli takes no money through its own M-Pesa there. With `NODE_ENV=production`, `MPESA_MODE=sandbox` or
  `production` is switched off with a warning in the log; reservations and buyer payments answer 410
  "Reserve with Clik", Paybill validation rejects payments, and results of payments already started are
  still recorded. `MPESA_MODE=simulate` stays as a demo (labelled so; no money moves). Without a Clik link
  the listing shows "Call us to reserve" and WhatsApp. Staff still record bank or cash payments.
- **M-Pesa off production** (development only): test against Daraja with `MPESA_MODE=sandbox`; C2B URLs are
  `/api/mpesa/c2b/validation/<secret>` and `/confirmation/<secret>`.
- **Hosting:** HTTPS is required for Daraja callbacks. Use a managed Postgres (`DATABASE_URL`) with
  backups, set `KWELI_SECRET_KEY` (keep a copy: without it the stored Clik keys can't be read),
  `SUPERADMIN_PASSWORD`, `KWELI_BASE_DOMAIN` and `KWELI_PLATFORM_HOST`, and point a wildcard DNS
  record at the app. M-Pesa is still one platform-wide Daraja account in Phase 1.
- **Docker:** one image (`Dockerfile`) runs as `KWELI_ROLE=web`, `worker` or `all` (default).
  `deploy/docker-compose.yml` runs Postgres 16, web, worker and Caddy with on-demand HTTPS; see
  `deploy/README.md`. `GET /health` and `GET /ready` are for the container platform. Background jobs run in
  the worker role, each under a Postgres advisory lock, so several web copies are safe. Schema steps are
  numbered (`STEPS` in `src/db.js`, recorded in `schema_versions`): add new changes as a new step.
- **Google 3D tiles:** the browser key's referrer list must include every tenant's address.
- **Map imagery:** the demo uses Esri World Imagery without a key. Commercial use needs
  an ArcGIS account (or another licensed imagery source, or the client's drone survey).
- **Law and compliance:** the client should have their advocate approve the booking-fee
  refund policy, offer letter and sale agreement; check registration under the Data
  Protection Act 2019 (ODPC) for storing buyer data; and confirm estate-agent licensing
  for whoever sells.
- **Branding:** only load a company's name, logo and listings with their permission.
- **Old SQLite data:** `data/plotview.db` from the single-site version is not imported; the demo is
  re-seeded. Real data would need a one-off import.
