// npm run clik:webhooks                 Kweli's webhook endpoints on Clik (registered by API) and where they'd go
// npm run clik:webhooks -- --register   register Kweli's endpoint at <PUBLIC_BASE_URL>/api/clik/webhooks
// npm run clik:webhooks -- --rotate <we_…> | --delete <we_…>
// npm run clik:webhooks -- --resubscribe  replace Kweli's endpoint so it carries every event Kweli handles now
// Uses CLIK_PLATFORM_KEY (webhooks:manage). Never prints a signing secret: Kweli stores it sealed.
import * as db from '../src/db.js';
import * as endpoints from '../src/clik-endpoints.js';
import { available } from '../src/clik-platform.js';

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
if (!available()) { console.error('No platform key (CLIK_PLATFORM_KEY) or CLIK_URL.'); process.exit(1); }
const writes = args.includes('--register') || args.includes('--resubscribe') || args.includes('--rotate') || args.includes('--delete');
if (writes && db.embeddedPath()) {
  const fs = await import('node:fs');
  const pid = Number(fs.existsSync(db.serverPidFile()) && fs.readFileSync(db.serverPidFile(), 'utf8'));
  let alive = false;
  try { alive = pid > 0 && process.kill(pid, 0); } catch {}
  if (alive) { console.error(`A Kweli server (pid ${pid}) has the database open. Stop it, run this, then start it again.`); process.exit(1); }
}
const show = (e) => `${e.id}  ${e.url}\n    ${(e.events || []).join(', ')}`;
try {
  if (args.includes('--register')) {
    await db.init();
    const r = await endpoints.register();
    console.log(`Registered (secret stored sealed in Kweli):\n${show(r.endpoint)}`);
    if (r.leftOut.length) console.log(`\nClik refused these for the platform key's scopes: ${r.leftOut.join(', ')}.\nGive the platform key listings:read, deals:read, chat:read and customers:read to receive them; until then Kweli reads deals instead.`);
  } else if (args.includes('--resubscribe')) {
    await db.init();
    const r = await endpoints.resubscribe();
    console.log(`Registered again (new secret stored sealed in Kweli):\n${show(r.endpoint)}`);
    if (r.leftOut.length) console.log(`\nLeft out (Clik refused them or doesn't know them yet): ${r.leftOut.join(', ')}.`);
  } else if (opt('--rotate')) {
    await db.init();
    console.log(`New secret in effect (stored sealed):\n${show(await endpoints.rotate(opt('--rotate')))}`);
  } else if (opt('--delete')) {
    await db.init();
    console.log(`Deleted ${(await endpoints.remove(opt('--delete'))).deleted}`);
  } else {
    const list = await endpoints.list();
    console.log(list.length ? list.map(show).join('\n') : 'No webhook endpoints registered by Kweli on Clik.');
    const want = endpoints.EVENTS;
    for (const e of list) {
      const gap = want.filter((x) => !(e.events || []).includes(x));
      if (gap.length) console.log(`\n${e.id} doesn't carry: ${gap.join(', ')}. Run with --resubscribe to add them.`);
    }
    const url = endpoints.publicUrl();
    console.log(url ? `\nKweli's endpoint would be ${url}` : '\nKweli has no public https address (PUBLIC_BASE_URL), so Clik cannot deliver to it: nothing to register.\nKweli reads deals from Clik every minute and checks links every 5 minutes instead.');
  }
} catch (e) {
  console.error(e.message, e.events?.length ? `(${e.events.join(', ')})` : '');
  process.exit(1);
}
process.exit(0);
