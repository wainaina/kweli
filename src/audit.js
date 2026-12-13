// The audit log: who did what, for staff (per company) and for Kweli's super-admin (all companies).
// Details are small JSON objects and never hold secrets: keys, passwords and tokens are dropped.
import { db } from './db.js';

const SECRET = /pass|secret|token|key|hash/i;
const clean = (detail) => {
  const out = {};
  for (const [k, v] of Object.entries(detail || {})) {
    if (SECRET.test(k) || v === undefined) continue;
    out[k] = typeof v === 'string' ? v.slice(0, 300) : v;
  }
  return out;
};

/** Who is acting, from a request: a signed-in staff member, the super-admin, or the public. */
export function actorOf(req) {
  if (req.user) return { kind: 'staff', name: req.user.email };
  if (req.superAdmin) return { kind: 'super', name: 'super-admin' };
  return { kind: 'public', name: '' };
}

/** Record one action. q may be a transaction. Outside one it never throws (a failed audit write is logged,
 *  not fatal). Inside one it throws: Postgres has already aborted the transaction, and swallowing the error
 *  would let the caller believe a rolled-back change was saved. */
export async function record({ tenantId = null, actor = { kind: 'system', name: '' }, action, target = '', detail = {}, ip = '' }, q = db) {
  try {
    await q.run('INSERT INTO audit_log (tenant_id, actor_kind, actor, action, target, detail, ip) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [tenantId, actor.kind, String(actor.name || '').slice(0, 200), action, String(target).slice(0, 200), JSON.stringify(clean(detail)), String(ip || '').slice(0, 64)]);
  } catch (e) {
    console.error('[audit]', action, e.message);
    if (q !== db) throw e;
  }
}

/** Shorthand inside a route: who, which company and from where come from the request. */
export const fromReq = (req, action, target = '', detail = {}, tenantId = req.tenant?.id ?? null) =>
  record({ tenantId, actor: actorOf(req), action, target, detail, ip: req.ip });

/** Newest first. tenantId null = every company (super-admin). `before` pages by id. */
export async function list({ tenantId, limit = 100, before = null, action = '', q = '', from = '', to = '' } = {}) {
  const where = [];
  const args = [];
  const day = (x) => (/^\d{4}-\d{2}-\d{2}$/.test(String(x || '')) ? String(x) : '');
  // Days are Nairobi days, like the rest of the staff area.
  if (day(from)) where.push("(created_at AT TIME ZONE 'Africa/Nairobi')::date >= ?::date"), args.push(day(from));
  if (day(to)) where.push("(created_at AT TIME ZONE 'Africa/Nairobi')::date <= ?::date"), args.push(day(to));
  for (const w of String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5)) {
    const like = `%${w.slice(0, 60).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push("(LOWER(COALESCE(actor, '')) LIKE ? OR LOWER(COALESCE(target, '')) LIKE ? OR LOWER(action) LIKE ? OR LOWER(detail) LIKE ?)");
    args.push(like, like, like, like);
  }
  if (tenantId !== undefined && tenantId !== null) where.push('tenant_id = ?'), args.push(tenantId);
  if (before) where.push('id < ?'), args.push(Number(before));
  if (action) where.push('action LIKE ?'), args.push(`${String(action).replace(/[%_]/g, '')}%`);
  const rows = await db.all(
    `SELECT id, tenant_id, actor_kind, actor, action, target, detail, ip, created_at FROM audit_log
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`,
    [...args, Math.min(Math.max(Number(limit) || 100, 1), 500)],
  );
  return rows.map((r) => ({ ...r, detail: JSON.parse(r.detail) }));
}
