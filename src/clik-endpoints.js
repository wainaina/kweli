// Kweli's webhook endpoint on Clik, registered by API (Clik #694: /api/v1/webhook-endpoints, with the
// platform key's webhooks:manage scope). One endpoint, on Kweli's own Clik account, at
// <public Kweli address>/api/clik/webhooks.
//
// What it can carry:
//   platform.business.updated   a linked business was linked, suspended, resumed or revoked (#699)
//   listing.*, deal.*, payment.*, chat.message.created, customer.*
//                               forwarded from every linked business, tagged `business` (0571, #693).
//                               Clik only lets an endpoint subscribe to events its KEY's scopes cover,
//                               so these need a platform key that also holds listings:read, deals:read,
//                               chat:read and customers:read (its own account's scopes, not the links').
// Clik needs a public https address (no localhost; it makes the request). A laptop has none, so on one
// Kweli reads deals instead (src/clik-webhooks.js pollDeals) and refreshes link status every 5 minutes.
//
// The signing secret is shown once by Clik. Kweli keeps it sealed in platform_settings; CLIK_WEBHOOK_SECRET
// (comma-separated) still works and both are accepted, which is how a rotation overlaps.
import { db } from './db.js';
import * as secrets from './secrets.js';
import { platformCall, available } from './clik-platform.js';
import { SalesError } from './sales.js';

// Identity events Clik is adding (decision ID-2): a person's access suspended or restored. A Clik that doesn't
// know them yet refuses the whole list (unknown_events), so register() tries once more without them.
export const NEWER = ['customer.access_suspended', 'customer.access_restored'];
export const EVENTS = [
  'platform.business.updated',
  'listing.created', 'listing.updated',
  'deal.created', 'deal.updated', 'deal.sent', 'deal.withdrawn',
  'payment.due', 'payment.paid', 'payment.released', 'payment.refunded',
  'chat.message.created',
  'customer.connected', 'customer.updated', 'customer.revoked',
  ...NEWER,
];
const SEAL = 'kweli-platform';
const ROW = 'clik_webhook_endpoint';

/** Where Clik should deliver: PUBLIC_BASE_URL (or https://KWELI_PLATFORM_HOST), if it is a public https address. */
export function publicUrl() {
  const base = String(process.env.PUBLIC_BASE_URL || (process.env.KWELI_PLATFORM_HOST ? `https://${process.env.KWELI_PLATFORM_HOST}` : '')).replace(/\/$/, '');
  let u;
  try {
    u = new URL(base);
  } catch {
    return null;
  }
  const h = u.hostname;
  if (u.protocol !== 'https:' || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.test') || /^[\d.]+$/.test(h) || h.includes(':')) return null;
  return `${u.origin}/api/clik/webhooks`;
}

let stored = [];
let storedEvents = [];
/** The secrets Kweli holds for its endpoint (refreshed on start and after a change). */
export async function loadSecrets() {
  const r = await db.get('SELECT value FROM platform_settings WHERE key = ?', [ROW]).catch(() => null);
  const v = r ? JSON.parse(r.value) : null;
  stored = v?.secret ? [secrets.open(SEAL, v.secret)].filter(Boolean) : [];
  storedEvents = v?.events || [];
  return stored;
}
export const storedSecrets = () => stored;
/** Does the endpoint Kweli registered carry this event? (an endpoint from .env's secret is assumed to carry all) */
export const pushes = (type) => storedEvents.includes(type);

/** The endpoint Kweli registered (without its secret), or null. */
export async function current() {
  const r = await db.get('SELECT value, updated_at FROM platform_settings WHERE key = ?', [ROW]);
  if (!r) return null;
  const { secret, ...rest } = JSON.parse(r.value);
  return { ...rest, hasSecret: Boolean(secret), savedAt: r.updated_at };
}

async function save(endpoint, secret) {
  const value = JSON.stringify({ id: endpoint.id, url: endpoint.url, events: endpoint.events, livemode: endpoint.livemode ?? null, secret: secret ? secrets.seal(SEAL, secret) : undefined });
  await db.run('INSERT INTO platform_settings (key, value, updated_at) VALUES (?, ?, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()', [ROW, value]);
  await loadSecrets();
}

/** Every endpoint Kweli's platform key created on Clik (never a secret: Clik shows a hint only). */
export async function list() {
  if (!available()) throw new SalesError('No Clik platform key here', 501);
  return (await platformCall('GET', '/api/v1/webhook-endpoints')).data || [];
}

/**
 * Register Kweli's endpoint. Asks for every event; if Clik refuses some because the platform key's scopes
 * don't cover them, registers the rest and says which were left out.
 */
export async function register({ url = publicUrl(), events = EVENTS } = {}) {
  if (!url) throw new SalesError('Kweli has no public https address for Clik to deliver to (set PUBLIC_BASE_URL). On a laptop Kweli reads deals from Clik instead.', 400);
  const existing = (await list()).find((e) => e.url === url);
  if (existing) throw new SalesError(`Clik already delivers to ${url} (${existing.id}). Rotate its secret, or delete it first.`, 409);
  let want = [...events];
  let leftOut = [];
  for (let i = 0; i < 3; i++) {
    try {
      const ep = await platformCall('POST', '/api/v1/webhook-endpoints', { url, events: want });
      await save(ep, ep.secret);
      return { endpoint: { id: ep.id, url: ep.url, events: ep.events }, leftOut };
    } catch (e) {
      let drop;
      if (e.clikType === 'unknown_events' && want.some((x) => NEWER.includes(x))) drop = want.filter((x) => NEWER.includes(x));
      else if (e.clikType === 'event_not_permitted' && e.events.length) drop = e.events;
      if (!drop || i === 2) throw e;
      leftOut = [...leftOut, ...drop];
      want = want.filter((x) => !drop.includes(x));
      if (!want.length) throw e;
    }
  }
}

/**
 * Events Kweli wants that its registered endpoint doesn't carry (for one made before an event was added, such as
 * the identity events, or one Clik registered without some). [] when no endpoint is stored here.
 */
export const missing = () => (storedEvents.length ? EVENTS.filter((e) => !storedEvents.includes(e)) : []);

/**
 * Subscribe the registered endpoint to every event again. Clik has no way to change an endpoint's events, so
 * this deletes it and registers a new one (a new secret, stored sealed). Deliveries in the few moments between
 * are retried by Clik only if it still holds them, so run it when things are quiet.
 */
export async function resubscribe() {
  const cur = await current();
  if (!cur?.id) throw new SalesError('Kweli has no endpoint registered on Clik to update. Register one first.', 404);
  await remove(cur.id);
  try {
    return await register({ url: cur.url });
  } catch (e) {
    e.message = `The old endpoint was deleted, but registering again failed: ${e.message} Run npm run clik:webhooks -- --register.`;
    throw e;
  }
}

/** A new signing secret, effective at once on Clik (the old one stops). */
export async function rotate(id) {
  const ep = await platformCall('POST', `/api/v1/webhook-endpoints/${encodeURIComponent(id)}/rotate-secret`);
  await save(ep, ep.secret);
  return { id: ep.id, url: ep.url, events: ep.events };
}

export async function remove(id) {
  await platformCall('DELETE', `/api/v1/webhook-endpoints/${encodeURIComponent(id)}`);
  const cur = await current();
  if (cur?.id === id) {
    await db.run('DELETE FROM platform_settings WHERE key = ?', [ROW]);
    await loadSecrets();
  }
  return { deleted: id };
}
