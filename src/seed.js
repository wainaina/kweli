// Demo data: two fictional companies, each a tenant with its own estates, brand and staff.
// A real company replaces this through the onboarding wizard (/start.html on the platform host), with
// plot outlines from their surveyor (subdivision scheme / mutation forms), never drawn by eye.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db, init } from './db.js';
import { FT, toLonLat, rect } from './geo.js';
import { createTenant, addStaff, cleanBrand } from './tenants.js';
import * as secrets from './secrets.js';
import { checkGlb } from './models.js';

const EIGHTH = { w: 50 * FT, h: 100 * FT, label: '1/8 acre (50 × 100 ft)' };
const QUARTER = { w: 100 * FT, h: 100 * FT, label: '1/4 acre (100 × 100 ft)' };
const ROAD = 9; // metres, graded access road

/**
 * Two rows of plots facing a central road. rows: [{ size, count, price }, { size, count, price }].
 * Returns plots, road polygons, the roads as named lines, the gate and the boundary.
 */
function layout(origin, rot, rowA, rowB, prefix, names = ['', '']) {
  const plots = [];
  const widthA = rowA.size.w * rowA.count;
  const widthB = rowB.size.w * rowB.count;
  const width = Math.max(widthA, widthB);
  const yRoad = rowA.size.h;
  const yB = yRoad + ROAD;
  let n = 1;
  for (let i = 0; i < rowA.count; i++) {
    plots.push({ number: `${prefix}${String(n++).padStart(3, '0')}`, size: rowA.size, price: rowA.price * (i === 0 || i === rowA.count - 1 ? 1.1 : 1),
      polygon: rect(origin, rot, i * rowA.size.w, 0, rowA.size.w, rowA.size.h), frontage: i === 0 || i === rowA.count - 1 ? 'Corner plot, road on two sides' : '9 m road frontage' });
  }
  for (let i = 0; i < rowB.count; i++) {
    plots.push({ number: `${prefix}${String(n++).padStart(3, '0')}`, size: rowB.size, price: rowB.price * (i === 0 || i === rowB.count - 1 ? 1.1 : 1),
      polygon: rect(origin, rot, i * rowB.size.w, yB, rowB.size.w, rowB.size.h), frontage: i === 0 || i === rowB.count - 1 ? 'Corner plot, road on two sides' : '9 m road frontage' });
  }
  const total = yB + rowB.size.h;
  const at = (x, y) => toLonLat(origin, rot, x, y);
  const [main, access] = names;
  return {
    plots,
    roads: [rect(origin, rot, -ROAD, yRoad, width + 2 * ROAD, ROAD), rect(origin, rot, -ROAD, -2, ROAD, total + 4)],
    // The same roads as drawn lines (named, with a reserve and a building line), and the gate where the access road meets the boundary.
    roadLines: [
      { line: [at(-ROAD / 2, yRoad + ROAD / 2), at(width + ROAD, yRoad + ROAD / 2)], width: ROAD, name: main, reserve: ROAD, buildingLine: 3 },
      { line: [at(-ROAD / 2, -2), at(-ROAD / 2, total + 2)], width: ROAD, name: access, reserve: ROAD, buildingLine: 3 },
    ],
    entrance: at(-ROAD / 2, -2),
    boundary: rect(origin, rot, -ROAD - 2, -2, width + ROAD + 4, total + 4),
    center: toLonLat(origin, rot, width / 2, total / 2),
  };
}

