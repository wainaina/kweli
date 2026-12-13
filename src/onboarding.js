// Self-serve onboarding: a new company signs up with its details, brand and a first project.
//
// A first project is one of:
//   land, layout      rows of plots along access roads, generated from a few numbers (a starting layout
//                     to replace with the surveyor's plan)
//   land, csv         one row per plot: number, size_label, area_m2, price[, polygon "lon lat; lon lat; …"]
//   apartments, stack a stacking plan: floors × the units on a typical floor (type, size, price, rent)
//   apartments, csv   one row per unit: floor, unit, type, area_m2, price[, rent_monthly]
//   any, draw         outlines drawn on the map in the wizard: plots [{ number, polygon, price, … }],
//                     roads [{ line: [[lon, lat], …], width }], an optional boundary polygon
//   houses|commercial the same sources as land, one lot per house or unit; a CSV may add
//                     property_type (house | shop | office | warehouse), unit_type, rent_monthly, nightly_rate
import { db } from './db.js';
import { FT, toLonLat, rect } from './geo.js';
import { SalesError } from './sales.js';
import { createTenant, addStaff, cleanBrand, cleanEmail, issueToken, validPassword, initials } from './tenants.js';
import { apartmentLayout, insertProject, insertPlot } from './seed.js';
import * as billing from './billing.js';
import { projector, open as openRing, area, selfIntersects, findOverlaps } from '../public/shapes.js';
import * as roadsMod from './roads.js';

const ROAD = 9;
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const num = (v, { min = -Infinity, max = Infinity, label = 'value', int = false } = {}) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) throw new SalesError(`Check the ${label}`);
  return n;
};
const projectSlug = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project';
const MAX_UNITS = 2000;
const PROPERTY_TYPES = ['house', 'shop', 'office', 'warehouse'];
const KINDS = ['land', 'apartments', 'houses', 'commercial'];

/** Parse simple CSV (header row, commas, optional double quotes). */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  text = String(text || '').replace(/\r\n?/g, '\n');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') row.push(cell), (cell = '');
    else if (c === '\n') row.push(cell), rows.push(row), (row = []), (cell = '');
    else cell += c;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  const clean = rows.filter((r) => r.some((c) => c.trim()));
  if (clean.length < 2) throw new SalesError('The CSV needs a header row and at least one row');
  const head = clean[0].map((h) => h.trim().toLowerCase());
  return clean.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? '').trim()])));
}

function site(input) {
  return {
    name: str(input.name, 80),
    location: str(input.location, 120),
    county: str(input.county, 40),
    description: str(input.description, 600),
    origin: { lat: num(input.lat, { min: -5, max: 5.5, label: 'latitude (Kenya is between -5 and 5.5)' }), lon: num(input.lon, { min: 33.5, max: 42, label: 'longitude (Kenya is between 33.5 and 42)' }) },
    rot: num(input.rotation ?? 0, { min: -180, max: 180, label: 'rotation' }),
  };
}

function landTerms(input) {
  return {
    deposit_pct: num(input.deposit_pct ?? 30, { min: 0, max: 100, int: true, label: 'deposit %' }),
    booking_fee: num(input.booking_fee ?? 50000, { min: 0, max: 10_000_000, int: true, label: 'booking fee' }),
    title_fee: num(input.title_fee ?? 30000, { min: 0, max: 10_000_000, int: true, label: 'title fee' }),
    plans: [0, 3, 6, 12],
  };
}

/** The owner selling through an agency: private, for staff only (never on a listing). */
export function cleanSeller(v) {
  const o = v && typeof v === 'object' ? v : {};
  const out = { name: str(o.name, 120), phone: str(o.phone, 30), agreement: str(o.agreement, 120) };
  return Object.values(out).some(Boolean) ? out : {};
}

