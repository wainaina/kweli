// Media storage (logos, photos) behind one small interface, so a company's files can move from local
// disk to an S3-compatible bucket (AWS S3, Cloudflare R2, Backblaze B2, MinIO…) by setting env vars:
//
//   MEDIA_STORE=local (default)  files under MEDIA_DIR (default data/media), served at /media/<tenant>/<file>
//   MEDIA_STORE=s3               S3_ENDPOINT, S3_BUCKET, S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY,
//                                S3_PUBLIC_URL (where the bucket is readable, e.g. a CDN in front of it)
//
// Files are content-addressed (<tenant>/<sha256 prefix>.<ext>), so the same upload twice is stored once.
// Requests to S3 are signed with AWS Signature V4 (no SDK needed).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db } from './db.js';
import * as secrets from './secrets.js';
import { SalesError } from './sales.js';
import * as billing from './billing.js';

export const MAX_BYTES = 5 * 1024 * 1024;
// application/x-sog: a compressed 3D scan (a zip of WebP textures), made by the capture workers, never uploaded by staff directly.
const TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'application/x-sog': 'sog', 'model/gltf-binary': 'glb' };
export const CONTENT_TYPE = Object.fromEntries(Object.entries(TYPES).map(([t, e]) => [e, t]));

export const store = () => (process.env.MEDIA_STORE === 's3' ? 's3' : 'local');
export const localDir = () => path.resolve(process.env.MEDIA_DIR || path.join(import.meta.dirname, '..', 'data', 'media'));

/** Check the bytes really are the image type claimed (never trust the header alone). */
export function sniff(buf, claimed) {
  const head = buf.subarray(0, 12);
  const is = {
    'image/png': head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    'image/jpeg': head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff,
    'image/webp': head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP',
    'application/x-sog': head.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])),
    'model/gltf-binary': head.subarray(0, 4).toString('latin1') === 'glTF',
    'image/svg+xml': /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i.test(buf.subarray(0, 2048).toString('utf8')),
  };
  return Boolean(is[claimed]);
}

// ---------- AWS Signature V4 ----------
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const encodePath = (p) => p.split('/').map((s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())).join('/');

/**
 * Sign a request. headers must include host; returns the headers to send (with x-amz-date and Authorization).
 * Exported for the test against AWS's published example.
 */
