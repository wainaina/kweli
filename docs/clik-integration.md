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
| **Sign in with Clik** set up for the company | done when the link completes; or `POST /api/admin/clik/signin` | `POST /api/v1/platform/businesses/:biz/sign-in-clients` *(platform key, needs `identity:sign_in`)* (#692); or the owner pastes an `oc_test_…` client id |
| Sign in with Clik for buyers and staff | `/clik/auth/start`, `/clik/auth/callback` | OIDC (#692): `/.well-known/openid-configuration`, `/oauth/authorize` (PKCE S256, public client), `/oauth/token`, `/oauth/userinfo`, `jwks_uri`; ID token checked (iss, aud, exp, nonce, at_hash); `sub` is the per-business `cus_…` |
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

The timeline refreshes when a `deal.updated` webhook arrives and whenever a deal is opened
(`GET /api/v1/deals/:id`). Kweli keeps the last copy so the page still shows when Clik is unreachable.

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

## What runs where in the demo

`npm run demo` starts Kweli with a **Clik sandbox simulator** (`sim/clik-sim.js`, clearly labelled on
every page) that speaks Clik's partner API, its platform API (#686, #691), OIDC (#692) and signs
webhooks. It is needed because the live Clik test environment cannot yet do platform linking,
Sign in with Clik, usage, or webhooks to `localhost`, and because staged money is off there.
`npm run demo:setup` links both demo companies and plays deals into place.

| | Live Clik (test key) | Clik sandbox |
|---|---|---|
| Listings sync (all 103 of Savanna's listings) | ✓ | ✓ |
| Commit / Rent / Book pages | ✓ | ✓ |
| Platform link, business status | needs `CLIK_PLATFORM_KEY` | ✓ |
| Sign in with Clik (OIDC) | not on live yet | ✓ |
| Usage API | needs `CLIK_PLATFORM_KEY` | ✓ |
| Deals running past draft | no: staged money is off, so `send` returns `not_ready` | ✓ with the console's staged-money switch |
| Webhooks | need a public https endpoint, set up in Clik's dashboard | ✓ (signed, to localhost) |

## What Kweli needs from Clik next

1. **Listing media**: `POST /api/v1/listings` accepting `media: [{ url, kind: 'photo'|'tour'|'plan', caption }]`.
2. **A return URL after Commit / Rent / Book**: `?return_url=https://…` on the action URL, or `return_url` on the listing, so buyers come back to the company's site.
3. **Stage, document and timeline events**: `deal.stage.updated { deal, stage: { key, status, opened_at, completed_at } }`, `deal.document.added { deal, document }`, or one `GET /api/v1/deals/:id/timeline` → `{ data: [{ at, kind, stage?, document?, payment?, actor }] }`.
4. **Chat for platforms**: the message text in `chat.message.created` (`data.message { id, from, text, created_at }`), and `POST /api/v1/deals/:id/messages { text, attachment_url }` for attachments.
5. **Webhook endpoints by API**: `POST /api/v1/webhook-endpoints { url, events[] }` → `{ id, secret }`, so linking a company sets up its webhooks.
6. **An event when a business disconnects or is suspended**: `platform.business.updated { business, status, revoked_by }` (Kweli polls today).
7. **`customer.*` events forwarded to platforms**, so buyers who connect appear without a poll.
8. **Sign in with Clik on the live test environment** (#692) and usage (#691) there.
