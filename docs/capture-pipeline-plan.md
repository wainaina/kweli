# Capture pipeline: from drone and phone footage to a 3D listing

Status: 2026-12-11. **Phases 1, 2 and 3 are built.** Phases 4 (drone sites) and 5 (construction
progress) are not.

- Phases 1 and 2: `src/captures.js`, `public/admin-captures.js` (Walk-throughs in the staff portal),
  `test/captures.test.js`.
- Phase 3, 3D scans from a phone video: `src/capture-jobs.js` (job queue with leases, worker keys,
  the worker API), `src/compute.js` (the switch), `worker/` (the worker and its pipeline),
  `test/capture-jobs.test.js`. See `worker/README.md`.

How it differs from the design below:

- **Uploads go through Kweli**, in 2 MB parts with `Content-Range`, resumable after a dropped
  connection. 360° photos are shrunk in the browser first. Phone videos (up to 3 GB) are kept
  privately on the Kweli server, not in media. Direct-to-bucket signed uploads come when Kweli moves
  to S3 storage for raw files.
- **Where scans are processed is a switch** in the super-admin console (3D processing):
  - **Own computers only:** any computer running `worker/capture-worker.mjs` with its own key (today
    the Mac, Apple GPU).
  - **Also rent cloud GPUs:** Kweli starts RunPod machines (REST v2) when scans are waiting, with a
    hard stop time and a cap on machines, and deletes them when idle.

  Workers pull jobs over HTTPS, so a computer behind office internet needs no open ports.
- **The tool chain:**
  - ffmpeg pulls the frames.
  - COLMAP works out the camera positions.
  - Brush trains the scan, using Metal on a Mac and Vulkan in the cloud.
  - splat-transform stands the scan up from the camera path, cleans it and compresses it to `.sog`.

  gsplat and Nerfstudio are not used: Brush runs on the Mac as well as on NVIDIA.
- **Spots, not walkable-area editing:** staff rename, add, remove and reorder the spots buyers jump
  between. The walkable area comes from the camera path.
- **Not done yet:**
  - Deleting raw videos 30 days after publishing.
  - Blurring faces automatically.
  - The cloud image (`worker/Dockerfile`) has not been built or tried on RunPod.

## Why

Kweli can already *show* 3D:

- **Land:** CesiumJS maps with plot shapes draped on the ground and coloured by status. Google's
  photoreal 3D city can be switched on where it exists.
- **Homes:** free-walk gaussian-splat scans (`tour.js`, Spark renderer, `.sog` files) and 360° room
  tours joined by hotspots.

What it cannot do is *make* any of this. Every tour today is a file someone produced by hand and
copied into `public/tours/`. A plot's `tour` column names one of those files. Staff can upload only
images, up to 5 MB each.

So each new listing with 3D needs a developer. The capture pipeline removes that step. A company's
staff, or a capture partner, uploads raw footage. Kweli processes it and puts the result on the
listing for review, then publishes it.

This is the step that turns "3D listings" from a demo into something every tenant can use.

## What the buyer gets

| Capture | Who shoots it | What comes out | Where it shows |
| --- | --- | --- | --- |
| Drone photos of land or an estate | Licensed drone pilot | Orthophoto (an up-to-date, top-down map image) and a textured 3D model of the site | The project map: the new imagery under the plot shapes, the model as 3D tiles |
| Phone or camera video of a home | Agent with a phone | Gaussian splat (free walk-through) | "Walk through it" on the unit |
| 360° camera photos, room by room | Agent with a 360° camera | Panoramas joined by hotspots | "Walk through it" on the unit |
| Repeat drone or splat capture of a site under construction | Pilot or agent, monthly | A dated series of the above | "Progress" on the project, next to the deal's stages on Clik (later phase) |

Two rules hold for every output:

- **Boundaries:** legal plot boundaries come from the survey or registry data the company enters,
  never from the drone imagery. The imagery sits underneath them.
- **Measurements:** splats are for looking, not measuring. Kweli never shows a size taken from a
  splat. Sizes stay the ones staff entered.

## How it works

