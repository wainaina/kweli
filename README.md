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
| `http://kweli.localhost:4300/super.html` | Super-admin: tenants, usage, suspend (`SUPERADMIN_PASSWORD`) |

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

- **Today:** an owner pastes a Clik key under Settings → Clik. On first start, `CLIK_API_KEY` from
  `.env` (the single-site setup) becomes Savanna's key.
- **Next:** "Connect your business to Clik" links the business through Clik's platform-partner API,
  so nobody copies keys. That API is being built in Clik; everything that depends on it is in
  `src/clik-platform.js` and switches on with `CLIK_PLATFORM_KEY`.

- **Listings.** On start (and on `POST /api/admin/clik/sync`) every plot and unit is sent to
  `POST /api/v1/listings`: plots as land sales, units with a `rent_monthly` as long rentals, other units
  as property sales. Kweli stores each listing's Clik id and the `commit_url` Clik returns; the drawer
  then shows **Commit with Clik** (plots) or **Rent with Clik** (units to let). Clik can't run property
  sales yet, so units for sale get no Clik button. Sending the same data again changes nothing.
- **Connect with Clik.** `/clik/connect` starts a consent request (`POST /api/v1/connect-sessions`) and
  sends the customer to Clik, who chooses what to share. Clik only returns to an https site, so set
  `PUBLIC_BASE_URL` in production; staff read the outcome from `GET /api/admin/clik/customers`.
- **Offers and chat (staff, owner or sales).** `POST /api/admin/clik/offers` `{ plotId, customer, options, drafting_mode }`
  offers a connected customer a deal (`POST /api/v1/deals`); it lands in their Clik as a draft and
  nothing is paid. `GET|POST /api/admin/clik/deals/:id/messages` reads and posts on the deal's chat;
  `GET /api/admin/clik/plots/:id/deals` and `GET /api/admin/clik/deals/:id` read deals back.

A test key only reaches Clik test accounts and test listings, and no money moves.

## Data

`src/seed.js` creates two fictional companies. A real company signs up at `/start.html` and adds a first
project: plots laid out from a few numbers or imported from CSV (with the surveyor's outlines), or an
apartment stacking plan or CSV. Plot outlines must come from the surveyor, not be drawn by eye; the
generated layout is a placeholder.

## Going live checklist

- **M-Pesa:** register on the Safaricom Daraja portal, test in `MPESA_MODE=sandbox`,
  then apply for production with the client's own Paybill. Register C2B URLs
  (`/api/mpesa/c2b/validation/<secret>` and `/confirmation/<secret>`). Confirm the
  current per-transaction limit.
- **Hosting:** HTTPS is required for Daraja callbacks. Use a managed Postgres (`DATABASE_URL`) with
  backups, set `KWELI_SECRET_KEY` (keep a copy: without it the stored Clik keys can't be read),
  `SUPERADMIN_PASSWORD`, `KWELI_BASE_DOMAIN` and `KWELI_PLATFORM_HOST`, and point a wildcard DNS
  record at the app. M-Pesa is still one platform-wide Daraja account in Phase 1.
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
