import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db } from './db.js';
import { seed } from './seed.js';
import * as sales from './sales.js';
import * as mpesa from './mpesa.js';
import * as clik from './clik.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const brand = JSON.parse(fs.readFileSync(path.join(ROOT, 'brand.json'), 'utf8'));
const PORT = Number(process.env.PORT || 4300);
const HOST = process.env.HOST || '127.0.0.1';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');

seed();
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));
// Which websites may embed the buyer pages. Staff pages can never be framed.
const EMBED_ORIGINS = String(process.env.EMBED_ALLOWED_ORIGINS || '')
  .split(/[\s,]+/)
  .filter((o) => /^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o));
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  const staff = req.path.startsWith('/admin') || req.path.startsWith('/api/admin');
  res.set('Content-Security-Policy', `frame-ancestors ${staff ? "'none'" : ["'self'", ...EMBED_ORIGINS].join(' ')}`);
  next();
});

// ---- tiny fixed-window rate limiter (per IP + bucket) ----
const hits = new Map();
const limit = (bucket, max, windowMs) => (req, res, next) => {
  const key = `${bucket}:${req.ip}`;
  const now = Date.now();
  const h = hits.get(key);
  if (!h || now > h.reset) hits.set(key, { n: 1, reset: now + windowMs });
  else if (++h.n > max) return res.status(429).json({ error: 'Too many requests. Please wait a minute.' });
  next();
};

const wrap = (fn) => async (req, res) => {
  try {
    res.json(await fn(req, res));
  } catch (e) {
    const status = e instanceof sales.SalesError ? e.status : 500;
    if (status === 500) console.error(e);
    res.status(status).json({ error: status === 500 ? 'Something went wrong' : e.message });
  }
};

// ---------------- public: catalogue ----------------
// GOOGLE_MAPS_API_KEY is a browser key (Map Tiles API only, restricted to this site's address), so it is safe to hand to the page.
app.get('/api/brand', wrap(() => ({ ...brand, mpesaMode: mpesa.MODE, maxPerTransaction: mpesa.MAX_PER_TRANSACTION, googleMapsKey: process.env.GOOGLE_MAPS_API_KEY || '', clik: clikLinks() })));

// Clik: plots and units synced to Clik (src/clik.js) get Clik's "Commit with Clik" link.
function clikLinks() {
  return clik.enabled() ? clik.links() : {};
}

// Connect with Clik: start a consent request and send the customer to Clik. Clik only returns to an
// https site, so without PUBLIC_BASE_URL the customer finishes on Clik and staff read the outcome
// from /api/admin/clik/customers (we never trust the redirect alone anyway).
app.get('/clik/connect', limit('clik-connect', 10, 60000), async (req, res) => {
  if (!clik.enabled()) return res.status(404).send('Clik is not set up.');
  try {
    const site = String(process.env.PUBLIC_BASE_URL || '');
    const back = site.startsWith('https://') ? `${site}/?clik=connected` : `${process.env.CLIK_URL}/settings/connected-businesses`;
    res.redirect(303, await clik.startConnect(back));
  } catch (e) {
    res.status(502).send(e.message);
  }
});

app.get('/api/projects', wrap(() =>
  db.prepare(
    `SELECT p.id, p.name, p.location, p.county, p.description, p.amenities, p.center_lat, p.center_lon, p.status,
            p.deposit_pct, p.plans, p.title_days, p.instalment_markup_pct, p.kind, p.completion,
            GROUP_CONCAT(DISTINCT pl.unit_type) AS unit_types,
            MIN(CASE WHEN pl.status = 'available' THEN pl.price END) AS from_price,
            SUM(pl.status = 'available') AS available, COUNT(pl.id) AS total,
            GROUP_CONCAT(DISTINCT pl.size_label) AS sizes
     FROM projects p LEFT JOIN plots pl ON pl.project_id = p.id GROUP BY p.id ORDER BY p.rowid`,
  ).all().map((p) => ({ ...p, amenities: JSON.parse(p.amenities), plans: JSON.parse(p.plans), sizes: (p.sizes || '').split(','), unit_types: (p.unit_types || '').split(',').filter(Boolean) })),
));