```
Staff (admin.html)                      Kweli server                         Processing worker (GPU)
-------------------                     ------------                         -----------------------
1. New capture: pick project/unit, kind  -> captures row (status: uploading)
2. Upload files straight to storage      -> signed upload URLs (S3-compatible), per file
3. "Process"                             -> status: queued; job in capture_jobs
                                                                          <- 4. worker claims the job
                                                                             downloads inputs
                                                                             runs WebODM / splat trainer / pano stitch
                                                                             compresses for the web
                                                                             uploads outputs, reports progress
                                         <- 5. job done: outputs + preview -> status: ready_for_review
6. Staff preview, set start position,
   title, rooms; Publish                 -> status: published; listing points at it
7. Buyer opens the listing               <- served from storage / CDN
```

### 1. Uploads

- Raw footage is far too big for the current 5 MB image upload: a land flight is 300 to 1,500 photos
  (2 to 15 GB), and a home video is 1 to 4 GB. Files go **straight from the browser to object
  storage** through short-lived signed URLs, using resumable multipart upload. They never pass
  through the Kweli server.
- Kweli already supports `MEDIA_STORE=s3`. Captures use the same store, under
  `<tenant>/captures/<capture id>/raw/…`.
- The browser checks file types and counts before it uploads anything: JPEG/DNG photos with GPS for
  drone flights, MP4/MOV for video, equirectangular JPEGs for 360° photos. It warns early, for
  example "these photos have no GPS".
- Raw files are deleted 30 days after the capture is published. Outputs are kept.

### 2. Data (Kweli's Postgres, tenant-scoped like every other table)

```sql
captures (
  id, tenant_id, project_id, plot_id NULL,     -- a whole site, or one unit
  kind TEXT,          -- drone_site | splat | pano
  status TEXT,        -- uploading | queued | processing | ready_for_review | published | failed | archived
  title, captured_on DATE, captured_by,        -- who shot it (staff or a named partner)
  raw_prefix, output JSONB,                    -- output: file URLs, bounds, stations, preview image
  error TEXT, created_by, created_at, published_at
)
capture_jobs (
  id, capture_id, step TEXT, attempts INT, claimed_by, claimed_until,
  progress INT, log_tail TEXT, created_at, finished_at
)
```

- `plots.tour` stops naming a static file and points at a published capture. The existing static
  tours move in as captures with `captured_by = 'Kweli demo'`, so old and new tours work the same
  way.
- A project gets `site_capture_id`, the published drone capture shown on its map.
- Every status change is written to `audit_log`.

### 3. The worker

- **Separate from the web server.** It runs on rented GPU machines and never on the Kweli app
  server. It never runs on Supabase Edge Functions either: jobs take minutes to hours and need a GPU.
- **Claiming jobs:** it polls `capture_jobs` and claims a job with a lease (`claimed_until`). If a
  worker dies, the job returns to the queue. After 3 failed attempts the capture is marked `failed`,
  with the error shown to staff in plain words.
- **What it can reach:** its own job queue, and read and write access to the capture folders in
  storage. Nothing else. It holds no Clik keys, no tenant secrets and no database admin rights. It
  talks to Kweli through one narrow API: claim a job, report progress, finish.
- **Steps by kind:**
  - `drone_site`:
    - WebODM / ODM builds the orthophoto, the 3D model and the elevation map.
    - The orthophoto is cut into web map tiles.
    - The 3D model is converted to Cesium 3D Tiles.
    - The output is georeferenced from the photos' GPS, so it lands in the right place on the map.
  - `splat`:
    - Frames are pulled from the video.
    - Camera positions are worked out with COLMAP / GLOMAP.
    - A gaussian splat is trained, using gsplat or Nerfstudio's splatfacto.
    - Stray "floaters" are cleaned off.
    - The result is compressed to `.sog`, the format `tour.js` already plays.
  - `pano`: the photos are checked and resized, and a tile pyramid is made for each room. Staff set
    the hotspots in the review step; no GPU is needed.
- Each job also produces a still preview image for the listing card and the staff list.

### 4. Review before publishing

Nothing goes public automatically. The review screen in the staff portal (a new **Captures**
section in the left menu) lets staff:

