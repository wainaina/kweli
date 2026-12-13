# Plan: single listings, imported 3D models, gated tours and roads

Status: 2026-12-13. **Being built slice by slice on stacked branches, with every default below taken** (see "Decisions taken"). It is written against `main` at
10e8288. Every "today" below was checked in that code.

The four asks, in the user's words: define roads from the tool, make a single listing of a house,
upload digital assets from existing 3D models and lay them out on the site, and require
registration for a full 3D walk-through.

## Build order at a glance

| # | Slice | Depends on | Size |
|---|---|---|---|
| 1 | Single listing: one house, flat or plot | none | M |
| 2 | Unit photos (a gallery per listing, sent to Clik as media) | 1 helps | S |
| 3 | Tour gate: a free preview and a full tour after sign-in | none | M |
| 4 | Tour files from a CDN, with short-lived links | 3 | S |
| 5 | Import a 3D model (GLB) and place it on the site map | none | M |
| 6 | Map model parts to units by hand; show it on listings and in the tour | 5 | M |
| 7 | IFC → GLB conversion in the worker | 5 | S–M |
| 8 | Roads: only the gap the user confirms (see Decision 9) | none | S each |

Slices 1–2, 3–4 and 5–7 are separate tracks and can run in parallel. Slice 8 waits for an answer.

---

## 1. Single-house listings

### Today

- `projects.kind` is `land | apartments | houses | commercial`.
- `plots.property_type` says what a unit is (`house`, `shop`, …).
- `clik.propertyType()` (src/clik.js:118) maps a houses project to Clik's `house`.
- Both onboarding (`src/onboarding.js` `buildProject`) and the staff "add a project" flow
  (`inventory.addProject`) start from a *layout*: rows of plots, a CSV, a stacking plan or drawn
  outlines.
- There is no form for "one house: price or rent, photos, a pin".
- Photos live only on the project's share settings (`projects.share.photo`, one cover). Units have
  none of their own.

### Design: reuse the model, add a source

A single listing is **a project with one unit**. Nothing forks:

- deals, Clik sync, the listing page `/p/:project/:unit`, reports and lettings all work as they do
  today;
- the unit is still a `plots` row.

Add `source: 'single'` to `buildProject` next to `layout`, `csv`, `stack` and `draw`. It takes:

| Field | Becomes |
|---|---|
| title, location, county, description | `projects` row (name = title) |
| pin (lon, lat), optional footprint traced on the map | `center_*`; the plot polygon is the footprint, or a 12 m × 12 m square round the pin (marked as approximate) |
| property type: house / apartment / plot / shop / office | `projects.kind` (houses, apartments, land, commercial) + `plots.property_type` |
| bedrooms, floor area, plot size | `plots.unit_type`, `area_m2`, `size_label` |
| price and/or rent a month and/or a night | `price`, `rent_monthly`, `nightly_rate` (the Clik action follows, as today) |
| agent | `deals.assigned_to` default: a new `projects.agent_id` (staff user) |
| seller (private, never shown) | new `projects.seller` JSON: name, phone, the agency agreement ref |
| photos, optional tour | slice 2; `plots.tour` as today |

**Where the form lives:**

- **Wizard (`public/start.js`):** a fifth choice, "One property", for an agent whose first
  listing is a single house.
- **Staff portal:** "Add a listing" next to "Add a project" (`public/admin.js`), posting to the same
  `/api/admin/projects` with `source: 'single'`.

**On the buyer side:**

- `/p/:project` for a one-unit project redirects to `/p/:project/:unit`.
- `public/app.js` opens straight on the unit panel, not the plot picker.
- The project list shows the house as a card ("3 bedroom house, Kitengela") rather than "1 plot
  available".

**Payment terms:** `deposit_pct`, `booking_fee` and `plans` default to cash only (`[0]`), with no
title fee for a house that already has its title. An owner can edit them afterwards as today.

**Files:**

