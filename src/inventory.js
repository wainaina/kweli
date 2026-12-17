// Stock: projects, units and prices after onboarding. Staff edit a project's terms, a unit's details and
// price, take units off sale or put them back, change many prices at once, download the price list as a
// CSV and load it back, and add a new project (or a new phase as its own project).
// Only owners change prices and terms; every change is in the audit log with its before and after.
import { db } from './db.js';
import { SalesError, getProject, getPlot } from './sales.js';
import { parseCsv, buildProject, cleanSeller } from './onboarding.js';
import { insertProject, insertPlot } from './seed.js';
import * as billing from './billing.js';
import * as clik from './clik.js';
import * as media from './media.js';

export const MAX_PHOTOS = 20;
/** A unit's photos: the company's own pictures, with a short caption each, in the order shown. Pictures the
 *  unit already has may stay (the demo listing's pictures ship with Kweli rather than being uploaded). */
export function cleanPhotos(tenantId, v, kept = []) {
  const had = new Set(kept.map((x) => x?.url).filter(Boolean));
  if (!Array.isArray(v)) throw new SalesError('photos must be a list');
  if (v.length > MAX_PHOTOS) throw new SalesError(`Up to ${MAX_PHOTOS} photos a unit`);
  const seen = new Set();
  return v.map((x, i) => {
    const url = String(x?.url || '');
    if (!had.has(url) && !media.ownsPhoto(tenantId, url)) throw new SalesError(`Photo ${i + 1} must be one you uploaded (JPEG, PNG or WebP)`);
    if (seen.has(url)) throw new SalesError(`Photo ${i + 1} is in the list twice`);
    seen.add(url);
    return { url, caption: String(x?.caption ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) };
  });
}

const str = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const STATUSES = ['for_sale', 'coming_soon', 'sold_out'];
const MAX_PRICE = 5_000_000_000;
function money(v, label, { nullable = false } = {}) {
  if (nullable && (v === null || v === '' || v === undefined)) return null;
  const n = Number(String(v).replace(/[,\s]|KES/gi, ''));
  if (!Number.isFinite(n) || n < 0 || n > MAX_PRICE) throw new SalesError(`Check the ${label}`);
  return Math.round(n);
}
function int(v, label, min, max) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new SalesError(`Check the ${label}`);
  return n;
}

/** Units whose sale is under way can't be withdrawn or put back by hand. */
/** A unit whose price is agreed: reserved, sold or let, or with a sale under way. */
const locked = async (tenantId, u) => !['available', 'not_for_sale'].includes(u.status) || Boolean(await db.get(LIVE_DEAL, [tenantId, u.id]));
const LIVE_DEAL = "SELECT 1 FROM deals WHERE tenant_id = ? AND plot_id = ? AND stage NOT IN ('enquiry', 'visit_booked', 'visited', 'lost') LIMIT 1";

export async function list(tenantId, { seller = true } = {}) {
  const projects = await db.all('SELECT * FROM projects WHERE tenant_id = ? ORDER BY seq', [tenantId]);
  const plots = await db.all(`SELECT id, project_id, number, size_label, area_m2, price, rent_monthly, nightly_rate, status, floor, unit_type, aspect, frontage, title_no, photos,
      EXISTS (SELECT 1 FROM deals d WHERE d.tenant_id = plots.tenant_id AND d.plot_id = plots.id AND d.stage NOT IN ('enquiry', 'visit_booked', 'visited', 'lost')) AS in_deal
    FROM plots WHERE tenant_id = ? ORDER BY project_id, floor NULLS FIRST, number`, [tenantId]);
  return projects.map((p) => ({
    id: p.id, name: p.name, location: p.location, county: p.county, description: p.description, amenities: JSON.parse(p.amenities), directions: p.directions,
    kind: p.kind, status: p.status, completion: p.completion, deposit_pct: p.deposit_pct, booking_fee: p.booking_fee, title_fee: p.title_fee,
    instalment_markup_pct: p.instalment_markup_pct, plans: JSON.parse(p.plans), reservation_days: p.reservation_days, title_days: p.title_days,
    single: p.single, agent_id: p.agent_id, ...(seller && { seller: JSON.parse(p.seller || '{}') }),
    units: plots.filter((u) => u.project_id === p.id).map((u) => ({ ...u, photos: JSON.parse(u.photos || '[]') })),
  }));
}

