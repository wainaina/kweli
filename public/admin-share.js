// Share and ads: every listing's own page, how it looks when shared, ad pictures in the sizes ad tools
// want, and ad links tagged so each lead shows which ad or post it came from.
import { api, esc, toast } from './common.js';
import { copyText } from './ui.js';
import { filterBar, matchesText, typeOf, PROPERTY_TYPES } from './filters.js';

let ctx = null;          // { token, canEdit, body, note }
let brand = null;
let company = '';
const call = (path, opts = {}) => api(path, { ...opts, token: ctx.token() });

// Where an ad link is going: utm_source and utm_medium, the names ad reports and Kweli show.
const PLACES = [
  { id: 'facebook', label: 'Facebook or Instagram ad', source: 'facebook', medium: 'paid_social' },
  { id: 'tiktok', label: 'TikTok ad', source: 'tiktok', medium: 'paid_social' },
  { id: 'google', label: 'Google ad', source: 'google', medium: 'cpc' },
  { id: 'whatsapp', label: 'WhatsApp status or group', source: 'whatsapp', medium: 'social' },
  { id: 'instagram', label: 'Instagram post or bio', source: 'instagram', medium: 'social' },
  { id: 'x', label: 'X (Twitter) post', source: 'x', medium: 'social' },
  { id: 'sms', label: 'SMS or email', source: 'sms', medium: 'message' },
  { id: 'print', label: 'Poster or flyer (QR code)', source: 'print', medium: 'offline' },
];
const SIZES = [
  { id: 'link', label: 'Link preview', w: 1200, h: 630, note: 'WhatsApp, Facebook, X and LinkedIn show this when the link is shared' },
  { id: 'feed', label: 'Feed post', w: 1080, h: 1080, note: 'Facebook and Instagram feed ads and posts' },
  { id: 'story', label: 'Story or reel', w: 1080, h: 1920, note: 'Instagram, Facebook and WhatsApp stories, TikTok' },
];
const slug = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

