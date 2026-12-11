// Storage: Postgres through a small adapter.
//
//   DATABASE_URL=postgres://…   real Postgres (production, through `pg`)
//   otherwise                    embedded Postgres (PGlite) in data/pg, or in memory for tests
//                                (KWELI_DB=memory). Nothing to install.
//
// Queries are written with `?` placeholders (turned into $1, $2, … here) and return plain rows.
// Every table carries tenant_id; every query in src/ filters on it. Composite foreign keys
// (tenant_id, id) make it impossible to point one tenant's row at another tenant's row.
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve(import.meta.dirname, '..', 'data');

/** `?` → `$n`, skipping quoted strings. */
export function numbered(sql) {
  let n = 0;
  let out = '';
  let quote = null;
  for (const c of sql) {
    if (quote) {
      if (c === quote) quote = null;
      out += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      out += c;
    } else if (c === '?') out += '$' + ++n;
    else out += c;
  }
  return out;
}

// bigint (COUNT, SUM of int) and numeric come back as strings by default; the app wants numbers.
const toNumber = (v) => (v == null ? v : Number(v));

/** A tiny FIFO lock: PGlite is one connection, so a transaction must not interleave with other queries. */
function lock() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  };
}

/** Wrap a raw `query(text, params) → rows` function into the app's API. */
function api(query) {
  return {
    all: (sql, params = []) => query(numbered(sql), params),
    get: async (sql, params = []) => (await query(numbered(sql), params))[0],
    run: (sql, params = []) => query(numbered(sql), params),
  };
}

async function openPglite(dir) {
  const { PGlite } = await import('@electric-sql/pglite');
  if (dir !== 'memory') fs.mkdirSync(dir, { recursive: true });
  const pg = new PGlite(dir === 'memory' ? undefined : dir, { parsers: { 20: toNumber, 1700: toNumber } });
  await pg.waitReady;
  const exclusive = lock();
  const raw = async (text, params) => (await pg.query(text, params)).rows;
  return {
    kind: 'pglite',
    ...api((text, params) => exclusive(() => raw(text, params))),
    exec: (sql) => exclusive(() => pg.exec(sql)),
    tx: (fn) => exclusive(() => pg.transaction((t) => fn({ ...api(async (text, params) => (await t.query(text, params)).rows) }))),
    close: () => pg.close(),
  };
}

