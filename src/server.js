import crypto from 'node:crypto';
import express from 'express';
import path from 'node:path';
import { init, db, embeddedPath, serverPidFile } from './db.js';
import { seed } from './seed.js';
import { createApp } from './app.js';
import * as mpesa from './mpesa.js';
import * as clikWebhooks from './clik-webhooks.js';
import * as clikEndpoints from './clik-endpoints.js';
import * as health from './health.js';
import * as jobs from './jobs.js';
import { resolveRole, servesWeb, runsJobs } from './roles.js';
import { PLATFORM_HOST, BASE_DOMAIN } from './tenants.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = Number(process.env.PORT || 4300);
const HOST = process.env.HOST || '127.0.0.1';
const SUPERADMIN_PASSWORD = process.env.SUPERADMIN_PASSWORD || crypto.randomBytes(12).toString('base64url');

// web, worker or all (src/roles.js). The schema is brought up to date by whichever process starts first,
// under an advisory lock (src/db.js), so web and worker may start in any order.
const { role, note } = resolveRole();
if (note) console.log(`[role] ${note}`);
await init();
await clikEndpoints.loadSecrets().catch(() => {});
// Identity events (customer.access_suspended / access_restored) reach only an endpoint subscribed to them.
if (clikEndpoints.missing().length) console.warn(`[clik] Kweli's webhook endpoint doesn't carry ${clikEndpoints.missing().join(', ')}: run npm run clik:webhooks -- --resubscribe`);
// Demo companies: once per database, under a lock so two web copies starting together don't both insert them.
const { madePassword } = servesWeb(role) ? await db.withLock('seed', () => seed()) : { madePassword: '' };
const app = servesWeb(role) ? createApp({ superPassword: SUPERADMIN_PASSWORD, role }) : express().disable('x-powered-by');
if (!servesWeb(role)) health.mount(app, { role });

// Background jobs (holds, Clik, rent, messages, billing, GPUs): src/jobs.js, each under its own lock.
if (runsJobs(role)) jobs.start();

// Optional: a fictional land-company website that embeds Kweli, for demos.
if (process.env.DEMO_CLIENT_PORT) {
  const client = express();
  client.use(express.static(path.join(ROOT, 'demo-client')));
  client.listen(Number(process.env.DEMO_CLIENT_PORT), HOST, () =>
    console.log(`Demo client website: http://localhost:${process.env.DEMO_CLIENT_PORT}`));
}

if (runsJobs(role) && clikWebhooks.pollWanted()) console.log('Clik: no webhook secret here, so Kweli reads deals from Clik every minute instead.');

// Mark the embedded database as in use, so a script (npm run clik:link) doesn't open it at the same time.
if (embeddedPath()) {
  const fs = await import('node:fs');
  fs.writeFileSync(serverPidFile(), String(process.pid));
  const clear = () => { try { if (fs.readFileSync(serverPidFile(), 'utf8') === String(process.pid)) fs.unlinkSync(serverPidFile()); } catch {} };
  process.on('exit', clear);
}
// Stop at once on Ctrl-C or a container stop (docker stop sends SIGTERM): jobs are idempotent and resume next pass.
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
app.listen(PORT, HOST, () => {
  if (!servesWeb(role)) return console.log(`Kweli worker: ${jobs.JOBS.length} jobs, /health and /ready on http://${HOST}:${PORT} (database: ${db.kind})`);
  const tenants = ['savanna', 'mlima'].map((t) => `http://${t}.${BASE_DOMAIN}:${PORT}`).join('  ');
  console.log(`Kweli (${role}) on http://localhost:${PORT}  (M-Pesa mode: ${mpesa.MODE}${mpesa.LIVE_ALLOWED ? '' : ', switched off'}, database: ${db.kind})`);
  if (!mpesa.LIVE_ALLOWED) console.error(`[mpesa] MPESA_MODE=${mpesa.MODE} is set in production, but buyers reserve and pay through Clik only: Kweli's own M-Pesa is OFF. New payments get "Reserve with Clik"; results of payments already started are still recorded. Remove MPESA_MODE to silence this.`);
  console.log(`Demo tenants: ${tenants}   staff: /admin.html (owner@<tenant>.test, sales@…, viewer@…)`);
  console.log(`Platform:     http://${PLATFORM_HOST}:${PORT}/start.html (onboarding)  /super.html (super-admin)`);
  if (madePassword) console.log(`Demo staff password (made up once; set DEMO_STAFF_PASSWORD to choose one): ${madePassword}`);
  if (!process.env.SUPERADMIN_PASSWORD) console.log(`Super-admin password (this run only; set SUPERADMIN_PASSWORD to fix it): ${SUPERADMIN_PASSWORD}`);
  if (mpesa.MODE !== 'simulate') console.log(`Daraja callback: ${process.env.PUBLIC_BASE_URL}/api/mpesa/callback/<MPESA_CALLBACK_SECRET>`);
});
