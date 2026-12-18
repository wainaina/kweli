# Kweli UI upgrade plan

Bringing Kweli's public site and back office up to the Clik family UI standard (the `clik-app-ui` skill), with the
same structure as Logistics Hub: one `tokens.css`, a small `ui.js` kit (toast, dialog, skeleton, empty, error) and
shared page shells. Royalty Hub's members app is the reference for "good".

Audit: 2026-12-18, every page at 390×844 (phone) and 1440×900 (desktop), with an axe scan (WCAG 2.2 AA) and the
browser console, on the demo companies (fictional, marked "(test)").

## Where Kweli stands

Kweli starts ahead of Logistics Hub. `styles.css` already opens with a token block (brand, tints worked out from the
company's colour, tone pairs, type and spacing steps, radii, shadows, motion), there is one inline SVG icon set
(`common.js` `icon()`), a skip link, labelled fields, keyboard tabs, skeleton and empty-state classes, a toast, a
staff sidebar that folds and becomes a drawer on a phone, and `prefers-reduced-motion` is honoured. Every company's
brand colour is applied at run time from its settings (`loadBrand()`); `brand.json` only seeds the first demo company.

The gaps are consistency, phone patterns and the "every state" rule.

## Gaps against the standard

| # | Standard | What the audit found | Where |
|---|---|---|---|
| G1 | §2 Tokens, not values | The token block is good, but the later sections (share, stock, reports, messages, filters, photos) use raw hex and `rem` values with fallbacks (`var(--line,#e2e6e1)`). `listing.css` (the shareable `/p/…` pages) and `tour.css` have their own colours and no tokens at all. Super-admin and onboarding override `--brand` in inline `<style>`. | styles.css L392–486, listing.css, tour.css, super.html, start.html, admin.html |
| G2 | §2 Semantic names, dark set | Names differ from the family's (`--card`/`--surface`, `--ink`/`--text`, `--ok`/`--positive`, `--bad`/`--negative`, `--s1..7`/`--space-1..10`). No dark set. | styles.css |
| G3 | §3 Type scale and weights | Root is 15.5 px; steps .86 / 1.15 / 1.45 / 1.9 rem are off the family scale (0.75 / 0.875 / 1 / 1.125 / 1.25 / 1.5 / 2). Weights 550–800 are used; the standard has 400 and 600, 700 only for money hero figures. | styles.css, listing.css |
| G4 | Font: Inter | Inter is named but never loaded, so every page falls back to the system font. Listing pages name only the system font. | all |
| G5 | §4 Never `alert/confirm/prompt` | 25 `confirm()`/`prompt()` calls: cancelling a sale, ending a tenancy, deleting a buyer's details, lost-reason, withdrawing a Clik offer, disconnecting Clik, removing staff, domains, suspending a company, marking invoices paid, voiding, archiving walk-throughs, "Copy this link". | admin*.js, account.js, super.js, start.js, drawmap.js, app.js |
| G6 | §4 Every state | Loading is mostly "Loading…" text; empty columns on the pipeline say "None"; reports show an empty chart with unreadable 10 px axis labels; errors are a toast with no retry. Skeleton and empty classes exist but few pages use them. | admin.js, admin-reports.js, app.js |
| G7 | §5 Components built once | Two toast styles, two status vocabularies (`.badge` uppercase pills and `.pill`), KPI tiles defined three times (admin.html, super.html, reports), table styles in three places, buttons on listing pages separate from the rest. | styles.css, admin.html, super.html, listing.css |
| G8 | §3 Phone | Staff pages: the 14-section drawer is the only navigation on a phone (no bottom bar), wide tables scroll sideways inside cards (Team, invoices, activity, by-type report), KPI grids leave one tile alone on its row. Public site: good map + list, but no sticky primary action on listing pages. | admin, super, listing |
| G9 | §6 Forms | Inputs are 15.5 px, so iOS zooms on focus. Radios and checkboxes inherit `width:100%` and sit centred above their labels (Settings → "Who sees the full walk-throughs"). The consent checkbox's sentence breaks into three columns on listing pages (the label is a flex row). Placeholders inherit `text-transform: uppercase` on the account page ("E.G. SPAB12CD"). Buttons say "Save", "Send", "Add" where the standard wants the outcome. | styles.css, listing.css, account.js |
| G10 | §7 Accessibility (axe) | `color-contrast`: uppercase status badges (green on light green, 3.9:1), the WhatsApp button on listing pages, the listing footer, the share preview host line. `label`: the share-link inputs and the logo file input. `scrollable-region-focusable`: the pipeline board and wide tables. `meta-viewport`: the walk-through page blocks zoom (`maximum-scale=1`). | public and staff |
| G11 | §8 Copy | "Ready Ready to move in" on the house listing (the fact is prefixed with "Ready" twice). Explanations as long sentences under headings (super-admin, settings). | listing-pages.js, super.js |
| G12 | §9 Escaping | Pages render with template strings and `innerHTML` (about 150 sites) through `esc()`. That is safe when every value goes through `esc()`, but nothing enforces it. New kit helpers build DOM nodes and set `textContent`. | public/*.js |
| G13 | §9 Testing | No browser checks at all: `npm test` covers the API only. | — |

## Waves

Every wave is one or more small PRs, each with before/after screenshots, `npm test` green, and the Playwright UI
checks (`npm run ui`) at 390×844 and 1440×900 with an axe scan, a console-error check and committed baselines.
No payment or money logic changes. Customer-facing strings that change are listed in each PR for sign-off.

### Wave 1: foundation and quick wins (PR 1)
- Q1 Playwright UI checks: a deterministic server (`scripts/ui-server.js`: in-memory database, demo seed, fixed
  clock and passwords), every main public and staff screen at both sizes, axe WCAG 2.2 AA, no console errors,
  screenshot baselines, role-based locators. CI runs the same checks on Linux without the screenshot comparison
  (fonts render differently there); baselines are approved on macOS.
- Q2 Load Inter from Kweli itself (no outside call), `font-display: swap`; tabular figures on every amount.
- Q3 Inputs at 16 px (no iOS zoom); radios and checkboxes keep their own size next to their label.
- Q4 Fix the axe findings (G10).
- Q5 Fix the consent label layout and "Ready Ready" (G9, G11).

### Wave 2: tokens, kit and shells (PRs 2–4)
- K1 `public/tokens.css`, loaded first on every page (including listing pages and the walk-through): the family's
  semantic names (`--bg`, `--surface`, `--text`, `--text-muted`, `--border`, `--brand`, `--brand-contrast`,
  `--positive`, `--negative`, `--warning`, `--info`, `--radius-sm/md/lg`, `--space-1..10`, `--shadow-1/2`,
  `--dur-fast/base`, `--ease-out`), the family type scale and weights, and a dark set through
  `prefers-color-scheme`. The company's brand colours still come from its settings (`loadBrand()`, and inline on
  server-rendered listing pages); `--brand-contrast` is worked out so text on the brand stays readable. Old names
  stay as aliases while pages move over, then go. Raw values leave styles.css, listing.css and tour.css.
- K2 `public/ui.js`: `toast()` (one polite live region, stacked, success / error / info), `dialog()` /
  `confirmDialog()` / `promptDialog()` (native `<dialog>`, focus trapped and returned, Escape closes, a bottom sheet
  on a phone, destructive variant), `skeleton()`, `emptyState()`, `errorState()` with Retry. All build DOM nodes and
  set text, never `innerHTML` with data. Every `confirm()` / `prompt()` moves to it (G5).
- K3 Shells: staff shell with a bottom bar on a phone (Pipeline, Follow-ups, Visits, Reports, More → the drawer),
  a page header (title, one line of context, one primary action), and the super-admin moved into the same shell;
  public shell (one header for the map page, account and listing pages; the same demo strip).

### Wave 3: per-page pass (PRs 5–7)
- Public: listing cards and the map side panel; listing detail with a sticky primary action on a phone and
  validation on blur; account sign-in and deal timeline; the walk-through controls.
- Staff: pipeline (real empty states, KPI grid without orphans), follow-ups, visits, arrears, stock, lettings,
  walk-throughs, share, reports (readable charts and an empty state), messages, Clik, settings (sections, radio
  cards), plan, activity. Tables become cards on a phone.
- Platform: onboarding stepper and super-admin.

## Not in scope
- Payment, reservation and money logic (only how amounts are shown).
- The 3D map engine (Cesium) and the splat viewer themselves.
- Wording sign-off: new or changed customer-facing strings are drafts until the owner approves them.
