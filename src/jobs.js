// Background jobs: what used to be ten timers inside the web process. They run in the worker role
// (KWELI_ROLE=worker, or all for a single box; see src/roles.js), each under its own Postgres advisory lock
// (pg_try_advisory_lock), so any number of processes may run them and each pass still happens once: a
// process that finds the lock taken skips that pass. With the embedded database (PGlite) there is one process
// and the lock is in-process only.
import { db } from './db.js';
import * as sales from './sales.js';
import * as lettings from './lettings.js';
import * as messages from './messages.js';
import * as billing from './billing.js';
import * as clik from './clik.js';
import * as clikPlatform from './clik-platform.js';
import * as clikWebhooks from './clik-webhooks.js';
import * as clikEndpoints from './clik-endpoints.js';
import * as compute from './compute.js';
import { getTenant } from './tenants.js';
import { finishOpenLinks } from './app.js';

// Link changes (an owner disconnects Kweli, ops suspends a business): Clik sends platform.business.updated to a
// registered endpoint (#699). Without one, look every five minutes; with one, hourly as a safety net.
let lastLinkCheck = 0;
async function refreshLinks() {
  const pushed = (await clikEndpoints.current().catch(() => null))?.events?.includes('platform.business.updated');
  if (pushed && Date.now() - lastLinkCheck < 3600e3) return;
  lastLinkCheck = Date.now();
  for (const { id } of await db.all("SELECT id FROM tenants WHERE clik_link = 'platform' AND clik_business <> ''").catch(() => [])) {
    await clikPlatform.refreshBusiness(await getTenant(id)).catch(() => {});
  }
}

/** name: also the advisory lock's name. every: ms between passes. first: ms before the first pass (none: wait `every`). */
export const JOBS = [
  { name: 'hold-sweep', every: 30e3, run: async () => {
    const n = await sales.sweepExpired();
    if (n) console.log(`[sweep] released ${n} expired hold(s)/reservation(s)`);
  } },
  // Clik webhooks that failed to apply (Clik unreachable, say) are retried every minute, up to 5 times.
  // drain() takes its own lock ('clik-webhooks'), shared with webhooks arriving at any web copy.
  { name: 'clik-webhook-drain', every: 60e3, run: () => clikWebhooks.drain() },
  // Rent charges for each month of each tenancy, once the month starts.
  { name: 'rent-charges', every: 3600e3, first: 0, run: () => lettings.chargeAll() },
  // Queued messages go to each company's provider (only when KWELI_MESSAGES_LIVE=1; see src/providers.js).
  { name: 'message-delivery', every: 30e3, run: () => messages.deliver() },
  // Automatic SMS and email to buyers and tenants (simulated unless live: see src/messages.js).
  { name: 'automatic-messages', every: 300e3, run: async () => {
    const n = await messages.run();
    if (n) console.log(`[messages] ${n} message(s) to the outbox (simulated)`);
  } },
  // Billing: end trials, issue invoices and suspend for overdue ones. Each run is idempotent.
  { name: 'billing', every: 3600e3, first: 5e3, run: async () => {
    const r = await billing.run();
    if (r.invoiced.length || r.suspended.length) console.log('[billing]', r);
  } },
  // Every connected tenant's listings to Clik (changes also nudge a sync from the web process; one per tenant at a time).
  { name: 'clik-listing-sync', every: 60e3, first: 0, run: () => clik.syncAll() },
  // Without webhooks reaching Kweli (a laptop, say), deals started on Clik are found by reading them.
  { name: 'clik-deal-poll', every: 60e3, first: 0, run: () => clikWebhooks.pollTick() },
  { name: 'clik-link-refresh', every: 300e3, run: refreshLinks },
  // An owner may approve on Clik and never come back through the return link: finish open links.
  { name: 'clik-link-finish', every: 60e3, run: finishOpenLinks },
  // 3D scans: rent cloud GPUs for waiting jobs and stop idle ones (only does anything when that switch is on).
  { name: 'gpu-dispatcher', every: 30e3, run: () => compute.tick() },
];

/** One pass of a job under its lock. Returns { ran } and never throws (errors are logged). */
export async function runOnce(job, d = db) {
  try {
    return await d.tryLock(`job:${job.name}`, job.run);
  } catch (e) {
    console.error(`[${job.name}]`, e.message);
    return { ran: false, error: e.message };
  }
}

/** Start every job's timer. Returns stop(). */
export function start({ jobs = JOBS, d = db } = {}) {
  const timers = [];
  for (const job of jobs) {
    if (job.first !== undefined) timers.push(setTimeout(() => runOnce(job, d), job.first));
    timers.push(setInterval(() => runOnce(job, d), job.every));
  }
  for (const t of timers) t.unref();
  return () => timers.forEach((t) => clearTimeout(t));
}