export async function renderShare(c) {
  ctx = c;
  brand ||= await api('/api/brand');
  const data = await call('/api/admin/share');
  company = data.company;
  ctx.note(`${data.projects.length} listing page${data.projects.length === 1 ? '' : 's'}`);
  ctx.body.innerHTML = `
    <p class="muted" style="max-width:62rem">Every project and unit has its own page that opens fast on a phone and looks right when shared on WhatsApp,
      Facebook, Instagram, X or LinkedIn. Use these pages in ads: tag each ad's link below and every lead shows which ad it came from.</p>
    ${data.projects.length > 1 ? '<div id="fbar" style="margin-top:1rem"></div>' : ''}
    ${data.projects.map(projectCard).join('') || '<div class="card muted">No projects yet.</div>'}
    <div class="card muted" id="sh-none" style="margin-top:1rem" hidden>No projects match these filters.</div>
    <div class="card" style="margin-top:1rem"><h3>Where leads came from</h3><p class="small muted">The last 90 days: site visits booked, reservations started and WhatsApp taps on listing pages, by the ad or link that brought them. A WhatsApp tap is counted once per page visit and records no one's name or number.</p>
      <table class="cards-sm"><thead><tr><th>Ad or link</th><th>Leads</th><th>Went on to reserve</th><th>WhatsApp taps</th></tr></thead><tbody>
      ${data.sources.map((s) => `<tr><td>${esc(s.label)}</td><td>${s.leads}</td><td>${s.bookings}</td><td>${s.whatsapp || 0}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">No leads or WhatsApp taps in the last 90 days.</td></tr>'}
      </tbody></table></div>`;
  for (const p of data.projects) wire(p);
  if (data.projects.length > 1) {
    // Cards stay in the page and are only hidden, so what was typed in one is kept.
    const bar = filterBar(document.getElementById('fbar'), 'share', [
      { key: 'q', type: 'search', label: 'Search', placeholder: 'Search project, place or unit number' },
      { key: 'type', type: 'select', label: 'Property type', all: 'All property types', options: PROPERTY_TYPES.filter(([k]) => data.projects.some((p) => typeOf(p.kind) === k)) },
      { key: 'avail', type: 'check', label: 'Only with units available' },
    ], draw);
    function draw(f) {
      let n = 0;
      for (const p of data.projects) {
        const on = matchesText(f.q, p.name, p.location, ...p.units.map((u) => u.number)) && (!f.type || typeOf(p.kind) === f.type) && (!f.avail || p.units.some((u) => u.status === 'available'));
        document.getElementById(`sh-${p.id}`).hidden = !on;
        n += on;
      }
      document.getElementById('sh-none').hidden = n > 0;
      bar.count(n, data.projects.length, 'projects');
    }
    draw(bar.filters);
  }
  // Out-of-date or missing link previews are remade here, so shared links always show current prices.
  if (ctx.canEdit()) for (const p of data.projects.filter((x) => !x.cardFresh)) await remakeCard(p).catch((e) => console.warn('share card', e.message));
}

function projectCard(p) {
  const edit = ctx.canEdit();
  const host = new URL(p.url).host;
  return `<div class="card share-card" id="sh-${esc(p.id)}" style="margin-top:1rem">
    <div class="spread"><h3 style="margin:0">${esc(p.name)}</h3><a class="btn btn-ghost btn-sm" href="${esc(p.url)}" target="_blank" rel="noopener">Open the page</a></div>
    <div class="share-grid">
      <div>
        <div class="small muted" style="margin-bottom:.35rem">How it looks when shared</div>
        <div class="og-preview">
          <div class="og-img" data-og>${p.image ? `<img src="${esc(p.image)}" alt="">` : '<span>No picture yet</span>'}</div>
          <div class="og-text"><span class="og-host">${esc(host)}</span><b data-ogtitle>${esc(p.title)}</b><span data-ogdesc>${esc(p.description)}</span></div>
        </div>
      </div>
      <div class="vstack" style="gap:.7rem">
        <div><div class="small muted">Page link</div>
          <div class="row" style="gap:.4rem"><input readonly value="${esc(p.url)}" data-url style="flex:1" aria-label="Page link for ${esc(p.title)}"><button class="btn btn-sm" data-copy="${esc(p.url)}">Copy</button></div></div>
        <div class="row share-btns" style="gap:.4rem;flex-wrap:wrap">
          <a class="btn btn-ghost btn-sm" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(`${p.title} ${p.url}`)}">WhatsApp</a>
          <a class="btn btn-ghost btn-sm" target="_blank" rel="noopener" href="https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(p.url)}">Facebook</a>
          <a class="btn btn-ghost btn-sm" target="_blank" rel="noopener" href="https://x.com/intent/post?url=${encodeURIComponent(p.url)}&text=${encodeURIComponent(p.title)}">X</a>
          <a class="btn btn-ghost btn-sm" target="_blank" rel="noopener" href="https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(p.url)}">LinkedIn</a>
        </div>
        ${p.units.length ? `<label class="small">A single unit's page
          <div class="row" style="gap:.4rem"><select data-unit style="flex:1">${p.units.map((u) => `<option value="${esc(u.url)}">${esc(u.number)}${u.status === 'available' ? '' : ` (${esc(u.status)})`}</option>`).join('')}</select>
          <button class="btn btn-sm" data-copyunit>Copy</button></div></label>` : ''}
      </div>
    </div>
    ${edit ? `<details class="share-sec"><summary>Headline, words and cover photo</summary>
      <form data-words class="vstack" style="gap:.5rem;margin-top:.6rem">
        <label>Headline <span class="xs muted">shown big when shared; blank uses the project name</span><input name="headline" maxlength="90" value="${esc(p.share.headline || '')}" placeholder="${esc(p.name)}"></label>
        <label>Short description <span class="xs muted">one or two sentences; blank uses the price and place</span><textarea name="summary" maxlength="220" rows="2">${esc(p.share.summary || '')}</textarea></label>
        <label>Cover photo <span class="xs muted">a bright, wide photo of the place; JPEG or PNG</span><input type="file" name="photo" accept="image/jpeg,image/png,image/webp"></label>
        ${p.share.photo ? `<span class="small">Using <a href="${esc(p.share.photo)}" target="_blank" rel="noopener">this photo</a> · <button type="button" class="btn btn-ghost btn-sm" data-nophoto>Remove it</button></span>` : ''}
        <div><button class="btn btn-sm">Save</button></div>
      </form></details>` : ''}
    <details class="share-sec"><summary>Ad pictures</summary>
      <p class="small muted">Made from the cover photo, price and brand. Download them for Meta Ads Manager, TikTok Ads or a WhatsApp status.</p>
      <div class="ad-sizes">${SIZES.map((s) => `<figure><canvas data-size="${s.id}" width="${s.w}" height="${s.h}"></canvas>
        <figcaption><b>${esc(s.label)}</b> <span class="xs muted">${s.w} × ${s.h}</span><br><span class="xs muted">${esc(s.note)}</span><br>
        <button class="btn btn-ghost btn-sm" data-dl="${s.id}">Download</button></figcaption></figure>`).join('')}</div>
    </details>
    <details class="share-sec"><summary>Link for an ad or post</summary>
      <p class="small muted">Use a different link for each ad or post. Leads it brings show "Came from" on their deal, and add up below.</p>
      <div class="grid2" style="gap:.5rem">
        <label>Where it goes <select data-place>${PLACES.map((x) => `<option value="${x.id}">${esc(x.label)}</option>`).join('')}</select></label>
        <label>Campaign name <input data-campaign maxlength="60" placeholder="december-plots"></label>
        <label>Ad or post name <span class="xs muted">optional</span><input data-content maxlength="60" placeholder="video-1"></label>
        <label>Page <select data-target><option value="${esc(p.url)}">The project page</option>${p.units.filter((u) => u.status === 'available').map((u) => `<option value="${esc(u.url)}">Unit ${esc(u.number)}</option>`).join('')}</select></label>
      </div>
      <div class="row" style="gap:.4rem;margin-top:.5rem"><input readonly data-adlink style="flex:1"><button class="btn btn-sm" data-copyad>Copy</button></div>
    </details>
  </div>`;
}

function wire(p) {
  const el = document.getElementById(`sh-${p.id}`);
  const $ = (s) => el.querySelector(s);
  el.querySelectorAll('[data-copy]').forEach((b) => (b.onclick = () => copy(b.dataset.copy)));
  if ($('[data-copyunit]')) $('[data-copyunit]').onclick = () => copy($('[data-unit]').value);

  // Ad link
  const adLink = () => {
    const place = PLACES.find((x) => x.id === $('[data-place]').value);
    const u = new URL($('[data-target]').value);
    u.searchParams.set('utm_source', place.source);
    u.searchParams.set('utm_medium', place.medium);
    const camp = slug($('[data-campaign]').value);
    if (camp) u.searchParams.set('utm_campaign', camp);
    const content = slug($('[data-content]').value);
    if (content) u.searchParams.set('utm_content', content);
    $('[data-adlink]').value = u.toString();
  };
  for (const s of ['[data-place]', '[data-campaign]', '[data-content]', '[data-target]']) $(s).oninput = adLink;
  adLink();
  $('[data-copyad]').onclick = () => (slug($('[data-campaign]').value) ? copy($('[data-adlink]').value) : toast('Give the campaign a name first, so its leads can be told apart', 'error'));

  // Ad pictures
  const drawn = drawAll(p, el);
  el.querySelectorAll('[data-dl]').forEach((b) => (b.onclick = async () => {
    await drawn;
    const s = SIZES.find((x) => x.id === b.dataset.dl);
    const blob = await toJpeg(el.querySelector(`canvas[data-size="${s.id}"]`));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${slug(p.name)}-${s.id}-${s.w}x${s.h}.jpg`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }));

  // Words and photo
  const form = $('[data-words]');
  if (!form) return;
  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(form);
    const btn = form.querySelector('button:not([type])');
    btn.disabled = true;
    try {
      const body = { headline: f.get('headline'), summary: f.get('summary') };
      const file = f.get('photo');
      if (file && file.size) body.photo = await upload(await fitPhoto(file));
      await call(`/api/admin/projects/${encodeURIComponent(p.id)}/share`, { method: 'PUT', body });
      toast('Saved. The link preview is being remade.', 'ok');
      await renderShare(ctx);
    } catch (err) {
      toast(err.message, 'error');
      btn.disabled = false;
    }
  };
  const no = $('[data-nophoto]');
  if (no) no.onclick = async () => {
    await call(`/api/admin/projects/${encodeURIComponent(p.id)}/share`, { method: 'PUT', body: { photo: '' } }).catch((e) => toast(e.message, 'error'));
    await renderShare(ctx);
  };
}