const PROJECTS = [
  {
    id: 'acacia-ridge',
    roadNames: ['Acacia Close (test)', 'Ridge Lane (test)'],
    name: 'Acacia Ridge Gardens',
    location: 'Kitengela, off Kitengela–Namanga Road',
    county: 'Kajiado',
    description: 'A gated estate of 1/8-acre residential plots, 900 m off the tarmac. Quiet, fast-growing, and 40 minutes from Nairobi CBD.',
    amenities: ['Graded 9 m internal road', 'Perimeter fence and gate', 'Water and electricity on site', 'Ready individual title deeds', 'Schools and shopping centre within 2 km'],
    directions: 'From Nairobi take Mombasa Road, branch off at Athi River to Kitengela, then 4 km along the Namanga road.',
    // On open land south of the fence line, aligned with the neighbouring subdivision's roads (checked on the 3D map).
    origin: { lat: -1.5277161, lon: 36.9540001 }, rot: -18,
    rows: [{ size: EIGHTH, count: 12, price: 1450000 }, { size: EIGHTH, count: 12, price: 1450000 }], prefix: 'AR',
    preset: { AR002: 'sold', AR003: 'sold', AR014: 'sold', AR024: 'not_for_sale' },
    deposit_pct: 30, booking_fee: 50000, title_fee: 30000, instalment_markup_pct: 0, plans: [0, 3, 6, 12], status: 'for_sale',
  },
  {
    id: 'mugumo-heights',
    roadNames: ['Mugumo Drive (test)', 'Heights Lane (test)'],
    name: 'Mugumo Heights',
    location: 'Juja, 3 km from Thika Superhighway',
    county: 'Kiambu',
    description: 'Mixed 1/8 and 1/4-acre plots near the university town of Juja. Ideal for rental units and family homes.',
    amenities: ['Graded 9 m internal road', 'Gated and fenced', 'Electricity on site', 'Near Thika Superhighway', 'Ready individual title deeds'],
    directions: 'Thika Superhighway to Juja, exit at the Juja–Gatundu road, then 3 km.',
    origin: { lat: -1.0932, lon: 37.0398 }, rot: -20,
    rows: [{ size: EIGHTH, count: 10, price: 2400000 }, { size: QUARTER, count: 5, price: 4500000 }], prefix: 'MH',
    preset: { MH001: 'sold', MH011: 'sold' },
    deposit_pct: 30, booking_fee: 100000, title_fee: 35000, instalment_markup_pct: 5, plans: [0, 3, 6, 12], status: 'for_sale',
  },
  {
    id: 'kijani-valley',
    roadNames: ['Kijani Road (test)', 'Valley Lane (test)'],
    name: 'Kijani Valley',
    location: 'Naromoru, near Mt. Kenya',
    county: 'Nyeri',
    description: 'Affordable 1/8-acre plots with views of Mt. Kenya. A calm, green place to build a retirement or holiday home.',
    amenities: ['Graded access road', 'Water on site', 'Ready individual title deeds', 'Land Control Board consent arranged by us'],
    directions: 'Nanyuki road to Naromoru town, then 2 km on the murram road towards the forest.',
    origin: { lat: -0.1652, lon: 37.0236 }, rot: 5,
    rows: [{ size: EIGHTH, count: 8, price: 450000 }, { size: EIGHTH, count: 8, price: 450000 }], prefix: 'KV',
    preset: {},
    deposit_pct: 30, booking_fee: 20000, title_fee: 25000, instalment_markup_pct: 0, plans: [0, 3, 6], status: 'for_sale',
  },
];


// ---------- apartments ----------
// One block: a podium (lobby, parking) and residential floors with four units each around a lift core.
// Unit polygons are their footprint on the floor plate; the floor number gives the height.
const APARTMENTS = [
  {
    id: 'jacaranda-court',
    name: 'Jacaranda Court',
    location: 'Kilimani, off Argwings Kodhek Road',
    county: 'Nairobi',
    description: 'Twelve floors of 2 and 3-bedroom apartments, finished and ready to move in. Walk through the actual apartment in 3D before you visit: what you see is what you get.',
    amenities: ['Rooftop gym and terrace', 'Two lifts and backup generator', 'Borehole and water storage', 'Two parking bays per 3-bedroom, one per 2-bedroom', '24-hour security and CCTV', '10 minutes to Yaya Centre'],
    directions: 'From Yaya Centre head west on Argwings Kodhek Road; the gate is 600 m on the left after the Kindaruma Road junction.',
    // On a single walled compound east of the road, square to the street grid like its neighbours (checked on the 3D map).
    // The site viewer cuts the compound's current buildings out of the 3D city.
    origin: { lat: -1.2949581, lon: 36.7820104 }, rot: 0,
    floors: 12, floorHeight: 3.2, podiumHeight: 4.6,
    // x from the west end of the block, metres. Depth 14 m.
    units: [
      { letter: 'A', face: -1, x: 0, w: 10, type: '3 bedroom', area: 140, base: 18500000, aspect: 'Corner unit: windows on two sides, balcony faces the garden', tour: 'three-bed' },
      { letter: 'B', face: -1, x: 10, w: 7, type: '2 bedroom', area: 98, base: 12900000, aspect: 'Balcony faces the garden', tour: 'two-bed' },
      { letter: 'C', face: 1, x: 21, w: 7, type: '2 bedroom', area: 98, base: 12900000, aspect: 'Balcony faces north, over the driveway', tour: 'two-bed' },
      { letter: 'D', face: 1, x: 28, w: 10, type: '3 bedroom', area: 140, base: 18500000, aspect: 'Corner unit: windows on two sides, balcony faces north', tour: 'three-bed' },
    ],
    core: { x: 17, w: 4 }, depth: 14, prefix: 'JC',
    preset: { '1A': 'sold', '1B': 'sold', '2C': 'sold', '3A': 'sold', '4D': 'sold', '5B': 'sold', '7C': 'sold', '9A': 'sold', '12D': 'sold', '1C': 'not_for_sale' },
    // Units the developer lets instead of selling: KES a month (listed on Clik as long rentals).
    to_let: { '6B': 95000, '8C': 95000, '10A': 140000 },
    deposit_pct: 10, booking_fee: 100000, title_fee: 250000, instalment_markup_pct: 0, plans: [0, 12, 24], reservation_days: 14,
    title_days: '90 days (sectional title)', completion: 'Ready to move in', status: 'for_sale',
  },
];