- `src/onboarding.js`: the `single()` builder and `buildProject`.
- `src/inventory.js`: `addProject` passes it through.
- `src/db.js`: the two columns below.
- `public/start.js` and `public/admin.js`: the forms.
- `public/app.js`: the one-unit view.
- `src/listing-pages.js`: card and title wording.
- `src/sales.js`: the noun is already per kind.

**DB:**

```sql
ALTER TABLE projects ADD COLUMN IF NOT EXISTS agent_id BIGINT;     -- staff_users.id; new leads go to them
ALTER TABLE projects ADD COLUMN IF NOT EXISTS seller TEXT NOT NULL DEFAULT '{}';  -- private: owner selling through the agency
```

**Tests:** `test/onboarding.test.js` and `test/inventory.test.js`:

- a single house builds one project and one plot, with the right kind and property type;
- the polygon falls back to the approximate square, and a traced footprint is used when given;
- rent-only gives a `rent` Clik action;
- the seller never appears in `/api/projects` or on the listing page;
- an enquiry is assigned to `agent_id`;
- `/p/<project>` redirects to the unit.

## 2. Unit photos

### Today

Clik already takes `media` on a listing (photo, tour, plan) when the site is public (see
`clik.siteLinks`), but Kweli has no per-unit photos to send.

### Design

- Add `plots.photos` (JSON `[{ url, caption }]`, up to 20).
- Uploads go through `media.js`: the 5 MB limit, the sniffing, and the same content-addressed
  storage.
- The browser shrinks each photo to 2048 px on the long side first, as captures already do.
- The listing page shows a gallery.
- The share card falls back to the first photo.
- `siteLinks` adds the photos as `kind: 'photo'`.

**Files:**

- `src/db.js`.
- `src/inventory.js` (`updateUnit` takes `photos`).
- `src/app.js` (upload route, `ownerOnly`, rate limit).
- `public/admin-stock.js` (photo picker).
- `public/app.js` and `src/listing-pages.js` (gallery, `og:image`).
- `src/clik.js`.

**DB:** `ALTER TABLE plots ADD COLUMN IF NOT EXISTS photos TEXT NOT NULL DEFAULT '[]';`

**Tests:**

- a non-image is refused;
- more than 20 photos is refused;
- the photos reach the feed item as media when the site is public, and do not when it isn't;
- the listing page carries the first photo as `og:image`.

## 3. Tours: a free preview, and the full tour after a quick sign-in

### Today

- `GET /api/tours/:id` (src/app.js:460) returns the published manifest to anyone, with no rate
  limit.
- The manifest names the file. A splat is a `.sog` served from media: the demo `apartment.sog` is
  8.4 MB. A 360° tour is one JPEG per room.
- Rendering happens on the buyer's phone (Spark/three.js for splats, a sphere for panos), so
  Kweli's cost per viewer is **only the download**. The gate below is about leads and bandwidth,
  not GPU cost.
- Buyers can already sign in with Clik (`src/oidc.js`, `/clik/auth/start?for=buyer`). That makes a
  `customers` row tied to the Clik id and a `buyer_sessions` cookie.