const copy = (text) => copyText(text);

async function upload(blob) {
  const res = await fetch('/api/admin/media', { method: 'POST', headers: { 'Content-Type': blob.type, Authorization: `Bearer ${ctx.token()}` }, body: blob });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || `Upload failed (${res.status})`);
  return out.url;
}

/** A cover photo, at most 2000 px wide, as a JPEG (phones take 12 MP photos; ads don't need them). */
async function fitPhoto(file) {
  const bmp = await createImageBitmap(file).catch(() => { throw new Error('That photo could not be read: use a JPEG or PNG'); });
  const k = Math.min(1, 2000 / bmp.width);
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k);
  c.height = Math.round(bmp.height * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return toJpeg(c);
}
const toJpeg = (canvas) => new Promise((ok, no) => canvas.toBlob((b) => (b ? ok(b) : no(new Error('The picture could not be made'))), 'image/jpeg', 0.88));

// ---------------- drawing the pictures ----------------
const imgCache = new Map();
function loadImg(src) {
  if (!src) return Promise.resolve(null);
  if (!imgCache.has(src)) {
    imgCache.set(src, new Promise((ok) => {
      const i = new Image();
      if (/^https?:/.test(src) && !src.startsWith(location.origin)) i.crossOrigin = 'anonymous';
      i.onload = () => ok(i);
      i.onerror = () => ok(null);
      i.src = src;
    }));
  }
  return imgCache.get(src);
}

