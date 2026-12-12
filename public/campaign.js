// Which ad or shared link brought this visitor: utm_* tags (and an ad network's click id) from the
// address they landed on, kept for this browser tab so a lead booked a few pages later still knows.
// Nothing leaves the browser until the visitor books a visit or starts a reservation.
const KEY = 'kweli-came-from';
const CLICKS = { fbclid: 'facebook', gclid: 'google', gbraid: 'google', wbraid: 'google', ttclid: 'tiktok', twclid: 'x', li_fat_id: 'linkedin' };

export function remember() {
  const q = new URLSearchParams(location.search);
  const c = {};
  for (const k of ['source', 'medium', 'campaign', 'content', 'term']) if (q.get(`utm_${k}`)) c[k] = q.get(`utm_${k}`).slice(0, 80);
  for (const [k, net] of Object.entries(CLICKS)) if (q.has(k)) c.click ||= net;
  if (!Object.keys(c).length) return cameFrom();
  c.landing = location.pathname;
  try { sessionStorage.setItem(KEY, JSON.stringify(c)); } catch { /* private mode */ }
  return c;
}

export function cameFrom() {
  try { return JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch { return null; }
}