/** Rows of plots: each pair of rows faces one access road. */
function landLayout(s, input) {
  const rows = num(input.rows, { min: 1, max: 20, int: true, label: 'number of rows' });
  const perRow = num(input.perRow, { min: 1, max: 60, int: true, label: 'plots per row' });
  const w = num(input.plotWidthFt ?? 50, { min: 10, max: 1000, label: 'plot width' }) * FT;
  const h = num(input.plotDepthFt ?? 100, { min: 10, max: 1000, label: 'plot depth' }) * FT;
  const price = num(input.price, { min: 1000, max: 1e10, label: 'price' });
  const prefix = (initials(s.name) + 'X').slice(0, 2);
  const label = `${Math.round(w / FT)} × ${Math.round(h / FT)} ft`;
  const plots = [];
  const roads = [];
  let y = 0;
  let n = 1;
  for (let r = 0; r < rows; r++) {
    for (let i = 0; i < perRow; i++) {
      const corner = i === 0 || i === perRow - 1;
      plots.push({ number: `${prefix}${String(n++).padStart(3, '0')}`, size_label: label, area_m2: +(w * h).toFixed(1), price: Math.round((price * (corner ? 1.1 : 1)) / 10000) * 10000,
        polygon: rect(s.origin, s.rot, i * w, y, w, h), frontage: corner ? 'Corner plot' : `${ROAD} m road frontage` });
    }
    y += h;
    if (r % 2 === 0 && r < rows - 1) roads.push(rect(s.origin, s.rot, -ROAD, y, perRow * w + 2 * ROAD, ROAD)), (y += ROAD);
  }
  roads.push(rect(s.origin, s.rot, -ROAD, -2, ROAD, y + 4));
  return { plots, roads, boundary: rect(s.origin, s.rot, -ROAD - 2, -2, perRow * w + ROAD + 4, y + 4), center: toLonLat(s.origin, s.rot, (perRow * w) / 2, y / 2) };
}

const parsePolygon = (txt) => {
  const pts = String(txt).split(';').map((p) => p.trim().split(/\s+/).map(Number)).filter((p) => p.length === 2 && p.every(Number.isFinite));
  if (pts.length < 3) throw new SalesError('Each polygon needs at least 3 "lon lat" points separated by ;');
  return pts;
};

function landCsv(s, csv) {
  const rows = parseCsv(csv);
  if (rows.length > MAX_UNITS) throw new SalesError(`Import up to ${MAX_UNITS} plots at a time`);
  const plots = [];
  let x = 0;
  const seen = new Set();
  for (const [i, r] of rows.entries()) {
    const at = `row ${i + 2}`;
    const number = str(r.number, 20);
    if (!number || seen.has(number)) throw new SalesError(`Check the plot number on ${at} (missing or repeated)`);
    seen.add(number);
    const area = num(r.area_m2, { min: 1, max: 1e7, label: `area_m2 on ${at}` });
    let polygon;
    if (r.polygon) polygon = parsePolygon(r.polygon);
    else {
      // No surveyed outline: stand the plots side by side as placeholders.
      const w = 50 * FT;
      polygon = rect(s.origin, s.rot, x, 0, w, area / w);
      x += w;
    }
    const opt = (k, label) => (r[k] ? num(r[k], { min: 100, max: 1e8, int: true, label: `${label} on ${at}` }) : null);
    const type = str(r.property_type, 20).toLowerCase();
    if (type && !PROPERTY_TYPES.includes(type)) throw new SalesError(`Check the property_type on ${at} (${PROPERTY_TYPES.join(', ')})`);
    plots.push({ number, size_label: str(r.size_label, 60) || `${Math.round(area)} m²`, area_m2: area, price: num(r.price, { min: 1000, max: 1e10, label: `price on ${at}` }),
      polygon, frontage: str(r.frontage, 120), title_no: str(r.title_no, 60), unit_type: str(r.unit_type, 40),
      property_type: type, rent_monthly: opt('rent_monthly', 'rent_monthly'), nightly_rate: opt('nightly_rate', 'nightly_rate') });
  }
  const all = plots.flatMap((p) => p.polygon);
  const lons = all.map((p) => p[0]);
  const lats = all.map((p) => p[1]);
  const pad = 0.0002;
  const [w, e, so, no] = [Math.min(...lons) - pad, Math.max(...lons) + pad, Math.min(...lats) - pad, Math.max(...lats) + pad];
  return { plots, roads: [], boundary: [[w, so], [e, so], [e, no], [w, no]], center: [(w + e) / 2, (so + no) / 2] };
}

