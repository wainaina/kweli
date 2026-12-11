// npm run clik:link -- <company> [--origin http://<company>.localhost:4301]
//   Starts "Connect your business to Clik" for a company, as Kweli support would: prints the Clik page
//   its owner approves the link on. Once approved, Kweli finishes the link by itself (the return link,
//   or within a minute while Kweli runs). Prints no key.
// npm run clik:link -- <company> --check   reads the session now and stores the key if it is approved.
import { init } from '../src/db.js';
import * as db from '../src/db.js';
import { getTenant } from '../src/tenants.js';
import * as platform from '../src/clik-platform.js';

const [id, ...rest] = process.argv.slice(2);
const opt = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
if (!id) { console.error('Usage: npm run clik:link -- <company> [--origin URL] [--check]'); process.exit(2); }
// The embedded database is one process only: refuse while a Kweli server has it open.
if (db.embeddedPath()) {
  const fs = await import('node:fs');
  const pid = Number(fs.existsSync(db.serverPidFile()) && fs.readFileSync(db.serverPidFile(), 'utf8'));
  let alive = false;
  try { alive = pid > 0 && process.kill(pid, 0); } catch {}
  if (alive) {
    console.error(`A Kweli server (pid ${pid}) has the database open. Stop it first, run this again, then start it again:\n  npm run clik:link -- ${process.argv.slice(2).join(' ')}\nOr use the owner's "Connect your business to Clik" button in the running Kweli.`);
    process.exit(1);
  }
}
await init();
const t = await getTenant(id);
if (!t) { console.error(`No company "${id}"`); process.exit(1); }
if (!platform.available()) { console.error('No platform key (CLIK_PLATFORM_KEY) or CLIK_URL: nothing to link with.'); process.exit(1); }
if (rest.includes('--check')) {
  const r = await platform.completeLink(t);
  const now = await getTenant(id);
  console.log(`${t.name}: ${r.status}${r.waitingFor ? ` (Clik: ${r.waitingFor})` : ''} · link ${now.clik_link}${now.clik_business ? ` · ${now.clik_business}` : ''}`);
  process.exit(0);
}
const origin = opt('--origin') || `http://${id}.localhost:${process.env.PORT || 4300}`;
const owner = await db.db.get("SELECT email FROM staff_users WHERE tenant_id = ? AND role = 'owner' ORDER BY id LIMIT 1", [id]);
const r = await platform.startLink(t, { returnUrl: `${origin}/clik/platform/return`, contactEmail: owner?.email });
console.log(`${t.name}: the owner approves the link on Clik here (expires ${r.expiresAt || 'in an hour'}):\n${r.url}\nThen Kweli finishes the link by itself while it runs (return to ${origin}).`);
process.exit(0);