// ---------- the second demo company ----------
const MLIMA_PROJECTS = [
  {
    id: 'menengai-view',
    roadNames: ['Crater View Road (test)', 'Bahati Lane (test)'],
    name: 'Menengai View',
    location: 'Bahati, 6 km from Nakuru town',
    county: 'Nakuru',
    description: 'Level 1/8-acre plots looking up at Menengai Crater. Ten minutes from Nakuru town on tarmac.',
    amenities: ['Graded 9 m internal road', 'Water on site', 'Ready individual title deeds', 'Electricity along the boundary'],
    directions: 'From Nakuru town take the Bahati road north for 6 km; the gate is on the right after the market.',
    origin: { lat: -0.2318, lon: 36.1371 }, rot: 12,
    rows: [{ size: EIGHTH, count: 9, price: 750000 }, { size: EIGHTH, count: 9, price: 750000 }], prefix: 'MV',
    preset: { MV004: 'sold', MV005: 'sold', MV012: 'sold' },
    deposit_pct: 20, booking_fee: 30000, title_fee: 25000, instalment_markup_pct: 0, plans: [0, 6, 12], status: 'for_sale',
  },
];
const MLIMA_APARTMENTS = [
  {
    id: 'milimani-terraces',
    name: 'Milimani Terraces',
    location: 'Milimani, Nakuru',
    county: 'Nakuru',
    description: 'Six floors of 2-bedroom apartments on a quiet street, five minutes from the lake road. Finished and ready to move in.',
    amenities: ['Lift and backup generator', 'Borehole', 'One parking bay per unit', 'CCTV and night guard'],
    directions: 'From the Nakuru–Nairobi highway turn at the Milimani junction; the block is 400 m on the left.',
    origin: { lat: -0.2969, lon: 36.0612 }, rot: 8,
    floors: 6, floorHeight: 3.1, podiumHeight: 4.2,
    units: [
      { letter: 'A', face: -1, x: 0, w: 9, type: '2 bedroom', area: 92, base: 7400000, aspect: 'Corner unit, balcony faces the garden', tour: 'two-bed' },
      { letter: 'B', face: -1, x: 9, w: 8, type: '2 bedroom', area: 88, base: 7100000, aspect: 'Balcony faces the garden', tour: 'two-bed' },
      { letter: 'C', face: 1, x: 21, w: 8, type: '2 bedroom', area: 88, base: 7100000, aspect: 'Balcony faces the street', tour: 'two-bed' },
      { letter: 'D', face: 1, x: 29, w: 9, type: '2 bedroom', area: 92, base: 7400000, aspect: 'Corner unit, balcony faces the street', tour: 'two-bed' },
    ],
    core: { x: 17, w: 4 }, depth: 13, prefix: 'MT',
    preset: { '1A': 'sold', '2B': 'sold', '4C': 'sold' },
    to_let: { '3D': 45000 },
    deposit_pct: 10, booking_fee: 50000, title_fee: 150000, instalment_markup_pct: 0, plans: [0, 12], reservation_days: 14,
    title_days: '90 days (sectional title)', completion: 'Ready to move in', status: 'for_sale',
  },
];

