// Captures: the walk-throughs a company uploads, reviews and publishes on its listings.
// See docs/capture-pipeline-plan.md. Phases 1 and 2: captures are records, and 360° photo tours
// go end to end (upload, room links, review, publish). 3D scans and drone sites come later.
//
//   status: uploading -> ready_for_review -> published -> (ready_for_review | archived)
//   plots.tour holds a capture id; buyers only ever see published captures.
//
// Uploads come in parts (Content-Range), so a phone on a weak connection can resume. The browser
// shrinks each photo first; here it is checked to be a real JPEG, 2:1 like every 360° photo, then
// stored with the company's other media.
//
// Phase 3, 3D scans: staff upload a phone video the same way; it is kept privately and a processing
// job is queued (capture-jobs.js). status: uploading -> queued -> processing -> ready_for_review | failed.
//
// 3D models (kind "model", models.js): staff upload an architect's .glb. One that is small enough is checked
// and stored as it is; a bigger one is kept privately and the worker optimizes it (job "model"). Staff then
// place it on the map and may map its parts to units; publishing it shows it on the project's map
// (projects.model) and lets buyers walk through it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db } from './db.js';
import { SalesError } from './sales.js';
import * as media from './media.js';
import * as jobs from './capture-jobs.js';
import * as billing from './billing.js';
import * as models from './models.js';

export const KINDS = ['pano', 'splat', 'model', 'drone_site'];
const MODEL_TYPES = new Set(['model/gltf-binary', 'application/octet-stream', 'application/x-step', 'application/ifc', 'application/x-ifc']);
export const PANO_MAX_BYTES = 25 * 1024 * 1024;
export const PART_MAX_BYTES = 4 * 1024 * 1024;
export const VIDEO_MAX_BYTES = 3 * 1024 * 1024 * 1024;   // a phone video of a home: 1 to 4 minutes
const MAX_OPEN_VIDEOS = 5;   // scans with a stored video not yet published, per company
const VIDEO_TYPES = { 'video/mp4': 'mp4', 'video/quicktime': 'mov' };
const MAX_ROOMS = 30;
const MAX_HOTSPOTS = 12;
const MAX_OPEN_UPLOADS = 20;   // unfinished uploads per company at a time
const TOURS_DIR = path.resolve(import.meta.dirname, '..', 'public', 'tours');
const uploadDir = () => path.resolve(process.env.UPLOAD_DIR || path.join(media.localDir(), '..', 'uploads'));

const text = (v, max) => String(v ?? '').trim().slice(0, max);
const num = (v, lo, hi, name) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi) throw new SalesError(`${name} must be between ${lo} and ${hi}`);
  return Math.round(n * 10) / 10;
};

// ---------------- the demo tours shipped with Kweli ----------------
let builtins = null;
/** public/tours/<id>.json, read once: { id: manifest }. */
export function builtinTours() {
  if (builtins) return builtins;
  builtins = {};
  for (const f of fs.existsSync(TOURS_DIR) ? fs.readdirSync(TOURS_DIR) : []) {
    if (!f.endsWith('.json')) continue;
    const m = JSON.parse(fs.readFileSync(path.join(TOURS_DIR, f), 'utf8'));
    builtins[m.id] = m;
  }
  return builtins;
}

/** Give a company a capture record for each demo tour its listings use, so every tour is a capture. */
export async function ensureBuiltins(tenantId) {
  const ids = Object.keys(builtinTours());
  if (!ids.length) return;
  const used = await db.all(`SELECT DISTINCT tour FROM plots WHERE tenant_id = ? AND tour IN (${ids.map(() => '?').join(', ')})
    AND NOT EXISTS (SELECT 1 FROM captures c WHERE c.tenant_id = plots.tenant_id AND c.id = plots.tour) ORDER BY tour`, [tenantId, ...ids]);
  if (!used.length) return;
  // One statement, so every demo tour gets the same time and lists in a stable order (by id) even when two
  // requests add them at once.
  const rows = used.map(({ tour }) => builtinTours()[tour]);
  await db.run(`INSERT INTO captures (tenant_id, id, kind, status, source, title, scope, captured_by, manifest, published_at, published_by, created_by)
    VALUES ${rows.map(() => "(?, ?, ?, 'published', 'builtin', ?, ?, 'Kweli demo', ?, now(), 'Kweli', 'Kweli')").join(', ')} ON CONFLICT DO NOTHING`,
  rows.flatMap((m) => [tenantId, m.id, m.kind, m.title, m.scope === 'unit' ? 'unit' : 'show', JSON.stringify(m)]));
}

