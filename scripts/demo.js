// npm run demo: Kweli and the Clik sandbox simulator together, on one machine, for a recorded demo.
//
//   Clik sandbox   http://clik.localhost:4400   (console: /sim)
//   Kweli          http://savanna.localhost:4300, http://mlima.localhost:4300, http://kweli.localhost:4300
//
// The demo has its own database and simulator state under data/demo/ (gitignored), so it never touches
// the normal dev data or a real Clik. `npm run demo -- --reset` starts it from scratch.
// Then `npm run demo:setup` links the companies and plays a few deals into place (scripts/demo-setup.js).
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startClikSim } from '../sim/clik-sim.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIR = path.join(ROOT, 'data', 'demo');
const KWELI_PORT = Number(process.env.DEMO_KWELI_PORT || 4300);
const CLIK_PORT = Number(process.env.DEMO_CLIK_PORT || 4400);

if (process.argv.includes('--reset')) fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });
const secretFile = path.join(DIR, 'webhook-secret');
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, 'whsec_' + crypto.randomBytes(24).toString('hex'), { mode: 0o600 });
const secret = fs.readFileSync(secretFile, 'utf8').trim();
// Demo sign-in passwords: from .env if set there, else made once and kept in data/demo/ (never printed).
const keep = (name, made) => {
  const f = path.join(DIR, name);
  if (!fs.existsSync(f)) fs.writeFileSync(f, made, { mode: 0o600 });
  return fs.readFileSync(f, 'utf8').trim();
};
const staffPassword = process.env.DEMO_STAFF_PASSWORD || keep('staff-password', 'demo-' + crypto.randomBytes(6).toString('hex'));
const superPassword = process.env.SUPERADMIN_PASSWORD || keep('super-password', 'super-' + crypto.randomBytes(6).toString('hex'));

const sim = await startClikSim({
  port: CLIK_PORT, host: '::', publicUrl: `http://clik.localhost:${CLIK_PORT}`, stateFile: path.join(DIR, 'clik-sim.json'),
  propertySale: true, stagedMoney: true,
  webhook: { url: `http://kweli.localhost:${KWELI_PORT}/api/clik/webhooks`, connect: '127.0.0.1', secret },
});
console.log(`Clik sandbox:  http://clik.localhost:${CLIK_PORT}/sim  (console)`);
console.log(`Sign-in passwords: ${process.env.DEMO_STAFF_PASSWORD ? 'DEMO_STAFF_PASSWORD from .env' : 'data/demo/staff-password'} (staff), ${process.env.SUPERADMIN_PASSWORD ? 'SUPERADMIN_PASSWORD from .env' : 'data/demo/super-password'} (super-admin)`);

const kweli = spawn(process.execPath, ['--env-file-if-exists=.env', 'src/server.js'], {
  cwd: ROOT, stdio: 'inherit',
  env: {
    ...process.env, PORT: String(KWELI_PORT), KWELI_DB: path.join(DIR, 'pg'), MPESA_MODE: 'simulate',
    DEMO_STAFF_PASSWORD: staffPassword, SUPERADMIN_PASSWORD: superPassword,
    CLIK_URL: `http://clik.localhost:${CLIK_PORT}`, CLIK_PLATFORM_KEY: sim.platformKey, CLIK_WEBHOOK_SECRET: secret,
    CLIK_API_KEY: '', // the demo companies connect through the platform link, not a pasted key
  },
});
const stop = () => {
  kweli.kill();
  sim.close().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
kweli.on('exit', (code) => {
  console.log(`Kweli stopped (${code}).`);
  sim.close().then(() => process.exit(code || 0));
});