// ---------- houses and commercial units ----------
// A row of units along one access road. Each unit is its lot's footprint; the 3D view stands a simple
// block on it (height by property type). Some are for sale (Commit with Clik), some to let (Rent), and
// a furnished house is let by the night (Book with Clik).
const MLIMA_ESTATES = [
  {
    id: 'lanet-gardens',
    roadNames: ['Lanet Close (test)'],
    kind: 'houses',
    name: 'Lanet Gardens',
    location: 'Lanet, 8 km from Nakuru town',
    county: 'Nakuru',
    description: 'Eight finished 3 and 4-bedroom houses in a gated close. Some for sale with a title, some to let, and one furnished house by the night.',
    amenities: ['Gated close with a night guard', 'Borehole and mains water', 'Paved road to every gate', 'Ten minutes to Nakuru town'],
    directions: 'From Nakuru take the Nairobi highway east to Lanet; turn left after the barracks and follow the signs for 1 km.',
    origin: { lat: -0.2896, lon: 36.1478 }, rot: -6, prefix: 'LG', depth: 30, road: 7, height: 6.5,
    units: [
      { n: 'H01', w: 20, type: '4 bedroom', area: 210, price: 16500000, property_type: 'house' },
      { n: 'H02', w: 18, type: '3 bedroom', area: 165, price: 12800000, property_type: 'house', status: 'sold' },
      { n: 'H03', w: 18, type: '3 bedroom', area: 165, price: 12800000, property_type: 'house' },
      { n: 'H04', w: 18, type: '3 bedroom', area: 165, price: 12800000, property_type: 'house', rent_monthly: 75000 },
      { n: 'H05', w: 18, type: '3 bedroom', area: 165, price: 12800000, property_type: 'house', rent_monthly: 75000 },
      { n: 'H06', w: 18, type: '3 bedroom', area: 165, price: 12800000, property_type: 'house' },
      { n: 'H07', w: 20, type: '4 bedroom', area: 210, price: 16500000, property_type: 'house', nightly_rate: 9500 },
      { n: 'H08', w: 20, type: '4 bedroom', area: 210, price: 16900000, property_type: 'house' },
    ],
    deposit_pct: 10, booking_fee: 100000, title_fee: 120000, instalment_markup_pct: 0, plans: [0, 12], reservation_days: 14,
    title_days: '60 days (individual title)', completion: 'Ready to move in', status: 'for_sale',
  },
  {
    id: 'kenyatta-avenue-plaza',
    kind: 'commercial',
    name: 'Kenyatta Avenue Plaza',
    location: 'Kenyatta Avenue, Nakuru CBD',
    county: 'Nakuru',
    description: 'Ground-floor shops on the avenue and offices behind them. Buy a unit outright or take a lease.',
    amenities: ['Street frontage on Kenyatta Avenue', 'Backup generator', 'Customer parking', '24-hour security'],
    directions: 'On Kenyatta Avenue, opposite the main post office.',
    origin: { lat: -0.2846, lon: 36.0703 }, rot: 14, prefix: 'KP', depth: 14, road: 8, height: 4.5,
    units: [
      { n: 'S01', w: 6, type: 'Shop', area: 72, price: 6800000, property_type: 'shop' },
      { n: 'S02', w: 6, type: 'Shop', area: 72, price: 6800000, property_type: 'shop', rent_monthly: 85000 },
      { n: 'S03', w: 6, type: 'Shop', area: 72, price: 6800000, property_type: 'shop', status: 'sold' },
      { n: 'S04', w: 6, type: 'Shop', area: 72, price: 6800000, property_type: 'shop', rent_monthly: 85000 },
      { n: 'O01', w: 10, type: 'Office suite', area: 140, price: 11500000, property_type: 'office' },
      { n: 'O02', w: 10, type: 'Office suite', area: 140, price: 11500000, property_type: 'office', rent_monthly: 120000 },
    ],
    deposit_pct: 20, booking_fee: 100000, title_fee: 150000, instalment_markup_pct: 0, plans: [0, 6, 12], reservation_days: 14,
    title_days: '90 days (sectional title)', completion: 'Ready to occupy', status: 'for_sale',
  },
];

/** A row of houses or commercial units facing one road. */
export function rowLayout(e) {
  const { origin: o, rot, depth, road } = e;
  let x = 0;
  const units = e.units.map((u) => {
    const out = { ...u, polygon: rect(o, rot, x, 0, u.w, depth) };
    x += u.w;
    return out;
  });
  const names = e.roadNames || [''];
  return {
    units,
    roads: [rect(o, rot, -road, depth, x + 2 * road, road)],
    roadLines: [{ line: [toLonLat(o, rot, -road - 2, depth + road / 2), toLonLat(o, rot, x + road, depth + road / 2)], width: road, name: names[0], reserve: road, buildingLine: 0 }],
    entrance: toLonLat(o, rot, -road - 2, depth + road / 2),
    boundary: rect(o, rot, -road - 2, -2, x + 2 * road + 4, depth + road + 4),
    center: toLonLat(o, rot, x / 2, (depth + road) / 2),
    building: { height: e.height },
  };
}

async function insertRow(q, t, e) {
  const l = rowLayout(e);
  await insertProject(q, t, { ...e, center_lat: l.center[1], center_lon: l.center[0], boundary: l.boundary, roads: l.roads, road_lines: l.roadLines, entrance: l.entrance, building: l.building });
  for (const u of l.units) {
    await insertPlot(q, t, e.id, {
      number: u.n, size_label: `${u.type} · ${u.area} m²`, area_m2: u.area, price: u.price, polygon: u.polygon,
      frontage: e.kind === 'commercial' ? (u.property_type === 'shop' ? 'Frontage on Kenyatta Avenue' : 'Behind the shops, own entrance') : 'Own gate onto the paved close',
      status: u.status || 'available', title_no: `DEMO/${e.prefix}/${u.n}`, unit_type: u.type, property_type: u.property_type,
      rent_monthly: u.rent_monthly ?? null, nightly_rate: u.nightly_rate ?? null,
    });
  }
}