/** A project's words and terms. Returns what changed, for the audit log. */
export async function updateProject(tenantId, id, b = {}) {
  const p = await getProject(db, tenantId, id);
  const next = {};
  if (b.name !== undefined) { next.name = str(b.name, 80); if (next.name.length < 2) throw new SalesError('Name the project'); }
  if (b.location !== undefined) next.location = str(b.location, 120);
  if (b.county !== undefined) next.county = str(b.county, 40);
  if (b.description !== undefined) next.description = String(b.description ?? '').trim().slice(0, 2000);
  if (b.directions !== undefined) next.directions = String(b.directions ?? '').trim().slice(0, 1000);
  if (b.completion !== undefined) next.completion = str(b.completion, 60);
  if (b.title_days !== undefined) next.title_days = str(b.title_days, 60);
  if (b.amenities !== undefined) {
    const list = (Array.isArray(b.amenities) ? b.amenities : String(b.amenities).split('\n')).map((a) => str(a, 80)).filter(Boolean).slice(0, 20);
    next.amenities = JSON.stringify(list);
  }
  if (b.status !== undefined) {
    if (!STATUSES.includes(b.status)) throw new SalesError('Pick for sale, coming soon or sold out');
    next.status = b.status;
  }
  if (b.deposit_pct !== undefined) next.deposit_pct = int(b.deposit_pct, 'deposit %', 0, 100);
  if (b.booking_fee !== undefined) next.booking_fee = money(b.booking_fee, 'booking fee');
  if (b.title_fee !== undefined) next.title_fee = money(b.title_fee, 'title fee');
  if (b.instalment_markup_pct !== undefined) next.instalment_markup_pct = int(b.instalment_markup_pct, 'instalment mark-up %', 0, 100);
  if (b.reservation_days !== undefined) next.reservation_days = int(b.reservation_days, 'days a reservation holds', 1, 120);
  if (b.plans !== undefined) {
    const plans = [...new Set((Array.isArray(b.plans) ? b.plans : String(b.plans).split(/[,\s]+/)).filter((x) => x !== '').map((m) => int(m, 'payment plans (months)', 0, 120)))].sort((a, c) => a - c);
    if (!plans.length) throw new SalesError('Offer at least one payment plan (0 = cash)');
    next.plans = JSON.stringify(plans);
  }
  if (b.agent_id !== undefined) next.agent_id = b.agent_id === null || b.agent_id === '' ? null : await agentOf(tenantId, b.agent_id);
  if (b.seller !== undefined) next.seller = JSON.stringify(cleanSeller(b.seller));
  if ((next.booking_fee ?? p.booking_fee) > 0 && next.deposit_pct === 0) throw new SalesError('A 0% deposit leaves nothing for the booking fee to count toward');
  const keys = Object.keys(next);
  if (!keys.length) return { changed: {} };
  await db.run(`UPDATE projects SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE tenant_id = ? AND id = ?`, [...keys.map((k) => next[k]), tenantId, p.id]);
  const changed = {};
  for (const k of keys) {
    const before = typeof p[k] === 'object' ? JSON.stringify(p[k]) : p[k];
    if (String(before) !== String(next[k])) changed[k] = k === 'seller' ? { from: '(private)', to: '(private)' } : { from: before, to: next[k] };
  }
  clik.nudge(tenantId);
  return { changed };
}

/** One unit: price, rent, details; available <-> not_for_sale (take it off sale or put it back). */
export async function updateUnit(tenantId, plotId, b = {}) {
  const u = await getPlot(db, tenantId, plotId);
  const next = {};
  if (b.price !== undefined) {
    next.price = money(b.price, 'price');
  }
  if (b.rent_monthly !== undefined) next.rent_monthly = money(b.rent_monthly, 'monthly rent', { nullable: true });
  if (b.nightly_rate !== undefined) next.nightly_rate = money(b.nightly_rate, 'nightly rate', { nullable: true });
  if (['price', 'rent_monthly', 'nightly_rate'].some((k) => k in next && String(next[k] ?? '') !== String(u[k] ?? '')) && await locked(tenantId, u)) {
    throw new SalesError('This unit is reserved, sold or let: it keeps the agreed price and rent');
  }
  if (b.size_label !== undefined) next.size_label = str(b.size_label, 80);
  if (b.area_m2 !== undefined) { next.area_m2 = Number(b.area_m2); if (!(next.area_m2 > 0 && next.area_m2 < 10_000_000)) throw new SalesError('Check the area'); }
  for (const k of ['unit_type', 'aspect', 'frontage', 'title_no']) if (b[k] !== undefined) next[k] = str(b[k], k === 'frontage' ? 200 : 80);
  if (b.photos !== undefined) next.photos = JSON.stringify(cleanPhotos(tenantId, b.photos, (() => { try { return JSON.parse(u.photos || '[]'); } catch { return []; } })()));
  if (b.status !== undefined && b.status !== u.status) {
    const move = `${u.status}>${b.status}`;
    if (!['available>not_for_sale', 'not_for_sale>available'].includes(move)) throw new SalesError('Units can only be taken off sale or put back on sale here; sales move them along the pipeline');
    if (await db.get(LIVE_DEAL, [tenantId, u.id])) throw new SalesError('This unit has a sale under way');
    next.status = b.status;
  }
  const keys = Object.keys(next);
  if (!keys.length) return { changed: {} };
  await db.run(`UPDATE plots SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE tenant_id = ? AND id = ?`, [...keys.map((k) => next[k]), tenantId, u.id]);
  const changed = {};
  for (const k of keys) {
    if (String(u[k]) === String(next[k])) continue;
    changed[k] = k === 'photos' ? { from: `${JSON.parse(u.photos || '[]').length} photos`, to: `${JSON.parse(next.photos).length} photos` } : { from: u[k], to: next[k] };
  }
  clik.nudge(tenantId);
  return { changed, unit: u.number };
}

