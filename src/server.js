import crypto from 'node:crypto';
import * as messages from './messages.js';
import * as lettings from './lettings.js';
import express from 'express';
import path from 'node:path';
import { init, db, embeddedPath, serverPidFile } from './db.js';
import { seed } from './seed.js';
import { createApp } from './app.js';
import * as sales from './sales.js';
import * as mpesa from './mpesa.js';
import * as clik from './clik.js';
import * as clikPlatform from './clik-platform.js';
import * as clikWebhooks from './clik-webhooks.js';
import * as clikEndpoints from './clik-endpoints.js';
import * as billing from './billing.js';
import * as compute from './compute.js';
import { getTenant, PLATFORM_HOST, BASE_DOMAIN } from './tenants.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = Number(process.env.PORT || 4300);
const HOST = process.env.HOST || '127.0.0.1';
const SUPERADMIN_PASSWORD = process.env.SUPERADMIN_PASSWORD || crypto.randomBytes(12).toString('base64url');

await init();
await clikEndpoints.loadSecrets().catch(() => {});
const { madePassword } = await seed();
const app = createApp({ superPassword: SUPERADMIN_PASSWORD });

setInterval(() => {
  sales.sweepExpired()
    .then((n) => n && console.log(`[sweep] released ${n} expired hold(s)/reservation(s)`))
    .catch((e) => console.error('[sweep]', e.message));
}, 30000).unref();

// 3D scans: rent cloud GPUs for waiting jobs and stop idle ones (only does anything when that switch is on).
compute.startDispatcher();

// Clik webhooks that failed to apply (Clik unreachable, say) are retried every minute, up to 5 times.
setInterval(() => clikWebhooks.drain(), 60000).unref();
// Rent charges for each month of each tenancy, once the month starts.
setInterval(() => lettings.chargeAll().catch((e) => console.error('[lettings]', e.message)), 3600000).unref();
lettings.chargeAll().catch(() => {});
// Queued messages go to each company's provider (only when KWELI_MESSAGES_LIVE=1; see src/providers.js).
setInterval(() => messages.deliver().catch((e) => console.error('[messages] deliver', e.message)), 30000).unref();
// Automatic SMS and email to buyers and tenants (simulated unless live: see src/messages.js).
setInterval(() => messages.run().then((n) => n && console.log(`[messages] ${n} message(s) to the outbox (simulated)`)).catch((e) => console.error('[messages]', e.message)), 5 * 60000).unref();

// Billing: end trials, issue invoices and suspend for overdue ones. Hourly; each run is idempotent.
const billingRun = () => billing.run()
  .then((r) => (r.invoiced.length || r.suspended.length) && console.log('[billing]', r))
  .catch((e) => console.error('[billing]', e.message));
setTimeout(billingRun, 5000).unref();
setInterval(billingRun, 3600000).unref();

// Optional: a fictional land-company website that embeds Kweli, for demos.
if (process.env.DEMO_CLIENT_PORT) {
  const client = express();
  client.use(express.static(path.join(ROOT, 'demo-client')));
  client.listen(Number(process.env.DEMO_CLIENT_PORT), HOST, () =>
    console.log(`Demo client website: http://localhost:${process.env.DEMO_CLIENT_PORT}`));
}

// Keep every connected tenant's listings in sync with Clik: what changed is sent within a minute
// (sooner: changes nudge a sync), each tenant with its own key.
clik.startSyncLoop();
// Without webhooks reaching Kweli (a laptop, say), deals started on Clik are found by reading them.
clikWebhooks.startDealPoll();
if (clikWebhooks.pollWanted()) console.log('Clik: no webhook secret here, so Kweli reads deals from Clik every minute instead.');
// Link changes (an owner disconnects Kweli, ops suspends a business): Clik sends platform.business.updated
// to a registered endpoint (#699). Without one, look every five minutes; with one, hourly as a safety net.
let lastLinkCheck = 0;
setInterval(async () => {
  const pushed = (await clikEndpoints.current().catch(() => null))?.events?.includes('platform.business.updated');
  if (pushed && Date.now() - lastLinkCheck < 3600e3) return;
  lastLinkCheck = Date.now();
  for (const { id } of await db.all("SELECT id FROM tenants WHERE clik_link = 'platform' AND clik_business <> ''").catch(() => [])) {
    await clikPlatform.refreshBusiness(await getTenant(id)).catch(() => {});
  }
}, 300e3).unref();

// Mark the embedded database as in use, so a script (npm run clik:link) doesn't open it at the same time.
if (embeddedPath()) {
  const fs = await import('node:fs');
  fs.writeFileSync(serverPidFile(), String(process.pid));
  const clear = () => { try { if (fs.readFileSync(serverPidFile(), 'utf8') === String(process.pid)) fs.unlinkSync(serverPidFile()); } catch {} };
  process.on('exit', clear);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
}
app.listen(PORT, HOST, () => {
  const tenants = ['savanna', 'mlima'].map((t) => `http://${t}.${BASE_DOMAIN}:${PORT}`).join('  ');
  console.log(`Kweli on http://localhost:${PORT}  (M-Pesa mode: ${mpesa.MODE}${mpesa.LIVE_ALLOWED ? '' : ', switched off'}, database: ${db.kind})`);
  if (!mpesa.LIVE_ALLOWED) console.error(`[mpesa] MPESA_MODE=${mpesa.MODE} is set in production, but buyers reserve and pay through Clik only: Kweli's own M-Pesa is OFF. New payments get "Reserve with Clik"; results of payments already started are still recorded. Remove MPESA_MODE (or set it to simulate) to silence this.`);
  console.log(`Demo tenants: ${tenants}   staff: /admin.html (owner@<tenant>.test, sales@…, viewer@…)`);
  console.log(`Platform:     http://${PLATFORM_HOST}:${PORT}/start.html (onboarding)  /super.html (super-admin)`);
  if (madePassword) console.log(`Demo staff password (made up once; set DEMO_STAFF_PASSWORD to choose one): ${madePassword}`);
  if (!process.env.SUPERADMIN_PASSWORD) console.log(`Super-admin password (this run only; set SUPERADMIN_PASSWORD to fix it): ${SUPERADMIN_PASSWORD}`);
  if (mpesa.MODE !== 'simulate') console.log(`Daraja callback: ${process.env.PUBLIC_BASE_URL}/api/mpesa/callback/<MPESA_CALLBACK_SECRET>`);
});