// ---------- a single listing ----------
// One house on its own, listed by an agent for its (fictional) owner: unit photos, and a 3D model on the map
// that buyers also walk through. The model and photos are made by scripts/demo-house.py (Blender) and shipped
// in public/tours, like the other demo tours.
const HOUSE_MODEL = 'demo-house';
const SINGLES = [
  {
    id: 'kitengela-bungalow',
    name: 'Three-bedroom bungalow, Kitengela (test)',
    location: 'Kitengela, off Kitengela–Namanga Road',
    county: 'Kajiado',
    description: 'A finished three-bedroom bungalow on its own walled plot: open living and dining room, fitted kitchen, a bathroom and a paved drive. Sold by its owner through our agent.',
    amenities: ['Walled plot with a gate', 'Borehole water and mains electricity', 'Paved driveway', 'Individual title deed'],
    directions: 'From Kitengela town take the Namanga road for 4 km; the gate is 300 m past Acacia Ridge Gardens.',
    origin: { lat: -1.5262, lon: 36.9578 }, elevation: 1592,
    seller: { name: 'Owner (test)', phone: '+254 700 000 222', agreement: 'Sole agency to 30 June 2027 (test)' },
    deposit_pct: 10, booking_fee: 95000, title_fee: 45000, plans: [0, 6], title_days: '60 days',
    completion: 'Ready to move in', status: 'for_sale',
    plot: { number: '1', size_label: '3 bedroom · 140 m² on 528 m²', area_m2: 528, price: 9500000, unit_type: '3 bedroom house', property_type: 'house',
      frontage: 'Own gate onto the Namanga road service lane', title_no: 'DEMO/KB/1',
      photos: [
        { url: '/tours/demo-house-front.jpg', caption: 'From the gate (3D render)' },
        { url: '/tours/demo-house-garden.jpg', caption: 'The back garden (3D render)' },
        { url: '/tours/demo-house-living.jpg', caption: 'Living and dining room (3D render)' },
        { url: '/tours/demo-house-bedroom.jpg', caption: 'Main bedroom (3D render)' },
      ] },
    // The garden is 24 m by 22 m round the house (the model's own ground).
    lot: { w: 24, h: 22 },
  },
];

/** The demo house's model as a published capture of the listing's project, once per company. */
async function ensureHouseModel(q, t, sp) {
  const file = path.join(ROOT, 'public', 'tours', `${HOUSE_MODEL}.glb`);
  if (!fs.existsSync(file)) return;
  const { nodes, tree } = checkGlb(fs.readFileSync(file));
  const manifest = {
    id: HOUSE_MODEL, kind: 'model', title: 'The bungalow in 3D', scope: 'unit',
    capture: 'A 3D model made for this demo: how the house is laid out, not a photograph', credit: 'Model: Kweli demo',
    file: `/tours/${HOUSE_MODEL}.glb`, nodes, tree,
    placement: { lon: sp.origin.lon, lat: sp.origin.lat, height: sp.elevation, heading: 0, scale: 1, units: 'm' },
    parts: { House: `${sp.id}-${sp.plot.number}` },
    // glTF metres: +x east, +y up, -z north. Eye height 1.6 m over the 0.3 m floor.
    stations: [
      { name: 'Front door', pos: [-2.3, 1.9, 2.6], look: [-5, 1.4, 0] },
      { name: 'Living room', pos: [-3.0, 1.9, 1.5], look: [-6.2, 1.2, 3.8] },
      { name: 'Kitchen', pos: [-2.0, 1.9, -2.5], look: [-6.5, 1.2, -4.2] },
      { name: 'Main bedroom', pos: [6.4, 1.9, 1.0], look: [5.4, 0.8, 3.6] },
      { name: 'Back garden', pos: [-9.0, 1.7, -10.0], look: [0, 2.2, -2] },
    ],
  };
  if (await q.get('SELECT 1 FROM captures WHERE tenant_id = ? AND id = ?', [t, HOUSE_MODEL])) {
    // Kept up to date with the shipped file; where it is shown is the owner's call after the first time.
    await q.run("UPDATE captures SET manifest = ? WHERE tenant_id = ? AND id = ? AND source = 'builtin'", [JSON.stringify(manifest), t, HOUSE_MODEL]);
    return;
  }
  await q.run(`INSERT INTO captures (tenant_id, id, kind, status, source, title, scope, captured_by, manifest, project_id, published_at, published_by, created_by)
    VALUES (?, ?, 'model', 'published', 'builtin', ?, 'unit', 'Kweli demo', ?, ?, now(), 'Kweli', 'Kweli')`,
  [t, HOUSE_MODEL, manifest.title, JSON.stringify(manifest), sp.id]);
  await q.run("UPDATE projects SET model = ? WHERE tenant_id = ? AND id = ? AND model = ''", [HOUSE_MODEL, t, sp.id]);
  await q.run("UPDATE plots SET tour = ? WHERE tenant_id = ? AND id = ? AND tour = ''", [HOUSE_MODEL, t, `${sp.id}-${sp.plot.number}`]);
}