const MAX_DRAWN = 1000;
const ptList = (v, at, min) => {
  if (!Array.isArray(v) || v.length < min || v.length > 200) throw new SalesError(`Check the outline of ${at} (${min} to 200 points)`);
  return v.map((p) => {
    if (!Array.isArray(p) || p.length < 2) throw new SalesError(`Check the outline of ${at}`);
    const lon = num(p[0], { min: 33.5, max: 42, label: `points of ${at}` });
    const lat = num(p[1], { min: -5, max: 5.5, label: `points of ${at}` });
    return [+lon.toFixed(7), +lat.toFixed(7)];
  });
};

/**
 * Plots drawn by hand on the map. Areas are measured here (never taken from the browser), and outlines
 * that cross themselves or overlap another plot are refused with the plot numbers, so they can be fixed.
 */
function drawn(s, input) {
  const list = Array.isArray(input.plots) ? input.plots : [];
  if (!list.length) throw new SalesError('Draw at least one plot on the map');
  if (list.length > MAX_DRAWN) throw new SalesError(`Draw up to ${MAX_DRAWN} plots; import a CSV for more`);
  const pr = projector(s.origin.lat, s.origin.lon);
  const seen = new Set();
  const plots = list.map((r, i) => {
    const number = str(r?.number, 20) || `P${String(i + 1).padStart(3, '0')}`;
    if (seen.has(number)) throw new SalesError(`Plot number ${number} is used twice`);
    seen.add(number);
    const polygon = openRing(ptList(r.polygon, `plot ${number}`, 3));
    if (polygon.length < 3) throw new SalesError(`Plot ${number} needs at least 3 corners`);
    const xy = polygon.map(pr.toXY);
    if (xy.some((pt) => Math.hypot(...pt) > 20000)) throw new SalesError(`Plot ${number} is more than 20 km from the project's location`);
    if (selfIntersects(xy)) throw new SalesError(`The outline of plot ${number} crosses itself`);
    const m2 = area(xy);
    if (m2 < 5) throw new SalesError(`Plot ${number} is too small (under 5 m²)`);
    const type = str(r.property_type, 20).toLowerCase();
    if (type && !PROPERTY_TYPES.includes(type)) throw new SalesError(`Check the property type of ${number}`);
    const opt = (k) => (r[k] ? num(r[k], { min: 100, max: 1e8, int: true, label: `${k.replace('_', ' ')} of ${number}` }) : null);
    return { number, size_label: str(r.size_label, 60) || `${Math.round(m2)} m²`, area_m2: +m2.toFixed(1), price: num(r.price, { min: 1000, max: 1e10, label: `price of ${number}` }),
      polygon, frontage: str(r.frontage, 120), unit_type: str(r.unit_type, 40), property_type: type, rent_monthly: opt('rent_monthly'), nightly_rate: opt('nightly_rate'), xy };
  });
  const clash = findOverlaps(plots.map((p) => p.xy));
  if (clash.length) {
    const names = clash.slice(0, 5).map(([a, b]) => `${plots[a].number} and ${plots[b].number}`).join(', ');
    throw new SalesError(`These plots overlap: ${names}${clash.length > 5 ? ` and ${clash.length - 5} more` : ''}. Move a corner so they only touch.`);
  }
  // Roads keep their centre lines, names, reserves and building lines; plots must stay out of the reserves.
  const roadLines = roadsMod.cleanRoads((Array.isArray(input.roads) ? input.roads : []).slice(0, roadsMod.MAX_ROADS), pr);
  roadsMod.checkReserves(plots, roadLines, pr);
  const roads = roadsMod.surfaces(roadLines, pr);
  for (const p of plots) p.frontage ||= roadsMod.frontageOf(p.polygon, roadLines, pr);
  let boundary;
  if (input.boundary?.length) {
    boundary = openRing(ptList(input.boundary, 'the boundary', 3));
    if (selfIntersects(boundary.map(pr.toXY))) throw new SalesError('The boundary crosses itself');
    roadsMod.nearSite(boundary, pr, 'the boundary');
  }
  const all = [...plots.flatMap((p) => p.polygon), ...roads.flat(), ...(boundary || [])];
  const lons = all.map((p) => p[0]);
  const lats = all.map((p) => p[1]);
  const pad = 0.00002;
  const [w, e, so, no] = [Math.min(...lons) - pad, Math.max(...lons) + pad, Math.min(...lats) - pad, Math.max(...lats) + pad];
  boundary ||= [[w, so], [e, so], [e, no], [w, no]];
  // The gate goes on the boundary as drawn, or on the box around everything when none was drawn.
  const entrance = roadsMod.cleanEntrance(input.entrance, boundary, pr);
  for (const p of plots) delete p.xy;
  return { plots, roads, roadLines, entrance, boundary, center: [(w + e) / 2, (so + no) / 2] };
}