- Live Clik has **no OIDC signing key yet** (`npm run clik:check` reports "Sign in with Clik:
  waiting"). See the risk below.

### Design

**What is free** (no sign-in):

- **360° tours:** the first room, plus the room list as names.
- **Scans:** a **preview file**, a lighter `.sog`, with the first station only.
  - The worker makes it as a second output of the same job: `splat-transform` keeps the
    largest/most opaque splats, about 15% of them, at SH band 0, which is roughly 1–2 MB.
  - Older scans get it by re-running the job's last step, not by refilming.
- **Imported models (slice 6):** a lower LOD GLB (the `gltf-transform simplify` output).

**What needs sign-in:**

- the full-quality tour: all rooms or stations, and the full `.sog`/GLB;
- "Save this home";
- "Book a visit" and "Make an offer". These already exist as forms; signed in, they are
  pre-filled.

**API:**

- `GET /api/tours/:id` returns the preview manifest: `{ …, full: false, rooms: [first], preview: file }`.
- `GET /api/tours/:id/full` needs a buyer session, and answers 401 with `{ signIn: '/clik/auth/start?for=buyer&return=…' }`
  otherwise. It returns the full manifest, with file links signed for 30 minutes (slice 4).
- Both are rate limited per IP: preview 60 a minute, full 20 a minute. The existing `limit()` is
  in-memory, which is fine for the one-process server. Per session, a buyer can open 30 full
  tours a day; more than that is a scraper.
- The gate is a **per-company setting** (`tenants.settings.tourGate`):
  - `off`: everything is free, as today;
  - `full`: the default for new companies;
  - `all`: no preview.

  The default for existing companies is `off`, so nothing changes under them.

**`public/tour.js`:**

- It plays the preview. Locked rooms show with a lock.
- An "See the full tour" bar opens the sign-in and comes back to the same room
  (`return=/tour.html?id=…&room=…`), which `oidc.safePath` already allows.

**The phone sign-in: Clik first, Kweli's own code as the fallback** (Decision 4)

- **Preferred:** Sign in with Clik, which is already built. Clik sends the SMS code, so Kweli pays
  for no SMS and the buyer gets a verified phone.
- **Fallback, while live Clik has no signing key:** Kweli's own one-time code.
  - `POST /api/buyer/code` (limit 3 an hour per phone, 10 an hour per IP) sends a 6-digit code
    through the existing SMS providers (`src/providers.js`, Africa's Talking, simulated in the
    demo).
  - `POST /api/buyer/verify` makes the same `customers` row and `buyer_sessions` cookie the Clik
    path makes.
  - New table:

```sql
CREATE TABLE IF NOT EXISTS buyer_codes (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  code_hash TEXT NOT NULL,                 -- sha256(code + server pepper); never the code
  tries INTEGER NOT NULL DEFAULT 0,        -- 5 wrong tries ends it
  expires_at TIMESTAMPTZ NOT NULL,         -- 10 minutes
  PRIMARY KEY (tenant_id, phone)
);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS phone_verified_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS saved_homes (
  tenant_id TEXT NOT NULL, customer_id BIGINT NOT NULL, plot_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, customer_id, plot_id)
);
```

**What the developer gets as a lead:**

- A buyer who opens a full tour becomes a deal at stage `enquiry`, with source `tour`. This goes
  through the same `sales.enquire` path, so it lands in the staff Leads list, goes to the project's
  agent, and is counted in reports.
- The lead holds the name, the verified phone, the listing and which tour.
- It shows "watched 6 of 9 rooms, 4 min" from a light `events` row per tour session: a start event
  and a heartbeat every 30 s, with no per-frame tracking.
- A saved home is a stronger signal, shown on the lead.
- Repeated views update the one open enquiry rather than making new ones, as `enquire` already
  does.

**Consent:**

- The sign-in screen says, above the button, and it is recorded with `privacy.recordConsent(…, 'tour')`:

  > To see the full tour, confirm your phone number. **{Company}** will see that you viewed this
  > home and may call or text you about it. We don't share your number with anyone else. You can
  > stop messages at any time from your account.

- The tick box is required, as for enquiries today (`mustConsent`).
- Without it the buyer stays on the preview. No number is kept.
- Under the Clik route the same sentence shows before the Clik redirect.
- The privacy notice gets one line naming "tour views" as a reason for contact.
- Under Kenya's Data Protection Act this is consent to direct marketing by the named company only,
  not to Kweli and not to other companies on Kweli. Leads are never pooled across tenants.

**Files:**

- `src/captures.js` (`publicManifest` split into preview and full, `fullManifest`).
- `src/capture-jobs.js` and `worker/pipeline.mjs` (preview output).
- `src/app.js` (routes and limits).
- `src/routes-clik.js` (return to the tour).
- New `src/buyer-auth.js` (codes).
- `src/sales.js` (source `tour`).
- `src/privacy.js`.
- `public/tour.js`, `public/tour.css`, `public/app.js` (Save, prefilled forms).
- `public/account.js` (saved homes).

**Tests:** a new `test/tour-gate.test.js`:

- the preview has no full file;
- `/full` without a session is 401 with a sign-in link;
- `/full` with a session returns signed links;
- the gate `off` serves the full tour to everyone;
- code: wrong 5 times locks; an expired code is refused; codes are rate limited per phone and IP;
  the code is never stored in clear;
- a full view makes one enquiry, and a second view doesn't make another;
- consent is required and recorded;
- the lead lands with the project's agent;
- builtin demo tours keep working.

## 4. Tour files from a CDN

### Today

`media.js` already supports S3-compatible storage with `S3_PUBLIC_URL` in front. Files are
content-addressed under `<tenant>/<sha256>.<ext>`, so they are public but hard to guess. Once a URL
leaks, though, it works for anyone, for ever.

### Design

- Keep previews, photos and logos public and cacheable (`Cache-Control: public, max-age=31536000,
  immutable`; the content address makes that safe).
- Put full-quality tour files under a separate prefix, `private/<tenant>/…`. `/full` hands out
  **signed URLs valid for 30 minutes**:
  - an S3 presigned GET, which `media.js` can already sign with SigV4; or
  - a Cloudflare R2 / CloudFront signed URL when that CDN is in front.
- The local store serves them through `/media/private/…?exp=…&sig=…` with an HMAC, so the demo
  behaves the same.
- Recommended provider: **Cloudflare R2 with its CDN**. Egress is free, which is what matters for a
  file that 10,000 people download. See the costs below.

**Files:** `src/media.js` (`signedUrl`, the private prefix), `src/captures.js`, `src/app.js` (the
local signed route), `.env.example`, and the `docs/capture-pipeline-plan.md` storage note.

**DB:** none.

**Tests:**

- a signed URL works until it expires, then 403;
- a tampered signature gets 403;
- a private file has no public URL;
- the S3 signer matches AWS's published SigV4 test vector (the existing tests already do this for
  PUT).