async function insertSingle(q, t, sp) {
  const polygon = rect(sp.origin, 0, -sp.lot.w / 2, -sp.lot.h / 2, sp.lot.w, sp.lot.h);
  await insertProject(q, t, { ...sp, kind: 'houses', single: true, center_lat: sp.origin.lat, center_lon: sp.origin.lon, boundary: polygon, roads: [],
    building: { height: 6.5 } });
  const { photos, ...plot } = sp.plot;
  await insertPlot(q, t, sp.id, { ...plot, polygon });
  await q.run('UPDATE plots SET photos = ? WHERE tenant_id = ? AND id = ?', [JSON.stringify(photos), t, `${sp.id}-${plot.number}`]);
}

const ROOT = path.resolve(import.meta.dirname, '..');
const savannaBrand = () => {
  const b = JSON.parse(fs.readFileSync(path.join(ROOT, 'brand.json'), 'utf8'));
  delete b._note;
  delete b.companyName;
  return b;
};

/** The demo tenants. All parties are fictional and marked "(test)". */
export const DEMO_TENANTS = [
  {
    id: 'savanna', name: 'Savanna Homes (test)', brand: savannaBrand,
    land: PROJECTS, apartments: APARTMENTS, singles: SINGLES,
    elevation: { 'jacaranda-court': 1745, 'acacia-ridge': 1592, 'mugumo-heights': 1510, 'kijani-valley': 2000 },
  },
  {
    id: 'mlima', name: 'Mlima Estates (test)',
    brand: () => ({
      tagline: 'Plots and apartments around Nakuru. See it in 3D, then visit.',
      logoText: 'ME', primaryColor: '#24508f', accentColor: '#e0782f',
      phone: '+254 700 000 111', whatsapp: '254700000111', email: 'sales@mlima.example', paybill: '174379',
      legalFooter: 'Mlima Estates (test) is a fictional company used to demonstrate Kweli.',
      siteVisitDays: [1, 3, 5, 6], siteVisitPickupPoints: ['Nakuru town, Kenyatta Avenue', 'Naivasha Total station', "At the property (I'll make my own way)"],
      demoBanner: 'Demo company and demo listings. Payments are simulated.',
    }),
    land: MLIMA_PROJECTS, apartments: MLIMA_APARTMENTS, rows: MLIMA_ESTATES,
    elevation: { 'menengai-view': 1880, 'milimani-terraces': 1840, 'lanet-gardens': 1880, 'kenyatta-avenue-plaza': 1850 },
  },
];

export function apartmentLayout(a) {
  const { origin: o, rot, depth } = a;
  const length = Math.max(...a.units.map((u) => u.x + u.w));
  const units = [];
  for (let f = 1; f <= a.floors; f++) {
    for (const u of a.units) {
      const premium = 1 + (f - 1) * 0.01 + (f === a.floors ? 0.07 : 0); // higher floors cost more; top floor is penthouse level
      units.push({ number: `${f}${u.letter}`, floor: f, ...u, price: u.base * premium, polygon: rect(o, rot, u.x, 0, u.w, depth) });
    }
  }
  return {
    units,
    building: {
      floors: a.floors, floorHeight: a.floorHeight, podiumHeight: a.podiumHeight,
      footprint: rect(o, rot, 0, 0, length, depth),
      core: rect(o, rot, a.core.x, 0, a.core.w, depth),
      heading: rot, depth,
      // which side each unit's balcony faces: -1 = garden side, 1 = street side
      faces: Object.fromEntries(a.units.map((u) => [u.letter, u.face])),
    },
    boundary: rect(o, rot, -12, -14, length + 24, depth + 30),
    roads: [rect(o, rot, -12, depth + 6, length + 24, 6), rect(o, rot, length + 2, -14, 6, depth + 20)],
    center: toLonLat(o, rot, length / 2, depth / 2),
  };
}

/** Insert one project row. Shared by the seed and the onboarding wizard. */
export async function insertProject(q, t, p) {
  await q.run(
    `INSERT INTO projects (tenant_id, id, name, location, county, description, amenities, directions, center_lat, center_lon, boundary, roads, road_lines, entrance,
      deposit_pct, booking_fee, title_fee, instalment_markup_pct, plans, reservation_days, title_days, status, kind, building, completion, elevation, single, agent_id, seller)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [t, p.id, p.name, p.location, p.county, p.description || '', JSON.stringify(p.amenities || []), p.directions || '', p.center_lat, p.center_lon,
      JSON.stringify(p.boundary || []), JSON.stringify(p.roads || []), JSON.stringify(p.road_lines || []), p.entrance ? JSON.stringify(p.entrance) : '', p.deposit_pct ?? 30, p.booking_fee ?? 50000, p.title_fee ?? 30000,
      p.instalment_markup_pct ?? 0, JSON.stringify(p.plans || [0, 3, 6, 12]), p.reservation_days ?? 14, p.title_days || '30 working days',
      p.status || 'for_sale', p.kind || 'land', JSON.stringify(p.building ?? null), p.completion || '', p.elevation || 0,
      Boolean(p.single), p.agent_id ?? null, JSON.stringify(p.seller || {})],
  );
}

/** Insert one plot or unit row. */
export async function insertPlot(q, t, projectId, u) {
  await q.run(
    `INSERT INTO plots (tenant_id, id, project_id, number, size_label, area_m2, price, polygon, frontage, status, title_no, floor, unit_type, aspect, tour, rent_monthly,
      property_type, nightly_rate)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [t, `${projectId}-${u.number}`, projectId, u.number, u.size_label, u.area_m2, Math.round(u.price), JSON.stringify(u.polygon), u.frontage || '',
      u.status || 'available', u.title_no || '', u.floor ?? null, u.unit_type || '', u.aspect || '', u.tour || '', u.rent_monthly ?? null,
      u.property_type || '', u.nightly_rate ?? null],
  );
}