// ---------------- reading ----------------
function shape(c, usedBy = []) {
  const m = JSON.parse(c.manifest || '{}');
  const rooms = m.rooms || [];
  return {
    id: c.id, kind: c.kind, status: c.status, source: c.source, title: c.title, scope: c.scope, projectId: c.project_id || '',
    capturedBy: c.captured_by, capturedOn: c.captured_on ? new Date(c.captured_on).toISOString().slice(0, 10) : '',
    createdBy: c.created_by, createdAt: c.created_at, updatedAt: c.updated_at, publishedAt: c.published_at, publishedBy: c.published_by,
    checks: JSON.parse(c.checks || '{}'),
    preview: media.signRefs({ preview: m.preview || rooms[0]?.file || '' }, { tenantId: c.tenant_id }).preview,
    rooms: rooms.length, stations: (m.stations || []).length,
    usedBy,
  };
}

async function usage(tenantId, ids) {
  if (!ids.length) return {};
  const rows = await db.all(`SELECT id, number, tour, project_id FROM plots WHERE tenant_id = ? AND tour IN (${ids.map(() => '?').join(', ')}) ORDER BY number`, [tenantId, ...ids]);
  const out = {};
  for (const r of rows) (out[r.tour] ||= []).push({ id: r.id, number: r.number, projectId: r.project_id });
  return out;
}

export async function list(tenantId) {
  await ensureBuiltins(tenantId);
  const rows = await db.all("SELECT * FROM captures WHERE tenant_id = ? AND status <> 'archived' ORDER BY (source = 'builtin'), updated_at DESC, id", [tenantId]);
  const used = await usage(tenantId, rows.map((r) => r.id));
  return rows.map((r) => shape(r, used[r.id] || []));
}

async function row(tenantId, id) {
  const c = await db.get('SELECT * FROM captures WHERE tenant_id = ? AND id = ?', [tenantId, String(id ?? '')]);
  if (!c) throw new SalesError('Walk-through not found', 404);
  return c;
}

/** One capture for staff: its summary, what tour.html plays, and the units that could use it. */
export async function get(tenantId, id) {
  await ensureBuiltins(tenantId);
  const c = await row(tenantId, id);
  const used = await usage(tenantId, [c.id]);
  const units = await db.all(`SELECT id, number, unit_type, floor, status, tour FROM plots WHERE tenant_id = ? ${c.project_id ? 'AND project_id = ?' : ''} ORDER BY floor NULLS FIRST, number`,
    c.project_id ? [tenantId, c.project_id] : [tenantId]);
  return { capture: shape(c, used[c.id] || []), manifest: media.signRefs(manifestOf(c), { tenantId }), units: c.project_id ? units : [],
    job: (c.kind === 'splat' || c.kind === 'model') && c.source !== 'builtin' ? await jobs.latest(tenantId, c.id) : null };
}

/** What tour.html plays. Uploaded captures are put together here from the record. */
function manifestOf(c) {
  const m = JSON.parse(c.manifest || '{}');
  if (c.source === 'builtin') return m;
  return {
    ...m, id: c.id, kind: c.kind, title: c.title || 'Walk-through', scope: c.scope,
    capture: c.kind === 'pano' ? 'Real 360° photographs, not a computer rendering' : c.kind === 'model' ? 'The architect\'s 3D model: how it is designed, not a photograph' : 'Real 3D capture',
    credit: c.captured_by ? `${c.kind === 'pano' ? 'Photos' : c.kind === 'model' ? 'Model' : 'Filmed by'}: ${c.captured_by}${c.captured_on ? `, ${new Date(c.captured_on).toISOString().slice(0, 10)}` : ''}` : '',
  };
}

/** For buyers: a published capture only. */
export async function publicManifest(tenantId, id) {
  return manifestOf(await publishedRow(tenantId, id));
}
export async function publishedRow(tenantId, id) {
  await ensureBuiltins(tenantId);
  const c = await db.get("SELECT * FROM captures WHERE tenant_id = ? AND id = ? AND status = 'published'", [tenantId, String(id ?? '')]);
  if (!c) throw new SalesError('No walk-through for this listing yet', 404);
  return c;
}

export const GATES = ['off', 'full', 'all'];
/**
 * The free part of a tour, when the full tour needs a sign-in:
 *   360° photos  the first room; the other rooms are listed by name, locked, with no picture
 *   3D scan      the light copy (lite: fewer colours, made by the worker) from the first spot only;
 *                none for scans made before it existed: then only the picture
 *   gate 'all'   nothing but the title and the picture
 * Nothing in the preview links to the full files.
 */
