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
import { SalesError } from './sales.js';
import * as billing from './billing.js';

export const MAX_BYTES = 5 * 1024 * 1024;
// application/x-sog: a compressed 3D scan (a zip of WebP textures), made by the capture workers, never uploaded by staff directly.
const TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'application/x-sog': 'sog' };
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

async function s3Request(method, key, body = Buffer.alloc(0), contentType) {
  const c = s3();
  const uri = encodePath(`${c.endpoint.pathname.replace(/\/$/, '')}/${c.bucket}/${key}`);
  const headers = { host: c.endpoint.host, 'x-amz-content-sha256': sha256(body), ...(contentType && { 'content-type': contentType }) };
  const signed = sign({ method, path: uri, headers, payloadHash: headers['x-amz-content-sha256'], region: c.region, accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey });
  delete signed.host;
  const res = await fetch(`${c.endpoint.origin}${uri}`, { method, headers: signed, body: method === 'PUT' ? body : undefined });
  if (!res.ok && !(method === 'DELETE' && res.status === 404)) throw new Error(`Storage ${method} failed (${res.status})`);
  return `${c.publicUrl}/${key}`;
}

/** Store one file for a company. Returns { key, url, bytes, contentType }. maxBytes: larger only for checked uploads (360° photos). */
export async function put(tenantId, buf, contentType, createdBy = '', { maxBytes = MAX_BYTES } = {}) {
  contentType = String(contentType || '').split(';')[0].trim().toLowerCase();
  const ext = TYPES[contentType];
  if (!ext) throw new SalesError('Upload a PNG, JPEG, WebP or SVG image');
  if (!Buffer.isBuffer(buf) || !buf.length) throw new SalesError('The file is empty');
  if (buf.length > maxBytes) throw new SalesError(`Files can be up to ${Math.round(maxBytes / 1048576)} MB`);
  if (!sniff(buf, contentType)) throw new SalesError("That file isn't the image type it says it is");
  // An SVG can carry script. Locally it is served sandboxed; a bucket can't promise that, so no SVG there.
  if (ext === 'svg' && store() === 's3') throw new SalesError('Upload the logo as a PNG, JPEG or WebP');
  const key = `${tenantId}/${sha256(buf).slice(0, 32)}.${ext}`;
  const existing = await db.get('SELECT key, url, bytes, content_type FROM media WHERE tenant_id = ? AND key = ?', [tenantId, key]);
  if (existing) return { key, url: existing.url, bytes: existing.bytes, contentType: existing.content_type };
  await billing.check(tenantId, 'media_mb', buf.length / 1048576);
  let url;
  if (store() === 's3') url = await s3Request('PUT', key, buf, contentType);
  else {
    const file = path.join(localDir(), key);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, buf);
    url = `/media/${key}`;
  }
  await db.run('INSERT INTO media (tenant_id, key, content_type, bytes, store, url, created_by) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
    [tenantId, key, contentType, buf.length, store(), url, String(createdBy).slice(0, 200)]);
  return { key, url, bytes: buf.length, contentType };
}

export async function remove(tenantId, key) {
  const row = await db.get('DELETE FROM media WHERE tenant_id = ? AND key = ? RETURNING store', [tenantId, String(key)]);
  if (!row) throw new SalesError('Not found', 404);
  if (row.store === 's3') await s3Request('DELETE', key);
  else await fs.promises.rm(path.join(localDir(), key), { force: true });
  return { ok: true };
}

export const list = (tenantId) => db.all('SELECT key, url, content_type, bytes, created_by, created_at FROM media WHERE tenant_id = ? ORDER BY created_at DESC', [tenantId]);

/** Is this a URL to one of this company's stored files? (Brand logos may point only at their own media.) */
export function ownsUrl(tenantId, url) {
  const u = String(url || '');
  const m = u.match(/^(?:\/media|(.+))\/([a-z0-9-]+)\/([0-9a-f]{32})\.(png|jpg|webp|svg|sog)$/);
  if (!m || m[2] !== tenantId) return false;
  return m[1] === undefined ? true : store() === 's3' && m[1] === String(process.env.S3_PUBLIC_URL || '').replace(/\/$/, '');
}

/** A photo of this company's: its own stored JPEG, PNG or WebP (not a logo SVG, not a 3D scan). */
export const ownsPhoto = (tenantId, url) => ownsUrl(tenantId, url) && /\.(jpg|png|webp)$/.test(String(url));

/** Local store: the path of a file to serve, or null. */
export function localFile(tenantId, file) {
  if (!/^[0-9a-f]{32}\.(png|jpg|webp|svg|sog)$/.test(file) || !/^[a-z0-9-]+$/.test(tenantId)) return null;
  return path.join(localDir(), tenantId, file);
}