## 5. Importing a 3D model (glTF/GLB, and IFC through slice 7)

### Today

- The buyer map (`public/app.js`) draws apartments and houses as extruded Cesium polygons from
  `projects.building` and the unit outlines, over Google's photorealistic 3D tiles, with the site
  clipped out.
- There is no way to bring an architect's model in.
- Captures (`src/captures.js`) already have resumable part uploads, review and publish, and a
  worker queue (`capture-jobs.js`) with leases, retries and RunPod or own-Mac workers.

### Design: a model is a capture of kind `model`

Reuse captures rather than add a parallel system. That gives the upload, review/publish, archive,
billing hook and worker queue for free.

- `KINDS` gains `'model'`.
- **Accepted uploads:**
  - `.glb` (binary glTF) directly. This is what SketchUp, Revit (via its glTF exporter or Twinmotion),
    Blender, ArchiCAD and Rhino all export.
  - `.ifc`, converted in slice 7.
  - `.gltf` with separate files is refused with "export as .glb". This avoids accepting a folder.
- **Checks on upload:**
  - The magic bytes `glTF` and version 2.
  - The JSON chunk must parse.
  - Only listed extensions are allowed: `KHR_draco_mesh_compression`, `EXT_meshopt_compression`,
    `KHR_texture_basisu`, `KHR_materials_*`, `KHR_mesh_quantization`.
  - No external URIs.
  - Up to 150 MB raw.
- **Size limits:**
  - The worker optimizes every model with `gltf-transform`: dedup, weld, meshopt compression,
    textures resized to 2048 px max and re-encoded as WebP or KTX2.
  - The **published** file is capped at 40 MB.
  - It also writes a preview LOD of about 5 MB (`simplify` to about 10%, 512 px textures) for slice
    3's gate.
  - Models that don't fit after optimizing fail with the numbers, so staff know to export with fewer
    details.
- **Storage:** the raw upload is kept privately, as phone videos are, and deleted 30 days after
  publishing. The optimized GLB and its preview go to media. The full GLB goes under the private
  prefix if the tour gate is on.