export function previewOf(m, gate) {
  const locked = (names) => names.filter(Boolean);
  const base = { id: m.id, kind: m.kind, title: m.title, scope: m.scope, capture: m.capture, credit: m.credit, preview: m.preview || m.rooms?.[0]?.file || '', full: false, gate };
  const names = m.kind === 'pano' ? (m.rooms || []).map((r) => r.name) : (m.stations || []).map((st) => st.name);
  if (gate === 'all') return { ...base, locked: locked(names) };
  if (m.kind === 'pano') {
    const first = m.rooms?.[0];
    return { ...base, rooms: first ? [{ ...first, hotspots: [] }] : [], locked: locked(names.slice(1)) };
  }
  if (m.kind === 'model') {
    // The light copy if the worker made one; else no model until they sign in (the map keeps its blocks).
    const { file, lod, lodTree, tree, fileBytes, upload, nodes, stations, ...view } = m;
    return { ...view, ...base, ...(lod && { file: lod, tree: lodTree || null }), stations: (stations || []).slice(0, 1), locked: locked(names.slice(1)) };
  }
  if (m.kind === 'splat') {
    const { file, lite, scanBytes, liteBytes, stations, ...view } = m;
    return { ...view, ...base, ...(lite && { file: lite }), stations: (stations || []).slice(0, 1), locked: locked(names.slice(1)) };
  }
  return { ...base, locked: locked(names) };
}

/**
 * What a buyer gets of a tour: everything when the company's gate is off or they are signed in, else the
 * preview. full: true says they got all of it.
 */
export async function forBuyer(tenant, id, { signedIn = false } = {}) {
  const m = manifestOf(await publishedRow(tenant.id, id));
  const gate = GATES.includes(tenant.tour_gate) ? tenant.tour_gate : 'off';
  if (gate === 'off' || signedIn) {
    const { lite, liteBytes, lod, lodTree, upload, nodes, ...rest } = m;
    return media.signRefs({ ...rest, full: true, gate }, { tenantId: tenant.id });
  }
  return media.signRefs(previewOf(m, gate), { tenantId: tenant.id });
}

// ---------------- writing ----------------
async function projectOf(tenantId, projectId) {
  const id = text(projectId, 80);
  if (!id) return '';
  const p = await db.get('SELECT id FROM projects WHERE tenant_id = ? AND id = ?', [tenantId, id]);
  if (!p) throw new SalesError('Project not found', 404);
  return p.id;
}

export async function create(tenantId, body, actor) {
  const kind = text(body?.kind, 20) || 'pano';
  if (!['pano', 'splat', 'model'].includes(kind)) throw new SalesError('Drone captures are not open yet: start with 360° photos, a 3D scan or a 3D model');
  const title = text(body?.title, 120);
  if (!title) throw new SalesError('Give the walk-through a name, for example "3-bedroom show flat"');
  const id = 'cap_' + crypto.randomBytes(8).toString('hex');
  await db.run(`INSERT INTO captures (tenant_id, id, project_id, kind, status, title, scope, captured_by, manifest, created_by)
    VALUES (?, ?, ?, ?, 'uploading', ?, ?, ?, ?, ?)`,
  [tenantId, id, await projectOf(tenantId, body?.projectId), kind, title, body?.scope === 'unit' ? 'unit' : 'show', text(body?.capturedBy, 120),
    JSON.stringify(kind === 'pano' ? { rooms: [] } : {}), text(actor, 200)]);
  return get(tenantId, id);
}

function editable(c) {
  if (c.source === 'builtin') throw new SalesError('This demo walk-through can be used but not changed');
  if (c.status === 'archived') throw new SalesError('This walk-through is archived');
}

/** Check the rooms a staff member put together; returns the clean list. */
export function checkRooms(tenantId, rooms) {
  if (!Array.isArray(rooms)) throw new SalesError('rooms must be a list');
  if (rooms.length > MAX_ROOMS) throw new SalesError(`Up to ${MAX_ROOMS} rooms`);
  const clean = rooms.map((r, i) => {
    const name = text(r?.name, 60);
    if (!name) throw new SalesError(`Room ${i + 1} needs a name`);
    const file = media.refOf(String(r?.file || ''));
    if (!media.ownsUrl(tenantId, file, { allowPrivate: true }) || !/\.jpg$/.test(file)) throw new SalesError(`Room "${name}": the photo must be one uploaded here`);
    return { name, file, startYaw: num(r?.startYaw ?? 0, -180, 180, 'The starting direction'), hotspots: Array.isArray(r?.hotspots) ? r.hotspots : [] };
  });
  const names = new Set();
  for (const r of clean) {
    if (names.has(r.name.toLowerCase())) throw new SalesError(`Two rooms are called "${r.name}": give each its own name`);
    names.add(r.name.toLowerCase());
  }
  for (const r of clean) {
    if (r.hotspots.length > MAX_HOTSPOTS) throw new SalesError(`Room "${r.name}": up to ${MAX_HOTSPOTS} links`);
    r.hotspots = r.hotspots.map((h) => {
      const to = clean.find((x) => x.name === text(h?.to, 60));
      if (!to || to.name === r.name) throw new SalesError(`Room "${r.name}": a link goes to a room that isn't in this walk-through`);
      return { to: to.name, label: text(h?.label, 60) || to.name, yaw: num(h?.yaw, -180, 180, 'A link\'s direction'), pitch: num(h?.pitch ?? -10, -85, 85, 'A link\'s height') };
    });
  }
  return clean;
}