- See the result in the same viewer buyers use.
- **Splat:** set the starting position and named stations ("Living room", "Terrace"), and mark the
  walkable area. These are the `stations` and `bounds` that tours already use.
- **360° photos:** place the hotspots between rooms.
- **Drone site:** nudge the imagery's position against the plot shapes, if GPS put it slightly off.
- **Faces and number plates:** the review checklist asks the reviewer to confirm none are visible,
  or to re-shoot. Automatic blurring is a later step.
- Publish, unpublish, or replace with a newer capture.

### 5. Showing it

- **Site imagery and model:** the project map adds the published orthophoto as an imagery layer and
  the model as a 3D tileset, under the existing plot shapes. Where Google 3D city tiles are switched
  on, our own capture takes priority inside the project boundary.
- **Home walk-throughs:** `tour.js` loads a capture's output in place of a static JSON file. The
  viewer code barely changes.
- **Serving:** files are served from storage behind a CDN with long cache times. Outputs are
  addressed by content hash, so a replaced capture never shows stale files.
- **Clik:** when a listing gets a published capture, its media on Clik is updated through the
  listing media API merged into Clik today. A buyer who opens the deal on Clik sees the same
  preview and a link to the walk-through.

## Phases

| Phase | Delivers | Size |
| --- | --- | --- |
| 1. Captures as data | `captures` table, existing static tours moved in, "Captures" section that lists them, `plots.tour` pointing at captures | Small |
| 2. 360° photo tours end to end | Direct-to-storage upload, pano processing (no GPU), hotspot editor, publish | Medium. Proves upload, review and publish without GPU cost |
| 3. Splat pipeline | GPU worker, job queue with leases, video → `.sog`, station editor | Large |
| 4. Drone site pipeline | WebODM step, orthophoto and 3D tiles on the project map, alignment nudge | Large |
| 5. Construction progress | Dated captures per project, side-by-side or slider view, linked to deal stages on Clik | Medium, after 3 and 4 |
| Later | Face and number-plate blurring, capture partner accounts, per-capture billing | |

Phases 1 and 2 need no GPU and no new vendor, so they can start now. Phases 3 and 4 need the
decisions below first.

## Costs to expect (to confirm before phase 3)

These are estimates to check, not quotes:

- **GPU time:** a splat from a 2-minute video is about 20 to 45 minutes on a single modern GPU. A
  500-photo drone site is about 1 to 3 hours on CPU+GPU. Renting on demand and shutting down when
  the queue is empty keeps the cost per capture to a few dollars.
- **Storage:** raw files are the bulk (GBs per capture, deleted after 30 days). Published outputs are
  usually 20 to 150 MB per home and a few hundred MB per site.

## Rules and safety

- **Tenant isolation:** captures are tenant-scoped like everything else, and tests prove one
  company cannot see or process another's.
- **Drone flights:** they are the company's or the pilot's responsibility. Kweli asks for the
  pilot's KCAA operator details on a drone capture and stores them with it, but does not check them.
- **Consent:** people living in a home being scanned must agree. The upload form asks staff to
  confirm it for occupied homes.
- **Licences:** each processing tool's licence (WebODM/ODM, COLMAP, gsplat, Nerfstudio) must allow
  commercial, hosted use. This needs checking before phase 3.
- **Costs and secrets:** no paid processing service and no new vendor without the owner's OK. The
  worker's storage credentials are scoped to the capture folders only.

## Decisions needed

1. **Where the GPU worker runs:**
   - (a) rented cloud GPUs on demand;
   - (b) one machine you own;
   - (c) a hosted splat service (faster to start, but a vendor holds your footage).

   Recommended: (a).
2. **Object storage:** DigitalOcean Spaces (next to the live app) or another S3-compatible store.
3. **Who uploads:**
   - only tenant staff;
   - also named capture partners (drone pilots) with upload-only access to one project.
4. **Billing:** whether processing is included in the Kweli plan or charged per capture.
5. **Where to start:** with phase 1 and 2 (no GPU), as recommended, or go straight to the splat
   pipeline.