/**
 * Change many prices at once. which: { ids?: [...], unitType?, status: 'available' (default) | 'all' }.
 * change: { by: 'pct' | 'amount' | 'set', value, field: 'price' | 'rent_monthly', round: 1000 }.
 * apply false: only the preview. Units in a sale under way keep their deal's price either way.
 */
export async function bulkPrice(tenantId, projectId, { which = {}, change = {}, apply = false } = {}) {
  const p = await getProject(db, tenantId, projectId);
  const field = change.field === 'rent_monthly' ? 'rent_monthly' : 'price';
  const by = ['pct', 'amount', 'set'].includes(change.by) ? change.by : null;
  if (!by) throw new SalesError('Choose how to change the prices');
  const value = Number(change.value);
  if (!Number.isFinite(value) || (by === 'pct' && (value <= -90 || value > 500)) || (by !== 'pct' && Math.abs(value) > MAX_PRICE)) throw new SalesError('Check the amount');
  const round = [1, 100, 1000, 5000, 10000, 50000, 100000].includes(Number(change.round)) ? Number(change.round) : 1000;
  let units = await db.all(`SELECT id, number, unit_type, status, price, rent_monthly FROM plots WHERE tenant_id = ? AND project_id = ? ORDER BY number`, [tenantId, p.id]);
  if (Array.isArray(which.ids) && which.ids.length) { const ids = new Set(which.ids.map(String)); units = units.filter((u) => ids.has(u.id)); }
  if (which.unitType) units = units.filter((u) => u.unit_type === which.unitType);
  units = units.filter((u) => u.status === 'available' || u.status === 'not_for_sale');
  const live = new Set((await db.all("SELECT DISTINCT plot_id FROM deals WHERE tenant_id = ? AND plot_id IS NOT NULL AND stage NOT IN ('enquiry', 'visit_booked', 'visited', 'lost')", [tenantId])).map((r) => r.plot_id));
  units = units.filter((u) => !live.has(u.id));
  units = units.filter((u) => u[field] != null);
  if (!units.length) throw new SalesError('No units match');
  const rows = units.map((u) => {
    const from = u[field];
    let to = by === 'pct' ? from * (1 + value / 100) : by === 'amount' ? from + value : value;
    to = Math.max(0, Math.round(to / round) * round);
    return { id: u.id, number: u.number, from, to };
  }).filter((r) => r.to !== r.from);
  if (apply && rows.length) {
    await db.tx(async (q) => {
      for (const r of rows) await q.run(`UPDATE plots SET ${field} = ? WHERE tenant_id = ? AND id = ?`, [r.to, tenantId, r.id]);
    });
    clik.nudge(tenantId);
  }
  return { field, rows, applied: Boolean(apply) };
}