async function insertLand(q, t, p) {
  const l = layout(p.origin, p.rot, p.rows[0], p.rows[1], p.prefix, p.roadNames);
  await insertProject(q, t, { ...p, kind: 'land', center_lat: l.center[1], center_lon: l.center[0], boundary: l.boundary, roads: l.roads, road_lines: l.roadLines, entrance: l.entrance });
  for (const plot of l.plots) {
    await insertPlot(q, t, p.id, {
      number: plot.number, size_label: plot.size.label, area_m2: +(plot.size.w * plot.size.h).toFixed(1), price: Math.round(plot.price / 10000) * 10000,
      polygon: plot.polygon, frontage: plot.frontage, status: p.preset[plot.number] || 'available', title_no: `DEMO/${p.prefix}/${plot.number.slice(2)}`,
    });
  }
}

async function insertApartments(q, t, a) {
  const l = apartmentLayout(a);
  await insertProject(q, t, { ...a, kind: 'apartments', center_lat: l.center[1], center_lon: l.center[0], boundary: l.boundary, roads: l.roads, building: l.building });
  for (const u of l.units) {
    await insertPlot(q, t, a.id, {
      number: u.number, size_label: `${u.type} · ${u.area} m²`, area_m2: u.area, price: Math.round(u.price / 10000) * 10000, polygon: u.polygon,
      frontage: `Floor ${u.floor}. ${u.aspect}`, status: a.preset[u.number] || 'available', title_no: `DEMO/${a.prefix}/${u.number}`,
      floor: u.floor, unit_type: u.type, aspect: u.aspect, tour: u.tour,
    });
  }
}

/** Mark the units the developer lets (only where no rent is set yet). */
async function setRents(q, t, a) {
  for (const [n, rent] of Object.entries(a.to_let || {}))
    await q.run("UPDATE plots SET rent_monthly = ? WHERE tenant_id = ? AND id = ? AND rent_monthly IS NULL AND status = 'available'", [rent, t, `${a.id}-${n}`]);
}

/** Keep existing demo projects on their current sites and shapes (sales status, deals and payments are untouched). */
async function syncGeometry(q, t, spec) {
  // Roads and the boundary an owner changed since are kept as they are.
  const setProject = 'UPDATE projects SET center_lat = ?, center_lon = ?, boundary = CASE WHEN geometry_edited THEN boundary ELSE ? END, roads = CASE WHEN geometry_edited THEN roads ELSE ? END WHERE tenant_id = ? AND id = ?';
  const setPlot = 'UPDATE plots SET polygon = ? WHERE tenant_id = ? AND id = ?';
  // Named roads and the gate for demo estates made before roads were drawn as lines (never over an owner's edit).
  const setLines = "UPDATE projects SET road_lines = ?, entrance = ? WHERE tenant_id = ? AND id = ? AND NOT geometry_edited AND road_lines = '[]'";
  for (const p of spec.land) {
    const l = layout(p.origin, p.rot, p.rows[0], p.rows[1], p.prefix, p.roadNames);
    await q.run(setProject, [l.center[1], l.center[0], JSON.stringify(l.boundary), JSON.stringify(l.roads), t, p.id]);
    await q.run(setLines, [JSON.stringify(l.roadLines), JSON.stringify(l.entrance), t, p.id]);
    for (const plot of l.plots) await q.run(setPlot, [JSON.stringify(plot.polygon), t, `${p.id}-${plot.number}`]);
  }
  for (const a of spec.apartments) {
    const l = apartmentLayout(a);
    await q.run(setProject, [l.center[1], l.center[0], JSON.stringify(l.boundary), JSON.stringify(l.roads), t, a.id]);
    await q.run('UPDATE projects SET building = ? WHERE tenant_id = ? AND id = ?', [JSON.stringify(l.building), t, a.id]);
    for (const u of l.units) {
      await q.run(setPlot, [JSON.stringify(u.polygon), t, `${a.id}-${u.number}`]);
      await q.run('UPDATE plots SET frontage = ?, aspect = ? WHERE tenant_id = ? AND id = ?', [`Floor ${u.floor}. ${u.aspect}`, u.aspect, t, `${a.id}-${u.number}`]);
    }
    await setRents(q, t, a);
  }
  for (const e of spec.rows || []) {
    const l = rowLayout(e);
    await q.run(setLines, [JSON.stringify(l.roadLines), JSON.stringify(l.entrance), t, e.id]);
  }
  for (const [id, m] of Object.entries(spec.elevation || {})) await q.run('UPDATE projects SET elevation = ? WHERE tenant_id = ? AND id = ? AND elevation = 0', [m, t, id]);
}

