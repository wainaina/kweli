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
import crypto from 'node:crypto';
import { db } from './db.js';
import * as secrets from './secrets.js';
import { SalesError } from './sales.js';
import { siteOrigin } from './tenants.js';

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
/** The tenant's key, for server-side probes only (src/clik-check.js). Never sent to a browser. */
export const keyFor = (tenant) => keyOf(tenant);

/** What staff may see about a tenant's Clik link. The key itself never leaves the server. */
export function status(tenant) {
  const k = keyOf(tenant);
  return { clikUrl: baseUrl(), link: tenant.clik_link, business: tenant.clik_business || '', keyHint: secrets.hint(k), mode: k.startsWith('clik_live_') ? 'live' : k ? 'test' : '', enabled: enabled(tenant), linkPending: Boolean(tenant.clik_link_session) };
}

async function call(tenant, method, path, body) {
  if (!enabled(tenant)) throw new SalesError('Clik is not connected for this company', 404);
  const started = new Date();
  const res = await fetch(baseUrl() + path, {
    method,
    headers: { Authorization: `Bearer ${keyOf(tenant)}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const type = json?.error?.type || '';
    // The business key stopped working: Clik suspended or revoked the link. Remember it for the owner's status.
    if (['suspended_key', 'revoked_key'].includes(type)) {
      // Only if nothing newer was learnt meanwhile: a slow call that began while suspended must not
      // overwrite a later check that found the business active again.
      await db.run('UPDATE tenants SET clik_biz_status = ?, clik_biz_checked_at = now() WHERE id = ? AND (clik_biz_checked_at IS NULL OR clik_biz_checked_at < ?)',
        [type === 'suspended_key' ? 'suspended' : 'revoked', tenant.id, started.toISOString()]).catch(() => {});
    }
    const e = new SalesError(`Clik: ${WORDS[type] || json?.error?.message || `HTTP ${res.status}`}`, res.status >= 500 ? 502 : res.status === 404 ? 404 : res.status === 409 ? 409 : 400);
    e.clikType = type;
    e.clikStatus = res.status;
    e.problems = json?.problems || json?.error?.problems || [];
    throw e;
  }
  return json;
}

// Clik's error types that a Kweli user may meet, in plain words.
const WORDS = {
  suspended_key: 'This company is suspended on Clik.',
  revoked_key: 'This company was disconnected on Clik. Connect it again under Settings.',
  not_ready: "Clik can't send this deal yet: Clik's staged deal money is not switched on. The draft is saved in Clik; the customer can see it once Clik turns this on.",
  not_connected: 'This customer is no longer connected to the company on Clik.',
  not_available: 'This listing is not available on Clik (reserved, sold or withdrawn).',
  missing_lr_number: 'Add the title (LR) number to this plot first: Clik needs it for a sale.',
  missing_title_number: 'Add the title number to this unit first: Clik needs it for a sale.',
  already_agreed: 'Both sides already agreed; the deal can no longer be withdrawn.',
  withdrawn: 'This deal was withdrawn on Clik. Ask Clik to reopen it.',
  rate_limited: 'Clik is busy. Try again in a minute.',
};

/** Save a key an owner pasted (manual path). Checks it against Clik first unless verify is false. */
export async function setManualKey(tenant, key, { verify = true } = {}) {
  key = String(key || '').trim();
  if (!key) {
    // The Sign in with Clik client was registered for the platform-linked business: it goes with the link.
    await db.run(`UPDATE tenants SET clik_key_enc = '', clik_link = 'none', clik_business = '', clik_biz_status = '', clik_revoked_by = ''${tenant.clik_link === 'platform' ? ", oidc_client_id = '', oidc_redirects = '[]'" : ''} WHERE id = ?`, [tenant.id]);
    return status({ ...tenant, clik_key_enc: '', clik_link: 'none', clik_business: '' });
  }
  if (!KEY.test(key)) throw new SalesError('A Clik API key starts with clik_test_ or clik_live_');
  const sealed = secrets.seal(tenant.id, key);
  const next = { ...tenant, clik_key_enc: sealed, clik_link: 'manual_key' };
  // A live key pasted by a company Clik hasn't verified would never be checked (pasted keys carry no
  // business link): connect through Clik instead, which verifies the business.
  if (/^clik_live_/.test(key) && !(await verified(tenant.id))) throw new SalesError('Connect with Clik (not a pasted key) so Clik can verify your business first', 409);
  if (verify) {
    if (!baseUrl()) throw new SalesError('Clik is not set up on this Kweli server (CLIK_URL)', 503);
    await call(next, 'GET', '/api/v1/listings?limit=1');
  }
  await db.run("UPDATE tenants SET clik_key_enc = ?, clik_link = 'manual_key', clik_business = '', clik_biz_status = '', clik_revoked_by = '', oidc_client_id = '', oidc_redirects = '[]' WHERE id = ?", [sealed, tenant.id]);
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

/**
 * Links Clik shows with a listing (Clik #695, #697), all on the company's own site:
 *   media       the 3D walk-through (tour) and the site plan (the map, opened on the unit). Clik only
 *               links to media on a public https address, so a laptop's site sends none.
 *   return_url  "Back to <company>" after Commit / Rent / Book: the unit on the map. Clik appends
 *               clik_deal and clik_status=started. http://…localhost is accepted for test keys only.
 */
export function siteLinks(plot, project, site, { live = false } = {}) {
  if (!site?.url) return {};
  const unit = `${site.url}/?project=${encodeURIComponent(project.id)}&unit=${encodeURIComponent(plot.id)}`;
  const out = {};
  if (site.public || !live) out.return_url = unit;
  if (site.public) {
    const photos = (() => { try { return JSON.parse(plot.photos || '[]'); } catch { return []; } })();
    out.media = [
      // Clik fetches photos itself: only addresses it can reach over https.
      ...photos.slice(0, 20).map((x) => ({ url: /^https?:\/\//.test(x.url) ? x.url : `${site.url}${x.url}`, kind: 'photo', ...(x.caption && { caption: x.caption }) }))
        .filter((x) => x.url.startsWith('https://')),
      ...(plot.tour ? [{ url: `${site.url}/tour.html?unit=${encodeURIComponent(plot.id)}`, kind: 'tour', caption: `3D walk-through of ${plot.number}` }] : []),
      { url: unit, kind: 'plan', caption: `Site plan: where ${plot.number} sits in ${project.name}` },
    ];
  }
  return out;
}

/** One plot or unit as a Clik listing feed item (Clik's field names; it maps the rest). */
export function feedItem(plot, project, site = null, opts = {}) {
  const cls = listingClass(plot, project);
  const common = {
    external_id: plot.id, listing_class: cls, county: project.county, location: project.location,
    status: STATUS[plot.status] || 'unavailable', currency: 'KES', ...siteLinks(plot, project, site, opts),
  };
  if (cls === 'land_sale') {
    return { ...common, title: `Plot ${plot.number}, ${project.name}`, price: plot.price,
      lr_number: plot.title_no || undefined, size_sqm: Math.round(plot.area_m2), description: plot.frontage || undefined };
  }
  const type = propertyType(plot, project);
  const what = type === 'apartment' ? `${plot.unit_type} apartment` : plot.unit_type || type;
  const attributes = { property_type: type, bedrooms: bedrooms(plot.unit_type) };
  const title = `${what} ${plot.number}, ${project.name}`;
  // Clik requires these for a stay (and refuses the listing without them); Kweli's defaults, until staff set their own.
  if (cls === 'short_stay') return { ...common, title, price: plot.nightly_rate,
    attributes: { ...attributes, max_guests: Math.max(2, 2 * (attributes.bedrooms || 1)), check_in_time: '14:00', check_out_time: '10:00', cancellation_policy: 'moderate', min_nights: 1 } };
  if (cls === 'long_rental') {
    return { ...common, title, price: plot.rent_monthly,
      attributes: { ...attributes, deposit_amount: plot.rent_monthly * 2, min_term_months: 12, notice_days: type === 'apartment' || type === 'house' ? 30 : 90 } };
  }
  // A sale needs its title number on Clik before anyone can commit to it.
  return { ...common, title, price: plot.price, lr_number: plot.title_no || undefined, attributes: { ...attributes, floor_area_sqm: Math.round(plot.area_m2) } };
}

const hashOf = (item) => crypto.createHash('sha256').update(JSON.stringify(item)).digest('hex').slice(0, 32);

/**
 * Send a tenant's plots and units to Clik (100 per request), then store each listing's Clik id and link.
 * By default only what changed since the last sync (a new plot, a price, a status); `all` sends everything.
 */
const WAITING = 'Waiting for Clik to verify your business: your listings go live on Clik once it is verified.';
const verified = async (tenantId) => Boolean(await db.get("SELECT 1 FROM tenants WHERE id = ? AND (kyb_verified OR billing_state = 'comp')", [tenantId]));

export async function syncListings(tenant, { all = true } = {}) {
  const t = tenant.id;
  const projects = new Map((await db.all('SELECT * FROM projects WHERE tenant_id = ?', [t])).map((p) => [p.id, p]));
  const plots = await db.all('SELECT * FROM plots WHERE tenant_id = ? ORDER BY project_id, number', [t]);
  const site = await siteOrigin(t);
  const live = /^clik_live_/.test(keyFor(tenant) || '');
  // Listings go live on Clik only once Clik has verified the business (test keys work for setting up).
  if (live && !(await verified(t))) throw Object.assign(new SalesError(WAITING, 409), { unverified: true });
  const items = plots.map((p) => ({ plot: p, item: feedItem(p, projects.get(p.project_id), site, { live }) })).map((x) => ({ ...x, hash: hashOf(x.item) }));
  const due = all ? items : items.filter((x) => x.hash !== x.plot.clik_hash || x.plot.clik_sync !== 'synced');
  const counts = {};
  if (!due.length) return counts;
  for (let i = 0; i < due.length; i += 100) {
    const batch = due.slice(i, i + 100);
    let out;
    try {
      out = await call(tenant, 'POST', '/api/v1/listings', { listings: batch.map((x) => x.item) });
    } catch (e) {
      for (const x of batch) await db.run("UPDATE plots SET clik_sync = 'error', clik_sync_error = ? WHERE tenant_id = ? AND id = ?", [String(e.message).slice(0, 200), t, x.plot.id]);
      throw e;
    }
    const byExt = new Map((out.data || []).map((r) => [r.external_id, r]));
    for (const x of batch) {
      const r = byExt.get(x.plot.id) || { result: 'error', error: { message: 'Clik did not answer for this listing' } };
      counts[r.result] = (counts[r.result] || 0) + 1;
      const failed = r.result === 'error' || r.result === 'rejected' || r.error;
      // Clik syncs a listing even when it skips a media item or the return link; it says so in `warnings`.
      const warn = Array.isArray(r.warnings) ? r.warnings.join(' ').slice(0, 300) : '';
      await db.run('UPDATE plots SET clik_sync = ?, clik_sync_error = ?, clik_sync_warn = ?, clik_hash = ?, clik_synced_at = now() WHERE tenant_id = ? AND id = ?',
        [failed ? 'error' : 'synced', failed ? String(r.error?.message || r.error || r.result).slice(0, 200) : '', warn, failed ? '' : x.hash, t, x.plot.id]);
    }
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

// ---- automatic sync: anything that changes a plot (a new project, a price, a sale) reaches Clik shortly ----
const timers = new Map();
const running = new Map();
/** Sync this tenant's changed listings soon (debounced; one sync per tenant at a time). */
export function nudge(tenantId, delay = 1500) {
  clearTimeout(timers.get(tenantId));
  timers.set(tenantId, setTimeout(() => syncChanged(tenantId).catch(() => {}), delay).unref?.() ?? 0);
}
/** One sync per company at a time (changed listings, or all of them). A full sync asked for while
 *  another runs waits for it, then runs. Errors are logged and returned, not thrown. */
export async function syncChanged(tenantId, { all = false } = {}) {
  const prev = running.get(tenantId);
  if (prev && !all) return prev;
  if (prev) await prev.catch(() => {});
  if (running.get(tenantId) && !all) return running.get(tenantId);
  const p = (async () => {
    const t = await db.get("SELECT * FROM tenants WHERE id = ? AND status = 'active'", [tenantId]);
    if (!t || !enabled(t)) return {};
    try {
      // One sync per company across every Kweli process (a web copy's nudge, the worker's loop).
      const locked = await db.tryLock(`clik-sync:${tenantId}`, () => syncListings(t, { all }));
      if (!locked.ran) return { busy: true };
      const r = locked.value;
      if (Object.keys(r).length) console.log(`Clik (${tenantId}): listings synced`, r);
      return r;
    } catch (e) {
      if (e.unverified) return { error: e.message, unverified: true }; // expected until Clik verifies: not logged
      console.error(`Clik (${tenantId}): sync failed:`, e.message);
      return { error: e.message };
    }
  })().finally(() => running.delete(tenantId));
  running.set(tenantId, p);
  return p;
}
/** Every active, connected tenant's changes (the worker runs this every minute: a safety net behind nudge). */
export async function syncAll() {
  for (const { id } of await db.all("SELECT id FROM tenants WHERE status = 'active' AND clik_key_enc <> ''")) await syncChanged(id);
}
export function startSyncLoop(everyMs = 60000) {
  syncAll().catch(() => {});
  return setInterval(() => syncAll().catch(() => {}), everyMs).unref();
}

/** Sync state of a tenant's listings for staff: counts, and the ones Clik refused. */
export async function syncStatus(tenant) {
  const rows = await db.all(
    `SELECT p.id, p.number, p.project_id, pr.name AS project, p.clik_sync, p.clik_sync_error, p.clik_synced_at, p.clik_listing, p.clik_action, p.clik_status
       FROM plots p JOIN projects pr ON pr.tenant_id = p.tenant_id AND pr.id = p.project_id WHERE p.tenant_id = ? ORDER BY pr.name, p.number`, [tenant.id]);
  const n = (s) => rows.filter((r) => r.clik_sync === s).length;
  return {
    total: rows.length, synced: n('synced'), errors: n('error'), waiting: n(''),
    lastSyncedAt: rows.reduce((m, r) => (r.clik_synced_at && (!m || r.clik_synced_at > m) ? r.clik_synced_at : m), null),
    withButton: rows.filter((r) => r.clik_action).length,
    failed: rows.filter((r) => r.clik_sync === 'error').slice(0, 50).map((r) => ({ id: r.id, number: r.number, project: r.project, error: r.clik_sync_error })),
    projects: Object.values(rows.reduce((acc, r) => {
      const p = (acc[r.project_id] ||= { id: r.project_id, name: r.project, total: 0, synced: 0, errors: 0, commit: 0, rent: 0, book: 0 });
      p.total++;
      if (r.clik_sync === 'synced') p.synced++;
      if (r.clik_sync === 'error') p.errors++;
      if (r.clik_action) p[r.clik_action]++;
      return acc;
    }, {})),
  };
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
/** Everyone connected to this business on Clik (GET /api/v1/customers, active only), across pages. */
export async function connectedCustomers(tenant) {
  const out = [];
  let after = null;
  do {
    const page = await call(tenant, 'GET', `/api/v1/customers?limit=100${after ? `&starting_after=${encodeURIComponent(after)}` : ''}`);
    out.push(...(page.data || []).filter((c) => /^cus_[0-9a-f]{24}$/.test(String(c.id)) && (c.status || 'active') === 'active'));
    after = page.has_more ? page.data.at(-1)?.id : null;
  } while (after && out.length < 1000);
  return out;
}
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
export const listMessages = (tenant, id, { before, limit = 50 } = {}) =>
  call(tenant, 'GET', `/api/v1/deals/${encodeURIComponent(id)}/messages?${new URLSearchParams({ limit: String(limit), ...(before && { before }) })}`);
export const sendDeal = (tenant, id) => call(tenant, 'POST', `/api/v1/deals/${encodeURIComponent(id)}/send`);
export const withdrawDeal = (tenant, id) => call(tenant, 'POST', `/api/v1/deals/${encodeURIComponent(id)}/withdraw`);
export const postMessage = (tenant, id, text) => call(tenant, 'POST', `/api/v1/deals/${encodeURIComponent(id)}/messages`, { text });

/**
 * A file in the deal chat (Clik #698): an image or a PDF, up to 10 MB, sent as multipart `file`, so it
 * works from any Kweli (Clik's other way, attachment_url, needs a public https address it can fetch).
 */
export async function postAttachment(tenant, id, { text = '', name, type, bytes }) {
  if (!enabled(tenant)) throw new SalesError('Clik is not connected for this company', 404);
  const key = keyOf(tenant);
  const form = new FormData();
  if (text) form.set('text', text);
  form.set('file', new Blob([bytes], { type }), name);
  const res = await fetch(`${baseUrl()}/api/v1/deals/${encodeURIComponent(id)}/messages`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(30000) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new SalesError(`Clik: ${out.error?.message || res.statusText}`, res.status === 413 || res.status === 415 ? 400 : 502);
    Object.assign(e, { clikType: out.error?.type, clikStatus: res.status });
    throw e;
  }
  return out;
}

/** What happened on a deal, oldest first (Clik #696: GET /api/v1/deals/:id/timeline), every page. */
export async function dealTimeline(tenant, id) {
  const out = [];
  let after = null;
  do {
    const page = await call(tenant, 'GET', `/api/v1/deals/${encodeURIComponent(id)}/timeline?limit=200${after ? `&starting_after=${after}` : ''}`);
    out.push(...(page.data || []));
    after = page.has_more ? page.data.at(-1)?.id : null;
  } while (after && out.length < 2000);
  return out;
}