app.get('/api/projects/:id', wrap((req) => {
  const p = sales.getProject(req.params.id);
  const plots = db
    .prepare('SELECT id, number, size_label, area_m2, price, rent_monthly, polygon, frontage, status, floor, unit_type, aspect, tour FROM plots WHERE project_id = ? ORDER BY number')
    .all(p.id)
    .map((x) => ({ ...x, polygon: JSON.parse(x.polygon), status: x.status === 'held' ? 'reserved' : x.status }));
  return { ...p, plots };
}));

// One unit or plot with its project's headline terms (used by the walk-through page).
app.get('/api/units/:id', wrap((req) => {
  const u = sales.getPlot(req.params.id);
  const p = sales.getProject(u.project_id);
  return {
    id: u.id, number: u.number, size_label: u.size_label, area_m2: u.area_m2, price: u.price, frontage: u.frontage, floor: u.floor,
    unit_type: u.unit_type, aspect: u.aspect, tour: u.tour, status: u.status === 'held' ? 'reserved' : u.status,
    project: { id: p.id, name: p.name, location: p.location, kind: p.kind, deposit_pct: p.deposit_pct, booking_fee: p.booking_fee, completion: p.completion },
  };
}));

app.get('/api/quote', wrap((req) => {
  const plot = sales.getPlot(req.query.plotId);
  return sales.quote(sales.getProject(plot.project_id), plot, req.query.months);
}));

// ---------------- public: site visits & reservations ----------------
app.post('/api/site-visits', limit('visit', 10, 60000), wrap((req) => sales.bookSiteVisit(req.body || {}, brand)));

app.post('/api/reservations', limit('reserve', 6, 60000), wrap(async (req) => {
  const r = sales.startReservation(req.body || {});
  const deal = sales.getDealByRef(r.ref);
  const pay = await mpesa.stkPush({ dealId: deal.id, ref: r.ref, amount: r.quote.bookingFee, phone: r.phone, description: 'Booking fee' });
  return { ...r, payment: pay };
}));

/** Buyer account: needs the booking reference and the phone number on the deal. */
function buyerDeal(req) {
  const deal = sales.getDealByRef(req.body?.ref ?? req.query.ref);
  const customer = db.prepare('SELECT phone FROM customers WHERE id = ?').get(deal.customer_id);
  let phone;
  try {
    phone = sales.normalizePhone(req.body?.phone ?? req.query.phone);
  } catch {
    phone = '';
  }
  if (phone !== customer.phone) throw new sales.SalesError('Booking reference and phone number do not match', 404);
  return deal;
}
app.get('/api/account', limit('account', 30, 60000), wrap((req) => sales.dealSummary(buyerDeal(req))));

app.post('/api/account/pay', limit('pay', 6, 60000), wrap(async (req) => {
  const deal = buyerDeal(req);
  if (!['reserved', 'deposit_paid'].includes(deal.stage)) throw new sales.SalesError('There is nothing to pay on this booking right now');
  const s = sales.dealSummary(deal);
  const amount = Math.round(Number(req.body.amount));
  if (!(amount > 0) || amount > s.balance) throw new sales.SalesError(`Enter an amount up to the balance of KES ${s.balance.toLocaleString()}`);
  const phone = req.body.payPhone ? sales.normalizePhone(req.body.payPhone) : s.customer.phone;
  if (!sales.isMpesaPhone(phone)) throw new sales.SalesError('Enter a Safaricom M-Pesa number to pay');
  return mpesa.stkPush({ dealId: deal.id, ref: deal.ref, amount, phone, description: 'Land payment' });
}));

app.get('/api/payments/:checkoutId', wrap((req) => {
  const p = db.prepare('SELECT status, amount, receipt, result_desc FROM payments WHERE checkout_id = ?').get(req.params.checkoutId);
  if (!p) throw new sales.SalesError('Not found', 404);
  return p;
}));

