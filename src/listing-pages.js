// Listing pages: one fast page per project and per unit, made to be shared and used in ads.
// Each page carries what WhatsApp, Facebook, Instagram, X, LinkedIn and Google read (Open Graph, a large
// image card, schema.org data) and records which ad or post a lead came from (utm_* tags, see cleanCampaign).
// No map or 3D on the page itself: it must open in a second on a phone. "Explore in 3D" goes to the full site.
import * as fx from './fx.js';
import crypto from 'node:crypto';
import { db } from './db.js';
import * as media from './media.js';
import { SalesError, getProject } from './sales.js';
import { publicBrand } from './tenants.js';
import { campaignLabel } from './campaign.js';
import * as clicks from './clicks.js';
import { textOn } from '../public/contrast.js';

const KINDS = { land: 'Plots', apartments: 'Apartments', houses: 'Houses', commercial: 'Commercial space' };
const SINGLE = { land: 'Plot', apartments: 'Apartment', houses: 'House', commercial: 'Unit' };
const money = (n) => `KES ${Math.round(n).toLocaleString('en-KE')}`;
const str = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).replace(/\s+\S*$/, '')}…` : s);

// ---------------- what a listing says ----------------
const isLet = (u) => u.rent_monthly != null || u.nightly_rate != null;
function unitName(p, u) {
  const what = u.unit_type || u.size_label || SINGLE[p.kind] || 'Unit';
  return `${SINGLE[p.kind] === 'Plot' ? 'Plot' : 'Unit'} ${u.number} · ${what}`;
}
function priceOf(u) {
  if (u.rent_monthly != null) return `${money(u.rent_monthly)} a month`;
  if (u.nightly_rate != null) return `${money(u.nightly_rate)} a night`;
  return money(u.price);
}

/** Everything a listing page, its share card and the staff panel need. unitNumber: a single unit's page. */
export async function listing(tenantId, projectId, unitNumber) {
  // What the card is drawn with besides its words: a rebrand makes it out of date too.
  const t = await db.get('SELECT name, brand FROM tenants WHERE id = ?', [tenantId]);
  const b = JSON.parse(t?.brand || '{}');
  const look = [t?.name, b.primaryColor, b.accentColor, b.logoUrl, b.logoText];
  const p = await getProject(db, tenantId, projectId);
  const plots = await db.all(
    `SELECT id, number, size_label, area_m2, price, rent_monthly, nightly_rate, status, floor, unit_type, aspect, frontage, tour, photos
     FROM plots WHERE tenant_id = ? AND project_id = ? ORDER BY number`, [tenantId, p.id]);
  for (const x of plots) {
    if (x.status === 'held') x.status = 'reserved';
    x.photos = JSON.parse(x.photos || '[]');
  }
  let unit = null;
  if (unitNumber !== undefined) {
    unit = plots.find((x) => x.number === String(unitNumber));
    if (!unit) throw new SalesError('Listing not found', 404);
  }
  const share = JSON.parse(p.share || '{}');
  const avail = plots.filter((x) => x.status === 'available');
  const forSale = avail.filter((x) => !isLet(x));
  const toLet = avail.filter((x) => x.rent_monthly != null);
  const byNight = avail.filter((x) => x.rent_monthly == null && x.nightly_rate != null);
  const lowest = (xs, k) => (xs.length ? Math.min(...xs.map((x) => x[k])) : null);

  // A published walk-through: this unit's, else the newest in the project. Its picture is the fallback image.
  const tour = await db.get(
    `SELECT id, kind, manifest FROM captures WHERE tenant_id = ? AND status = 'published' AND (id = ? OR project_id = ? OR id IN (SELECT tour FROM plots WHERE tenant_id = ? AND project_id = ?))
     ORDER BY (id = ?) DESC, published_at DESC NULLS LAST, id LIMIT 1`,
    [tenantId, unit?.tour || '', p.id, tenantId, p.id, unit?.tour || '']);
  const tm = tour ? JSON.parse(tour.manifest || '{}') : null;
  // A private room photo has no lasting address, so it can't be a page's picture.
  const tourPicture = [tm?.preview, tm?.rooms?.[0]?.file].find((u) => u && !media.isPrivate(u)) || '';

  // A project's picture: a photo of a unit still on offer if there is one, else of any unit.
  const firstPhoto = (avail.find((x) => x.photos.length) || plots.find((x) => x.photos.length))?.photos[0].url || '';
  let price;
  let facts;
  if (unit) {
    price = unit.status === 'available' ? priceOf(unit) : ({ let: 'Let', sold: 'Sold', not_for_sale: 'Not on sale now' })[unit.status] || 'Reserved';
    facts = [unit.unit_type, unit.size_label, unit.area_m2 ? `${Math.round(unit.area_m2).toLocaleString('en-KE')} m²` : '',
      unit.floor != null ? (unit.floor === 0 ? 'Ground floor' : `Floor ${unit.floor}`) : '', unit.aspect, unit.frontage].filter(Boolean);
  } else {
    if (forSale.length) price = `${forSale.length > 1 ? 'From ' : ''}${money(lowest(forSale, 'price'))}`;
    else if (toLet.length) price = `${toLet.length > 1 ? 'From ' : ''}${money(lowest(toLet, 'rent_monthly'))} a month`;
    else if (byNight.length) price = `${byNight.length > 1 ? 'From ' : ''}${money(lowest(byNight, 'nightly_rate'))} a night`;
    else price = p.status === 'coming_soon' ? 'Coming soon' : (p.status === 'sold_out' || plots.length) ? 'Sold out' : 'Ask for prices';
    const types = [...new Set(avail.map((x) => x.unit_type || x.size_label).filter(Boolean))].slice(0, 4);
    facts = [KINDS[p.kind], types.join(', '), avail.length ? `${avail.length} available` : ''].filter(Boolean);
  }
  const sale = unit ? unit.status === 'available' && !isLet(unit) : forSale.length > 0;
  const maxPlan = Math.max(0, ...p.plans);
  if (sale) facts.push(`${p.deposit_pct}% deposit`, ...(maxPlan ? [`Pay over up to ${maxPlan} months`] : []));
  if (p.completion) facts.push(/^ready\b/i.test(p.completion) ? p.completion : `Ready ${p.completion}`);

  const title = unit ? `${unitName(p, unit)} at ${p.name}` : share.headline || p.name;
  const place = [p.location, p.county].filter(Boolean).join(', ');
  const description = clip(str(unit ? `${price} · ${facts.join(' · ')}. ${p.description}` : share.summary || `${price} · ${place}. ${p.description}`, 400), 200);
  // The card is made in the staff portal from these words; when they change it is out of date and not used.
  const card = { title: unit ? unitName(p, unit) : share.headline || p.name, project: p.name, place, price, facts: facts.slice(0, 3) };
  // The card is drawn on the picture the page uses, so a new cover photo makes it out of date too.
  const cardKey = crypto.createHash('sha256').update(JSON.stringify([card, share.photo || firstPhoto || tourPicture, look])).digest('hex').slice(0, 16);
  return {
    project: p, unit, plots, avail, forSale, share, title, place, price, facts, description, card,
    priceKes: unit ? (unit.status === 'available' && unit.rent_monthly == null && unit.nightly_rate == null ? unit.price : null) : forSale.length ? lowest(forSale, 'price') : null,
    cardKey, cardFresh: !unit && Boolean(share.card) && share.cardKey === cardKey,
    // A unit's page leads with its own photo; a project's with its cover, else the first unit photo there is.
    image: (!unit && share.card && share.cardKey === cardKey ? share.card : '') || (unit?.photos[0]?.url) || share.photo || firstPhoto || tourPicture,
    picture: (unit?.photos[0]?.url) || share.photo || firstPhoto || tourPicture,
    photos: unit ? unit.photos : [],
    tour: tour ? { id: tour.id, unitId: unit?.tour === tour.id ? unit.id : plots.find((x) => x.tour === tour.id)?.id || '' } : null,
  };
}

/** Staff: the headline, summary, cover photo and share card for a project. Pictures must be the company's own media. */
export async function saveShare(tenantId, projectId, body = {}) {
  const p = await getProject(db, tenantId, projectId);
  const s = JSON.parse(p.share || '{}');
  if (body.headline !== undefined) s.headline = str(body.headline, 90);
  if (body.summary !== undefined) s.summary = str(body.summary, 220);
  for (const k of ['photo', 'card']) {
    if (body[k] === undefined) continue;
    const u = String(body[k] || '');
    if (u && (!media.ownsUrl(tenantId, u) || /\.(svg|sog)$/.test(u))) throw new SalesError('Pick a JPEG, PNG or WebP picture uploaded to this site');
    s[k] = u;
  }
  if (body.cardKey !== undefined) s.cardKey = str(body.cardKey, 32).replace(/[^0-9a-f]/g, '');
  if (body.photo !== undefined && body.card === undefined) s.card = '';   // a new photo means a new card
  await db.run('UPDATE projects SET share = ? WHERE tenant_id = ? AND id = ?', [JSON.stringify(s), tenantId, p.id]);
  return s;
}

/** Staff panel: every project's page, how it previews, and where its leads came from lately. */
export async function overview(tenantId, base) {
  const projects = await db.all('SELECT id, kind FROM projects WHERE tenant_id = ? ORDER BY seq', [tenantId]);
  const out = [];
  for (const { id, kind } of projects) {
    const l = await listing(tenantId, id);
    out.push({
      id, kind, name: l.project.name, location: l.project.location, url: `${base}/p/${encodeURIComponent(id)}`, title: l.title, description: l.description,
      image: abs(base, l.image), picture: l.picture, share: l.share, card: l.card, cardKey: l.cardKey, cardFresh: l.cardFresh,
      units: l.plots.map((u) => ({ number: u.number, status: u.status, url: `${base}/p/${encodeURIComponent(id)}/${encodeURIComponent(u.number)}` })),
    });
  }
  const leads = await db.all(
    `SELECT campaign, count(*)::int AS leads, count(*) FILTER (WHERE stage NOT IN ('enquiry', 'visit_booked', 'visited', 'lost'))::int AS bookings
     FROM deals WHERE tenant_id = ? AND created_at > now() - interval '90 days' GROUP BY campaign ORDER BY leads DESC`, [tenantId]);
  const sources = new Map();
  const NONE = 'No ad or link tag';
  const row = (label) => sources.get(label) || sources.set(label, { label, leads: 0, bookings: 0, whatsapp: 0 }).get(label);
  for (const r of leads) {
    const s = row(campaignLabel(JSON.parse(r.campaign || 'null')) || NONE);
    s.leads += r.leads;
    s.bookings += r.bookings;
  }
  // WhatsApp taps: chats that never come back to Kweli as a lead, counted by the same ad or link tag.
  for (const [label, c] of await clicks.bySource(tenantId, 90)) row(label || NONE).whatsapp += c.whatsapp;
  const list = [...sources.values()].sort((a, b) => b.leads - a.leads || b.whatsapp - a.whatsapp);
  return { projects: out, sources: list.slice(0, 20) };
}

const abs = (base, u) => (!u ? '' : /^https?:\/\//.test(u) ? u : `${base}${u.startsWith('/') ? '' : '/'}${u}`);

// ---------------- the page ----------------
/** The listing page's HTML. base: this site's origin, e.g. https://homes.mlima.co.ke */
export function page(tenant, l, base) {
  const b = publicBrand(tenant);
  const p = l.project;
  const path = `/p/${encodeURIComponent(p.id)}${l.unit ? `/${encodeURIComponent(l.unit.number)}` : ''}`;
  const url = base + path;
  const image = abs(base, l.image);
  const hero = abs(base, l.picture);   // the page shows the photo; the card (with the words on it) is for previews
  const wa = b.whatsapp ? `https://wa.me/${b.whatsapp}?text=${encodeURIComponent(`Hello ${tenant.name}, I'm interested in ${l.title}: ${url}`)}` : '';
  const explore = `/?project=${encodeURIComponent(p.id)}${l.unit ? `&unit=${encodeURIComponent(l.unit.id)}` : ''}`;
  const open = l.unit ? l.unit.status === 'available' : l.avail.length > 0;
  const tourUnit = l.tour?.unitId;
  const ld = {
    '@context': 'https://schema.org', '@type': 'RealEstateListing', name: l.title, description: l.description, url,
    ...(image && { image }),
    ...(open && (l.unit || l.forSale.length) && {
      offers: l.unit
        ? { '@type': 'Offer', priceCurrency: 'KES', price: l.unit.rent_monthly ?? l.unit.nightly_rate ?? l.unit.price, availability: 'https://schema.org/InStock' }
        : { '@type': 'AggregateOffer', priceCurrency: 'KES', offerCount: l.forSale.length, lowPrice: Math.min(...l.forSale.map((x) => x.price)) },
    }),
    contentLocation: { '@type': 'Place', name: p.location, address: { '@type': 'PostalAddress', addressLocality: p.location, addressRegion: p.county, addressCountry: 'KE' },
      geo: { '@type': 'GeoCoordinates', latitude: p.center_lat, longitude: p.center_lon } },
    provider: { '@type': 'RealEstateAgent', name: tenant.name, ...(b.phone && { telephone: b.phone }) },
  };
  const units = l.unit ? [] : l.avail.slice(0, 12);
  const days = b.siteVisitDays.join(',');
  const logo = b.logoUrl ? `<img src="${esc(b.logoUrl)}" alt="">` : esc(b.logoText);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(l.title)} · ${esc(tenant.name)}</title>
