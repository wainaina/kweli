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
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db } from './db.js';
import { SalesError } from './sales.js';
import * as media from './media.js';

export const KINDS = ['pano', 'splat', 'drone_site'];
export const PANO_MAX_BYTES = 25 * 1024 * 1024;
export const PART_MAX_BYTES = 4 * 1024 * 1024;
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
    AND NOT EXISTS (SELECT 1 FROM captures c WHERE c.tenant_id = plots.tenant_id AND c.id = plots.tour)`, [tenantId, ...ids]);
  for (const { tour } of used) {
    const m = builtinTours()[tour];
    await db.run(`INSERT INTO captures (tenant_id, id, kind, status, source, title, scope, captured_by, manifest, published_at, published_by, created_by)
      VALUES (?, ?, ?, 'published', 'builtin', ?, ?, 'Kweli demo', ?, now(), 'Kweli', 'Kweli') ON CONFLICT DO NOTHING`,
    [tenantId, m.id, m.kind, m.title, m.scope === 'unit' ? 'unit' : 'show', JSON.stringify(m)]);
  }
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
    preview: m.preview || rooms[0]?.file || '',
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
  const rows = await db.all("SELECT * FROM captures WHERE tenant_id = ? AND status <> 'archived' ORDER BY (source = 'builtin'), updated_at DESC", [tenantId]);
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
  return { capture: shape(c, used[c.id] || []), manifest: manifestOf(c), units: c.project_id ? units : [] };
}

/** What tour.html plays. Uploaded captures are put together here from the record. */
function manifestOf(c) {
  const m = JSON.parse(c.manifest || '{}');
  if (c.source === 'builtin') return m;
  return {
    ...m, id: c.id, kind: c.kind, title: c.title || 'Walk-through', scope: c.scope,
    capture: c.kind === 'pano' ? 'Real 360° photographs, not a computer rendering' : 'Real 3D capture',
    credit: c.captured_by ? `Photos: ${c.captured_by}${c.captured_on ? `, ${new Date(c.captured_on).toISOString().slice(0, 10)}` : ''}` : '',
  };
}

/** For buyers: a published capture only. */
export async function publicManifest(tenantId, id) {
  await ensureBuiltins(tenantId);
  const c = await db.get("SELECT * FROM captures WHERE tenant_id = ? AND id = ? AND status = 'published'", [tenantId, String(id ?? '')]);
  if (!c) throw new SalesError('No walk-through for this listing yet', 404);
  return manifestOf(c);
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
  if (kind !== 'pano') throw new SalesError('3D scans and drone captures are not open yet: start with 360° photos');
  const title = text(body?.title, 120);
  if (!title) throw new SalesError('Give the walk-through a name, for example "3-bedroom show flat"');
  const id = 'cap_' + crypto.randomBytes(8).toString('hex');
  await db.run(`INSERT INTO captures (tenant_id, id, project_id, kind, status, title, scope, captured_by, manifest, created_by)
    VALUES (?, ?, ?, ?, 'uploading', ?, ?, ?, ?, ?)`,
  [tenantId, id, await projectOf(tenantId, body?.projectId), kind, title, body?.scope === 'unit' ? 'unit' : 'show', text(body?.capturedBy, 120),
    JSON.stringify({ rooms: [] }), text(actor, 200)]);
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
    const file = String(r?.file || '');
    if (!media.ownsUrl(tenantId, file) || !/\.jpg$/.test(file)) throw new SalesError(`Room "${name}": the photo must be one uploaded here`);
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
  }
  if (body?.rooms !== undefined) {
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
  if (!m.rooms?.length) throw new SalesError('Add at least one 360° photo first');
  if (body?.noFacesOrPlates !== true) throw new SalesError('Confirm that no faces or number plates can be seen');
  if (body?.occupantsAgreed !== true) throw new SalesError('Confirm that anyone living there agreed to the photos (or that it is empty)');
  const checks = { noFacesOrPlates: true, occupantsAgreed: true, by: text(actor, 200), at: new Date().toISOString() };
  await db.run("UPDATE captures SET status = 'published', checks = ?, published_at = now(), published_by = ?, updated_at = now() WHERE tenant_id = ? AND id = ?",
    [JSON.stringify(checks), text(actor, 200), tenantId, c.id]);
  return get(tenantId, c.id);
}

/** Back to review. Not while listings show it: buyers would meet a broken button. */
export async function unpublish(tenantId, id) {
  const c = await row(tenantId, id);
  editable(c);
  const used = (await usage(tenantId, [c.id]))[c.id] || [];
  if (used.length) throw new SalesError(`${used.length} listing${used.length > 1 ? 's show' : ' shows'} it: take it off ${used.length > 1 ? 'them' : 'it'} first`);
  await db.run("UPDATE captures SET status = 'ready_for_review', updated_at = now() WHERE tenant_id = ? AND id = ? AND status = 'published'", [tenantId, c.id]);
  return get(tenantId, c.id);
}

export async function archive(tenantId, id) {
  const c = await row(tenantId, id);
  editable(c);
  const used = (await usage(tenantId, [c.id]))[c.id] || [];
  if (used.length) throw new SalesError('Take it off its listings first');
  await db.run("UPDATE captures SET status = 'archived', updated_at = now() WHERE tenant_id = ? AND id = ?", [tenantId, c.id]);
  return { ok: true };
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
  if (c.kind !== 'pano') throw new SalesError('Only 360° photos can be uploaded here for now');
  if (String(contentType || '').split(';')[0].trim().toLowerCase() !== 'image/jpeg') throw new SalesError('Upload 360° photos as JPEG');
  const { start, end, total } = range || {};
  if (![start, end, total].every(Number.isInteger) || start < 0 || end < start || end >= total) throw new SalesError('Send a Content-Range header: bytes start-end/total');
  if (total > PANO_MAX_BYTES) throw new SalesError(`A 360° photo can be up to ${PANO_MAX_BYTES / 1048576} MB`);
  if (!Buffer.isBuffer(buf) || buf.length !== end - start + 1) throw new SalesError('The part is not the size its range says');
  const file = partFile(tenantId, captureId, uploadId);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const have = (await fs.promises.stat(file).catch(() => null))?.size || 0;
  if (start === 0 && have === 0) await makeRoom(path.dirname(file));
  if (start !== have) throw Object.assign(new SalesError(`Expected the part starting at byte ${have}`, 409), { received: have });
  await fs.promises.appendFile(file, buf);
  if (end + 1 < total) return { done: false, received: end + 1 };

  const whole = await fs.promises.readFile(file);
  await fs.promises.rm(file, { force: true });
  if (whole.length !== total) throw new SalesError('The upload came out the wrong size: try again');
  const size = jpegSize(whole);
  if (!size || !media.sniff(whole, 'image/jpeg')) throw new SalesError("That file isn't a JPEG photo");
  if (Math.abs(size.width / size.height - 2) > 0.03) throw new SalesError("That isn't a 360° photo: it should be twice as wide as it is tall");
  if (size.width < 2000) throw new SalesError('That 360° photo is too small: use one at least 2000 pixels wide');
  const stored = await media.put(tenantId, whole, 'image/jpeg', actor, { maxBytes: PANO_MAX_BYTES });
  return { done: true, url: stored.url, key: stored.key, width: size.width, height: size.height };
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
