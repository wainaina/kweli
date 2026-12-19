// Taps on a listing page's WhatsApp button. A chat on WhatsApp never comes back to Kweli as a lead, so this
// count is the only sign that an ad or link did its job that way. Counted per day, project and ad tag, and
// nothing else: no visitor, phone number, address, cookie or device is kept (see link_clicks in db.js).
import { db } from './db.js';
import { SalesError } from './sales.js';
import { cleanCampaign, campaignLabel } from './campaign.js';

export const KINDS = ['whatsapp'];
// The ad tag is whatever the visitor's link carried, so anyone can invent new ones. Past this many different tags in a
// day a company's further new tags are pooled, so made-up tags can't crowd its real sources out of Share and ads.
export const MAX_NEW_TAGS_A_DAY = 50;
export const OTHER_TAGS = 'Other ad or link tags';

/** Count one tap. body: { kind, projectId, campaign } (campaign: the utm tags the visitor came with, or null). */
export async function count(tenantId, body = {}) {
  const kind = String(body.kind || '');
  if (!KINDS.includes(kind)) throw new SalesError('Unknown kind of tap');
  const p = await db.get('SELECT id FROM projects WHERE tenant_id = ? AND id = ?', [tenantId, String(body.projectId || '')]);
  if (!p) throw new SalesError('Project not found', 404);
  let source = campaignLabel(cleanCampaign(body.campaign)).slice(0, 200);
  if (source) {
    const seen = await db.get(
      `SELECT count(DISTINCT source)::int AS n, bool_or(source = ?) AS known FROM link_clicks
       WHERE tenant_id = ? AND day = current_date AND source <> ''`, [source, tenantId]);
    if (!seen?.known && (seen?.n || 0) >= MAX_NEW_TAGS_A_DAY) source = OTHER_TAGS;
  }
  await db.run(
    `INSERT INTO link_clicks (tenant_id, day, kind, project_id, source, clicks) VALUES (?, current_date, ?, ?, ?, 1)
     ON CONFLICT (tenant_id, day, kind, project_id, source) DO UPDATE SET clicks = link_clicks.clicks + 1`,
    [tenantId, kind, p.id, source]);
}

/** Taps in the last `days` days by ad or link tag ('' for none): Map label → { whatsapp }. */
export async function bySource(tenantId, days = 90) {
  const rows = await db.all(
    `SELECT source, kind, sum(clicks)::int AS n FROM link_clicks
     WHERE tenant_id = ? AND day > current_date - ?::int GROUP BY source, kind`, [tenantId, days]);
  const out = new Map();
  for (const r of rows) {
    const s = out.get(r.source) || Object.fromEntries(KINDS.map((k) => [k, 0]));
    s[r.kind] = r.n;
    out.set(r.source, s);
  }
  return out;
}
