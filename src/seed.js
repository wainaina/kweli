// Demo data: fictional estates and plots. A real seller replaces this with their own
// survey data (plot polygons from the subdivision scheme / mutation forms).
import { db, tx } from './db.js';

const FT = 0.3048;
const EIGHTH = { w: 50 * FT, h: 100 * FT, label: '1/8 acre (50 × 100 ft)' };
const QUARTER = { w: 100 * FT, h: 100 * FT, label: '1/4 acre (100 × 100 ft)' };
const ROAD = 9; // metres, graded access road

/** Convert local metres (x east, y north), rotated by `rot` degrees, to [lon, lat]. */
function toLonLat(origin, rot, x, y) {
  const r = (rot * Math.PI) / 180;
  const ex = x * Math.cos(r) - y * Math.sin(r);
  const ny = x * Math.sin(r) + y * Math.cos(r);
  const lat = origin.lat + ny / 111320;
  const lon = origin.lon + ex / (111320 * Math.cos((origin.lat * Math.PI) / 180));
  return [+lon.toFixed(7), +lat.toFixed(7)];
}
const rect = (o, rot, x, y, w, h) => [
  toLonLat(o, rot, x, y),
  toLonLat(o, rot, x + w, y),
  toLonLat(o, rot, x + w, y + h),
  toLonLat(o, rot, x, y + h),
];

/**
 * Two rows of plots facing a central road. rows: [{ size, count, price }, { size, count, price }].
 * Returns plots, road polygon and boundary.
 */
function layout(origin, rot, rowA, rowB, prefix) {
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
  return {
    plots,
    roads: [rect(origin, rot, -ROAD, yRoad, width + 2 * ROAD, ROAD), rect(origin, rot, -ROAD, -2, ROAD, total + 4)],
    boundary: rect(origin, rot, -ROAD - 2, -2, width + ROAD + 4, total + 4),
    center: toLonLat(origin, rot, width / 2, total / 2),
  };
}