export async function update(tenantId, id, body) {
  const c = await row(tenantId, id);
  editable(c);
  const m = JSON.parse(c.manifest || '{}');
  const set = {};
  if (body?.title !== undefined) {
    set.title = text(body.title, 120);
    if (!set.title) throw new SalesError('The walk-through needs a name');
  }
  if (body?.scope !== undefined) set.scope = body.scope === 'unit' ? 'unit' : 'show';
  if (body?.capturedBy !== undefined) set.captured_by = text(body.capturedBy, 120);
  if (body?.capturedOn !== undefined) {
    const d = text(body.capturedOn, 10);
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new SalesError('The date should look like 2026-12-11');
    set.captured_on = d || null;
  }
  if (body?.projectId !== undefined) {
    const used = await usage(tenantId, [c.id]);
    if (used[c.id]?.length) throw new SalesError('Take it off its listings before moving it to another project');
    set.project_id = await projectOf(tenantId, body.projectId);
    if (c.kind === 'model' && set.project_id !== c.project_id) {
      // Its position and units belong to the old project.
      if (c.status === 'published') throw new SalesError('Take the model back to review before moving it to another project');
      delete m.placement;
      delete m.parts;
      set.manifest = JSON.stringify(m);
    }
  }
  if (body?.stations !== undefined) {
    if (c.kind !== 'splat' || !m.file) throw new SalesError('Spots can be set once the 3D scan is ready');
    Object.assign(m, jobs.checkScanManifest({ ...m, stations: body.stations }, { forStaff: true }));
    set.manifest = JSON.stringify(m);
  }
  if (c.kind === 'model' && (body?.placement !== undefined || body?.parts !== undefined || body?.modelStations !== undefined)) {
    const projectId = set.project_id ?? c.project_id;
    if (!projectId) throw new SalesError('Pick the project the model belongs to first');
    if (!m.file && body?.placement !== undefined) throw new SalesError('Wait for the model to be ready');
    const project = await db.get('SELECT center_lat, center_lon, elevation FROM projects WHERE tenant_id = ? AND id = ?', [tenantId, projectId]);
    if (body.placement !== undefined) m.placement = models.checkPlacement(body.placement, project);
    if (body.parts !== undefined) {
      const plots = (await db.all('SELECT id FROM plots WHERE tenant_id = ? AND project_id = ?', [tenantId, projectId])).map((x) => x.id);
      m.parts = models.checkParts(body.parts, m.nodes, plots);
    }
    if (body.modelStations !== undefined) m.stations = models.checkStations(body.modelStations);
    set.manifest = JSON.stringify(m);
  }
  if (body?.rooms !== undefined) {
    if (c.kind !== 'pano') throw new SalesError('Rooms are for 360° photo tours');
    m.rooms = checkRooms(tenantId, body.rooms);
    if (c.status === 'published' && !m.rooms.length) throw new SalesError('A published walk-through needs at least one room');
    set.manifest = JSON.stringify(m);
    if (c.status === 'uploading' && m.rooms.length) set.status = 'ready_for_review';
  }
  const cols = Object.keys(set);
  if (cols.length) {
    await db.run(`UPDATE captures SET ${cols.map((k) => `${k} = ?`).join(', ')}, updated_at = now() WHERE tenant_id = ? AND id = ?`,
      [...cols.map((k) => set[k]), tenantId, c.id]);
  }
  return get(tenantId, c.id);
}

/** Publish after the reviewer confirms what only a person can check. */
export async function publish(tenantId, id, body, actor) {
  const c = await row(tenantId, id);
  editable(c);
  const m = JSON.parse(c.manifest || '{}');
  if (c.kind === 'pano' && !m.rooms?.length) throw new SalesError('Add at least one 360° photo first');
  if (c.kind === 'splat' && (!m.file || !['ready_for_review', 'published'].includes(c.status))) throw new SalesError('Wait for the 3D scan to be ready');
  if (c.kind === 'model') {
    if (!m.file || !['ready_for_review', 'published'].includes(c.status)) throw new SalesError('Wait for the model to be ready');
    if (!c.project_id) throw new SalesError('Pick the project the model belongs to first');
    if (!m.placement) throw new SalesError('Place the model on the map first');
  }
  if (body?.noFacesOrPlates !== true) throw new SalesError('Confirm that no faces or number plates can be seen');
  if (body?.occupantsAgreed !== true) throw new SalesError('Confirm that anyone living there agreed to the photos (or that it is empty)');
  const checks = { noFacesOrPlates: true, occupantsAgreed: true, by: text(actor, 200), at: new Date().toISOString() };
  if (c.kind === 'splat') delete m.video;
  await db.run("UPDATE captures SET status = 'published', checks = ?, manifest = ?, published_at = now(), published_by = ?, updated_at = now() WHERE tenant_id = ? AND id = ?",
    [JSON.stringify(checks), JSON.stringify(m), text(actor, 200), tenantId, c.id]);
  // The scan or model is what buyers see; the raw upload isn't needed any more.
  if (c.kind === 'splat' || c.kind === 'model') await fs.promises.rm(jobs.rawVideo(tenantId, c.id), { force: true });
  // A project shows one model at a time: the newest published (taking it down falls back to the one before, see fallBackModel).
  if (c.kind === 'model') {
    await db.run('UPDATE projects SET model = ? WHERE tenant_id = ? AND id = ?', [c.id, tenantId, c.project_id]);
    // The model it replaces goes back to review, so staff see which one buyers get. A demo model shipped with
    // Kweli can't be reviewed or published again, so it stays published (a unit may still use it as its tour).
    await db.run(`UPDATE captures SET status = 'ready_for_review', updated_at = now()
      WHERE tenant_id = ? AND kind = 'model' AND project_id = ? AND id <> ? AND status = 'published' AND source <> 'builtin'`, [tenantId, c.project_id, c.id]);
  }
  return get(tenantId, c.id);
}