export function sign({ method, path: uri, query = '', headers, payloadHash, region, service = 's3', accessKeyId, secretAccessKey, now = new Date() }) {
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const all = { ...headers, 'x-amz-date': amzDate };
  const names = Object.keys(all).map((k) => k.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(all).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, ' ')]));
  const canonical = [method, uri, query, names.map((k) => `${k}:${lower[k]}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), 'aws4_request');
  const signature = crypto.createHmac('sha256', key).update(toSign).digest('hex');
  return { ...all, Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
}

function s3() {
  const need = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_PUBLIC_URL'];
  const missing = need.filter((k) => !process.env[k]);
  if (missing.length) throw new Error(`MEDIA_STORE=s3 needs ${missing.join(', ')}`);
  return {
    endpoint: new URL(process.env.S3_ENDPOINT), bucket: process.env.S3_BUCKET, region: process.env.S3_REGION || 'auto',
    accessKeyId: process.env.S3_ACCESS_KEY_ID, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY, publicUrl: process.env.S3_PUBLIC_URL.replace(/\/$/, ''),
  };
}

async function s3Request(method, key, body = Buffer.alloc(0), contentType, { bucket } = {}) {
  const c = s3();
  const uri = encodePath(`${c.endpoint.pathname.replace(/\/$/, '')}/${bucket || c.bucket}/${key}`);
  const headers = { host: c.endpoint.host, 'x-amz-content-sha256': sha256(body), ...(contentType && { 'content-type': contentType }) };
  const signed = sign({ method, path: uri, headers, payloadHash: headers['x-amz-content-sha256'], region: c.region, accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey });
  delete signed.host;
  const res = await fetch(`${c.endpoint.origin}${uri}`, { method, headers: signed, body: method === 'PUT' ? body : undefined });
  if (!res.ok && !(method === 'DELETE' && res.status === 404)) throw new Error(`Storage ${method} failed (${res.status})`);
  return `${c.publicUrl}/${key}`;
}

/** Store one file for a company. Returns { key, url, bytes, contentType }. maxBytes: larger only for checked uploads (360° photos). */
export async function put(tenantId, buf, contentType, createdBy = '', { maxBytes = MAX_BYTES, private: hidden = false } = {}) {
  contentType = String(contentType || '').split(';')[0].trim().toLowerCase();
  const ext = TYPES[contentType];
  if (!ext) throw new SalesError('Upload a PNG, JPEG, WebP or SVG image');
  // Logos and photos come through the media library; scans and models only through their own checked uploads.
  if ((ext === 'glb' || ext === 'sog') && maxBytes === MAX_BYTES) throw new SalesError('Upload a PNG, JPEG, WebP or SVG image');
  if (!Buffer.isBuffer(buf) || !buf.length) throw new SalesError('The file is empty');
  if (buf.length > maxBytes) throw new SalesError(`Files can be up to ${Math.round(maxBytes / 1048576)} MB`);
  if (!sniff(buf, contentType)) throw new SalesError("That file isn't the image type it says it is");
  // An SVG can carry script. Locally it is served sandboxed; a bucket can't promise that, so no SVG there.
  if (ext === 'svg' && store() === 's3') throw new SalesError('Upload the logo as a PNG, JPEG or WebP');
  if (hidden && ext === 'svg') throw new SalesError('Only photos, scans and models are kept private');
  if (hidden && store() === 's3' && !process.env.S3_PRIVATE_BUCKET) throw new Error('KWELI_PRIVATE_TOURS with MEDIA_STORE=s3 needs S3_PRIVATE_BUCKET');
  const name = `${sha256(buf).slice(0, 32)}.${ext}`;
  const key = hidden ? `private/${tenantId}/${name}` : `${tenantId}/${name}`;
  const existing = await db.get('SELECT key, url, bytes, content_type FROM media WHERE tenant_id = ? AND key = ?', [tenantId, key]);
  if (existing) return { key, url: existing.url, bytes: existing.bytes, contentType: existing.content_type };
  await billing.check(tenantId, 'media_mb', buf.length / 1048576);
  let url;
  if (store() === 's3') url = await s3Request('PUT', key, buf, contentType, { bucket: hidden ? process.env.S3_PRIVATE_BUCKET : undefined });
  else {
    const file = path.join(localDir(), key);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, buf);
    url = `/media/${key}`;
  }
  // A private file has no address of its own: only signed links reach it.
  if (hidden) url = `private:${tenantId}/${name}`;
  await db.run('INSERT INTO media (tenant_id, key, content_type, bytes, store, url, created_by) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
    [tenantId, key, contentType, buf.length, store(), url, String(createdBy).slice(0, 200)]);
  return { key, url, bytes: buf.length, contentType };
}

export async function remove(tenantId, key) {
  const row = await db.get('DELETE FROM media WHERE tenant_id = ? AND key = ? RETURNING store, url', [tenantId, String(key)]);
  if (!row) throw new SalesError('Not found', 404);
  if (row.store === 's3') await s3Request('DELETE', key, undefined, undefined, { bucket: row.url?.startsWith('private:') ? process.env.S3_PRIVATE_BUCKET : undefined });
  else await fs.promises.rm(path.join(localDir(), key), { force: true });
  return { ok: true };
}

/** Delete a stored file by its address or private ref, if it is one of this company's (a file replaced by a new one). */
export async function removeByUrl(tenantId, url) {
  const row = url && await db.get('SELECT key FROM media WHERE tenant_id = ? AND url = ?', [tenantId, String(url)]);
  if (row) await remove(tenantId, row.key).catch(() => {});
}

export const list = async (tenantId) => (await db.all('SELECT key, url, content_type, bytes, created_by, created_at FROM media WHERE tenant_id = ? ORDER BY created_at DESC', [tenantId]))
  .map((r) => (isPrivate(r.url) ? { ...r, url: signedUrl(r.url, { tenantId }), private: true } : r));

/**
 * Is this a URL to one of this company's stored files? (Brand logos may point only at their own media.)
 * A private file counts only where allowPrivate says so (tour files), never for pictures shown publicly.
 */
export function ownsUrl(tenantId, url, { allowPrivate = false } = {}) {
  const u = String(url || '');
  const p = u.match(PRIVATE_REF);
  if (p) return allowPrivate && p[1] === tenantId;
  const m = u.match(/^(?:\/media|(.+))\/([a-z0-9-]+)\/([0-9a-f]{32})\.(png|jpg|webp|svg|sog|glb)$/);
  if (!m || m[2] !== tenantId) return false;
  return m[1] === undefined ? true : store() === 's3' && m[1] === String(process.env.S3_PUBLIC_URL || '').replace(/\/$/, '');
}

/** A photo of this company's: its own stored JPEG, PNG or WebP (not a logo SVG, not a 3D scan). */
export const ownsPhoto = (tenantId, url) => ownsUrl(tenantId, url) && /\.(jpg|png|webp)$/.test(String(url));

/** Local store: the path of a file to serve, or null. */
export function localFile(tenantId, file) {
  if (!/^[0-9a-f]{32}\.(png|jpg|webp|svg|sog|glb)$/.test(file) || !/^[a-z0-9-]+$/.test(tenantId)) return null;
  return path.join(localDir(), tenantId, file);
}

// ---------------- private files: full-quality tours behind signed links ----------------
// KWELI_PRIVATE_TOURS=1 (off by default) keeps new full-quality tour files (360° room photos, full 3D
// scans and models) out of public storage. They are referred to as "private:<tenant>/<file>" and handed to
// a buyer only as a link that works for 30 minutes:
//   local store  /media/private/<tenant>/<file>?exp=…&sig=…  (an HMAC this server checks)
//   S3 / R2      a presigned GET on S3_PRIVATE_BUCKET, which must not be public (no public domain on it)
// Previews, photos and logos stay public and cacheable.
export const privateTours = () => process.env.KWELI_PRIVATE_TOURS === '1';
// Two hours: long enough for a slow walk through every room (the page also asks again if one expires).
export const SIGNED_SECONDS = 2 * 3600;
// Links are rounded to 10-minute steps, so repeat visits within one can be served from cache.
const STEP = 600;
const PRIVATE_REF = /^private:([a-z0-9-]+)\/([0-9a-f]{32}\.(?:png|jpg|webp|sog|glb))$/;
export const isPrivate = (ref) => PRIVATE_REF.test(String(ref || ''));

// Signed with a key from KWELI_SECRET_KEY, so a link works on every server and after a restart.
const linkSig = (tenantId, file, exp) => crypto.createHmac('sha256', secrets.derive('media-links')).update(`media:${tenantId}/${file}:${exp}`).digest('base64url');

/** A presigned S3 GET (SigV4 in the query). Exported for the test against AWS's published example. */
export function presign({ host, path: uri, region, service = 's3', accessKeyId, secretAccessKey, expires = SIGNED_SECONDS, now = new Date() }) {
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${region}/${service}/aws4_request`;
  const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  const q = { 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${accessKeyId}/${scope}`, 'X-Amz-Date': amzDate, 'X-Amz-Expires': String(expires), 'X-Amz-SignedHeaders': 'host' };
  const query = Object.keys(q).sort().map((k) => `${enc(k)}=${enc(q[k])}`).join('&');
  const canonical = ['GET', uri, query, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), 'aws4_request');
  return `${query}&X-Amz-Signature=${crypto.createHmac('sha256', key).update(toSign).digest('hex')}`;
}

/**
 * A link to one of this company's private files that works for a while; anything else is returned as it is.
 * Another company's file is never signed: tenantId is required.
 */
export function signedUrl(ref, { tenantId: owner, seconds = SIGNED_SECONDS, now = Date.now() } = {}) {
  const m = String(ref || '').match(PRIVATE_REF);
  if (!m) return ref;
  const [, tenantId, file] = m;
  if (tenantId !== owner) return '';
  if (store() === 's3') {
    const c = s3();
    const bucket = process.env.S3_PRIVATE_BUCKET;
    if (!bucket) throw new Error('KWELI_PRIVATE_TOURS with MEDIA_STORE=s3 needs S3_PRIVATE_BUCKET');
    const uri = encodePath(`${c.endpoint.pathname.replace(/\/$/, '')}/${bucket}/private/${tenantId}/${file}`);
    const start = Math.floor(now / 1000 / STEP) * STEP;
    return `${c.endpoint.origin}${uri}?${presign({ host: c.endpoint.host, path: uri, region: c.region, accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, expires: seconds, now: new Date(start * 1000) })}`;
  }
  const exp = Math.ceil((Math.floor(now / 1000) + seconds) / STEP) * STEP;
  return `/media/private/${tenantId}/${file}?exp=${exp}&sig=${linkSig(tenantId, file, exp)}`;
}

/** A signed link to one of this company's private files, back to the file it names (the editor saves what it shows). */
export function refOf(url) {
  const u = String(url || '');
  if (isPrivate(u)) return u;
  const local = u.match(/^\/media\/private\/([a-z0-9-]+)\/([0-9a-f]{32}\.(?:png|jpg|webp|sog|glb))\?/);
  if (local) return `private:${local[1]}/${local[2]}`;
  if (store() === 's3' && process.env.S3_PRIVATE_BUCKET) {
    const c = s3();
    const prefix = `${c.endpoint.origin}${encodePath(`${c.endpoint.pathname.replace(/\/$/, '')}/${process.env.S3_PRIVATE_BUCKET}`)}/private/`;
    const m = u.startsWith(prefix) && u.slice(prefix.length).match(/^([a-z0-9-]+)\/([0-9a-f]{32}\.(?:png|jpg|webp|sog|glb))\?X-Amz-/);
    if (m) return `private:${m[1]}/${m[2]}`;
  }
  return u;
}

/**
 * A company's manifest on its way out: its private files signed, in the fields that hold files only.
 * A private reference anywhere else (a title, a name) or to another company's file is dropped.
 */
const FILE_FIELDS = new Set(['file', 'preview', 'lite', 'lod']);
export function signRefs(value, opts, key = '') {
  if (typeof value === 'string') return isPrivate(value) ? (FILE_FIELDS.has(key) ? signedUrl(value, opts) : '') : value;
  if (Array.isArray(value)) return value.map((v) => signRefs(v, opts, key));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, signRefs(v, opts, k)]));
  return value;
}

/** Local store: the path of a private file if the link is good and not expired; else null. */
export function checkSigned(tenantId, file, exp, sig, now = Date.now()) {
  if (!/^[a-z0-9-]+$/.test(tenantId) || !/^[0-9a-f]{32}\.(png|jpg|webp|sog|glb)$/.test(file)) return null;
  const e = Number(exp);
  if (!Number.isInteger(e) || e * 1000 < now || e * 1000 > now + 24 * 3600 * 1000) return null;
  const want = Buffer.from(linkSig(tenantId, file, e));
  const got = Buffer.from(String(sig || ''));
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  return path.join(localDir(), 'private', tenantId, file);
}