const PROJECTS = [
  {
    id: 'acacia-ridge',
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

function apartmentLayout(a) {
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

function insertApartments(a) {
  const l = apartmentLayout(a);
  db.prepare(
    `INSERT INTO projects (id, name, location, county, description, amenities, directions, center_lat, center_lon, boundary, roads,
      deposit_pct, booking_fee, title_fee, instalment_markup_pct, plans, reservation_days, title_days, status, kind, building, completion)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'apartments', ?, ?)`,
  ).run(a.id, a.name, a.location, a.county, a.description, JSON.stringify(a.amenities), a.directions, l.center[1], l.center[0],
    JSON.stringify(l.boundary), JSON.stringify(l.roads), a.deposit_pct, a.booking_fee, a.title_fee, a.instalment_markup_pct,
    JSON.stringify(a.plans), a.reservation_days, a.title_days, a.status, JSON.stringify(l.building), a.completion);
  for (const u of l.units) {
    db.prepare(
      `INSERT INTO plots (id, project_id, number, size_label, area_m2, price, polygon, frontage, status, title_no, floor, unit_type, aspect, tour)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(`${a.id}-${u.number}`, a.id, u.number, `${u.type} · ${u.area} m²`, u.area, Math.round(u.price / 10000) * 10000,
      JSON.stringify(u.polygon), `Floor ${u.floor}. ${u.aspect}`, a.preset[u.number] || 'available', `DEMO/${a.prefix}/${u.number}`,
      u.floor, u.type, u.aspect, u.tour);
  }
  setRents(a);
}

/** Mark the units the developer lets (only where no rent is set yet). */
function setRents(a) {
  for (const [n, rent] of Object.entries(a.to_let || {}))
    db.prepare("UPDATE plots SET rent_monthly = ? WHERE id = ? AND rent_monthly IS NULL AND status = 'available'").run(rent, `${a.id}-${n}`);
}

const ELEVATION = { 'jacaranda-court': 1745, 'acacia-ridge': 1592, 'mugumo-heights': 1510, 'kijani-valley': 2000 };

/** Keep existing demo projects on their current sites and shapes (sales status, deals and payments are untouched). */
function syncGeometry() {
  const setProject = db.prepare('UPDATE projects SET center_lat = ?, center_lon = ?, boundary = ?, roads = ? WHERE id = ?');
  const setPlot = db.prepare('UPDATE plots SET polygon = ? WHERE id = ?');
  for (const p of PROJECTS) {
    const l = layout(p.origin, p.rot, p.rows[0], p.rows[1], p.prefix);
    setProject.run(l.center[1], l.center[0], JSON.stringify(l.boundary), JSON.stringify(l.roads), p.id);
    for (const plot of l.plots) setPlot.run(JSON.stringify(plot.polygon), `${p.id}-${plot.number}`);
  }
  for (const a of APARTMENTS) {
    const l = apartmentLayout(a);
    setProject.run(l.center[1], l.center[0], JSON.stringify(l.boundary), JSON.stringify(l.roads), a.id);
    db.prepare('UPDATE projects SET building = ? WHERE id = ?').run(JSON.stringify(l.building), a.id);
    for (const u of l.units) {
      setPlot.run(JSON.stringify(u.polygon), `${a.id}-${u.number}`);
      db.prepare('UPDATE plots SET frontage = ?, aspect = ? WHERE id = ?').run(`Floor ${u.floor}. ${u.aspect}`, u.aspect, `${a.id}-${u.number}`);
    }
    setRents(a);
  }
}

export function seed({ reset = false } = {}) {
  const has = (id) => db.prepare('SELECT 1 FROM projects WHERE id = ?').get(id);
  tx(() => {
    if (reset) for (const t of ['events', 'payments', 'site_visits', 'deals', 'customers', 'plots', 'projects']) db.exec(`DELETE FROM ${t}`);
    // Without --reset, only projects that are missing are added, so existing deals are kept.
    for (const p of PROJECTS) {
      if (has(p.id)) continue;
      const l = layout(p.origin, p.rot, p.rows[0], p.rows[1], p.prefix);
      db.prepare(
        `INSERT INTO projects (id, name, location, county, description, amenities, directions, center_lat, center_lon, boundary, roads,
          deposit_pct, booking_fee, title_fee, instalment_markup_pct, plans, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(p.id, p.name, p.location, p.county, p.description, JSON.stringify(p.amenities), p.directions, l.center[1], l.center[0],
        JSON.stringify(l.boundary), JSON.stringify(l.roads), p.deposit_pct, p.booking_fee, p.title_fee, p.instalment_markup_pct, JSON.stringify(p.plans), p.status);
      for (const plot of l.plots) {
        db.prepare(
          `INSERT INTO plots (id, project_id, number, size_label, area_m2, price, polygon, frontage, status, title_no)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(`${p.id}-${plot.number}`, p.id, plot.number, plot.size.label, +(plot.size.w * plot.size.h).toFixed(1),
          Math.round(plot.price / 10000) * 10000, JSON.stringify(plot.polygon), plot.frontage,
          p.preset[plot.number] || 'available', `DEMO/${p.prefix}/${plot.number.slice(2)}`);
      }
    }
    for (const a of APARTMENTS) if (!has(a.id)) insertApartments(a);
    syncGeometry();
    // Approximate site levels (ellipsoidal metres) so the 3D city view can place drawings at once.
    for (const [id, m] of Object.entries(ELEVATION)) db.prepare('UPDATE projects SET elevation = ? WHERE id = ? AND elevation = 0').run(m, id);
  });
}

if (process.argv[1] === import.meta.filename) {
  seed({ reset: process.argv.includes('--reset') });
  console.log('Seeded demo estates:', db.prepare('SELECT id, (SELECT COUNT(*) FROM plots WHERE project_id = projects.id) plots FROM projects').all());
}
