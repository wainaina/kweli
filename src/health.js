// Health checks for whatever runs Kweli (Docker, Caddy, a load balancer). Both answer on any Host, before
// tenant resolution, and say nothing about tenants or secrets.
//
//   GET /health   the process is up (no database call): restart me if this fails.
//   GET /ready    the database answers and its schema is at the version this code needs: send me traffic.
import { db, schemaVersion, SCHEMA_VERSION } from './db.js';

const READY_TIMEOUT_MS = 3000;

export async function readiness() {
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('database timeout')), READY_TIMEOUT_MS).unref());
  try {
    if (!db) return { ok: false, reason: 'database not open' };
    const schema = await Promise.race([schemaVersion(db), timeout]);
    if (schema < SCHEMA_VERSION) return { ok: false, reason: 'schema behind', schema, want: SCHEMA_VERSION };
    return { ok: true, schema, want: SCHEMA_VERSION };
  } catch (e) {
    return { ok: false, reason: /timeout/.test(e.message) ? 'database timeout' : 'database unreachable' };
  }
}

export function mount(app, { role = '' } = {}) {
  app.get('/health', (req, res) => res.set('Cache-Control', 'no-store').json({ ok: true, ...(role && { role }) }));
  app.get('/ready', async (req, res) => {
    const r = await readiness();
    res.set('Cache-Control', 'no-store').status(r.ok ? 200 : 503).json({ ...r, ...(role && { role }) });
  });
}
