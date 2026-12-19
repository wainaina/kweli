// Storage: Postgres through a small adapter.
//
//   DATABASE_URL=postgres://…   real Postgres (production, through `pg`)
//   otherwise                    embedded Postgres (PGlite) in data/pg, or in memory for tests
//                                (KWELI_DB=memory). Nothing to install.
//
// Queries are written with `?` placeholders (turned into $1, $2, … here) and return plain rows.
// Every table carries tenant_id; every query in src/ filters on it. Composite foreign keys
// (tenant_id, id) make it impossible to point one tenant's row at another tenant's row.
import crypto from 'node:crypto';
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
    tx: (fn) => exclusive(() => pg.transaction((t) => fn({ ...api(async (text, params) => (await t.query(text, params)).rows), exec: (sql) => t.exec(sql) }))),
    // One process owns an embedded database, so the in-process guard in withLock/tryLock is the whole lock.
    lockSession: () => ({ lock: async () => true, tryLock: async () => true, unlock: async () => {}, end: async () => {} }),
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
        const out = await fn({ ...api(async (text, params) => (await client.query(text, params)).rows), exec: (sql) => client.query(sql) });
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    // Advisory locks live on one connection of their own (not the pool): a job holding a lock while it runs
    // must never take a pool connection its own queries need. If that connection drops, Postgres frees its locks.
    lockSession() {
      let client = null;
      const conn = async () => {
        if (client) return client;
        const c = new pgmod.Client({ connectionString: url });
        c.on('error', () => { if (client === c) client = null; });
        await c.connect();
        return (client = c);
      };
      // One query at a time on this connection (a blocking lock() is only used at start-up: schema and seed).
      let tail = Promise.resolve();
      const q = (sql, key) => {
        const run = tail.then(async () => (await (await conn()).query(sql, key)).rows[0]?.ok);
        tail = run.catch(() => {});
        return run;
      };
      return {
        lock: (key) => q('SELECT pg_advisory_lock($1::int, $2::int)::text AS ok', key).then(() => true),
        tryLock: (key) => q('SELECT pg_try_advisory_lock($1::int, $2::int) AS ok', key),
        unlock: (key) => q('SELECT pg_advisory_unlock($1::int, $2::int) AS ok', key).catch(() => false),
        end: async () => { const c = client; client = null; await c?.end().catch(() => {}); },
      };
    },
    close: () => pool.end(),
  };
}

// ---- advisory locks: one name → one lock across every Kweli process on this database ----
const LOCK_SPACE = 0x4b57_4c49; // 'KWLI': Kweli's own key space, so its locks never collide with anyone else's
export const lockKey = (name) => [LOCK_SPACE, crypto.createHash('sha256').update(String(name)).digest().readInt32BE(0)];

/** Add withLock (wait for the lock) and tryLock (skip if another process holds it) to an adapter. A name is
 *  also held in this process while its holder runs: Postgres would let the same connection take it twice. */