/** A project whose model was taken down shows its newest other published model (a shipped demo one too), or none. */
async function fallBackModel(tenantId, id) {
  await db.run(`UPDATE projects p SET model = COALESCE((SELECT c.id FROM captures c WHERE c.tenant_id = p.tenant_id AND c.project_id = p.id
      AND c.kind = 'model' AND c.status = 'published' AND c.id <> ? ORDER BY c.published_at DESC NULLS LAST, c.id LIMIT 1), '')
    WHERE p.tenant_id = ? AND p.model = ?`, [id, tenantId, id]);
}

/** Back to review. Not while listings show it: buyers would meet a broken button. */
export async function unpublish(tenantId, id) {
  const c = await row(tenantId, id);
  editable(c);
  const used = (await usage(tenantId, [c.id]))[c.id] || [];
  if (used.length) throw new SalesError(`${used.length} listing${used.length > 1 ? 's show' : ' shows'} it: take it off ${used.length > 1 ? 'them' : 'it'} first`);
  await db.run("UPDATE captures SET status = 'ready_for_review', updated_at = now() WHERE tenant_id = ? AND id = ? AND status = 'published'", [tenantId, c.id]);
  await fallBackModel(tenantId, c.id);
  return get(tenantId, c.id);
}

export async function archive(tenantId, id) {
  const c = await row(tenantId, id);
  editable(c);
  const used = (await usage(tenantId, [c.id]))[c.id] || [];
  if (used.length) throw new SalesError('Take it off its listings first');
  await jobs.cancelOpen(tenantId, c.id);
  await db.run("UPDATE captures SET status = 'archived', updated_at = now() WHERE tenant_id = ? AND id = ?", [tenantId, c.id]);
  await fallBackModel(tenantId, c.id);
  await fs.promises.rm(jobs.rawVideo(tenantId, c.id), { force: true });
  return { ok: true };
}

/** Process the uploaded video again (after a failure). */
export async function retry(tenantId, id) {
  const c = await row(tenantId, id);
  editable(c);
  if (c.kind !== 'splat' && c.kind !== 'model') throw new SalesError('Only 3D scans and models are processed');
  if (c.status !== 'failed') throw new SalesError(['queued', 'processing'].includes(c.status) ? 'It is already being processed' : 'There is nothing to try again');
  if (!fs.existsSync(jobs.rawVideo(tenantId, c.id))) throw new SalesError(c.kind === 'model' ? 'Upload the model again' : 'Upload the video again');
  await jobs.enqueue(tenantId, c.id, c.kind === 'model' ? (JSON.parse(c.manifest || '{}').upload?.format === 'ifc' ? 'ifc' : 'model') : 'splat');
  return get(tenantId, c.id);
}

/** Show it on exactly these units of its project (and take it off the others that showed it). */
export async function assign(tenantId, id, plotIds) {
  const c = await row(tenantId, id);
  if (c.status !== 'published') throw new SalesError('Publish it before showing it on listings');
  if (!c.project_id) throw new SalesError('Pick the project it belongs to first');
  if (!Array.isArray(plotIds) || plotIds.length > 500) throw new SalesError('plotIds must be a list');
  const ids = [...new Set(plotIds.map((x) => String(x)))];
  if (ids.length) {
    const found = await db.all(`SELECT id FROM plots WHERE tenant_id = ? AND project_id = ? AND id IN (${ids.map(() => '?').join(', ')})`, [tenantId, c.project_id, ...ids]);
    if (found.length !== ids.length) throw new SalesError('Some of those listings are not in this project');
    await db.run(`UPDATE plots SET tour = ? WHERE tenant_id = ? AND id IN (${ids.map(() => '?').join(', ')})`, [c.id, tenantId, ...ids]);
  }
  await db.run(`UPDATE plots SET tour = '' WHERE tenant_id = ? AND tour = ? ${ids.length ? `AND id NOT IN (${ids.map(() => '?').join(', ')})` : ''}`, [tenantId, c.id, ...ids]);
  return get(tenantId, c.id);
}

