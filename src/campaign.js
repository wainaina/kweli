// Where a lead came from: the utm_* tags of an ad or shared link, kept on the deal it started.
const str = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

const TAG = /[^\p{L}\p{N} ._:/@+-]/gu;
/** utm_* tags from an ad link (and which ad network's click id was present), cleaned; null when there are none. */
export function cleanCampaign(c) {
  if (!c || typeof c !== 'object') return null;
  const out = {};
  for (const k of ['source', 'medium', 'campaign', 'content', 'term']) {
    const v = str(c[k], 80).replace(TAG, '');
    if (v) out[k] = v;
  }
  if (['facebook', 'google', 'tiktok', 'x', 'linkedin'].includes(c.click)) out.click = c.click;
  const landing = str(c.landing, 200);
  if (/^\/[\w\-./%]*$/.test(landing)) out.landing = landing;
  return Object.keys(out).length ? out : null;
}
/** One line for staff: "facebook · paid · december-plots". */
export function campaignLabel(c) {
  if (!c) return '';
  const parts = [c.source || (c.click ? `${c.click} ad` : ''), c.medium, c.campaign].filter(Boolean);
  return parts.join(' · ');
}