/**
 * One property on its own (a house, a flat, a plot or a shop), listed by an agent or its owner: a project
 * with one unit, so deals, Clik, listing pages and reports work as for any project. The lot is the outline
 * traced on the map, else a square of the plot's area (12 m across if none) round the pin.
 */
export const SINGLE_TYPES = { house: 'houses', apartment: 'apartments', plot: 'land', shop: 'commercial', office: 'commercial', warehouse: 'commercial' };
function single(s, input) {
  const type = str(input.property_type, 20).toLowerCase() || 'house';
  const kind = SINGLE_TYPES[type];
  if (!kind) throw new SalesError('Pick what it is: a house, an apartment, a plot, a shop, an office or a warehouse');
  const pr = projector(s.origin.lat, s.origin.lon);
  const opt = (k, label) => (input[k] === undefined || input[k] === null || input[k] === '' ? null : num(input[k], { min: 100, max: 1e8, int: true, label }));
  const rent = kind === 'land' ? null : opt('rent_monthly', 'monthly rent');
  const nightly = kind === 'land' ? null : opt('nightly_rate', 'rate a night');
  const hasPrice = input.price !== undefined && input.price !== null && input.price !== '';
  if (!hasPrice && !rent && !nightly) throw new SalesError(kind === 'land' ? 'Enter the price' : 'Enter a price, a rent a month or a rate a night');
  const price = hasPrice ? num(input.price, { min: 1000, max: 1e10, label: 'price' }) : 0;
  let m2 = input.area_m2 ? num(input.area_m2, { min: 5, max: 1e7, label: 'area' }) : null;
  let polygon;
  let approximate = false;
  if (Array.isArray(input.footprint) && input.footprint.length) {
    polygon = openRing(ptList(input.footprint, 'the lot', 3));
    const xy = polygon.map(pr.toXY);
    if (polygon.length < 3 || selfIntersects(xy)) throw new SalesError('The outline of the lot crosses itself');
    if (xy.some((pt) => Math.hypot(...pt) > 2000)) throw new SalesError('The outline is more than 2 km from the pin');
    m2 ||= +area(xy).toFixed(1);
  } else {
    const side = m2 ? Math.sqrt(m2) : 12;
    polygon = rect(s.origin, s.rot, -side / 2, -side / 2, side, side);
    approximate = true;
  }
  const bedrooms = input.bedrooms ? num(input.bedrooms, { min: 0, max: 30, int: true, label: 'bedrooms' }) : null;
  const noun = { house: 'House', apartment: 'Apartment', plot: 'Plot', shop: 'Shop', office: 'Office', warehouse: 'Warehouse' }[type];
  const unitType = str(input.unit_type, 40) || (bedrooms ? `${bedrooms} bedroom${type === 'apartment' ? '' : ` ${type}`}` : noun);
  const sizeLabel = str(input.size_label, 60) || (m2 ? `${Math.round(m2)} m²` : noun);
  const plot = {
    number: str(input.number, 20) || '1', size_label: sizeLabel, area_m2: m2 || 144, price, polygon,
    frontage: str(input.frontage, 120), unit_type: kind === 'land' ? '' : unitType, property_type: kind === 'land' ? '' : type,
    rent_monthly: rent, nightly_rate: nightly, title_no: str(input.title_no, 80),
  };
  return { kind, plot, approximate };
}

