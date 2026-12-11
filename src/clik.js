// Clik partner API client, one per tenant. Each tenant (company) is its own business on Clik with its
// own API key, kept encrypted in tenants.clik_key_enc (src/secrets.js). Kweli lists the tenant's plots
// and apartments on Clik, sends buyers and tenants to Clik's "Commit with Clik" page, connects customers
// with "Connect with Clik", and offers deals and chats through Clik's deal API.
//
// How a tenant gets its key:
//   - today: an owner pastes a clik_test_/clik_live_ key on the staff Settings tab (manual_key)
//   - next:  "Connect your business to Clik" provisions it through Clik's platform-partner API
//            (src/clik-platform.js), so nobody copies keys by hand (platform)
// Every tenant talks to the same Clik host (CLIK_URL); tenants can't point Kweli at another address.
//
// Docs: <CLIK_URL>/developers/listings and <CLIK_URL>/developers/api
import { db } from './db.js';
import * as secrets from './secrets.js';
import { SalesError } from './sales.js';

export const baseUrl = () => String(process.env.CLIK_URL || '').replace(/\/+$/, '');
const KEY = /^clik_(test|live)_[A-Za-z0-9_-]{8,200}$/;

const keyOf = (tenant) => {
  try {
    return secrets.open(tenant.id, tenant.clik_key_enc);
  } catch {
    return '';
  }
};
export const enabled = (tenant) => Boolean(baseUrl() && KEY.test(keyOf(tenant)));

/** What staff may see about a tenant's Clik link. The key itself never leaves the server. */
export function status(tenant) {
  const k = keyOf(tenant);
  return { clikUrl: baseUrl(), link: tenant.clik_link, business: tenant.clik_business || '', keyHint: secrets.hint(k), mode: k.startsWith('clik_live_') ? 'live' : k ? 'test' : '', enabled: enabled(tenant), linkPending: Boolean(tenant.clik_link_session) };
}