async function drawAll(p, el) {
  const [photo, logo] = await Promise.all([loadImg(p.picture), loadImg(brand.logoUrl)]);
  for (const s of SIZES) drawCard(el.querySelector(`canvas[data-size="${s.id}"]`), p.card, photo, logo, s.id !== 'link');
  return { photo, logo };
}

/** The share card for a project: remade in the browser, uploaded, and saved with the words it was made from. */
async function remakeCard(p) {
  const [photo, logo] = await Promise.all([loadImg(p.picture), loadImg(brand.logoUrl)]);
  // A photo that would not load (e.g. a bucket without CORS) must not be replaced by a plain card.
  if (p.picture && !photo) throw new Error(`the cover photo could not be loaded: ${p.picture}`);
  const c = document.createElement('canvas');
  c.width = 1200;
  c.height = 630;
  drawCard(c, p.card, photo, logo, false);
  const url = await upload(await toJpeg(c));
  await call(`/api/admin/projects/${encodeURIComponent(p.id)}/share`, { method: 'PUT', body: { card: url, cardKey: p.cardKey } });
  const box = document.querySelector(`#sh-${CSS.escape(p.id)} [data-og]`);
  if (box) box.innerHTML = `<img src="${url}" alt="">`;
}

function wrapLines(g, text, maxW, maxLines) {
  const words = String(text).split(/\s+/);
  const lines = [];
  let line = '';
  for (const w of words) {
    const t = line ? `${line} ${w}` : w;
    if (g.measureText(t).width > maxW && line) {
      lines.push(line);
      line = w;
    } else line = t;
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    let last = lines[maxLines - 1];
    while (g.measureText(`${last}…`).width > maxW && last.includes(' ')) last = last.replace(/\s+\S*$/, '');
    lines[maxLines - 1] = `${last}…`;
  }
  return lines;
}

function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