// ---------------- price list as a CSV ----------------
const COLS = ['number', 'unit_type', 'size_label', 'area_m2', 'price', 'rent_monthly', 'nightly_rate', 'status', 'title_no'];
const cell = (v) => {
  const s = v == null ? '' : String(v);
  // Quote when needed; a leading = + - @ would run as a formula in Excel.
  const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
export const toCsv = (rows, cols) => [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n') + '\r\n';

export async function priceList(tenantId, projectId) {
  const p = await getProject(db, tenantId, projectId);
  const rows = await db.all(`SELECT ${COLS.join(', ')} FROM plots WHERE tenant_id = ? AND project_id = ? ORDER BY floor NULLS FIRST, number`, [tenantId, p.id]);
  return { name: `${p.id}-price-list.csv`, csv: toCsv(rows.map((r) => ({ ...r, status: r.status === 'held' ? 'reserved' : r.status })), COLS) };
}

/** Load a price list back: matched by unit number; price, rent, nightly rate, title no. and on/off sale. */
export async function importPriceList(tenantId, projectId, text, { apply = false } = {}) {
  const p = await getProject(db, tenantId, projectId);
  const rows = parseCsv(text);
  if (rows.length > 5000) throw new SalesError('Up to 5,000 rows at a time');
  if (!('number' in rows[0])) throw new SalesError('The CSV needs a "number" column (download the price list to see the layout)');
  const units = new Map((await db.all('SELECT * FROM plots WHERE tenant_id = ? AND project_id = ?', [tenantId, p.id])).map((u) => [u.number, u]));
  const changes = [];
  const problems = [];
  for (const [i, r] of rows.entries()) {
    const line = i + 2;
    const u = units.get(String(r.number).trim());
    if (!u) { problems.push(`Line ${line}: no unit "${r.number}" in ${p.name}`); continue; }
    const c = {};
    try {
      if (r.price !== undefined && r.price !== '') c.price = money(r.price, `price on line ${line}`);
      if (r.rent_monthly !== undefined) c.rent_monthly = money(r.rent_monthly, `rent on line ${line}`, { nullable: true });
      if (r.nightly_rate !== undefined) c.nightly_rate = money(r.nightly_rate, `nightly rate on line ${line}`, { nullable: true });
      if (r.title_no !== undefined) c.title_no = str(r.title_no, 80);
      if (r.status !== undefined && r.status !== '' && r.status !== (u.status === 'held' ? 'reserved' : u.status)) {
        if (!['available', 'not_for_sale'].includes(r.status) || !['available', 'not_for_sale'].includes(u.status)) throw new SalesError(`Line ${line}: only available and not_for_sale can be set here`);
        if (await db.get(LIVE_DEAL, [tenantId, u.id])) throw new SalesError(`Line ${line}: unit ${u.number} has a sale under way`);
        c.status = r.status;
      }
    } catch (e) {
      problems.push(e.message);
      continue;
    }
    const diff = Object.fromEntries(Object.entries(c).filter(([k, v]) => String(u[k] ?? '') !== String(v ?? '')).map(([k, v]) => [k, { from: u[k], to: v }]));
    if (['price', 'rent_monthly', 'nightly_rate'].some((k) => k in diff) && await locked(tenantId, u)) {
      problems.push(`Line ${line}: unit ${u.number} is reserved, sold or let, so its price and rent stay as agreed`);
      continue;
    }
    if (Object.keys(diff).length) changes.push({ id: u.id, number: u.number, diff });
  }
  if (apply) {
    if (problems.length) throw new SalesError(`Fix the CSV first: ${problems.slice(0, 3).join('; ')}`);
    await db.tx(async (q) => {
      for (const ch of changes) {
        const keys = Object.keys(ch.diff);
        await q.run(`UPDATE plots SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE tenant_id = ? AND id = ?`, [...keys.map((k) => ch.diff[k].to), tenantId, ch.id]);
      }
    });
    if (changes.length) clik.nudge(tenantId);
  }
  return { changes, problems, applied: Boolean(apply) };
}

/** The staff member a project's leads go to: on this company's team, and not view-only. */
async function agentOf(tenantId, id) {
  const u = await db.get("SELECT id FROM staff_users WHERE tenant_id = ? AND id = ? AND role <> 'viewer'", [tenantId, Number(id) || 0]);
  if (!u) throw new SalesError('Pick the agent from your team');
  return u.id;
}

/** A new project (a new phase is a project of its own): the onboarding builder, with the plan's limits. */
export async function addProject(tenantId, input = {}, { preview = false } = {}) {
  const built = buildProject(input);
  let id = built.project.id;
  for (let n = 2; await db.get('SELECT 1 FROM projects WHERE tenant_id = ? AND id = ?', [tenantId, id]); n++) id = `${built.project.id}-${n}`;
  built.project.id = id;
  if (built.project.agent_id) await agentOf(tenantId, built.project.agent_id);
  if (preview) return { project: built.project, units: built.plots.length, approximate: Boolean(built.approximate) };
  // A single listing counts as one listing, not as a project, against the plan's limits.
  if (!built.project.single) await billing.check(tenantId, 'projects', 1);
  await billing.check(tenantId, 'listings', built.plots.length);
  await db.tx(async (q) => {
    await insertProject(q, tenantId, { ...built.project, status: input.status === 'coming_soon' ? 'coming_soon' : 'for_sale' });
    for (const u of built.plots) await insertPlot(q, tenantId, id, u);
  });
  clik.nudge(tenantId);
  return { id, units: built.plots.length };
}
