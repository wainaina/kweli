# Kweli × Clik: what each feature uses

Kweli is the developer's branded site and sales office. Clik runs the buyer's identity and consent, the
deal itself (terms, stages, documents, money) and the deal chat. Kweli never takes a payment for a Clik
deal: Clik's staged money is off (`staged_money_enabled`), so Kweli only **shows** payments as Clik
reports them.

Every call goes to the one Clik host in `CLIK_URL`, with the company's own Clik key (from the platform
link, or pasted) unless it says *platform key* (`CLIK_PLATFORM_KEY`, scope `platform:manage`).

## 1. Onboarding

| Kweli feature | Where | Clik API / event |
|---|---|---|
| The onboarding wizard ends with **Connect your business to Clik** | `public/start.js` → staff area, Clik tab | — |
| Start the link; the owner approves on Clik | `POST /api/admin/clik/link` | `POST /api/v1/platform/link-sessions` *(platform key)* with `external_id`, `return_url`, `scopes` (incl. `identity:sign_in`) (#686) |
| Finish the link, get the business key | `/clik/platform/return`, `POST /api/admin/clik/link/check` | `GET /api/v1/platform/link-sessions/:id` *(platform key)* |
| Link states: not connected, waiting, connected, suspended, revoked | `GET /api/admin/clik/state`, refreshed at most once a minute and every 5 min in the background | `GET /api/v1/platform/businesses/:biz` *(platform key)*: `status`, `revoked_by` |
| Or paste a Clik key | Clik tab → *Use a Clik API key instead* | `GET /api/v1/listings?limit=1` (to check it) |
| **Sign in with Clik** set up for the company | done when the link completes; or `POST /api/admin/clik/signin` | `POST /api/v1/platform/businesses/:biz/sign-in-clients` *(platform key, needs `identity:sign_in`)* (#692); or the owner pastes an `oc_test_…` client id, taken only if `GET /api/v1/platform/businesses/:biz/sign-in-clients` lists it for the linked business (identity ID-5) |
| Sign in with Clik for buyers and staff | `/clik/auth/start`, `/clik/auth/callback` | OIDC (#692): `/.well-known/openid-configuration`, `/oauth/authorize` (PKCE S256, public client), `/oauth/token`, `/oauth/userinfo`, `jwks_uri`; ID token checked (iss, aud, exp, nonce, at_hash); `sub` is the per-business `cus_…` |
| The linking rule (identity decision ID-5) | `src/routes-clik.js`, `src/clik-webhooks.js` | scopes `openid profile phone` (+ `email` for staff only); buyers linked by `sub` only, never by phone; a staff email match links only an unlinked staff account; buyer sessions 7 days, staff 12 hours; the refresh token is revoked at sign-in (`revocation_endpoint`), so none is held; `customer.revoked` and `customer.access_suspended` end the person's buyer and staff sessions made before the event and undo their link; a suspended staff account is held (no password sign-in either) and nobody signs in as that person until `customer.access_restored`; Sign in with Clik is offered only by a company linked through Kweli (its events are routed by business). An endpoint registered before the identity events needs `npm run clik:webhooks -- --resubscribe` (Clik can't change an endpoint's events; the server warns at start) |
| Every listing syncs by itself, with status per listing | `src/clik.js` `syncChanged` (after any staff change, and every minute); Clik tab | `POST /api/v1/listings` (upsert by `external_id`), only what changed |

## 2. Deal-making

| Kweli feature | Where | Clik API / event |
|---|---|---|
| The right button per listing: **Commit**, **Rent** or **Book with Clik** | public site drawer | the listing's `listing_class` (`land_sale`, `property_sale`, `long_rental`, `short_stay`) and the action URL Clik returns |
| Staff make an **offer** to a buyer who connected with Clik | Pipeline → *New offer on Clik* (`POST /api/admin/clik/offers`) | `POST /api/v1/deals` (`listing`, `customer`, `options`, `drafting_mode`) |
| Send or withdraw the offer | deal → *Send the offer on Clik* / *Withdraw* | `POST /api/v1/deals/:id/send`, `/withdraw`; `409 not_ready` with `problems` is shown in plain words |
| Negotiation shows in Kweli (terms versions, who agreed) | deal timeline → *Agreement* | deal JSON `terms_version`, `terms_status`, `approvals` |
| Live deal stages in the pipeline | pipeline board | webhook `deal.updated` → `GET /api/v1/deals/:id`; stage from `state` and the deposit or booking payment |
| Buyer connected with Clik (for offers) | Connect with Clik | `POST /api/v1/connect-sessions`, `GET /api/v1/connect-sessions/:id`, `GET /api/v1/customers/:id` |

## 3. Execution: the deal timeline (staff and buyer)

| What is shown | From Clik's deal JSON |
|---|---|
| Template (land sale, property sale, lease, stay) and state | `template`, `state` |
| Stages with status and dates, and the next step | `stages[{key,status,opened_at,completed_at}]` (labels are Kweli's own, per template) |
| Agreement: each side and when they agreed | `approvals.parties` |
| Documents and verification gates (e.g. the official title search: clear) | `documents[]` (`type`, `outcome`, `recorded_by`, `confirmed_by`) |
| Payments: what is due, paid, held, paid out (**display only**) | `payments[]`, `totals` |
| Booking dates, deposit return | `booking`, `deposit_return` |

The timeline refreshes when a `deal.updated` webhook arrives (reasons now include `stage` and `document`) and
whenever a deal is opened (`GET /api/v1/deals/:id`). Kweli keeps the last copy so the page still shows when Clik
is unreachable. Under it, **What happened** is Clik's own record (`GET /api/v1/deals/:id/timeline`, #696) in
plain words, newest first: terms versions and approvals, stages opened and completed, gates, documents, payments.
Clik rebuilds it from its records, so a stage or payment shows only its latest time.

**Files in the chat** (#698): staff attach an image or a PDF (up to 10 MB). Kweli passes it to Clik as a multipart
upload and keeps no copy, which works from any Kweli; Clik's `attachment_url` would need a public address it can
fetch. Clik lists each file by name, type and size, never a link: the file opens in Clik.

**Links on each listing** (#695, #697): `return_url` is the unit on the company's own site
(`/?project=…&unit=…`). Clik shows "Back to <company>" after Commit, Rent or Book and adds `clik_deal` and
`clik_status=started`, which the site greets. `media` is the 3D walk-through (`tour`) and the site plan (`plan`),
sent only when the company's site has a public https address (a verified custom domain, or a real
`KWELI_BASE_DOMAIN`): Clik links only to those. On a laptop the return link is `http://<company>.localhost:<PORT>`,
which Clik accepts for test keys only.

## 4. Support

| Kweli feature | Where | Clik API / event |
|---|---|---|
| The deal chat inside Kweli, for staff | deal → *Chat on Clik* | `GET /api/v1/deals/:id/messages`; replies `POST /api/v1/deals/:id/messages` (shown on Clik as the company, *via Kweli*) |
| The deal chat for buyers (read here, reply in Clik) | My account → a deal → *Messages*, *Reply in Clik* | `GET /api/v1/deals/:id/messages` |
| Notifications on deal events (bell for staff, *What's new* for buyers) | `notifications` table | webhooks `deal.updated` (state, stage, payment, document, terms changes) and `chat.message.created` (once per message) |
| Help per deal | buyer deal page → *Need help with this deal?* | — (reaches staff as a notification and in the deal's history; staff answer in the Clik chat) |

## 5. Usage

| Kweli feature | Where | Clik API |
|---|---|---|
| Clik usage per company, per month | super-admin → *Clik usage* | `GET /api/v1/platform/usage?from&to` *(platform key)* (#691) |

## Live Clik or the sandbox

Kweli talks to the one Clik in `CLIK_URL`. Point it at live Clik (`npm start` with `.env`) and every feature
switches on by itself as soon as live Clik can do it: there is no per-feature flag to flip. To see what live
Clik can do right now:

    npm run clik:check        # or super-admin → Clik platform → "What live Clik can do now"

Both run read-only GETs with the test keys in `.env` and never print a key. As checked on 11 Dec 2026 against
the live test environment (v0-clik master with #686–#699 deployed):

| Feature | Live Clik (test keys) | What it waits for |
|---|---|---|
| Listing sync (Savanna's 103 listings, 0 errors) | ✓ live | |
| Deals, offers, timeline, chat (business key) | ✓ live: 7 of Savanna's deals read into the pipeline | |
| Deals running past draft | drafts only | Clik turns on `staged_money_enabled` |
| Connect your business to Clik (platform link) | ✓ live: a link session opens on live Clik | the business owner approves it on Clik |
| Clik usage per company | ✓ live | |
| Sign in with Clik (OIDC) | waiting: Clik answers 503 "not configured" | Clik sets `CLIK_OIDC_SIGNING_KEY` (and `CLIK_OIDC_ISSUER` = `CLIK_URL`, if set) |
| Listing `return_url` ("Back to the company") | ✓ live: on all 103 Savanna listings, read back | |
| Listing `media` (walk-through, site plan) | ✓ live on Clik; Kweli sends none from a laptop | a public https address for the company's site |
| Deal timeline (`GET /api/v1/deals/:id/timeline`) | ✓ live: read for Savanna's deals | |
| Files in the deal chat (multipart) | ✓ live: an image posted and read back by name and size | |
| Webhook endpoints by API (`/api/v1/webhook-endpoints`) | ✓ live: the platform key lists them (none registered) | |
| Pushed events: `platform.business.updated`, `deal.*` (stage, document), chat text, `customer.*` | waiting: Clik can't reach Kweli on a laptop | a public https Kweli (`PUBLIC_BASE_URL`), then `npm run clik:webhooks -- --register`; for anything but `platform.business.updated`, a platform key that also holds `deals:read`, `listings:read`, `chat:read`, `customers:read` |

**Webhook endpoint by API** (`npm run clik:webhooks`, `src/clik-endpoints.js`): `--register` creates Kweli's
endpoint at `<PUBLIC_BASE_URL>/api/clik/webhooks` with the platform key and stores the signing secret sealed in
the database (`CLIK_WEBHOOK_SECRET` keeps working beside it, so a rotation overlaps). `--rotate <we_…>` and
`--delete <we_…>` do what they say. Clik lets an endpoint subscribe only to events **its key's** scopes cover:
Kweli's platform key holds `platform:manage` and `webhooks:manage`, so on its own it gets
`platform.business.updated` and Clik refuses the rest (`event_not_permitted`). Kweli registers what it may and
says which events were left out. The forwarded events need those read scopes on the platform key itself (the
links already grant them). With the endpoint carrying `platform.business.updated`, the five-minute link check
becomes hourly. While no endpoint carries `deal.updated`, Kweli keeps reading deals.

**Linking a company on live Clik** (Kweli support, or the owner's own "Connect your business to Clik" button):

    npm run clik:link -- savanna --origin http://savanna.localhost:4301   # prints the Clik page the owner approves on
    PORT=4301 npm start                                                    # Kweli on live Clik, beside the sandbox demo on 4300

The owner signs in on Clik and approves; Kweli reads the session (never the query string), stores the business
key encrypted and re-syncs the listings, through the return link or within a minute while it runs.

**Without webhooks** (Kweli on a laptop, or no `CLIK_WEBHOOK_SECRET`), Kweli finds deals by reading them: each
connected company's Clik listings, 20 a minute, so a full pass over 103 listings takes about five minutes and
stays well under Clik's 120 requests a minute per key. Clik has no list of all deals and no events API, so this
is the only way to see a deal a buyer started on Clik. Opening a deal always reads it fresh from Clik.
`CLIK_POLL_DEALS=on|off` overrides the default.

**The sandbox** (`npm run demo`, `sim/clik-sim.js`, labelled on every page) stays for what live Clik can't do
yet: Sign in with Clik, deals past draft (its console has a staged-money switch), and signed webhooks to
localhost. `npm run demo:setup` links both demo companies and plays deals into place. The sandbox refuses what
live Clik refuses (re-linking a linked business, sign-in client names over 80 characters), so tests that pass
on it hold on live.

## What Kweli needs from Clik next

Gaps 1–7 shipped in Clik #693–#699 (migrations 0586–0599) and Kweli uses them (above). Still open:

1. **Sign in with Clik on the live test environment**: Clik sets `CLIK_OIDC_SIGNING_KEY` (#692 is deployed).
2. **Staged deal money** (`staged_money_enabled`), so deals run past draft.
3. **Read scopes on Kweli's platform key** (`listings:read`, `deals:read`, `chat:read`, `customers:read`), or a
   rule that a platform's own endpoint may subscribe to what its links grant, so forwarded events can be
   subscribed by API.

## Clik is the only way to reserve in production (SC-1)

In production Kweli takes no money through its own M-Pesa. Buyers reserve with the Clik button on each
listing (or, without a Clik link, call or WhatsApp the company). `POST /api/reservations` and
`POST /api/account/pay` answer 410 `{ "error": "Reserve with Clik…", "reserveWithClik": true }` whenever
`MPESA_MODE` is not `simulate` and `NODE_ENV=production`; the server starts anyway and logs a warning, so a
leftover setting can't take the site down. The M-Pesa simulator stays as a labelled demo.

