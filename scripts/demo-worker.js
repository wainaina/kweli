// npm run demo:worker (with `npm run demo` running): this computer becomes the sandbox's 3D processing
// computer. The first run adds it in the super-admin console and keeps its key in data/demo/worker-key
// (never printed); then it runs worker/capture-worker.mjs against the sandbox.
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';

const PORT = Number(process.env.DEMO_KWELI_PORT || 4300);
const BASE = `http://kweli.localhost:${PORT}`;
const KEY_FILE = new URL('../data/demo/worker-key', import.meta.url);
const SUPER = process.env.SUPERADMIN_PASSWORD || fs.readFileSync(new URL('../data/demo/super-password', import.meta.url), 'utf8').trim();

let key = fs.existsSync(KEY_FILE) ? fs.readFileSync(KEY_FILE, 'utf8').trim() : '';
if (key) {
  const r = await fetch(`${BASE}/api/worker/claim`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ kinds: [] }) });
  if (r.status === 401) key = '';   // the sandbox was reset or the key removed
}
if (!key) {
  const r = await fetch(`${BASE}/api/super/compute/workers`, { method: 'POST', headers: { Authorization: `Bearer ${SUPER}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `${os.hostname().replace(/\.local$/, '')} (demo)` }) });
  if (!r.ok) throw new Error(`Could not add this computer: ${r.status} ${await r.text()}`);
  key = (await r.json()).key;
  fs.writeFileSync(KEY_FILE, key, { mode: 0o600 });
  console.log('Added this computer in the super-admin console (3D processing).');
}
const child = spawn(process.execPath, [new URL('../worker/capture-worker.mjs', import.meta.url).pathname, ...process.argv.slice(2)], {
  stdio: 'inherit', env: { ...process.env, KWELI_URL: BASE, KWELI_WORKER_KEY: key },
});
child.on('exit', (code) => process.exit(code ?? 0));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => child.kill(s));