// ---------------- M-Pesa ----------------
app.post('/api/mpesa/callback/:secret', (req, res) => {
  if (req.params.secret !== mpesa.CALLBACK_SECRET) return res.status(404).end();
  try {
    sales.recordPaymentResult(mpesa.parseStkCallback(req.body));
  } catch (e) {
    console.error('[mpesa] callback', e.message);
  }
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

app.post('/api/mpesa/c2b/validation/:secret', (req, res) => {
  if (req.params.secret !== mpesa.CALLBACK_SECRET) return res.status(404).end();
  // Accept only payments whose account number is a known booking reference.
  const ok = db.prepare('SELECT 1 FROM deals WHERE ref = ?').get(String(req.body?.BillRefNumber || '').toUpperCase().trim());
  res.json(ok ? { ResultCode: '0', ResultDesc: 'Accepted' } : { ResultCode: 'C2B00012', ResultDesc: 'Rejected: unknown account number' });
});

app.post('/api/mpesa/c2b/confirmation/:secret', (req, res) => {
  if (req.params.secret !== mpesa.CALLBACK_SECRET) return res.status(404).end();
  const b = req.body || {};
  try {
    const r = sales.recordPaybillPayment({ ref: b.BillRefNumber, amount: Math.round(Number(b.TransAmount)), receipt: b.TransID, phone: String(b.MSISDN || '') });
    if (r.unmatched) console.warn('[mpesa] unmatched Paybill payment', b.TransID, b.BillRefNumber);
  } catch (e) {
    console.error('[mpesa] c2b', e.message);
  }
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

if (mpesa.MODE === 'simulate') {
  // Stands in for the customer's phone: approve or decline, then deliver a Daraja-shaped callback.
  app.post('/api/mpesa/simulate/:checkoutId', wrap((req) => {
    const pay = sales.recordPaymentResult(mpesa.parseStkCallback(mpesa.simulatedCallback(req.params.checkoutId, !!req.body?.approve)));
    return { status: pay.status };
  }));
}

// ---------------- admin ----------------
function adminAuth(req, res, next) {
  const [scheme, value] = String(req.headers.authorization || '').split(' ');
  const given = scheme === 'Bearer' ? Buffer.from(value || '') : Buffer.alloc(0);
  const want = Buffer.from(ADMIN_PASSWORD);
  if (given.length === want.length && crypto.timingSafeEqual(given, want)) return next();
  res.status(401).json({ error: 'Wrong password' });
}
app.use('/api/admin', limit('admin', 120, 60000), adminAuth);

// Clik (staff): sync listings, see connected customers, offer a deal, and chat on it.
app.post('/api/admin/clik/sync', wrap(() => clik.syncListings()));
app.get('/api/admin/clik/customers', wrap(() => clik.customers()));
app.post('/api/admin/clik/offers', wrap((req) => {
  const b = req.body || {};
  sales.getPlot(b.plotId); // 404 for an unknown plot
  return clik.offerDeal({ plotId: b.plotId, customer: String(b.customer || ''), options: b.options, drafting_mode: b.drafting_mode });
}));
app.get('/api/admin/clik/plots/:id/deals', wrap((req) => clik.listingDeals(req.params.id)));
app.get('/api/admin/clik/deals/:id', wrap((req) => clik.getDeal(req.params.id)));
app.get('/api/admin/clik/deals/:id/messages', wrap((req) => clik.listMessages(req.params.id)));
app.post('/api/admin/clik/deals/:id/messages', wrap((req) => clik.postMessage(req.params.id, String(req.body?.text || '').slice(0, 4000))));

app.get('/api/admin/pipeline', wrap(() => {
  const deals = db
    .prepare(
      `SELECT d.id, d.ref, d.stage, d.plan_months, d.price, d.title_fee, d.updated_at, d.created_at, d.reserved_until, d.lost_reason,
              c.name AS customer, c.phone, p.name AS project, pl.number AS plot,
              (SELECT COALESCE(SUM(amount),0) FROM payments WHERE deal_id = d.id AND status = 'success') AS paid,
              (SELECT visit_date FROM site_visits WHERE deal_id = d.id ORDER BY visit_date DESC LIMIT 1) AS visit_date
       FROM deals d JOIN customers c ON c.id = d.customer_id JOIN projects p ON p.id = d.project_id
       LEFT JOIN plots pl ON pl.id = d.plot_id ORDER BY d.updated_at DESC`,
    )
    .all()
    .map((d) => ({ ...d, arrears: d.plot ? sales.dealSummary(db.prepare('SELECT * FROM deals WHERE id = ?').get(d.id)).arrears : 0 }));
  const plots = db.prepare("SELECT status, COUNT(*) n, SUM(price) v FROM plots GROUP BY status").all();
  const collected = db.prepare("SELECT COALESCE(SUM(amount),0) t FROM payments WHERE status = 'success'").get().t;
  const collected30 = db.prepare("SELECT COALESCE(SUM(amount),0) t FROM payments WHERE status = 'success' AND completed_at > datetime('now','-30 days')").get().t;
  return { stages: sales.STAGES, deals, plots, collected, collected30, mpesaMode: mpesa.MODE };
}));

app.get('/api/admin/deals/:id', wrap((req) => {
  const deal = db.prepare('SELECT * FROM deals WHERE id = ?').get(Number(req.params.id));
  if (!deal) throw new sales.SalesError('Not found', 404);
  return { id: deal.id, ...sales.dealSummary(deal), events: db.prepare('SELECT kind, note, created_at FROM events WHERE deal_id = ? ORDER BY id DESC').all(deal.id) };
}));

app.post('/api/admin/deals/:id/stage', wrap((req) => sales.staffSetStage(Number(req.params.id), req.body?.stage, String(req.body?.note || '').slice(0, 500)) ?? { ok: true }));
app.post('/api/admin/deals/:id/payments', wrap((req) => sales.recordManualPayment(Number(req.params.id), req.body || {}) ?? { ok: true }));
app.post('/api/admin/deals/:id/notes', wrap((req) => {
  const note = String(req.body?.note || '').trim().slice(0, 1000);
  if (!note) throw new sales.SalesError('Write a note');
  sales.logEvent(Number(req.params.id), 'note', note);
  return { ok: true };
}));

app.get('/api/admin/site-visits', wrap(() =>
  db.prepare(
    `SELECT v.id, v.visit_date, v.pickup, v.status, d.id AS deal_id, d.ref, c.name, c.phone, p.name AS project
     FROM site_visits v JOIN deals d ON d.id = v.deal_id JOIN customers c ON c.id = d.customer_id JOIN projects p ON p.id = d.project_id
     WHERE v.visit_date >= date('now','-7 days') ORDER BY v.visit_date, v.pickup`,
  ).all(),
));

// ---------------- static ----------------
app.use('/cesium', express.static(path.join(ROOT, 'node_modules/cesium/Build/Cesium'), { maxAge: '7d' }));
// 3D walk-through viewer libraries (three.js + Spark gaussian-splat renderer, both MIT).
app.use('/vendor/three', express.static(path.join(ROOT, 'node_modules/three/build'), { maxAge: '7d' }));
app.use('/vendor/three-addons', express.static(path.join(ROOT, 'node_modules/three/examples/jsm'), { maxAge: '7d' }));
app.use('/vendor/spark', express.static(path.join(ROOT, 'node_modules/@sparkjsdev/spark/dist'), { maxAge: '7d' }));
app.use('/tours', express.static(path.join(ROOT, 'public/tours'), { maxAge: '1d' }));
app.use(express.static(path.join(ROOT, 'public')));

setInterval(() => {
  const n = sales.sweepExpired();
  if (n) console.log(`[sweep] released ${n} expired hold(s)/reservation(s)`);
}, 30000).unref();

// Optional: a fictional land-company website that embeds Kweli, for demos.
if (process.env.DEMO_CLIENT_PORT) {
  const client = express();
  client.use(express.static(path.join(ROOT, 'demo-client')));
  client.listen(Number(process.env.DEMO_CLIENT_PORT), HOST, () =>
    console.log(`Demo client website: http://localhost:${process.env.DEMO_CLIENT_PORT}`));
}

if (clik.enabled()) {
  clik.syncListings().then((r) => console.log('Clik: listings synced', r)).catch((e) => console.error('Clik: sync failed:', e.message));
}

app.listen(PORT, HOST, () => {
  console.log(`Kweli on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}  (M-Pesa mode: ${mpesa.MODE})`);
  console.log(`Admin:   http://localhost:${PORT}/admin.html`);
  if (!process.env.ADMIN_PASSWORD) console.log(`Admin password (this run only; set ADMIN_PASSWORD to fix it): ${ADMIN_PASSWORD}`);
  if (mpesa.MODE !== 'simulate') console.log(`Daraja callback: ${process.env.PUBLIC_BASE_URL}/api/mpesa/callback/<MPESA_CALLBACK_SECRET>`);
});
