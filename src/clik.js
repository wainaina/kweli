// Clik partner API client. Kweli lists its plots and apartments on Clik, sends buyers and tenants to
// Clik's "Commit with Clik" page, connects customers with "Connect with Clik", and offers deals and
// chats through Clik's deal API. Off unless CLIK_URL and CLIK_API_KEY are set (use a clik_test_ key
// while building: test listings can only be used by Clik test accounts, and no real money moves).
//
// Docs: <CLIK_URL>/developers/listings and <CLIK_URL>/developers/api
import { db } from './db.js';

const base = () => String(process.env.CLIK_URL || '').replace(/\/+$/, '');
const key = () => String(process.env.CLIK_API_KEY || '');
export const enabled = () => Boolean(base() && /^clik_(test|live)_/.test(key()));

async function call(method, path, body) {
  const res = await fetch(base() + path, {
    method,
    headers: { Authorization: `Bearer ${key()}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Clik: ${json?.error?.message || `HTTP ${res.status}`}`);
    err.status = res.status >= 500 ? 502 : 400;
    throw err;
  }
  return json;
}

// ---------- listings ----------
const STATUS = { available: 'available', held: 'reserved', reserved: 'reserved', sold: 'sold', not_for_sale: 'unavailable' };
const bedrooms = (unitType) => Number(String(unitType).match(/\d+/)?.[0]) || undefined;

/** One plot or apartment unit as a Clik listing feed item (Clik's field names; it maps the rest). */
export function feedItem(plot, project) {
  const common = {
    external_id: plot.id, county: project.county, location: project.location,
    status: STATUS[plot.status] || 'unavailable', currency: 'KES',
  };
  if (project.kind !== 'apartments') {
    return { ...common, listing_class: 'land_sale', title: `Plot ${plot.number}, ${project.name}`, price: plot.price,
      lr_number: plot.title_no || undefined, size_sqm: Math.round(plot.area_m2), description: plot.frontage || undefined };
  }
  const attributes = { property_type: 'apartment', bedrooms: bedrooms(plot.unit_type) };
  if (plot.rent_monthly) {
    return { ...common, listing_class: 'long_rental', title: `${plot.unit_type} apartment ${plot.number}, ${project.name}`, price: plot.rent_monthly,
      attributes: { ...attributes, deposit_amount: plot.rent_monthly * 2, min_term_months: 12, notice_days: 30 } };
  }
  return { ...common, listing_class: 'property_sale', title: `${plot.unit_type} apartment ${plot.number}, ${project.name}`, price: plot.price,
    attributes: { ...attributes, floor_area_sqm: Math.round(plot.area_m2) } };
}

/** Send every plot and unit to Clik (100 per request), then store each listing's Clik id and link. */
export async function syncListings() {
  const projects = new Map(db.prepare('SELECT * FROM projects').all().map((p) => [p.id, p]));
  const plots = db.prepare('SELECT * FROM plots ORDER BY rowid').all();
  const counts = {};
  for (let i = 0; i < plots.length; i += 100) {
    const batch = plots.slice(i, i + 100);
    const out = await call('POST', '/api/v1/listings', { listings: batch.map((p) => feedItem(p, projects.get(p.project_id))) });
    for (const r of out.data) counts[r.result] = (counts[r.result] || 0) + 1;
  }
  // Read the listings back for their links: commit_url for land sales and rentals (null where Clik can't run the deal yet).
  const save = db.prepare('UPDATE plots SET clik_listing = ?, clik_url = ? WHERE id = ?');
  let after = null;
  do {
    const page = await call('GET', `/api/v1/listings?limit=100${after ? `&starting_after=${after}` : ''}`);
    for (const l of page.data) save.run(l.id, l.commit_url || l.book_url || '', l.external_id);
    after = page.has_more ? page.data.at(-1)?.id : null;
  } while (after);
  return counts;
}

/** { plotId: url } for the site: plots Clik can take a deal for. */
export const links = () =>
  Object.fromEntries(db.prepare("SELECT id, clik_url FROM plots WHERE clik_url != ''").all().map((r) => [r.id, r.clik_url]));

// ---------- Connect with Clik ----------
/** Start a consent request; returns the Clik URL to send the customer to. */
export async function startConnect(returnUrl) {
  const s = await call('POST', '/api/v1/connect-sessions', { fields: ['name', 'phone', 'email'], required_fields: ['name'], return_url: returnUrl });
  db.prepare("INSERT OR IGNORE INTO clik_customers (session_id, status) VALUES (?, 'open')").run(s.id);
  return s.url;
}

/** Read the outcome of open consent requests (never trust a redirect alone) and list connected customers. */
export async function customers() {
  for (const { session_id } of db.prepare("SELECT session_id FROM clik_customers WHERE status = 'open'").all()) {
    const s = await call('GET', `/api/v1/connect-sessions/${encodeURIComponent(session_id)}`);
    if (s.status === 'open') continue;
    let name = '';
    if (s.customer) name = (await call('GET', `/api/v1/customers/${encodeURIComponent(s.customer)}`).catch(() => ({})))?.name || '';
    db.prepare('UPDATE clik_customers SET status = ?, customer = ?, name = ? WHERE session_id = ?').run(s.status, s.customer || null, name, session_id);
  }
  return db.prepare("SELECT customer, name, created_at FROM clik_customers WHERE status = 'completed' ORDER BY created_at DESC").all();
}

// ---------- deals and chat ----------
/** Offer a connected customer a deal on one of our listings. It starts as a draft in their Clik; nothing is paid. */
export function offerDeal({ plotId, customer, options, drafting_mode }) {
  return call('POST', '/api/v1/deals', { listing: plotId, customer, options, drafting_mode });
}
export const listingDeals = (plotId) => call('GET', `/api/v1/listings/${encodeURIComponent(plotId)}/deals`);
export const getDeal = (id) => call('GET', `/api/v1/deals/${encodeURIComponent(id)}`);
export const listMessages = (id) => call('GET', `/api/v1/deals/${encodeURIComponent(id)}/messages`);
export const postMessage = (id, text) => call('POST', `/api/v1/deals/${encodeURIComponent(id)}/messages`, { text });