function withLocks(d) {
  const session = d.lockSession();
  const held = new Set();
  const queue = new Map();
  const local = (name, fn) => {
    const prev = queue.get(name) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    queue.set(name, tail);
    tail.then(() => queue.get(name) === tail && queue.delete(name));
    return run;
  };
  return Object.assign(d, {
    /** Run fn while holding the named lock, waiting for it if another process has it. */
    withLock: (name, fn) => local(name, async () => {
      const key = lockKey(name);
      await session.lock(key);
      held.add(name);
      try {
        return await fn();
      } finally {
        held.delete(name);
        await session.unlock(key);
      }
    }),
    /** Run fn only if nobody holds the named lock: { ran: true, value } or { ran: false }. */
    async tryLock(name, fn) {
      if (held.has(name) || queue.has(name)) return { ran: false };
      held.add(name);
      const key = lockKey(name);
      let got = false;
      try {
        got = await session.tryLock(key);
        if (!got) return { ran: false };
        return { ran: true, value: await fn() };
      } finally {
        if (got) await session.unlock(key);
        held.delete(name);
      }
    },
    close: ((close) => async () => { await session.end(); await close(); })(d.close),
  });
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
  tour TEXT NOT NULL DEFAULT '',                 -- id of the walk-through: a capture (see captures)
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
ALTER TABLE deals ADD COLUMN IF NOT EXISTS campaign TEXT NOT NULL DEFAULT '';
ALTER TABLE deals ADD COLUMN IF NOT EXISTS assigned_to BIGINT;                        -- staff_users.id looking after the lead
ALTER TABLE deals ADD COLUMN IF NOT EXISTS follow_up_on DATE;                         -- next call or task
ALTER TABLE deals ADD COLUMN IF NOT EXISTS follow_up_note TEXT NOT NULL DEFAULT '';
ALTER TABLE deals ADD COLUMN IF NOT EXISTS sold_by BIGINT;                            -- staff_users.id credited with the sale (commission), set at reservation
ALTER TABLE deals ADD COLUMN IF NOT EXISTS deposit_days INTEGER;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS messaging TEXT NOT NULL DEFAULT '{}';    -- JSON: channels, automatic messages, SMS and email templates
ALTER TABLE customers ADD COLUMN IF NOT EXISTS no_messages BOOLEAN NOT NULL DEFAULT false; -- asked not to get SMS or email
CREATE TABLE IF NOT EXISTS outbox (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  deal_id BIGINT NOT NULL,
  channel TEXT NOT NULL,                         -- sms | whatsapp | email
  to_addr TEXT NOT NULL,
  kind TEXT NOT NULL,                            -- payment_received | due_soon | overdue | visit_tomorrow | enquiry | custom
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  status TEXT NOT NULL,                          -- simulated (no provider) | queued | sent | failed
  dedupe TEXT,                                   -- automatic messages: one per event and channel
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, deal_id) REFERENCES deals(tenant_id, id),
  UNIQUE (tenant_id, dedupe)
);
CREATE INDEX IF NOT EXISTS outbox_tenant ON outbox (tenant_id, id DESC);
-- Outbox for tenancies and tests too, and real delivery through each company's provider.
ALTER TABLE outbox ALTER COLUMN deal_id DROP NOT NULL;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS tenancy_id BIGINT;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS html TEXT NOT NULL DEFAULT '';           -- the email as sent (branded layout)
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT '';
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS provider_id TEXT NOT NULL DEFAULT '';
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS error TEXT NOT NULL DEFAULT '';
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS next_try_at TIMESTAMPTZ;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS outbox_queued ON outbox (status, next_try_at) WHERE status = 'queued';
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS delivery TEXT NOT NULL DEFAULT '';         -- from the provider's report: delivered | failed | pending
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS delivery_note TEXT NOT NULL DEFAULT '';
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS outbox_provider_id ON outbox (tenant_id, provider_id) WHERE provider_id <> '';
ALTER TABLE deals ADD COLUMN IF NOT EXISTS charges INTEGER NOT NULL DEFAULT 0;        -- approved late-payment charges, KES
ALTER TABLE deals ADD COLUMN IF NOT EXISTS plan_start TIMESTAMPTZ;                    -- a new payment plan starts here (else reserved_at)
CREATE TABLE IF NOT EXISTS deal_changes (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  deal_id BIGINT NOT NULL,
  kind TEXT NOT NULL,                            -- discount | charge | plan | refund | move_unit | move_buyer
  amount INTEGER NOT NULL DEFAULT 0,
  detail TEXT NOT NULL DEFAULT '{}',
  words TEXT NOT NULL,                           -- what it does, in words
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,                          -- pending | approved | rejected
  asked_by TEXT NOT NULL,
  decided_by TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ,
  FOREIGN KEY (tenant_id, deal_id) REFERENCES deals(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS deal_changes_deal ON deal_changes (tenant_id, deal_id);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS consent_at TIMESTAMPTZ;                -- agreed to be contacted and to the privacy notice
ALTER TABLE customers ADD COLUMN IF NOT EXISTS consent_where TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS tenancies (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  ref TEXT NOT NULL UNIQUE,                      -- TN…: the tenant's reference (and Paybill account, later)
  plot_id TEXT NOT NULL,
  customer_id BIGINT NOT NULL,
  rent INTEGER NOT NULL,
  deposit INTEGER NOT NULL DEFAULT 0,
  due_day INTEGER NOT NULL DEFAULT 1,
  start_on DATE NOT NULL,
  end_on DATE,
  status TEXT NOT NULL,                          -- active | ended
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, plot_id) REFERENCES plots(tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers(tenant_id, id)
);
ALTER TABLE tenancies ADD COLUMN IF NOT EXISTS plot_status_before TEXT NOT NULL DEFAULT 'available';  -- restored when it ends
CREATE TABLE IF NOT EXISTS rent_charges (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  tenancy_id BIGINT NOT NULL REFERENCES tenancies(id),
  period TEXT NOT NULL,                          -- YYYY-MM
  amount INTEGER NOT NULL,
  due_on DATE NOT NULL,
  UNIQUE (tenancy_id, period)
);
CREATE TABLE IF NOT EXISTS rent_payments (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  tenancy_id BIGINT NOT NULL REFERENCES tenancies(id),
  amount INTEGER NOT NULL,
  method TEXT NOT NULL,
  receipt TEXT NOT NULL,
  paid_on DATE NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, receipt)
);
CREATE TABLE IF NOT EXISTS repairs (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  tenancy_id BIGINT REFERENCES tenancies(id),
  plot_id TEXT NOT NULL,
  title TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'normal',       -- low | normal | urgent
  status TEXT NOT NULL,                          -- open | in_progress | done
  reported_by TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS privacy_requests (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  customer_id BIGINT NOT NULL,
  kind TEXT NOT NULL,                            -- erase
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,                          -- open | done
  closed_by TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at TIMESTAMPTZ,
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers(tenant_id, id)
);                      -- days to pay the deposit, fixed at reservation
ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS commission_pct NUMERIC(5,2) NOT NULL DEFAULT 0;  -- % of the price on sales they look after         -- JSON utm tags of the ad or link that brought the lead (campaign.js)
ALTER TABLE projects ADD COLUMN IF NOT EXISTS share TEXT NOT NULL DEFAULT '{}';       -- JSON listing page: headline, summary, photo, card, cardKey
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

-- Kweli's own settings as a platform (one row each): its Clik webhook endpoint and sealed signing secret.
CREATE TABLE IF NOT EXISTS platform_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Custom domains: a company's own address, mapped once it proves it controls it (a TXT record).
ALTER TABLE tenant_hosts ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'subdomain';   -- subdomain | custom
ALTER TABLE tenant_hosts ADD COLUMN IF NOT EXISTS verified BOOLEAN NOT NULL DEFAULT true;    -- custom domains start false
ALTER TABLE tenant_hosts ADD COLUMN IF NOT EXISTS token TEXT NOT NULL DEFAULT '';
ALTER TABLE tenant_hosts ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE tenant_hosts ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
ALTER TABLE tenant_hosts ADD COLUMN IF NOT EXISTS checked_at TIMESTAMPTZ;
ALTER TABLE tenant_hosts ADD COLUMN IF NOT EXISTS last_error TEXT NOT NULL DEFAULT '';

-- Billing: a plan (limits in config/plans.json), a trial, and invoices recorded here (paid outside Kweli).
-- Own subdomain switched on (paid, DNS record added); until then the site is at <platform host>/s/<slug>/.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS subdomain_live BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT 'growth';
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS billing_state TEXT NOT NULL DEFAULT 'trial';   -- trial | active | comp (no charge)
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS trial_ends_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '14 days');
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS suspended_reason TEXT NOT NULL DEFAULT '';   -- '' | billing | admin
CREATE TABLE IF NOT EXISTS invoices (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  number TEXT NOT NULL UNIQUE,                   -- KW-<year>-<000001>
  plan TEXT NOT NULL,
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  amount INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'KES',
  status TEXT NOT NULL DEFAULT 'open',           -- open | paid | void
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  due_at TIMESTAMPTZ NOT NULL,
  paid_at TIMESTAMPTZ,
  paid_ref TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  UNIQUE (tenant_id, period_start)               -- one invoice per period, however often billing runs
);

-- Media (logos, photos): stored on local disk or an S3-compatible bucket; bytes count toward the plan.
CREATE TABLE IF NOT EXISTS media (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key TEXT NOT NULL,                             -- <tenant>/<sha256 prefix>.<ext>
  content_type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  store TEXT NOT NULL,                           -- local | s3
  url TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

-- Who did what: staff and super-admin actions, and what the system did on its own (billing, Clik).
CREATE TABLE IF NOT EXISTS audit_log (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT REFERENCES tenants(id) ON DELETE SET NULL,
  actor_kind TEXT NOT NULL,                      -- staff | super | system | public
  actor TEXT NOT NULL DEFAULT '',                -- staff email, 'super-admin', 'billing', …
  action TEXT NOT NULL,                          -- e.g. staff.add, brand.update, tenant.suspend
  target TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '{}',             -- JSON, never secrets
  ip TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_tenant ON audit_log (tenant_id, id DESC);

CREATE UNIQUE INDEX IF NOT EXISTS tenants_clik_business ON tenants (clik_business) WHERE clik_business <> '';
CREATE SEQUENCE IF NOT EXISTS invoice_number_seq;
-- Phase 3: deeper Clik.
-- The last deal Clik reported (its JSON: stages, payments, documents, approvals) for the timeline.
ALTER TABLE deals ADD COLUMN IF NOT EXISTS clik_snapshot TEXT NOT NULL DEFAULT '';
ALTER TABLE deals ADD COLUMN IF NOT EXISTS clik_synced_at TIMESTAMPTZ;
-- The company's link as Clik last reported it (active | suspended | revoked), and its Sign in with Clik client.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS clik_biz_status TEXT NOT NULL DEFAULT '';
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS clik_biz_checked_at TIMESTAMPTZ;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS clik_revoked_by TEXT NOT NULL DEFAULT '';
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS oidc_client_id TEXT NOT NULL DEFAULT '';
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS oidc_redirects TEXT NOT NULL DEFAULT '[]';
ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS clik_sub TEXT NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN IF NOT EXISTS clik_customer TEXT NOT NULL DEFAULT '';   -- cus_… (per business on Clik)

-- Notifications in Kweli: for staff (the company) or for one customer.
CREATE TABLE IF NOT EXISTS notifications (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  audience TEXT NOT NULL,                          -- staff | customer
  customer_id BIGINT,
  deal_id BIGINT,
  kind TEXT NOT NULL,                              -- deal | stage | payment | document | message | support | link
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  dedupe TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS notifications_dedupe ON notifications (tenant_id, audience, dedupe) WHERE dedupe IS NOT NULL;
CREATE INDEX IF NOT EXISTS notifications_feed ON notifications (tenant_id, audience, customer_id, id DESC);

-- Buyers signed in with Clik (a cookie session per company site).
CREATE TABLE IF NOT EXISTS buyer_sessions (
  token_hash TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id BIGINT NOT NULL,
  clik_customer TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
-- OpenID Connect requests in flight (state → PKCE verifier and nonce), a few minutes each.
CREATE TABLE IF NOT EXISTS oidc_requests (
  state TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  purpose TEXT NOT NULL,                           -- buyer | staff
  redirect_uri TEXT NOT NULL,
  return_to TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Listing sync to Clik: what was last sent (hash of the feed item), and how it went.
ALTER TABLE plots ADD COLUMN IF NOT EXISTS clik_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE plots ADD COLUMN IF NOT EXISTS clik_sync TEXT NOT NULL DEFAULT '';        -- '' never | synced | error
ALTER TABLE plots ADD COLUMN IF NOT EXISTS clik_sync_error TEXT NOT NULL DEFAULT '';
ALTER TABLE plots ADD COLUMN IF NOT EXISTS clik_sync_warn TEXT NOT NULL DEFAULT '';   -- what Clik skipped (a media item, the return link)
ALTER TABLE plots ADD COLUMN IF NOT EXISTS clik_synced_at TIMESTAMPTZ;
ALTER TABLE deals ADD COLUMN IF NOT EXISTS clik_took_plot BOOLEAN NOT NULL DEFAULT false;   -- this Clik deal marked its plot sold/let

-- Captures: a walk-through (360° photos, later 3D scans and drone sites) uploaded by staff, reviewed, then published.
-- plots.tour holds a capture id. The demo tours shipped in public/tours/ become captures too (source 'builtin').
CREATE TABLE IF NOT EXISTS captures (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  project_id TEXT,                               -- the project it belongs to ('' or NULL: any)
  kind TEXT NOT NULL,                            -- pano | splat | drone_site
  status TEXT NOT NULL DEFAULT 'uploading',      -- uploading | queued | processing | failed | ready_for_review | published | archived
  source TEXT NOT NULL DEFAULT 'upload',         -- upload | builtin
  title TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'show',            -- show: a show unit of the same type | unit: this exact unit
  captured_by TEXT NOT NULL DEFAULT '',          -- who took the photos (a person or a capture partner)
  captured_on DATE,
  manifest TEXT NOT NULL DEFAULT '{}',           -- JSON: what tour.html plays (rooms and hotspots, or a scan and stations)
  checks TEXT NOT NULL DEFAULT '{}',             -- JSON: what the publisher confirmed (no faces, occupants agreed)
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ,
  published_by TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (tenant_id, id)
);

-- 3D scans: processing jobs for captures (phone video -> splat), run by workers outside the web server.
-- A worker claims a job with a lease; if it goes quiet the job goes back to the queue (3 tries).
CREATE TABLE IF NOT EXISTS capture_jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  capture_id TEXT NOT NULL,
  kind TEXT NOT NULL,                            -- splat (drone_site later)
  status TEXT NOT NULL DEFAULT 'queued',         -- queued | running | done | failed | cancelled
  attempts INT NOT NULL DEFAULT 0,
  worker_id TEXT NOT NULL DEFAULT '',
  claimed_until TIMESTAMPTZ,
  stage TEXT NOT NULL DEFAULT '',                -- frames | cameras | train | compress | upload
  progress REAL NOT NULL DEFAULT 0,              -- 0..1 within the stage
  error TEXT NOT NULL DEFAULT '',                -- plain words for staff
  detail TEXT NOT NULL DEFAULT '',               -- the tool's last lines, for Kweli
  stats TEXT NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS capture_jobs_open ON capture_jobs (status, created_at);
CREATE INDEX IF NOT EXISTS capture_jobs_capture ON capture_jobs (tenant_id, capture_id);

-- The computers that process jobs: your own (a Mac) or rented cloud GPUs Kweli starts and stops.
CREATE TABLE IF NOT EXISTS capture_workers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'own',              -- own | cloud
  token_hash TEXT NOT NULL,                      -- sha256 of its key; the key is shown once
  state TEXT NOT NULL DEFAULT 'active',          -- own: active | revoked; cloud: starting | running | stopped
  provider_id TEXT NOT NULL DEFAULT '',          -- cloud: the provider's machine id
  hourly_usd REAL,                               -- cloud: the rate the provider quoted
  info TEXT NOT NULL DEFAULT '{}',               -- what the worker says about itself (tools, OS)
  current_job TEXT NOT NULL DEFAULT '',
  online_at TIMESTAMPTZ,                         -- first time it asked for work
  last_seen_at TIMESTAMPTZ,
  last_job_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  stopped_at TIMESTAMPTZ
);

-- Single listings: a project with one unit (one house, flat or plot), listed by an agent or the owner.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS single BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS agent_id BIGINT;                        -- staff_users.id: new leads on this project go to them
ALTER TABLE projects ADD COLUMN IF NOT EXISTS seller TEXT NOT NULL DEFAULT '{}';     -- JSON, private: { name, phone, agreement } of the owner selling through the agency
-- A unit's own photos: JSON [{ url, caption }], the company's own media only, up to 20. Shown on its page and sent to Clik.
ALTER TABLE plots ADD COLUMN IF NOT EXISTS photos TEXT NOT NULL DEFAULT '[]';
-- The project's published 3D model (a capture of kind "model"), shown on its map instead of the drawn blocks.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS model TEXT NOT NULL DEFAULT '';
-- Roads as drawn ([{ line, width, name, reserve, buildingLine }]; roads keeps the surfaces made from them),
-- and the site entrance ([lon, lat] on the boundary, or '').
ALTER TABLE projects ADD COLUMN IF NOT EXISTS road_lines TEXT NOT NULL DEFAULT '[]';
ALTER TABLE projects ADD COLUMN IF NOT EXISTS entrance TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN IF NOT EXISTS geometry_edited BOOLEAN NOT NULL DEFAULT false;   -- roads or boundary changed by an owner after setup

-- Tours: a free preview, and the full tour after a quick sign-in (per company: off | full | all; off until an owner turns it on).
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS tour_gate TEXT NOT NULL DEFAULT 'off';
ALTER TABLE customers ADD COLUMN IF NOT EXISTS phone_verified_at TIMESTAMPTZ;
-- A one-time sign-in code sent by SMS (the fallback while Sign in with Clik isn't available). Never the code itself.
CREATE TABLE IF NOT EXISTS buyer_codes (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, phone)
);
CREATE TABLE IF NOT EXISTS saved_homes (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id BIGINT NOT NULL,
  plot_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, customer_id, plot_id)
);
-- A signed-in buyer watching a full tour: how far they got (a start, then a beat every 30 s). Shown on the lead.
CREATE TABLE IF NOT EXISTS tour_views (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id BIGINT NOT NULL,
  deal_id BIGINT,
  capture_id TEXT NOT NULL,
  rooms_seen TEXT NOT NULL DEFAULT '[]',          -- JSON names of the rooms or spots visited
  rooms_total INTEGER NOT NULL DEFAULT 0,
  seconds INTEGER NOT NULL DEFAULT 0,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tour_views_customer ON tour_views (tenant_id, customer_id, started_at DESC);
CREATE INDEX IF NOT EXISTS tour_views_deal ON tour_views (tenant_id, deal_id);

CREATE INDEX IF NOT EXISTS deals_tenant_stage ON deals (tenant_id, stage);
CREATE INDEX IF NOT EXISTS payments_deal ON payments (tenant_id, deal_id);
CREATE INDEX IF NOT EXISTS events_deal ON events (tenant_id, deal_id);
CREATE INDEX IF NOT EXISTS visits_deal ON site_visits (tenant_id, deal_id);

-- Licence trial (SC-6): free for one project until the first sale on Clik or 90 days, for companies Clik has
-- verified (KYB). Companies that existed before this are counted as verified (added true, then the default
-- turns false for new ones), so nobody is locked out. billing_state gains 'pending': signed up, not verified.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS kyb_verified BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE tenants ALTER COLUMN kyb_verified SET DEFAULT false;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS trial_started_at TIMESTAMPTZ;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS trial_end_reason TEXT NOT NULL DEFAULT '';   -- '' | trial_days | first_sale
`;

// ---- schema versions ----
// Step 1 is the idempotent script above. It runs on every start, as it always has, so databases made before
// versions existed (and additions to it) keep working. Every later change is a new numbered step at the end of
// STEPS: it runs once, in order, inside a transaction, and is recorded in schema_versions. Never edit or
// renumber a step that has shipped. All of this runs under one advisory lock, so two processes starting
// together (web and worker, or several web copies) never race: the second waits, then finds nothing to do.
export const STEPS = [
  { version: 1, name: 'base schema (idempotent script)', sql: SCHEMA, everyStart: true },
  // Taps on a listing page's WhatsApp button, counted per day, project and ad tag. Only a number: no visitor,
  // phone, address or device is stored, so nothing here is personal data.
  { version: 2, name: 'link_clicks: anonymous WhatsApp tap counts', sql: `
CREATE TABLE IF NOT EXISTS link_clicks (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  kind TEXT NOT NULL,                         -- 'whatsapp'
  project_id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',            -- the ad or link tag, as campaignLabel() writes it; '' for none
  clicks INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, day, kind, project_id, source)
);` },
  // Identity rule ID-5: a person whose Clik access is suspended (customer.access_suspended) can't sign in here
  // until Clik restores it (customer.access_restored). Only the customer id and when: Clik shares no reason.
  // Buyer sessions now last at most 7 days (were 14): sessions already open are cut to 7 days from now.
  { version: 3, name: 'identity ID-5: clik_access, staff holds, buyer sessions at most 7 days, sign-in only when linked', sql: `
CREATE TABLE IF NOT EXISTS clik_access (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer TEXT NOT NULL,                     -- cus_… (this company's customer id on Clik)
  state TEXT NOT NULL,                        -- suspended | restored
  changed_at TIMESTAMPTZ NOT NULL,            -- when Clik says it happened (occurred_at), so a late event can't undo a newer one
  PRIMARY KEY (tenant_id, customer)
);
UPDATE buyer_sessions SET expires_at = LEAST(expires_at, now() + interval '7 days');
-- When a session began, so a late customer.revoked ends only the sessions made before it.
ALTER TABLE buyer_sessions ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
-- A staff member whose Clik access is suspended: their Clik link is undone (clik_sub cleared) and the id kept
-- here, so their password can't sign them in either until Clik restores access.
ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS clik_hold TEXT NOT NULL DEFAULT '';
-- Sign in with Clik needs a company linked through Kweli (Clik's events for it arrive by its business). A client
-- kept from a link that is gone, or pasted without a check, is dropped; an owner turns it on again.
UPDATE tenants SET oidc_client_id = '', oidc_redirects = '[]' WHERE oidc_client_id <> '' AND (clik_link <> 'platform' OR clik_business = '');` },
];
export const SCHEMA_VERSION = STEPS.at(-1).version;

/** Bring the schema up to the last step. Returns the versions applied by this call. */
export async function migrate(d, steps = STEPS) {
  return d.withLock('schema', async () => {
    await d.exec(`CREATE TABLE IF NOT EXISTS schema_versions (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    const done = new Set((await d.all('SELECT version FROM schema_versions')).map((r) => Number(r.version)));
    const applied = [];
    let last = 0;
    for (const step of steps) {
      if (!(step.version > last)) throw new Error(`schema step ${step.version} is out of order`);
      last = step.version;
      if (done.has(step.version) && !step.everyStart) continue;
      await d.tx(async (q) => {
        await q.exec(step.sql);
        await q.run('INSERT INTO schema_versions (version, name) VALUES (?, ?) ON CONFLICT (version) DO NOTHING', [step.version, step.name]);
      });
      if (!done.has(step.version)) applied.push(step.version);
    }
    return applied;
  });
}

/** The highest schema version recorded in this database (0 if none). */
export async function schemaVersion(d = db) {
  const r = await d.get('SELECT max(version) AS v FROM schema_versions').catch(() => null);
  return Number(r?.v || 0);
}

/** Open the database named by the environment and bring its schema up to date. */
export async function open(target = process.env.DATABASE_URL || process.env.KWELI_DB || path.join(DATA_DIR, 'pg'), { steps } = {}) {
  const d = withLocks(/^postgres(ql)?:\/\//.test(target) ? await openPg(target) : await openPglite(target));
  await migrate(d, steps);
  return d;
}

/** The app's database, opened once by whoever starts first (server, seed or tests). */
export let db = null;
export async function init(target) {
  if (!db) db = await open(target);
  return db;
}

/** The embedded database (PGlite in data/pg) is one process only: the server marks it while it runs. */
export const embeddedPath = () => (process.env.DATABASE_URL || process.env.KWELI_DB ? '' : path.join(DATA_DIR, 'pg'));
export const serverPidFile = () => path.join(DATA_DIR, 'server.pid');