const TENANT_TABLES = ['link_clicks', 'events', 'payments', 'site_visits', 'deals', 'customers', 'clik_customers', 'plots', 'projects'];

/**
 * Create the demo tenants and their estates. Without reset, only what is missing is added, so existing
 * deals are kept. With reset, the demo tenants' sales data is wiped (other tenants are never touched).
 * Returns the staff password if one had to be made up (printed once by the caller).
 */
export async function seed({ reset = false } = {}) {
  let madePassword = '';
  const given = [process.env.DEMO_STAFF_PASSWORD, process.env.ADMIN_PASSWORD].find((p) => String(p || '').length >= 10);
  const staffPassword = () => given || (madePassword ||= crypto.randomBytes(12).toString('base64url'));
  await db.tx(async (q) => {
    for (const spec of DEMO_TENANTS) {
      const t = spec.id;
      if (!(await q.get('SELECT 1 FROM tenants WHERE id = ?', [t]))) await createTenant(q, { id: t, name: spec.name, brand: cleanBrand(spec.brand()) });
      // Kweli's own demo companies are never invoiced (also for databases made before billing existed).
      await q.run("UPDATE tenants SET billing_state = 'comp', plan = 'scale' WHERE id = ? AND billing_state IN ('trial', 'pending')", [t]);
      await q.run('UPDATE tenants SET kyb_verified = true WHERE id = ?', [t]);
      // Buyers reserve through Clik now: the old demo tagline said M-Pesa (an owner's own wording is kept).
      const old = await q.get('SELECT brand FROM tenants WHERE id = ?', [t]);
      const brand = JSON.parse(old?.brand || '{}');
      if (brand.tagline === 'Walk through it in 3D before you visit. Reserve it with M-Pesa.') {
        brand.tagline = 'Walk through it in 3D before you visit. Reserve it with Clik.';
        await q.run('UPDATE tenants SET brand = ? WHERE id = ?', [JSON.stringify(brand), t]);
      }
      if (reset) for (const table of TENANT_TABLES) await q.run(`DELETE FROM ${table} WHERE tenant_id = ?`, [t]);
      const has = async (id) => q.get('SELECT 1 FROM projects WHERE tenant_id = ? AND id = ?', [t, id]);
      for (const p of spec.land) if (!(await has(p.id))) await insertLand(q, t, p);
      for (const a of spec.apartments) if (!(await has(a.id))) await insertApartments(q, t, a);
      for (const e of spec.rows || []) if (!(await has(e.id))) await insertRow(q, t, e);
      for (const sp of spec.singles || []) {
        if (!(await has(sp.id))) await insertSingle(q, t, sp);
        await ensureHouseModel(q, t, sp);
      }
      await syncGeometry(q, t, spec);
      // Demo staff: one per role. Emails end in .test; the password comes from DEMO_STAFF_PASSWORD (or ADMIN_PASSWORD), if 10+ characters.
      for (const role of ['owner', 'sales', 'viewer']) {
        const email = `${role}@${t}.test`;
        if (!(await q.get('SELECT 1 FROM staff_users WHERE tenant_id = ? AND email = ?', [t, email])))
          await addStaff(q, t, { email, name: `${role[0].toUpperCase()}${role.slice(1)} (test)`, role, password: staffPassword() });
      }
    }
    // The single-site Kweli kept its Clik key in .env; it becomes Savanna's key, encrypted in the database.
    const envKey = String(process.env.CLIK_API_KEY || '');
    if (/^clik_(test|live)_/.test(envKey)) {
      await q.run("UPDATE tenants SET clik_key_enc = ?, clik_link = 'manual_key' WHERE id = 'savanna' AND clik_key_enc = ''", [secrets.seal('savanna', envKey)]);
    }
  });
  return { madePassword };
}

if (process.argv[1] === import.meta.filename) {
  await init();
  await seed({ reset: process.argv.includes('--reset') });
  console.log('Seeded demo tenants:', await db.all('SELECT tenant_id, id, (SELECT COUNT(*) FROM plots WHERE plots.tenant_id = projects.tenant_id AND project_id = projects.id) AS plots FROM projects ORDER BY tenant_id, seq'));
  await db.close();
}