<meta name="description" content="${esc(l.description)}">
<link rel="canonical" href="${esc(url)}">
<meta name="theme-color" content="${esc(b.primaryColor)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${esc(tenant.name)}">
<meta property="og:locale" content="en_KE">
<meta property="og:url" content="${esc(url)}">
<meta property="og:title" content="${esc(l.title)}">
<meta property="og:description" content="${esc(l.description)}">
${image ? `<meta property="og:image" content="${esc(image)}">
${l.cardFresh && image.endsWith(l.share.card) ? '<meta property="og:image:width" content="1200">\n<meta property="og:image:height" content="630">\n' : ''}<meta property="og:image:alt" content="${esc(`${l.title}, ${l.place}`)}">
<meta name="twitter:image" content="${esc(image)}">` : ''}
<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">
<meta name="twitter:title" content="${esc(l.title)}">
<meta name="twitter:description" content="${esc(l.description)}">
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>
<link rel="preload" href="/fonts/inter-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/tokens.css">
<link rel="stylesheet" href="/fonts/inter.css">
<link rel="stylesheet" href="/listing.css">
<style>:root{--brand:${esc(b.primaryColor)};--accent:${esc(b.accentColor)};--brand-contrast:${textOn(b.primaryColor)};--accent-contrast:${textOn(b.accentColor)}}</style>
</head>
<body>
${b.demoBanner ? `<div class="l-banner">${esc(b.demoBanner)}</div>` : ''}
<header class="l-top"><a href="/" class="l-brand"><span class="l-logo">${logo}</span><span>${esc(tenant.name)}</span></a>
${b.phone ? `<a class="l-call" href="tel:${esc(b.phone.replace(/\s/g, ''))}" aria-label="Call ${esc(b.phone)}">Call<span class="l-call-no"> ${esc(b.phone)}</span></a>` : ''}</header>
<main class="l-main">
  ${hero ? `<figure class="l-hero"><img src="${esc(hero)}" alt="${esc(l.photos[0]?.caption || l.title)}" fetchpriority="high"></figure>` : '<div class="l-band"></div>'}
  ${l.photos.length > 1 ? `<div class="l-gallery">${l.photos.slice(1).map((x) => `<a href="${esc(abs(base, x.url))}" target="_blank" rel="noopener"><img src="${esc(abs(base, x.url))}" alt="${esc(x.caption || l.title)}" loading="lazy"></a>`).join('')}</div>` : ''}
  <section class="l-head">
    ${l.unit ? `<a class="l-back" href="/p/${encodeURIComponent(p.id)}">← ${esc(p.name)}</a>` : ''}
    <h1>${esc(l.title)}</h1>
    <p class="l-place">${esc(l.place)}</p>
    <p class="l-price">${esc(l.price)}</p>
    ${fx.abroad(l.priceKes, b.fx) ? `<p class="l-fx">${esc(fx.abroad(l.priceKes, b.fx))} <span>guide at the company's rates of ${esc(b.fx.asOf)}; you pay in KES</span></p>` : ''}
    <ul class="l-facts">${l.facts.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>
  </section>
  <section class="l-actions">
    ${open || !l.unit ? '<a class="l-btn l-main-btn" href="#visit">Book a site visit</a>' : ''}
    ${wa ? `<a class="l-btn l-wa" href="${esc(wa)}" data-track="whatsapp" target="_blank" rel="noopener"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 18.2a8.2 8.2 0 0 1-4.2-1.2l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 1 1 12 20.2zm4.5-6.1c-.2-.1-1.5-.7-1.7-.8s-.4-.1-.6.1-.7.8-.8 1-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.3-.4.2-.4.7-1.4.1-.2 0-.3 0-.4l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5a1 1 0 0 0-.7.3 3 3 0 0 0-.9 2.2 5.1 5.1 0 0 0 1.1 2.7 11.7 11.7 0 0 0 4.5 4c1.7.7 2.3.8 3.1.6a2.7 2.7 0 0 0 1.8-1.2 2.2 2.2 0 0 0 .2-1.3c-.1-.1-.3-.2-.5-.3z"/></svg>Chat on WhatsApp</a>` : ''}
    <a class="l-btn l-ghost" href="${esc(explore)}" data-keep>Explore it in 3D</a>
    ${tourUnit ? `<a class="l-btn l-ghost" href="/tour.html?unit=${encodeURIComponent(tourUnit)}" data-keep>Walk through it</a>` : ''}
  </section>
  ${l.unit && !open ? `<p class="l-taken">This one is taken. <a href="/p/${encodeURIComponent(p.id)}">See what is still available</a>.</p>` : ''}
  ${p.description && !l.unit ? `<section class="l-text"><h2>About ${esc(p.name)}</h2><p>${esc(p.description)}</p></section>` : ''}
  ${p.amenities.length && !l.unit ? `<section class="l-text"><h2>Nearby and included</h2><ul class="l-amen">${p.amenities.map((a) => `<li>${esc(a)}</li>`).join('')}</ul></section>` : ''}
  ${units.length ? `<section class="l-text"><h2>Available now</h2><ul class="l-units">${units.map((u) => `<li><a href="/p/${encodeURIComponent(p.id)}/${encodeURIComponent(u.number)}"><b>${esc(unitName(p, u))}</b><span>${esc(priceOf(u))}</span></a></li>`).join('')}</ul>
    ${l.avail.length > units.length ? `<p><a href="${esc(explore)}" data-keep>See all ${l.avail.length} in 3D</a></p>` : ''}</section>` : ''}
  <section class="l-text l-visit" id="ask">
    <h2>Ask a question</h2>
    <form id="askform" data-project="${esc(p.id)}" data-plot="${esc(l.unit?.id || '')}">
      <label>Your name<input name="name" required maxlength="80" autocomplete="name"></label>
      <label>Phone number<input name="phone" required inputmode="tel" autocomplete="tel" placeholder="07…"></label>
      <label>Your question<textarea name="message" rows="3" maxlength="1000" placeholder="e.g. Is the title ready? Can I pay over 24 months?"></textarea></label>
      <label class="l-check"><input type="checkbox" name="consent" value="1" required> <span>I agree that ${esc(tenant.name)} may contact me about this and keep my details as its <a href="/privacy">privacy notice</a> explains.</span></label>
      <button class="l-btn l-ghost">Send</button>
      <p class="l-msg" id="askmsg" role="status"></p>
    </form>
  </section>
  <section class="l-text l-visit" id="visit">
    <h2>Book a free site visit</h2>
    <form id="visitform" data-project="${esc(p.id)}" data-plot="${esc(l.unit?.id || '')}" data-days="${esc(days)}">
      <label>Your name<input name="name" required maxlength="80" autocomplete="name"></label>
      <label>Phone number<input name="phone" required inputmode="tel" autocomplete="tel" placeholder="07…"></label>
      <label>Day<input name="date" type="date" required></label>
      <label>Pickup<select name="pickup">${b.siteVisitPickupPoints.map((x) => `<option>${esc(x)}</option>`).join('')}</select></label>
      <label class="l-check"><input type="checkbox" name="consent" value="1" required> <span>I agree that ${esc(tenant.name)} may contact me about this and keep my details as its <a href="/privacy">privacy notice</a> explains.</span></label>
      <button class="l-btn l-main-btn">Book my visit</button>
      <p class="l-msg" id="visitmsg" role="status"></p>
    </form>
  </section>
</main>
<footer class="l-foot">${b.legalFooter ? `<p>${esc(b.legalFooter)}</p>` : ''}<p>${esc(tenant.name)} · <a href="/">All listings</a> · <a href="/privacy">Privacy</a> · Powered by Kweli</p></footer>
${wa || open || !l.unit ? `<aside class="l-float" aria-label="Quick actions" hidden>${open || !l.unit ? '<a class="l-btn l-main-btn" href="#visit">Book a site visit</a>' : ''}${wa ? `<a class="l-btn l-wa${open || !l.unit ? ' l-wa-icon' : ''}" href="${esc(wa)}" data-track="whatsapp" target="_blank" rel="noopener" aria-label="Chat on WhatsApp"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 18.2a8.2 8.2 0 0 1-4.2-1.2l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 1 1 12 20.2zm4.5-6.1c-.2-.1-1.5-.7-1.7-.8s-.4-.1-.6.1-.7.8-.8 1-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.3-.4.2-.4.7-1.4.1-.2 0-.3 0-.4l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5a1 1 0 0 0-.7.3 3 3 0 0 0-.9 2.2 5.1 5.1 0 0 0 1.1 2.7 11.7 11.7 0 0 0 4.5 4c1.7.7 2.3.8 3.1.6a2.7 2.7 0 0 0 1.8-1.2 2.2 2.2 0 0 0 .2-1.3c-.1-.1-.3-.2-.5-.3z"/></svg><span>${open || !l.unit ? 'WhatsApp' : 'Chat on WhatsApp'}</span></a>` : ''}</aside>` : ''}
<script type="module" src="/listing.js"></script>
</body>
</html>`;
}

/** sitemap.xml for a company's site: the home page and every listing page. */
export async function sitemap(tenantId, base) {
  const rows = await db.all(
    `SELECT p.id AS project, pl.number FROM projects p LEFT JOIN plots pl ON pl.tenant_id = p.tenant_id AND pl.project_id = p.id AND pl.status = 'available'
     WHERE p.tenant_id = ? ORDER BY p.seq, pl.number`, [tenantId]);
  const urls = new Set([`${base}/`]);
  for (const r of rows) {
    urls.add(`${base}/p/${encodeURIComponent(r.project)}`);
    if (r.number) urls.add(`${base}/p/${encodeURIComponent(r.project)}/${encodeURIComponent(r.number)}`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${[...urls].map((u) => `  <url><loc>${esc(u)}</loc></url>`).join('\n')}\n</urlset>\n`;
}