// ---------------- uploads in parts ----------------
/** Width and height from a JPEG's frame header, or null. */
export function jpegSize(buf) {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
}

const partFile = (tenantId, captureId, uploadId) => path.join(uploadDir(), tenantId, `${captureId}-${uploadId}.part`);
function checkIds(captureId, uploadId) {
  if (!/^cap_[0-9a-f]{16}$/.test(captureId) || !/^[a-z0-9]{16,40}$/.test(uploadId)) throw new SalesError('Bad upload id');
}

/** How much of an upload has arrived, so the browser can carry on from there. */
export async function received(tenantId, captureId, uploadId) {
  checkIds(captureId, uploadId);
  const st = await fs.promises.stat(partFile(tenantId, captureId, uploadId)).catch(() => null);
  return { received: st ? st.size : 0 };
}

/**
 * Take one part of a 360° photo. range: { start, end, total } from Content-Range (bytes start-end/total).
 * The last part finishes the upload: returns { done: true, url } after the photo is checked and stored.
 */
export async function putPart(tenantId, captureId, uploadId, buf, range, contentType, actor) {
  checkIds(captureId, uploadId);
  const c = await row(tenantId, captureId);
  editable(c);
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  const video = c.kind === 'splat';
  const model = c.kind === 'model';
  if (c.kind !== 'pano' && !video && !model) throw new SalesError('This kind of walk-through is set up by Kweli for now');
  if (model) return putModelPart(tenantId, c, uploadId, buf, range, type);
  if (video && !VIDEO_TYPES[type]) throw new SalesError('Upload the video as MP4 or MOV, straight from the phone');
  if (!video && type !== 'image/jpeg') throw new SalesError('Upload 360° photos as JPEG');
  const { start, end, total } = range || {};
  if (![start, end, total].every(Number.isInteger) || start < 0 || end < start || end >= total) throw new SalesError('Send a Content-Range header: bytes start-end/total');
  if (!video && total > PANO_MAX_BYTES) throw new SalesError(`A 360° photo can be up to ${PANO_MAX_BYTES / 1048576} MB`);
  if (video && ['queued', 'processing'].includes(c.status) && start === 0) throw new SalesError('This video is being processed: wait for it, or archive this scan and start again');
  if (video && c.status === 'published') throw new SalesError('This scan is published: take it off its listings and back to review before filming it again');
  if (video && start === 0) {
    // Raw videos are big: a few waiting per company at a time, and they count against the plan's storage.
    const open = (await db.get(`SELECT count(*)::int AS n FROM captures WHERE tenant_id = ? AND kind = 'splat' AND id <> ?
      AND status IN ('queued', 'processing', 'failed', 'ready_for_review') AND manifest LIKE '%"video"%'`, [tenantId, c.id])).n;
    if (open >= MAX_OPEN_VIDEOS) throw new SalesError(`${open} scans are waiting to be processed or reviewed: publish or archive some first`, 429);
    await billing.check(tenantId, 'media_mb', total / 1048576);
  }
  if (video && total > VIDEO_MAX_BYTES) throw new SalesError(`A video can be up to ${VIDEO_MAX_BYTES / 1073741824} GB: 1 to 4 minutes is plenty`);
  if (!Buffer.isBuffer(buf) || buf.length !== end - start + 1) throw new SalesError('The part is not the size its range says');
  const file = partFile(tenantId, captureId, uploadId);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const have = (await fs.promises.stat(file).catch(() => null))?.size || 0;
  if (start === 0 && have === 0) await makeRoom(path.dirname(file));
  if (start !== have) throw Object.assign(new SalesError(`Expected the part starting at byte ${have}`, 409), { received: have });
  await fs.promises.appendFile(file, buf);
  if (end + 1 < total) return { done: false, received: end + 1 };
  if (video) return finishVideo(tenantId, c, file, total);

  const whole = await fs.promises.readFile(file);
  await fs.promises.rm(file, { force: true });
  if (whole.length !== total) throw new SalesError('The upload came out the wrong size: try again');
  const size = jpegSize(whole);
  if (!size || !media.sniff(whole, 'image/jpeg')) throw new SalesError("That file isn't a JPEG photo");
  if (Math.abs(size.width / size.height - 2) > 0.03) throw new SalesError("That isn't a 360° photo: it should be twice as wide as it is tall");
  if (size.width < 2000) throw new SalesError('That 360° photo is too small: use one at least 2000 pixels wide');
  // With private tours on, room photos are kept private (the first room of a gated tour is signed for anyone).
  const stored = await media.put(tenantId, whole, 'image/jpeg', actor, { maxBytes: PANO_MAX_BYTES, private: media.privateTours() });
  return { done: true, url: media.signedUrl(stored.url, { tenantId }), key: stored.key, width: size.width, height: size.height };
}