/** A stacking plan: the same units on every floor; higher floors cost a little more. */
function stackSpec(s, input) {
  const floors = num(input.floors, { min: 1, max: 60, int: true, label: 'number of floors' });
  const units = Array.isArray(input.units) ? input.units.slice(0, 12) : [];
  if (!units.length) throw new SalesError('Add at least one unit to the typical floor');
  const depth = 14;
  let x = 0;
  const half = Math.ceil(units.length / 2);
  const template = units.map((u, i) => {
    const area = num(u.area, { min: 15, max: 2000, label: 'unit size' });
    const w = Math.max(5, Math.min(30, area / depth));
    const out = { letter: String.fromCharCode(65 + i), face: i < half ? -1 : 1, x, w: +w.toFixed(2), type: str(u.type, 40) || 'Apartment', area,
      base: num(u.price, { min: 1000, max: 1e10, label: 'unit price' }), rent: u.rent ? num(u.rent, { min: 1000, max: 1e8, label: 'rent' }) : null,
      aspect: i < half ? 'Balcony faces the garden' : 'Balcony faces the street', tour: '' };
    x += w + (i === half - 1 ? 4 : 0); // leave the lift core between the two sides
    return out;
  });
  return { ...s, floors, floorHeight: 3.2, podiumHeight: 4.5, units: template, core: { x: template[half - 1].x + template[half - 1].w, w: 4 }, depth, preset: {}, to_let: {} };
}

function apartmentsCsv(s, csv) {
  const rows = parseCsv(csv);
  if (rows.length > MAX_UNITS) throw new SalesError(`Import up to ${MAX_UNITS} units at a time`);
  const parsed = rows.map((r, i) => {
    const at = `row ${i + 2}`;
    const unit = str(r.unit, 6).toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!unit) throw new SalesError(`Check the unit on ${at}`);
    return { floor: num(r.floor, { min: 1, max: 100, int: true, label: `floor on ${at}` }), unit, type: str(r.type, 40), area: num(r.area_m2, { min: 15, max: 2000, label: `area_m2 on ${at}` }),
      price: num(r.price, { min: 1000, max: 1e10, label: `price on ${at}` }), rent: r.rent_monthly ? num(r.rent_monthly, { min: 1000, max: 1e8, label: `rent_monthly on ${at}` }) : null };
  });
  const letters = [...new Set(parsed.map((p) => p.unit))].sort();
  const sample = letters.map((l) => parsed.find((p) => p.unit === l));
  const spec = stackSpec(s, { floors: Math.max(...parsed.map((p) => p.floor), 1), units: sample.map((p) => ({ type: p.type, area: p.area, price: p.price })) });
  spec.units.forEach((u, i) => (u.letter = letters[i]));
  return { spec, rows: parsed };
}