**Placing it on the site (staff, `public/admin-captures.js` plus a new `public/placemodel.js`):**

- The Cesium site map from the wizard (`sitemap.js`) loads the model with `Cesium.Model.fromGltfAsync`.
- Its `modelMatrix` comes from
  `Transforms.headingPitchRollToFixedFrame(position, new HeadingPitchRoll(heading))` × scale.
- The controls are:
  - drag the pin (position);
  - the same yellow turn-handle the wizard uses (heading);
  - a number box for height above ground (default: the project's `elevation`);
  - scale, with "the model is in: metres / centimetres / millimetres / inches" as a choice, since
    that is the usual mistake rather than free scaling.
- The site's outline and unit polygons are drawn over the model so staff can line them up.
- The placement is stored in the capture manifest:

```json
{ "file": "<media url>", "preview": "<media url>", "placement": { "lon": 36.9, "lat": -1.3, "height": 1612.4, "heading": 37.5, "scale": 1, "units": "m" },
  "parts": { "<glTF node name>": "<plot id>" } }
```

**DB:**

- `projects.model` (TEXT, the capture id of the published site model, or ''). A project shows one
  model at a time.
- No new table.

**Files:**

- `src/captures.js` (`model` kind, GLB checks, placement and parts validation).
- `src/capture-jobs.js` (job type `optimize_model`).
- `worker/pipeline.mjs` (the gltf-transform step, with Node packages `@gltf-transform/core`,
  `/functions` and `meshoptimizer`, CPU only).
- `src/db.js`.
- `public/admin-captures.js` and the new `public/placemodel.js`.
- `src/media.js` (`model/gltf-binary` type with sniffing).

**Tests:** `test/captures.test.js`:

- a GLB with the wrong magic is refused;
- a GLB with an external URI is refused;
- an oversized raw file is refused;
- placement out of range (more than 2 km from the project centre, scale out of 0.0001–1000) is
  refused;
- a model publishes and sets `projects.model`;
- archiving it clears `projects.model`.

In `test/capture-jobs.test.js`, the `optimize_model` job uses the fake worker as the splat jobs do.

## 6. Mapping model parts to units, and showing the model to buyers

### Mapping (by hand; automatic reading of rooms is out of scope)

- In `placemodel.js`, staff click a part of the model.
- Cesium's pick returns the glTF node for a `Model` (`picked.detail.node`). **Check this in a spike
  first**: if a model's meshes are merged into one node, mapping is impossible, and the upload must
  say so.
- A side list shows the project's units. Clicking one maps the picked node to that unit, and the
  node turns the unit's status colour.
- Mapping is optional: an unmapped model is still a picture of the development.
- IFC models arrive with one node per `IfcSpace` and element, named by the IFC GlobalId and Name.
  Units are usually the spaces, so a list "IFC spaces → units", matched by name, makes the hand
  mapping quick there. It is suggested, and confirmed by a click.
- The mapping is stored in `manifest.parts`, checked so that each plot id is in the project and no
  unit is mapped twice.

### Public listing page (`public/app.js`)

- When `projects.model` is set, the model replaces the extruded blocks. The site clipping and the
  roads stay.
- Mapped nodes are coloured by status (available, reserved, sold, let) with a `CustomShader` keyed
  by node, or by drawing the unit's existing polygon as a thin translucent overlay. The spike
  decides which one works on phones.
- Clicking a mapped part opens that unit's panel, as clicking a block does today.
- The preview LOD loads first, and the full model loads after sign-in (slice 3) or straight away if
  the gate is off.

### Tour (`public/tour.html` / `tour.js`)

- A new tour kind `model` uses three.js (already a dependency) with `GLTFLoader` and
  `MeshoptDecoder` (and the KTX2 loader if used).
- It is a walk mode at eye height (1.6 m) with the same WASD and double-click-to-move as splat tours,
  plus an orbit view.
- Stations are named camera spots staff set in `placemodel.js`, like splat stations.
- This is the off-plan "full 3D walk-through", gated the same way as scans.

**Files:**

- `public/placemodel.js`.
- `public/app.js`.
- `public/tour.js` and `public/tour.css`.
- `src/captures.js` (parts check).
- `src/listing-pages.js` (the "3D model of the development" label and preview image).

**Tests:**

- parts that name a plot of another project are refused;
- a doubly mapped unit is refused;
- `/api/projects/:id` carries the model link and parts only when published;
- the manifest of a `model` tour passes the tour gate tests from slice 3.

A browser check by hand: the demo project gets a small CC0 GLB in `public/tours/`, so the demo
shows the feature without a real architect's file.

## 7. IFC → GLB conversion

### Where: in the worker, not the browser

The choice is the worker (`worker/pipeline.mjs`, job `convert_ifc`, using
`web-ifc` in Node, then `gltf-transform` as in slice 5). The reasons:

- **Size:** IFC files from Revit or ArchiCAD for a block of flats are commonly 50–300 MB. web-ifc in
  a browser needs several times the file size in memory and often dies on laptops, and on phones
  always. A worker has the RAM and can retry.
- **One pipeline:** the GLB has to go through the worker anyway for optimizing and the preview LOD
  (slice 5). Converting there means one job, one failure path and one set of tests.
- **The upload is the same either way.** Converting in the browser would save an upload only if
  the browser could also optimize, which needs the same heavy step.
- **No new infrastructure:** the queue, the leases and the own-Mac or RunPod workers exist. IFC
  conversion is CPU work, so it runs on the Mac worker or a cheap CPU pod, not a GPU.
- **Against it:** the raw IFC goes to Kweli and is kept privately for 30 days. It may contain the
  architect's full drawings. That is stated on the upload screen, and the raw is deleted after.

**What converts:**

- `IfcSpace` and building elements, as meshes, with names and GlobalIds kept as node names and
  `extras`.
- Materials: simple colours.
- The geo-reference (`IfcMapConversion`), if present, pre-fills the placement. Otherwise staff
  place the model by hand.
- Out of scope: property sets beyond the name, clash data, and 2D drawings.

**Files:** `worker/pipeline.mjs`, `worker/package.json` (`web-ifc` pinned), `worker/Dockerfile`,
`src/capture-jobs.js` (job type), `src/captures.js` (accepts `.ifc` with the `ISO-10303-21` header
check).

**Tests:** a small IFC fixture (a public-domain sample, under 1 MB) converts in the worker test
harness to a GLB with named space nodes. A file without the IFC header is refused at upload.

## 8. Roads

### Today

The drawing tool (`public/drawmap.js`) has a Road mode: click along the middle, double-click to
end, with a width of 2–60 m. But:

- **The centreline is thrown away.** `onboarding.drawn()` buffers each road into rectangles
  (`shapes.bufferLine`) and `projects.roads` stores only those polygons. A road can't be edited or
  re-drawn later.
- **The drawing tool exists only in onboarding** (`public/start.js`). `inventory.updateProject`
  doesn't touch roads, so an existing project's roads can't be changed from the staff portal at all.
- **Roads have no names.** Buyers can't see "Plot 14, on Acacia Close".
- **Plots may overlap roads:** `findOverlaps` checks plots against each other only, and there is no
  road reserve or building line.
- **Only straight segments.** A curve takes many clicks. Bends are joined by stretched rectangles,
  which leaves notches on sharp turns.
- **No link to the site entrance or the public road:** the buyer map doesn't show how to get in,
  and `directions` is text only.

### Candidate gaps (build only what the user says they hit: Decision 9)

| Gap | What it takes | Files | DB |
|---|---|---|---|
| a. Edit roads after setup | Keep the centreline and width (`projects.road_lines` JSON `[{ line, width, name }]`; polygons are still derived). Open the drawing tool from the staff portal on an existing project, with roads and boundary only, since plots are already sold. Audit the change. | `src/db.js`, `src/inventory.js`, `public/admin.js`, `public/drawmap.js`, `src/onboarding.js` | `projects.road_lines` |
| b. Road names | A name per road in the drawing tool. Labels on the buyer map. A unit's frontage is filled from the nearest road ("Fronts Acacia Close"). | `public/drawmap.js`, `public/app.js`, `src/onboarding.js` | in `road_lines` |
| c. Road reserve and plot setbacks | A reserve width per road (default the width) and a building line. Plots that cut into the reserve are refused with their numbers, as overlaps are now. The buyer panel shows the building line. | `public/shapes.js`, `src/onboarding.js`, `public/drawmap.js` | in `road_lines` |
| d. Curved roads | Smooth the centreline (a Catmull–Rom spline through the clicks) and buffer it as one polygon with round joins, instead of stretched rectangles. | `public/shapes.js`, `public/drawmap.js` | none |
| e. Site entrance | A marked entrance point that snaps to the boundary, and a short link to the nearest public road from OpenStreetMap. Drawn on the buyer map, and the "Directions" button routes to the gate rather than the site's centre. | `public/drawmap.js`, `public/app.js`, `src/geocode.js` | `projects.entrance` |

Whichever gap is chosen, (a) is very likely needed underneath it, since keeping the centreline is
what makes the others possible.

**Tests** for each, in `test/onboarding.test.js` and `test/reshape.test.js`:

- the stored centreline round-trips;
- an encroaching plot is refused with its number;
- a spline's polygon stays within width/2 of the line;
- an edit is audited.

---

## Costs

Prices are list prices at the time of writing; check before deciding. KES is at about 129 to the USD.

**Size of one tour or model:**

| Kind | Preview | Full |
|---|---|---|
| 360° tour, 9 rooms, 4096×2048 JPEG at about 1.2 MB | about 1.2 MB (one room) | about 11 MB |
| Phone scan (`.sog`) | 1–2 MB | 8–40 MB (the demo is 8.4 MB) |
| Imported model after optimizing | about 5 MB | 10–40 MB |

**Storage:**

- 20 tours or models a company at about 30 MB is **0.6 GB**.
- On R2 that is about $0.01 a month; on S3, about $0.014.
- Raw uploads kept 30 days are larger: a 3 GB phone video or a 300 MB IFC is $0.05–0.10 for its
  30 days. This is negligible next to bandwidth.

**Bandwidth:** say 5,000 preview views and 1,000 full views a month for a busy project.

| | Volume | R2 with CDN | S3 + CloudFront (Africa, about $0.11/GB) | From the Kweli server |
|---|---|---|---|---|
| Previews | 5,000 × 2 MB = 10 GB | $0 egress | about $1.10 | uses the server's link |
| Full | 1,000 × 25 MB = 25 GB | $0 egress | about $2.75 | 25 GB through one Node process: avoid |
| **Total** | | **≈ $0** (requests: under $0.05) | **≈ $4 a month** | |

The tour gate cuts this mostly by stopping scrapers and casual full downloads. On R2 the cost is
near zero either way, so the gate is about **leads**, not money. Say so to the user.

**IFC conversion:**

- CPU only: a 100 MB IFC is about 1–3 minutes and 2–4 GB RAM.
- On the Mac worker it is free.
- On a RunPod CPU pod (about $0.10–0.20 an hour, billed by the second) it is **under $0.01 a
  model**.
- `gltf-transform` optimizing adds under a minute.

**SMS codes (fallback only):** Africa's Talking is about KES 0.8 a message in Kenya, so 1,000
sign-ins cost about KES 800 (about $6). Sign in with Clik costs Kweli nothing.

## Risks

1. **Sign in with Clik isn't live yet.** Live Clik has no OIDC signing key, so until Clik sets
   `CLIK_OIDC_SIGNING_KEY`, the gate needs the SMS fallback (and an SMS provider account) or stays
   `off`. Mitigation: ship the gate with the setting default `off` for existing companies, and the
   fallback behind it.
2. **Leaked full-tour links.** Signed URLs expire, but a determined user can save the file. The gate
   protects leads and casual copying, not the asset. That is acceptable for listings; say it plainly
   in the staff UI.
3. **Models that can't be mapped.** Many exports merge everything into one mesh. The spike in slice
   6 must confirm node picking. The upload tells staff "export with objects kept separate".
4. **Heavy models on phones.** A 40 MB GLB with large textures can crash mobile Safari. Mitigation:
   the hard cap, KTX2 or WebP textures, the preview LOD first, and a test on a mid-range Android
   before publishing.
5. **Placement errors.** A model in the wrong units or the wrong elevation floats or sinks. The unit
   choice and "snap to ground" (sampling the terrain height at the pin) cover the common cases.
6. **Drawings privacy.** IFC files include more than the buyer should see. Only the converted,
   optimized meshes are published, and the raw file is deleted after 30 days.
7. **Single listings and plan limits.** `billing.js` limits both `projects` and `listings` per
   plan. An agent with 50 single houses has 50 projects and would hit the projects limit long
   before the listings one. See Decision 11.
8. **Consent law.** The tour consent covers the named company only. Pooling tour leads across
   companies would need new consent, and is not planned.
9. **The single-process database.** Upload checks and signed links are cheap, but IFC conversion
   must never run in the web process. It goes through the worker only, as above.

## Decisions for the user (with a recommended default)

1. **Single listing as a one-unit project:** yes, reuse projects and units, not a new "listing"
   type. *Default: yes.*
2. **Who the single-listing form is for:** an agent listing other people's houses (seller details
   kept private), or only a developer's own houses? *Default: both. The seller field is optional.*