/** A 3D model arrives in parts like a video; the first part says whether it is a .glb (or an IFC). */
async function putModelPart(tenantId, c, uploadId, buf, range, type) {
  if (!MODEL_TYPES.has(type)) throw new SalesError('Upload the model as a .glb file');
  const { start, end, total } = range || {};
  if (![start, end, total].every(Number.isInteger) || start < 0 || end < start || end >= total) throw new SalesError('Send a Content-Range header: bytes start-end/total');
  if (['queued', 'processing'].includes(c.status) && start === 0) throw new SalesError('This model is being processed: wait for it, or archive it and start again');
  if (c.status === 'published') throw new SalesError('This model is published: take it back to review before replacing it');
  if (!Buffer.isBuffer(buf) || buf.length !== end - start + 1) throw new SalesError('The part is not the size its range says');
  // Every part carries the whole size: it must stay what the first part said, and under the limit.
  // Every part carries the whole size: it must stay what the first part said, and under the limit for its format.
  if (total > models.IFC_MAX_BYTES) throw new SalesError(`A model can be up to ${models.GLB_MAX_BYTES / 1048576} MB as .glb, ${models.IFC_MAX_BYTES / 1048576} MB as IFC`);
  const sizeFile = `${partFile(tenantId, c.id, uploadId)}.size`;
  let format;
  if (start > 0) {
    const said = await fs.promises.readFile(sizeFile, 'utf8').catch(() => '');
    const [n, f] = said.split(' ');
    if (Number(n) !== total) throw new SalesError('The parts of this upload disagree about its size: start the upload again');
    format = f === 'ifc' ? 'ifc' : 'glb';
  } else {
    format = models.isIfc(buf) ? 'ifc' : 'glb';
    if (format === 'glb' && !models.isGlb(buf)) throw new SalesError('That isn\'t a .glb or .ifc file. Export the model as binary glTF (.glb) or IFC');
    if (format === 'glb' && total > models.GLB_MAX_BYTES) throw new SalesError(`A .glb model can be up to ${models.GLB_MAX_BYTES / 1048576} MB: export with fewer details`);
    // Big models wait as raw files: a few per company at a time, as for videos.
    if (format === 'ifc' || total > models.PUBLISHED_MAX_BYTES) {
      const open = (await db.get(`SELECT count(*)::int AS n FROM captures WHERE tenant_id = ? AND kind = 'model' AND id <> ?
        AND status IN ('queued', 'processing', 'failed') AND manifest LIKE '%"upload"%'`, [tenantId, c.id])).n;
      if (open >= MAX_OPEN_VIDEOS) throw new SalesError(`${open} models are waiting to be processed or failed: publish or archive some first`, 429);
    }
    await billing.check(tenantId, 'media_mb', total / 1048576);
  }
  const file = partFile(tenantId, c.id, uploadId);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const have = (await fs.promises.stat(file).catch(() => null))?.size || 0;
  if (start === 0 && have === 0) {
    await makeRoom(path.dirname(file));
    await fs.promises.writeFile(sizeFile, `${total} ${format}`);
  }
  if (start !== have) throw Object.assign(new SalesError(`Expected the part starting at byte ${have}`, 409), { received: have });
  await fs.promises.appendFile(file, buf);
  if (end + 1 < total) return { done: false, received: end + 1 };
  await fs.promises.rm(sizeFile, { force: true });
  return format === 'ifc' ? finishIfc(tenantId, c, file, total) : finishModel(tenantId, c, file, total);
}

/**
 * A whole model arrived. Small enough: checked and stored as it is (private when private tours are on).
 * Too big for buyers' phones: checked, kept privately, and the worker optimizes it.
 */
