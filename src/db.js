import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve(import.meta.dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(process.env.PLOTVIEW_DB || path.join(DATA_DIR, 'plotview.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  location TEXT NOT NULL,
  county TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  amenities TEXT NOT NULL DEFAULT '[]',        -- JSON array of strings
  directions TEXT NOT NULL DEFAULT '',
  center_lat REAL NOT NULL,
  center_lon REAL NOT NULL,
  boundary TEXT NOT NULL DEFAULT '[]',         -- JSON [[lon,lat],...]
  roads TEXT NOT NULL DEFAULT '[]',            -- JSON array of polygons
  deposit_pct INTEGER NOT NULL DEFAULT 30,
  booking_fee INTEGER NOT NULL DEFAULT 50000,  -- counts toward the deposit
  title_fee INTEGER NOT NULL DEFAULT 30000,    -- separate from the price
  instalment_markup_pct INTEGER NOT NULL DEFAULT 0,
  plans TEXT NOT NULL DEFAULT '[0,3,6,12]',    -- months; 0 = cash
  reservation_days INTEGER NOT NULL DEFAULT 14,
  title_days TEXT NOT NULL DEFAULT '30 working days',
  status TEXT NOT NULL DEFAULT 'for_sale'      -- for_sale | sold_out | coming_soon
);

CREATE TABLE IF NOT EXISTS plots (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  number TEXT NOT NULL,
  size_label TEXT NOT NULL,                    -- e.g. 1/8 acre (50x100 ft)
  area_m2 REAL NOT NULL,
  price INTEGER NOT NULL,                      -- cash price, KES
  polygon TEXT NOT NULL,                       -- JSON [[lon,lat],...]
  frontage TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'available',    -- available | held | reserved | sold | not_for_sale
  title_no TEXT NOT NULL DEFAULT '',
  UNIQUE(project_id, number)
);

CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS deals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL UNIQUE,                    -- also the M-Pesa account number
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  plot_id TEXT REFERENCES plots(id),
  plan_months INTEGER,                         -- 0 cash, 3/6/12
  price INTEGER,                               -- locked price for this deal
  deposit INTEGER,
  booking_fee INTEGER,
  title_fee INTEGER,
  stage TEXT NOT NULL,
  hold_until TEXT,                             -- checkout hold while paying the booking fee
  reserved_until TEXT,                         -- deposit deadline
  reserved_at TEXT,
  source TEXT NOT NULL DEFAULT 'web',
  lost_reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS site_visits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deal_id INTEGER NOT NULL REFERENCES deals(id),
  visit_date TEXT NOT NULL,
  pickup TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'booked',       -- booked | attended | no_show | cancelled
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deal_id INTEGER NOT NULL REFERENCES deals(id),
  amount INTEGER NOT NULL,
  method TEXT NOT NULL,                        -- mpesa_stk | mpesa_paybill | bank | cash
  status TEXT NOT NULL DEFAULT 'pending',      -- pending | success | failed
  phone TEXT NOT NULL DEFAULT '',
  checkout_id TEXT UNIQUE,
  receipt TEXT UNIQUE,
  result_desc TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deal_id INTEGER NOT NULL REFERENCES deals(id),
  kind TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// Columns added for apartment projects. Older databases get them on start.
function addColumns(table, cols) {
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  for (const [name, def] of Object.entries(cols)) if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
}
addColumns('projects', {
  kind: "TEXT NOT NULL DEFAULT 'land'",          // land | apartments
  building: "TEXT NOT NULL DEFAULT 'null'",      // JSON: blocks, floors, floor height (apartments only)
  completion: "TEXT NOT NULL DEFAULT ''",        // e.g. 'Ready to move in' or 'Completion Q4 2027'
  elevation: 'REAL NOT NULL DEFAULT 0',          // approx. ground height above the WGS84 ellipsoid, m (survey level); refined on the map
});
addColumns('plots', {
  floor: 'INTEGER',                              // apartments: 0 = ground
  unit_type: "TEXT NOT NULL DEFAULT ''",         // e.g. '2 bedroom'
  aspect: "TEXT NOT NULL DEFAULT ''",            // which way the balcony faces
  tour: "TEXT NOT NULL DEFAULT ''",              // id of the captured walk-through (public/tours/<id>.json)
  rent_monthly: 'INTEGER',                       // apartments to let: KES a month (NULL = for sale)
  clik_listing: "TEXT NOT NULL DEFAULT ''",      // Clik listing id (lst_…), set by the Clik sync
  clik_url: "TEXT NOT NULL DEFAULT ''",          // Clik's Commit with Clik link for it ('' if Clik can't take the deal)
});
// Customers who connected with Clik (Connect with Clik). Clik holds their details; we keep the reference.
db.exec(`CREATE TABLE IF NOT EXISTS clik_customers (
  session_id TEXT PRIMARY KEY,                   -- cs_… consent request
  status TEXT NOT NULL,                          -- open | completed | cancelled | expired
  customer TEXT,                                 -- cus_… once completed
  name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
