// Per-tenant secrets (Clik API keys) encrypted at rest with AES-256-GCM.
//
// The master key comes from KWELI_SECRET_KEY (32 bytes, base64 or hex). Outside production, if it
// is not set, a key is made once and kept in data/secret.key (gitignored), so dev data stays readable
// across restarts. Each ciphertext is bound to its tenant (associated data), so copying one tenant's
// encrypted key onto another tenant's row makes it undecryptable rather than usable.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const KEY_FILE = path.resolve(import.meta.dirname, '..', 'data', 'secret.key');
let master = null;

function parseKey(s) {
  s = String(s).trim();
  const buf = /^[0-9a-f]{64}$/i.test(s) ? Buffer.from(s, 'hex') : Buffer.from(s, 'base64');
  if (buf.length !== 32) throw new Error('KWELI_SECRET_KEY must be 32 bytes (64 hex characters or base64)');
  return buf;
}

function key() {
  if (master) return master;
  if (process.env.KWELI_SECRET_KEY) return (master = parseKey(process.env.KWELI_SECRET_KEY));
  if (process.env.NODE_ENV === 'production') throw new Error('Set KWELI_SECRET_KEY in production');
  if (process.env.KWELI_DB === 'memory') return (master = crypto.randomBytes(32)); // tests: throwaway key
  try {
    return (master = parseKey(fs.readFileSync(KEY_FILE, 'utf8')));
  } catch {
    fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
    const k = crypto.randomBytes(32);
    fs.writeFileSync(KEY_FILE, k.toString('base64') + '\n', { mode: 0o600, flag: 'wx' });
    return (master = k);
  }
}

/** A key for one purpose (signing codes, links), from the master key: the same in every process and restart. */
export const derive = (label) => crypto.createHmac('sha256', key()).update(`kweli:${label}`).digest();

/** Encrypt `plain` for one tenant. Empty in, empty out. */
export function seal(tenantId, plain) {
  if (!plain) return '';
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  c.setAAD(Buffer.from(`tenant:${tenantId}`));
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
}

/** Decrypt a value made by seal() for the same tenant. Throws if it was tampered with or moved. */
export function open(tenantId, sealed) {
  if (!sealed) return '';
  const [v, iv, tag, ct] = String(sealed).split(':');
  if (v !== 'v1') throw new Error('Unknown secret format');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  d.setAAD(Buffer.from(`tenant:${tenantId}`));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}

/** A short, safe hint for staff screens: clik_test_…abcd */
export const hint = (plain) => (plain ? `${plain.slice(0, 10)}…${plain.slice(-4)}` : '');