async function finishModel(tenantId, c, file, total) {
  const whole = await fs.promises.readFile(file);
  if (whole.length !== total) {
    await fs.promises.rm(file, { force: true });
    throw new SalesError('The upload came out the wrong size: try again');
  }
  let checked;
  try {
    checked = models.checkGlb(whole);
  } catch (e) {
    await fs.promises.rm(file, { force: true });
    throw e;
  }
  const m = JSON.parse(c.manifest || '{}');
  // A new version keeps the mappings of parts that still have the same names; its position and spots stay.
  const kept = Object.entries(m.parts || {}).filter(([n]) => checked.nodes.includes(n));
  if (kept.length) m.parts = Object.fromEntries(kept);
  else delete m.parts;
  m.nodes = checked.nodes;
  m.tree = checked.tree;
  delete m.lodTree;
  const old = [m.file, m.lod];
  m.upload = { format: 'glb', bytes: total, at: new Date().toISOString() };
  if (total <= models.PUBLISHED_MAX_BYTES) {
    await fs.promises.rm(file, { force: true });
    const stored = await media.put(tenantId, whole, 'model/gltf-binary', 'upload', { maxBytes: models.PUBLISHED_MAX_BYTES, private: media.privateTours() });
    Object.assign(m, { file: stored.url, fileBytes: total });
    delete m.lod;
    await db.run("UPDATE captures SET manifest = ?, status = 'ready_for_review', updated_at = now() WHERE tenant_id = ? AND id = ?", [JSON.stringify(m), tenantId, c.id]);
    for (const u of old) if (u && u !== stored.url) await media.removeByUrl(tenantId, u);
    // A bigger file (or an IFC) uploaded before is replaced: its raw copy isn't needed.
    await fs.promises.rm(jobs.rawVideo(tenantId, c.id), { force: true });
    return { done: true, queued: false, nodes: m.nodes.length };
  }
  const raw = jobs.rawVideo(tenantId, c.id);
  await fs.promises.mkdir(path.dirname(raw), { recursive: true });
  await fs.promises.rename(file, raw);
  await db.run('UPDATE captures SET manifest = ?, updated_at = now() WHERE tenant_id = ? AND id = ?', [JSON.stringify(m), tenantId, c.id]);
  const job = await jobs.enqueue(tenantId, c.id, 'model');
  return { done: true, queued: true, job, bytes: total, nodes: m.nodes.length };
}

/**
 * A whole IFC file arrived. It is kept privately (never published as it is: BIM files hold far more than
 * buyers should see) until the worker has turned it into a model, and deleted when the model is published.
 */
async function finishIfc(tenantId, c, file, total) {
  const st = await fs.promises.stat(file);
  const fh = await fs.promises.open(file, 'r');
  const head = Buffer.alloc(64);
  await fh.read(head, 0, 64, 0);
  await fh.close();
  if (st.size !== total || !models.isIfc(head)) {
    await fs.promises.rm(file, { force: true });
    throw new SalesError(st.size !== total ? 'The upload came out the wrong size: try again' : "That file isn't an IFC file");
  }
  const raw = jobs.rawVideo(tenantId, c.id);
  await fs.promises.mkdir(path.dirname(raw), { recursive: true });
  await fs.promises.rename(file, raw);
  const m = JSON.parse(c.manifest || '{}');
  m.upload = { format: 'ifc', bytes: total, at: new Date().toISOString() };
  await db.run('UPDATE captures SET manifest = ?, updated_at = now() WHERE tenant_id = ? AND id = ?', [JSON.stringify(m), tenantId, c.id]);
  const job = await jobs.enqueue(tenantId, c.id, 'ifc');
  return { done: true, queued: true, job, bytes: total, format: 'ifc' };
}

/** A whole video arrived: check it is one, keep it privately, queue the processing. */
async function finishVideo(tenantId, c, file, total) {
  const fh = await fs.promises.open(file, 'r');
  const head = Buffer.alloc(12);
  await fh.read(head, 0, 12, 0);
  await fh.close();
  const st = await fs.promises.stat(file);
  if (st.size !== total || head.subarray(4, 8).toString('latin1') !== 'ftyp') {
    await fs.promises.rm(file, { force: true });
    throw new SalesError(st.size !== total ? 'The upload came out the wrong size: try again' : "That file isn't an MP4 or MOV video");
  }
  const raw = jobs.rawVideo(tenantId, c.id);
  await fs.promises.mkdir(path.dirname(raw), { recursive: true });
  await fs.promises.rename(file, raw);
  const m = JSON.parse(c.manifest || '{}');
  m.video = { bytes: total, at: new Date().toISOString() };
  await db.run('UPDATE captures SET manifest = ?, updated_at = now() WHERE tenant_id = ? AND id = ?', [JSON.stringify(m), tenantId, c.id]);
  const job = await jobs.enqueue(tenantId, c.id, 'splat');
  return { done: true, queued: true, job, bytes: total };
}

/** Before a new upload: drop unfinished ones older than a day, and cap how many a company can have open. */
async function makeRoom(dir) {
  const now = Date.now();
  let open = 0;
  for (const f of await fs.promises.readdir(dir)) {
    if (!f.endsWith('.part')) continue;
    const st = await fs.promises.stat(path.join(dir, f)).catch(() => null);
    if (!st) continue;
    if (now - st.mtimeMs > 24 * 3600e3) await fs.promises.rm(path.join(dir, f), { force: true });
    else open++;
  }
  if (open >= MAX_OPEN_UPLOADS) throw new SalesError('Too many unfinished uploads: let them finish, or try again tomorrow', 429);
}

/** Parse "bytes start-end/total". */
export function parseRange(h) {
  const m = String(h || '').match(/^bytes (\d+)-(\d+)\/(\d+)$/);
  return m ? { start: Number(m[1]), end: Number(m[2]), total: Number(m[3]) } : null;
}
