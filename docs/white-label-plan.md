# Kweli for licence: a white-label real estate site built on Clik

Status: plan, 2026-12-11. "Kweli" is still a working name.

## Why

Asking every agency or developer to build an integration into their own site is slow. Most will
never do it. A ready-made site they can license gets them live in a day, already connected to Clik.

Kweli already is that site for one company: 3D plot maps, apartment stacking plans and walk-throughs,
viewings, reservations, a sales pipeline, and now a real Clik connection. The work is to turn it
into a hosted product that many companies can rent, each under its own brand and domain.

Kweli stays a **separate service**. Clik remains the system of record for identity, deals, consent,
chat and money. Kweli owns listings, marketing pages, media and the sales pipeline.

## What is required

### A. Kweli (this repo)

1. **Multi-tenancy**
   - Every request resolves a tenant from its hostname, either `<slug>.<kweli-domain>` or a custom domain.
   - Every table carries `tenant_id`, and tests prove one tenant can never read another's data.
   - Branding moves from `brand.json` to a per-tenant record covering name, logo, colours, contact details and legal footer.
   - Staff accounts and roles (owner, sales, viewer) belong to each tenant.
2. **Self-serve onboarding**
   - Sign up, add company details and brand, then a first project. Land plots can be drawn or imported from CSV; apartments use a stacking plan or CSV.
   - One click connects the company to Clik (see B1), so nobody pastes API keys.
3. **Listings beyond land and new apartments**
   - Add long-let rentals, resale houses (property sale) and commercial units.
   - Media: photos, 360° tours, 3D scans and floor plans.
4. **Clik built in, not bolted on**
   - Buyers sign in with Clik.
   - Every listing gets Commit, Book or Rent with Clik.
   - Listings sync to Clik automatically.
   - Deal webhooks move the pipeline.
   - Offers and deal chat appear in Kweli's staff screens.
5. **Production storage and hosting**
   - Postgres replaces SQLite, because app hosting has no lasting disk. Development and tests use embedded Postgres (PGlite), so nothing needs installing.
   - Media goes to object storage behind a CDN.
   - Custom domains get automatic TLS.
6. **Licensing and billing**
   - Plans priced by active listings, with a trial and suspension for non-payment.
   - Invoices start off-Clik (no live payments), with Clik payments later.
7. **Operations**
   - A super-admin console covering tenants, usage and health.
   - Audit log, backups and rate limits.
   - Per-tenant secrets encrypted at rest.
   - Kenya Data Protection Act consent and records.
8. **Commercial paperwork**
   - Licence agreement, data processing agreement and terms. Samuel signs off all wording.

### B. Clik (v0-clik repo)

1. **Platform partners**
   - Kweli becomes a *platform partner* that can create and manage connected businesses (its tenants) for them.
   - Each business owner approves the link in Clik. Clik then issues a scoped key for that business to Kweli, so nobody copies keys by hand.
2. **Webhooks for platforms:** deal and listing events for every connected business go to the platform, signed and tagged with the business.
3. **Property sale (resale houses)**
   - Clik doesn't support this listing type yet; #684 only hides the button.
   - It needs its own commit flow, with title search, sale agreement, deposit and completion stages.
4. **Co-branding:** Clik's Commit, Book and Connect pages show the business's name and logo, with "on Clik" next to them.
5. **Sign in with Clik for partner sites:** a standard OAuth/OIDC flow, with https callbacks per tenant domain and a dev allowance for localhost.
6. **Metering:** count deals and active listings per platform partner, for revenue share and plan limits.
7. **Copy:** remove the wording that still describes the commit flow as land-only.

## Recommended path (being followed)

- **Phase 1 (now, in parallel)**
  - Kweli: tenant core, Postgres via PGlite, onboarding wizard, super-admin.
  - Clik: platform partners with connected-business provisioning and platform webhooks, then property sale.
- **Phase 2**
  - Kweli: custom domains, hosting, media storage, billing.
  - Clik: Sign in with Clik (OIDC), co-branding and metering.
- **Phase 3:** a pilot with one real agency on a test key, then live.

## Decisions for Samuel (work goes ahead with the default meanwhile)

| # | Decision | Default being used |
|---|---|---|
| K1 | Product name | Keep "Kweli" as the working name |
| K2 | Where the code lives on GitHub | Local git at `~/projects/kweli` until a private repo is approved |
| K3 | Hosting and spend (DigitalOcean app plus managed Postgres, about $25–40 a month to start) | Build locally; nothing is bought |
| K4 | Pricing | Placeholder plans in config, nothing shown to customers |
| K5 | Licence and terms wording | Drafts only, for sign-off |
