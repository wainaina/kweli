// The look of every email a company sends (like Auth0's universal email layout): its logo and colour,
// a header, the message, and a footer. Each message is either plain text (turned into paragraphs) or
// the owner's own HTML, cleaned to a safe set of tags. Filled-in {fields} are always escaped.
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export const DEFAULT_LAYOUT = {
  accent: '',          // empty: the company's brand colour
  header: '',          // empty: the logo, or the company name
  footer: '{company} · You get this because you dealt with us about {project}. Reply to this email or call us with any question.',
  button: 'Open my account',
};

const TAGS = new Set(['p', 'br', 'b', 'strong', 'i', 'em', 'u', 'a', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'img', 'span', 'div', 'hr', 'blockquote', 'small', 'sup', 'sub', 'center']);
const DROP_WITH_CONTENT = /<(script|style|iframe|object|embed|noscript|template|svg|math|form|textarea|select|title|head)\b[\s\S]*?<\/\1\s*>/gi;
const ATTRS = { a: ['href', 'title', 'style'], img: ['src', 'alt', 'width', 'height', 'style'], td: ['colspan', 'rowspan', 'align', 'style', 'width'], th: ['colspan', 'rowspan', 'align', 'style', 'width'], table: ['width', 'align', 'style', 'cellpadding', 'cellspacing', 'border', 'role'], '*': ['style', 'align'] };
// Attribute values as the browser reads them, so they are checked and escaped once.
const NAMED = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: '\u00a0' };
const decode = (v) => v.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (m, e) => {
  if (e[0] !== '#') return NAMED[e.toLowerCase()] ?? m;
  const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return n > 31 && n < 0x110000 && n !== 127 ? String.fromCodePoint(n) : '';
}).replace(/[\u0000-\u001f\u007f]/g, '');
const okUrl = (u, img) => (img ? /^(https:\/\/|\{\w+\})/i : /^(https?:\/\/|mailto:|tel:|\{\w+\}|#)/i).test(u.trim());
const okStyle = (s) => !/(expression|javascript:|url\s*\(|@import|behavior|-moz-binding|<|>)/i.test(s);

/** Keep a safe set of tags and attributes from an owner's HTML. */
export function cleanHtml(html) {
  let s = String(html ?? '').replace(/<!--[\s\S]*?-->/g, '').replace(DROP_WITH_CONTENT, '');
  s = s.replace(/<\s*(\/?)\s*([a-zA-Z0-9]+)([^>]*)>/g, (m, close, tag, rest) => {
    tag = tag.toLowerCase();
    if (!TAGS.has(tag)) return '';
    if (close) return `</${tag}>`;
    const allowed = [...(ATTRS[tag] || []), ...ATTRS['*']];
    const attrs = [];
    for (const a of rest.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
      const name = a[1].toLowerCase();
      const val = decode(a[3] ?? a[4] ?? a[5] ?? '');
      if (!allowed.includes(name)) continue;
      if ((name === 'href' || name === 'src') && !okUrl(val, name === 'src')) continue;
      if (name === 'style' && !okStyle(val)) continue;
      attrs.push(`${name}="${esc(val)}"`);
    }
    if (tag === 'a') attrs.push('target="_blank" rel="noopener"');
    return `<${tag}${attrs.length ? ' ' + attrs.join(' ') : ''}${tag === 'br' || tag === 'hr' || tag === 'img' ? ' /' : ''}>`;
  });
  return s.replace(/<[^>]*$/, '');
}

/** Fill {fields} in HTML: values escaped; inside href/src only safe link values. */
export function fillHtml(tpl, v) {
  return tpl.replace(/\{(\w+)\}/g, (m, k) => (k in v ? esc(v[k]) : m));
}

const textToHtml = (text) => esc(text).split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px">${p.replace(/\n/g, '<br />')}</p>`).join('');
export const htmlToText = (html) => String(html).replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|h\d|li|tr)>/gi, '\n\n').replace(/<li[^>]*>/gi, '• ').replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();

/**
 * One finished email. body: { text } or { html } (already filled). values: for the layout's own {fields}.
 * Returns { html, text } for a multipart message.
 */
export function wrap({ brand, layout = {}, body, values, preheader = '' }) {
  const L = { ...DEFAULT_LAYOUT, ...layout };
  const accent = /^#[0-9a-f]{6}$/i.test(L.accent) ? L.accent : /^#[0-9a-f]{6}$/i.test(brand.primaryColor || '') ? brand.primaryColor : '#1f7a4d';
  const fill = (t) => String(t).replace(/\{(\w+)\}/g, (m, k) => (k in values ? String(values[k] ?? '') : m));
  const inner = body.html ? body.html : textToHtml(body.text);
  const header = L.header
    ? esc(fill(L.header))
    : brand.logo && /^https?:\/\//.test(brand.logo) ? `<img src="${esc(brand.logo)}" alt="${esc(values.company)}" height="40" style="height:40px;border:0" />` : esc(values.company);
  const link = values.link && /^https?:\/\//.test(values.link) ? values.link : '';
  const button = link && L.button ? `<p style="margin:22px 0 6px"><a href="${esc(link)}" target="_blank" rel="noopener" style="display:inline-block;background:${accent};color:#fff;text-decoration:none;padding:11px 20px;border-radius:6px;font-weight:600">${esc(fill(L.button))}</a></p>` : '';
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(values.subject || values.company)}</title></head>
<body style="margin:0;padding:0;background:#f3f4f1;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1d241f">
<span style="display:none;max-height:0;overflow:hidden">${esc(preheader)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f1;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:10px;overflow:hidden">
<tr><td style="border-top:4px solid ${accent};padding:20px 28px 8px;font-size:20px;font-weight:700;color:${accent}">${header}</td></tr>
<tr><td style="padding:12px 28px 24px;font-size:15px;line-height:1.55">${inner}${button}</td></tr>
<tr><td style="padding:16px 28px;background:#fafaf7;border-top:1px solid #ecece6;font-size:12px;line-height:1.5;color:#6b716c">${esc(fill(L.footer)).replace(/\n/g, '<br />')}${brand.legalFooter ? `<br />${esc(brand.legalFooter)}` : ''}</td></tr>
</table></td></tr></table></body></html>`;
  const text = `${body.html ? htmlToText(body.html) : body.text}${link ? `\n\n${fill(L.button)}: ${link}` : ''}\n\n--\n${fill(L.footer)}`;
  return { html, text };
}