3. **What is free in a tour:** the first room or station plus a lighter scan, or nothing without
   sign-in? *Default: preview free, full after sign-in; existing companies stay `off` until they
   switch it on.*
4. **Sign-in method:** Sign in with Clik only (blocked until Clik has a signing key), or Kweli's own
   SMS code as well? *Default: both. Clik when available, the SMS code as the fallback, with an
   Africa's Talking account to set up.*
5. **What a tour view creates for the developer:** an enquiry lead with time watched, or just a
   count? *Default: an enquiry lead (source "tour"), assigned to the listing's agent.*
6. **CDN and storage:** Cloudflare R2 with its CDN, or AWS S3 + CloudFront? *Default: R2, for zero
   egress.* Creating the bucket is the user's own step; Kweli only reads the env vars.
7. **IFC conversion:** in the worker (recommended, reasons in slice 7), or in the browser?
   *Default: the worker.*
8. **Model file limits:** a 150 MB raw upload, a 40 MB published file and a 5 MB preview? *Default:
   yes.*
9. **Roads:** which gap did you actually hit? (a) editing roads after setup, (b) road names, (c)
   road reserves and setbacks, (d) curved roads, or (e) the site entrance. *Default: (a), because it
   is needed under all the others. The rest are built only once named.*
10. **Order:** single listings and photos first, then the tour gate, then 3D models, then roads?
    *Default: yes, as in the table at the top.*
11. **Plan limits for single listings:** should a one-unit project count toward the plan's
    *projects* limit? *Default: no. It counts as one listing only, so agents are billed by
    listings.*

## Decisions taken

The user said to build everything without stopping, so the recommended default was taken for each
decision above. Each can be changed later.

- **1, 2, 10, 11:** as recommended.
- **3:** the gate setting is `tourGate`, and it is `off` for every company until an owner turns it
  on.
- **4:** both sign-in methods. The SMS code uses the existing message providers. Until
  `KWELI_MESSAGES_LIVE` is set, those are simulated.
- **5:** as recommended.
- **6:** the code supports signed private links on the local store and on S3/R2. No bucket was
  created.
- **7:** the worker.
- **8:** as recommended.
- **9: roads.** Building road names, a road reserve that plots must keep out of, and the site
  entrance. Road edits after setup (a) are built underneath them. Curved roads (d) are left out.