async function openPg(url) {
  const { default: pgmod } = await import('pg');
  pgmod.types.setTypeParser(20, toNumber);
  pgmod.types.setTypeParser(1700, toNumber);
  const pool = new pgmod.Pool({ connectionString: url, max: Number(process.env.DATABASE_POOL || 10) });
  return {
    kind: 'pg',
    ...api(async (text, params) => (await pool.query(text, params)).rows),
    exec: (sql) => pool.query(sql),
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn(api(async (text, params) => (await client.query(text, params)).rows));
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,                           -- short slug, also the default subdomain
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',         -- active | suspended
  brand TEXT NOT NULL DEFAULT '{}',              -- JSON: logo, colours, contacts, legal footer, site-visit settings
  clik_key_enc TEXT NOT NULL DEFAULT '',         -- AES-256-GCM, see src/secrets.js; never sent to a browser
  clik_link TEXT NOT NULL DEFAULT 'none',        -- none | manual_key | platform (provisioned by Clik's platform-partner API)
  clik_business TEXT NOT NULL DEFAULT '',        -- Clik business id once linked through the platform
  clik_link_session TEXT NOT NULL DEFAULT '',    -- open platform link request, if any
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tenant_hosts (
  host TEXT PRIMARY KEY,                         -- lower-case hostname, no port
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS staff_users (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL,                            -- owner | sales | viewer
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, email)
);

CREATE TABLE IF NOT EXISTS staff_sessions (
  token_hash TEXT PRIMARY KEY,                   -- sha256 of the bearer token
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES staff_users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'session',          -- session | handoff (one use, after onboarding)
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  seq BIGSERIAL,
  name TEXT NOT NULL,
  location TEXT NOT NULL,
  county TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  amenities TEXT NOT NULL DEFAULT '[]',          -- JSON array of strings
  directions TEXT NOT NULL DEFAULT '',
  center_lat DOUBLE PRECISION NOT NULL,
  center_lon DOUBLE PRECISION NOT NULL,
  boundary TEXT NOT NULL DEFAULT '[]',           -- JSON [[lon,lat],...]
  roads TEXT NOT NULL DEFAULT '[]',              -- JSON array of polygons
  deposit_pct INTEGER NOT NULL DEFAULT 30,
  booking_fee INTEGER NOT NULL DEFAULT 50000,    -- counts toward the deposit
  title_fee INTEGER NOT NULL DEFAULT 30000,      -- separate from the price
  instalment_markup_pct INTEGER NOT NULL DEFAULT 0,
  plans TEXT NOT NULL DEFAULT '[0,3,6,12]',      -- months; 0 = cash
  reservation_days INTEGER NOT NULL DEFAULT 14,
  title_days TEXT NOT NULL DEFAULT '30 working days',
  status TEXT NOT NULL DEFAULT 'for_sale',       -- for_sale | sold_out | coming_soon
  kind TEXT NOT NULL DEFAULT 'land',             -- land | apartments | houses | commercial
  building TEXT NOT NULL DEFAULT 'null',         -- JSON: apartments: floors, floor height; houses/commercial: { height }
  completion TEXT NOT NULL DEFAULT '',
  elevation DOUBLE PRECISION NOT NULL DEFAULT 0, -- approx. ground height above the WGS84 ellipsoid, m
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS plots (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  number TEXT NOT NULL,
  size_label TEXT NOT NULL,
  area_m2 DOUBLE PRECISION NOT NULL,
  price INTEGER NOT NULL,                        -- cash price, KES
  polygon TEXT NOT NULL,                         -- JSON [[lon,lat],...]
  frontage TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'available',      -- available | held | reserved | sold | let | not_for_sale
  title_no TEXT NOT NULL DEFAULT '',
  floor INTEGER,                                 -- apartments: 0 = ground
  unit_type TEXT NOT NULL DEFAULT '',
  aspect TEXT NOT NULL DEFAULT '',
  tour TEXT NOT NULL DEFAULT '',                 -- id of the captured walk-through (public/tours/<id>.json)
  rent_monthly INTEGER,                          -- apartments to let: KES a month (NULL = for sale)
  clik_listing TEXT NOT NULL DEFAULT '',
  clik_url TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, project_id, number),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS customers (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, phone)
);

CREATE TABLE IF NOT EXISTS deals (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  ref TEXT NOT NULL UNIQUE,                      -- also the M-Pesa account number; unique across tenants
  customer_id BIGINT NOT NULL,
  project_id TEXT NOT NULL,
  plot_id TEXT,
  plan_months INTEGER,
  price INTEGER,
  deposit INTEGER,
  booking_fee INTEGER,
  title_fee INTEGER,
  stage TEXT NOT NULL,
  hold_until TIMESTAMPTZ,
  reserved_until TIMESTAMPTZ,
  reserved_at TIMESTAMPTZ,
  source TEXT NOT NULL DEFAULT 'web',
  lost_reason TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers(tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id),
  FOREIGN KEY (tenant_id, plot_id) REFERENCES plots(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS site_visits (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  deal_id BIGINT NOT NULL,
  visit_date TEXT NOT NULL,                      -- YYYY-MM-DD
  pickup TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'booked',         -- booked | attended | no_show | cancelled
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, deal_id) REFERENCES deals(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS payments (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  deal_id BIGINT NOT NULL,
  amount INTEGER NOT NULL,
  method TEXT NOT NULL,                          -- mpesa_stk | mpesa_paybill | bank | cash
  status TEXT NOT NULL DEFAULT 'pending',        -- pending | success | failed
  phone TEXT NOT NULL DEFAULT '',
  checkout_id TEXT UNIQUE,
  receipt TEXT,                                  -- unique per tenant; STK receipts (from Daraja) unique everywhere
  result_desc TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  FOREIGN KEY (tenant_id, deal_id) REFERENCES deals(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS events (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  deal_id BIGINT NOT NULL,
  kind TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, deal_id) REFERENCES deals(tenant_id, id)
);

-- Customers who connected with Clik (Connect with Clik). Clik holds their details; we keep the reference.
CREATE TABLE IF NOT EXISTS clik_customers (
  session_id TEXT PRIMARY KEY,                   -- cs_… consent request
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  status TEXT NOT NULL,                          -- open | completed | cancelled | expired
  customer TEXT,                                 -- cus_… once completed
  name TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_receipt_key;
CREATE UNIQUE INDEX IF NOT EXISTS payments_receipt_tenant ON payments (tenant_id, receipt);
CREATE UNIQUE INDEX IF NOT EXISTS payments_receipt_stk ON payments (receipt) WHERE method = 'mpesa_stk';
-- Phase 2: listing types, Clik deals and platform webhooks.
ALTER TABLE plots ADD COLUMN IF NOT EXISTS property_type TEXT NOT NULL DEFAULT '';   -- '' (land) | apartment | house | office | shop | warehouse
ALTER TABLE plots ADD COLUMN IF NOT EXISTS nightly_rate INTEGER;                     -- short stays: KES a night (Book with Clik)
ALTER TABLE plots ADD COLUMN IF NOT EXISTS clik_action TEXT NOT NULL DEFAULT '';     -- commit | rent | book: which Clik button
ALTER TABLE plots ADD COLUMN IF NOT EXISTS clik_status TEXT NOT NULL DEFAULT '';     -- the listing's status on Clik, last we heard
ALTER TABLE deals ADD COLUMN IF NOT EXISTS clik_deal TEXT NOT NULL DEFAULT '';       -- deal_… when the deal runs on Clik
ALTER TABLE deals ADD COLUMN IF NOT EXISTS clik_state TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS deals_clik_deal ON deals (tenant_id, clik_deal) WHERE clik_deal <> '';

-- Every webhook Clik sent us, once. The event id makes a retried or replayed delivery a no-op.
CREATE TABLE IF NOT EXISTS clik_events (
  id TEXT PRIMARY KEY,                           -- evt_…
  tenant_id TEXT REFERENCES tenants(id) ON DELETE SET NULL,   -- from the event's business; NULL if unknown
  business TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL,
  livemode BOOLEAN NOT NULL DEFAULT false,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',        -- pending | done | ignored | failed
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  occurred_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  done_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS clik_events_pending ON clik_events (status, received_at) WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS deals_tenant_stage ON deals (tenant_id, stage);
CREATE INDEX IF NOT EXISTS payments_deal ON payments (tenant_id, deal_id);
CREATE INDEX IF NOT EXISTS events_deal ON events (tenant_id, deal_id);
CREATE INDEX IF NOT EXISTS visits_deal ON site_visits (tenant_id, deal_id);
`;

/** Open the database named by the environment and create the schema. */
export async function open(target = process.env.DATABASE_URL || process.env.KWELI_DB || path.join(DATA_DIR, 'pg')) {
  const d = /^postgres(ql)?:\/\//.test(target) ? await openPg(target) : await openPglite(target);
  await d.exec(SCHEMA);
  return d;
}

/** The app's database, opened once by whoever starts first (server, seed or tests). */
export let db = null;
export async function init(target) {
  if (!db) db = await open(target);
  return db;
}