/** Build a project and its plots/units from wizard input, without saving. Used for the preview too. */
export function buildProject(input = {}) {
  const s = site(input);
  if (s.name.length < 2) throw new SalesError('Name the project');
  if (!s.location || !s.county) throw new SalesError('Enter where the project is (location and county)');
  const id = projectSlug(s.name);
  if (input.source === 'single') {
    const one = single(s, input);
    const plans = Array.isArray(input.plans) && input.plans.length
      ? [...new Set(input.plans.map((m) => num(m, { min: 0, max: 120, int: true, label: 'payment plans (months)' })))].sort((a, b) => a - b) : [0];
    return {
      project: { id, ...s, kind: one.kind, single: true, center_lat: s.origin.lat, center_lon: s.origin.lon, boundary: one.plot.polygon, roads: [],
        building: one.kind === 'land' ? null : { height: { houses: 6.5, apartments: 3, commercial: 4.5 }[one.kind] },
        deposit_pct: num(input.deposit_pct ?? 10, { min: 0, max: 100, int: true, label: 'deposit %' }),
        // A sale online starts with an M-Pesa booking fee, so a listing for sale needs one: 1% of the price, rounded.
        booking_fee: num(input.booking_fee ?? (one.plot.price ? Math.max(1000, Math.round(one.plot.price * 0.01 / 1000) * 1000) : 0), { min: 0, max: 10_000_000, int: true, label: 'booking fee' }),
        title_fee: num(input.title_fee ?? 0, { min: 0, max: 10_000_000, int: true, label: 'title fee' }),
        plans, title_days: one.kind === 'land' ? '30 working days' : '60 days',
        completion: str(input.completion, 60), agent_id: input.agent_id ? num(input.agent_id, { min: 1, int: true, label: 'agent' }) : null,
        seller: cleanSeller(input.seller) },
      plots: [one.plot],
      approximate: one.approximate,
    };
  }
  if (input.kind === 'apartments') {
    let spec;
    let rows = null;
    if (input.source === 'csv') ({ spec, rows } = apartmentsCsv(s, input.csv));
    else spec = stackSpec(s, input);
    const l = apartmentLayout(spec);
    const byKey = rows && new Map(rows.map((r) => [`${r.floor}${r.unit}`, r]));
    const units = [];
    for (const u of l.units) {
      const r = byKey ? byKey.get(u.number) : { type: u.type, area: u.area, price: u.price, rent: u.rent };
      if (!r) continue; // CSV: only the units it lists
      units.push({ number: u.number, size_label: `${r.type || 'Apartment'} · ${Math.round(r.area)} m²`, area_m2: r.area, price: Math.round(r.price / 10000) * 10000,
        polygon: u.polygon, frontage: `Floor ${u.floor}. ${u.aspect}`, floor: u.floor, unit_type: r.type || 'Apartment', aspect: u.aspect, rent_monthly: r.rent ?? null });
    }
    if (units.length > MAX_UNITS) throw new SalesError(`Up to ${MAX_UNITS} units per project`);
    return {
      project: { id, ...s, kind: 'apartments', center_lat: l.center[1], center_lon: l.center[0], boundary: l.boundary, roads: l.roads, building: l.building,
        deposit_pct: 10, booking_fee: 100000, title_fee: 150000, plans: [0, 12], title_days: '90 days (sectional title)', completion: str(input.completion, 60) || 'Ready to move in' },
      plots: units,
    };
  }
  const kind = KINDS.includes(input.kind) ? input.kind : 'land';
  const l = input.source === 'csv' ? landCsv(s, input.csv) : input.source === 'draw' ? drawn(s, input) : landLayout(s, input);
  if (l.plots.length > MAX_UNITS) throw new SalesError(`Up to ${MAX_UNITS} plots per project`);
  if (kind === 'houses' || kind === 'commercial') {
    const fallback = kind === 'houses' ? 'house' : 'shop';
    for (const p of l.plots) {
      p.property_type ||= fallback;
      p.unit_type ||= fallback[0].toUpperCase() + fallback.slice(1);
    }
    return {
      project: { id, ...s, kind, center_lat: l.center[1], center_lon: l.center[0], boundary: l.boundary, roads: l.roads, road_lines: l.roadLines, entrance: l.entrance, building: { height: kind === 'houses' ? 6.5 : 4.5 },
        ...landTerms(input), deposit_pct: num(input.deposit_pct ?? 10, { min: 0, max: 100, int: true, label: 'deposit %' }), plans: [0, 12],
        title_days: '60 days', completion: str(input.completion, 60) || 'Ready to move in' },
      plots: l.plots,
    };
  }
  for (const p of l.plots) {
    p.property_type = '';
    p.rent_monthly = p.nightly_rate = null; // land is sold, not let
  }
  return { project: { id, ...s, kind: 'land', center_lat: l.center[1], center_lon: l.center[0], boundary: l.boundary, roads: l.roads, road_lines: l.roadLines, entrance: l.entrance, ...landTerms(input) }, plots: l.plots };
}

/** Create the tenant, its owner, its brand and its first project in one transaction. */
export async function signUp(input = {}) {
  const company = input.company || {};
  const owner = input.owner || {};
  const email = cleanEmail(owner.email);
  validPassword(owner.password);
  const brand = cleanBrand({ ...input.brand, phone: company.phone, email: company.email || email, whatsapp: company.whatsapp });
  const built = input.project ? buildProject(input.project) : null;
  return db.tx(async (q) => {
    const id = await createTenant(q, { id: company.slug, name: company.name, brand });
    // Not billed and not on trial until Clik verifies the business; meanwhile it can set up one project.
    await q.run("UPDATE tenants SET billing_state = 'pending', kyb_verified = false WHERE id = ?", [id]);
    const userId = await addStaff(q, id, { email, name: owner.name, role: 'owner', password: owner.password });
    if (built) {
      // A new company's first project must fit the default plan (and the trial's one project).
      await billing.check(id, 'listings', built.plots.length, q);
      built.project.agent_id = built.project.single ? userId : null;   // the owner looks after their first listing
      await insertProject(q, id, built.project);
      for (const p of built.plots) await insertPlot(q, id, built.project.id, p);
    }
    const handoff = await issueToken(q, id, userId, 'handoff');
    return { tenant: id, handoff, project: built?.project.id || null, listings: built?.plots.length || 0 };
  });
}