/** Photo filling the frame, a dark fade for the words, the company's logo, the listing's name, place, price and facts. */
function drawCard(canvas, card, photo, logo, cta) {
  const g = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  const u = Math.min(W, H) / 100;            // 1% of the short side
  const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  const primary = brand.primaryColor || '#1f7a4d';
  const accent = brand.accentColor || '#f2b632';
  if (photo) {
    const k = Math.max(W / photo.width, H / photo.height);
    g.drawImage(photo, (W - photo.width * k) / 2, (H - photo.height * k) / 2, photo.width * k, photo.height * k);
  } else {
    const bg = g.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, primary);
    bg.addColorStop(1, '#0d1512');
    g.fillStyle = bg;
    g.fillRect(0, 0, W, H);
  }
  const fade = g.createLinearGradient(0, H * 0.25, 0, H);
  fade.addColorStop(0, 'rgba(0,0,0,0)');
  fade.addColorStop(1, 'rgba(0,0,0,0.82)');
  g.fillStyle = fade;
  g.fillRect(0, 0, W, H);
  const top = g.createLinearGradient(0, 0, 0, 22 * u);
  top.addColorStop(0, 'rgba(0,0,0,0.45)');
  top.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = top;
  g.fillRect(0, 0, W, 22 * u);

  // Logo and company name
  const pad = 6 * u;
  const chip = 11 * u;
  g.fillStyle = '#fff';
  roundRect(g, pad, pad, chip, chip, 2 * u);
  g.fill();
  if (logo) {
    const k = Math.min((chip - 2 * u) / logo.width, (chip - 2 * u) / logo.height);
    g.drawImage(logo, pad + (chip - logo.width * k) / 2, pad + (chip - logo.height * k) / 2, logo.width * k, logo.height * k);
  } else {
    g.fillStyle = primary;
    g.font = `800 ${5 * u}px ${FONT}`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(brand.logoText || '', pad + chip / 2, pad + chip / 2);
  }
  g.textAlign = 'left';
  g.textBaseline = 'middle';
  g.fillStyle = '#fff';
  g.font = `700 ${4.4 * u}px ${FONT}`;
  g.fillText(company, pad + chip + 3 * u, pad + chip / 2, W - pad * 2 - chip - 3 * u);

  // From the bottom up: call to action, facts, price, place, title
  g.textBaseline = 'alphabetic';
  let y = H - pad;
  if (cta) {
    const label = 'Book a free site visit';
    g.font = `700 ${4.6 * u}px ${FONT}`;
    const bw = g.measureText(label).width + 8 * u;
    const bh = 10 * u;
    g.fillStyle = accent;
    roundRect(g, pad, y - bh, bw, bh, bh / 2);
    g.fill();
    g.fillStyle = '#111';
    g.textBaseline = 'middle';
    g.fillText(label, pad + 4 * u, y - bh / 2);
    g.textBaseline = 'alphabetic';
    y -= bh + 5 * u;
  }
  if (card.facts.length) {
    g.font = `500 ${3.9 * u}px ${FONT}`;
    g.fillStyle = 'rgba(255,255,255,.9)';
    g.fillText(card.facts.join('  ·  '), pad, y, W - pad * 2);
    y -= 7 * u;
  }
  // Price on a brand-coloured tag
  g.font = `800 ${6.2 * u}px ${FONT}`;
  const pw = g.measureText(card.price).width + 6 * u;
  const ph = 10 * u;
  g.fillStyle = primary;
  roundRect(g, pad, y - ph + 2 * u, pw, ph, 1.6 * u);
  g.fill();
  g.fillStyle = '#fff';
  g.textBaseline = 'middle';
  g.fillText(card.price, pad + 3 * u, y - ph / 2 + 2 * u, W - pad * 2);
  g.textBaseline = 'alphabetic';
  y -= ph + 3.5 * u;
  if (card.place) {
    g.font = `500 ${4.3 * u}px ${FONT}`;
    g.fillStyle = 'rgba(255,255,255,.92)';
    g.fillText(card.place, pad, y, W - pad * 2);
    y -= 7 * u;
  }
  const size = (W > H * 1.5 ? 8 : 8.6) * u;
  g.font = `800 ${size}px ${FONT}`;
  g.fillStyle = '#fff';
  const lines = wrapLines(g, card.title, W - pad * 2, H > W ? 3 : 2);
  for (let i = lines.length - 1; i >= 0; i--) {
    g.fillText(lines[i], pad, y);
    y -= size * 1.12;
  }
}