async function call(tenant, method, path, body) {
  if (!enabled(tenant)) throw new SalesError('Clik is not connected for this company', 404);
  const res = await fetch(baseUrl() + path, {
    method,
    headers: { Authorization: `Bearer ${keyOf(tenant)}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new SalesError(`Clik: ${json?.error?.message || `HTTP ${res.status}`}`, res.status >= 500 ? 502 : 400);
  return json;
}

/** Save a key an owner pasted (manual path). Checks it against Clik first unless verify is false. */
export async function setManualKey(tenant, key, { verify = true } = {}) {
  key = String(key || '').trim();
  if (!key) {
    await db.run("UPDATE tenants SET clik_key_enc = '', clik_link = 'none', clik_business = '' WHERE id = ?", [tenant.id]);
    return status({ ...tenant, clik_key_enc: '', clik_link: 'none', clik_business: '' });
  }
  if (!KEY.test(key)) throw new SalesError('A Clik API key starts with clik_test_ or clik_live_');
  const sealed = secrets.seal(tenant.id, key);
  const next = { ...tenant, clik_key_enc: sealed, clik_link: 'manual_key' };
  if (verify) {
    if (!baseUrl()) throw new SalesError('Clik is not set up on this Kweli server (CLIK_URL)', 503);
    await call(next, 'GET', '/api/v1/listings?limit=1');
  }
  await db.run("UPDATE tenants SET clik_key_enc = ?, clik_link = 'manual_key', clik_business = '' WHERE id = ?", [sealed, tenant.id]);
  return status(next);
}

// ---------- listings ----------
const STATUS = { available: 'available', held: 'reserved', reserved: 'reserved', sold: 'sold', let: 'let', not_for_sale: 'unavailable' };
const bedrooms = (unitType) => Number(String(unitType).match(/\d+/)?.[0]) || undefined;

/**
 * Which Clik listing class a plot or unit is (Clik: land_sale, property_sale, long_rental, short_stay):
 *   land plots                          land_sale      Commit with Clik
 *   a unit or house with nightly_rate   short_stay     Book with Clik
 *   a unit, house or shop with rent     long_rental    Rent with Clik
 *   a unit, house or shop for sale      property_sale  Commit with Clik (once Clik runs property sales, #687)
 * Commercial units (offices, shops, warehouses) are the same classes with their property_type.
 */
export function listingClass(plot, project) {
  if (project.kind === 'land') return 'land_sale';
  if (plot.nightly_rate) return 'short_stay';
  if (plot.rent_monthly) return 'long_rental';
  return 'property_sale';
}
export const propertyType = (plot, project) => plot.property_type || (project.kind === 'houses' ? 'house' : project.kind === 'apartments' ? 'apartment' : undefined);
const ACTION = { land_sale: 'commit', property_sale: 'commit', long_rental: 'rent', short_stay: 'book' };

/** One plot or unit as a Clik listing feed item (Clik's field names; it maps the rest). */
export function feedItem(plot, project) {
  const cls = listingClass(plot, project);
  const common = {
    external_id: plot.id, listing_class: cls, county: project.county, location: project.location,
    status: STATUS[plot.status] || 'unavailable', currency: 'KES',
  };
  if (cls === 'land_sale') {
    return { ...common, title: `Plot ${plot.number}, ${project.name}`, price: plot.price,
      lr_number: plot.title_no || undefined, size_sqm: Math.round(plot.area_m2), description: plot.frontage || undefined };
  }
  const type = propertyType(plot, project);
  const what = type === 'apartment' ? `${plot.unit_type} apartment` : plot.unit_type || type;
  const attributes = { property_type: type, bedrooms: bedrooms(plot.unit_type) };
  const title = `${what} ${plot.number}, ${project.name}`;
  if (cls === 'short_stay') return { ...common, title, price: plot.nightly_rate, attributes: { ...attributes, min_nights: 1 } };
  if (cls === 'long_rental') {
    return { ...common, title, price: plot.rent_monthly,
      attributes: { ...attributes, deposit_amount: plot.rent_monthly * 2, min_term_months: 12, notice_days: type === 'apartment' || type === 'house' ? 30 : 90 } };
  }
  return { ...common, title, price: plot.price, attributes: { ...attributes, floor_area_sqm: Math.round(plot.area_m2) } };
}

/** Send every plot and unit of one tenant to Clik (100 per request), then store each listing's Clik id and link. */
export async function syncListings(tenant) {
  const t = tenant.id;
  const projects = new Map((await db.all('SELECT * FROM projects WHERE tenant_id = ?', [t])).map((p) => [p.id, p]));
  const plots = await db.all('SELECT * FROM plots WHERE tenant_id = ? ORDER BY project_id, number', [t]);
  const counts = {};
  for (let i = 0; i < plots.length; i += 100) {
    const batch = plots.slice(i, i + 100);
    const out = await call(tenant, 'POST', '/api/v1/listings', { listings: batch.map((p) => feedItem(p, projects.get(p.project_id))) });
    for (const r of out.data) counts[r.result] = (counts[r.result] || 0) + 1;
  }
  // Read the listings back for their links: commit_url for land sales and rentals (null where Clik can't run the deal yet).
  let after = null;
  do {
    const page = await call(tenant, 'GET', `/api/v1/listings?limit=100${after ? `&starting_after=${after}` : ''}`);
    for (const l of page.data) {
      const url = l.commit_url || l.book_url || '';
      await db.run('UPDATE plots SET clik_listing = ?, clik_url = ?, clik_action = ?, clik_status = ? WHERE tenant_id = ? AND id = ?',
        [l.id, url, url ? ACTION[l.listing_class] || (l.book_url ? 'book' : 'commit') : '', String(l.status || ''), t, l.external_id]);
    }
    after = page.has_more ? page.data.at(-1)?.id : null;
  } while (after);
  return counts;
}

/** { plotId: { url, action } } for the site: listings Clik can take a deal or booking for. */
export async function links(tenant) {
  if (!enabled(tenant)) return {};
  const rows = await db.all("SELECT id, clik_url, clik_action FROM plots WHERE tenant_id = ? AND clik_url != ''", [tenant.id]);
  return Object.fromEntries(rows.map((r) => [r.id, { url: r.clik_url, action: r.clik_action || 'commit' }]));
}

/** Read one listing back from Clik (lst_… id). */
export const getListing = (tenant, id) => call(tenant, 'GET', `/api/v1/listings/${encodeURIComponent(id)}`);
export const getCustomer = (tenant, id) => call(tenant, 'GET', `/api/v1/customers/${encodeURIComponent(id)}`);

// ---------- Connect with Clik ----------
/** Start a consent request; returns the Clik URL to send the customer to. */
export async function startConnect(tenant, returnUrl) {
  const s = await call(tenant, 'POST', '/api/v1/connect-sessions', { fields: ['name', 'phone', 'email'], required_fields: ['name'], return_url: returnUrl });
  await db.run("INSERT INTO clik_customers (session_id, tenant_id, status) VALUES (?, ?, 'open') ON CONFLICT (session_id) DO NOTHING", [s.id, tenant.id]);
  return s.url;
}

/** Read the outcome of open consent requests (never trust a redirect alone) and list connected customers. */
export async function customers(tenant) {
  const t = tenant.id;
  for (const { session_id } of await db.all("SELECT session_id FROM clik_customers WHERE tenant_id = ? AND status = 'open'", [t])) {
    const s = await call(tenant, 'GET', `/api/v1/connect-sessions/${encodeURIComponent(session_id)}`);
    if (s.status === 'open') continue;
    let name = '';
    if (s.customer) name = (await call(tenant, 'GET', `/api/v1/customers/${encodeURIComponent(s.customer)}`).catch(() => ({})))?.name || '';
    await db.run('UPDATE clik_customers SET status = ?, customer = ?, name = ? WHERE tenant_id = ? AND session_id = ?', [s.status, s.customer || null, name, t, session_id]);
  }
  return db.all("SELECT customer, name, created_at FROM clik_customers WHERE tenant_id = ? AND status = 'completed' ORDER BY created_at DESC", [t]);
}

// ---------- deals and chat ----------
// Clik scopes every call to the business that owns the key, so one tenant can never reach another's deals.
/** Offer a connected customer a deal on one of our listings. It starts as a draft in their Clik; nothing is paid. */
export const offerDeal = (tenant, { plotId, customer, options, drafting_mode }) => call(tenant, 'POST', '/api/v1/deals', { listing: plotId, customer, options, drafting_mode });
export const listingDeals = (tenant, plotId) => call(tenant, 'GET', `/api/v1/listings/${encodeURIComponent(plotId)}/deals`);
export const getDeal = (tenant, id) => call(tenant, 'GET', `/api/v1/deals/${encodeURIComponent(id)}`);
export const listMessages = (tenant, id) => call(tenant, 'GET', `/api/v1/deals/${encodeURIComponent(id)}/messages`);
export const postMessage = (tenant, id, text) => call(tenant, 'POST', `/api/v1/deals/${encodeURIComponent(id)}/messages`, { text });
