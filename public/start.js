// Onboarding wizard: company → brand → first project → done. Nothing is saved until the last step.
import { api, esc, kes, toast } from './common.js';
import { textOn } from './contrast.js';
import { confirmDialog } from './ui.js';
import { projector } from './shapes.js';
import { placeSearch, mountSiteMap, reverseLookup } from './sitemap.js';

const $ = (id) => document.getElementById(id);
const state = {
  step: 1,
  company: { name: '', slug: '', phone: '', email: '' },
  owner: { name: '', email: '', password: '' },
  brand: { tagline: 'Walk through it in 3D before you visit. Reserve it with Clik.', primaryColor: '#1f7a4d', accentColor: '#f2b632', logoText: '', logoUrl: '' },
  project: { kind: 'land', source: 'layout', name: '', location: '', county: '', lat: -1.3, lon: 36.95, rotation: 0,
    rows: 2, perRow: 10, plotWidthFt: 50, plotDepthFt: 100, price: 1500000, deposit_pct: 30, booking_fee: 50000, title_fee: 30000,
    drawn: { plots: [], roads: [], boundary: [], entrance: null }, drawPrice: 1500000,
    one: { property_type: 'house', bedrooms: 3, area_m2: '', price: '', rent_monthly: '', nightly_rate: '' },
    floors: 8, units: [{ type: '2 bedroom', area: 95, price: 9500000, rent: '' }, { type: '3 bedroom', area: 130, price: 14000000, rent: '' }], csv: '' },
  skipProject: false,
};
const initials = (n) => n.replace(/\(.*?\)/g, '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || 'K';

function go(step) {
  state.step = step;
  document.querySelectorAll('.steps li').forEach((li) => li.setAttribute('aria-current', Number(li.dataset.step) === step ? 'step' : 'false'));
  [null, company, brand, project][step]?.();
  window.scrollTo(0, 0);
}
const bind = (form, obj) => form.querySelectorAll('[name]').forEach((el) => {
  const k = el.name;
  if (!(k in obj)) return;
  const set = () => (obj[k] = el.type === 'number' ? (el.value === '' ? '' : Number(el.value)) : el.value);
  el.addEventListener('input', set);
  el.addEventListener('change', set);
});

// ---------- the plan: the free trial and the prices ----------
let offer = null;
async function planPanel() {
  try { offer ||= await api('/api/platform/plans'); } catch { return; }
  const el = $('planpanel');
  if (!el) return;
  const n = (v) => Number(v).toLocaleString('en-KE');
  el.innerHTML = `<b>Your plan</b>
    <p class="small" style="margin:.3rem 0 .6rem">${esc(offer.trial.note || `Free for ${offer.trial.projects} project for ${offer.trial.days} days, for companies Clik has verified.`)}</p>
    <div class="row" style="gap:.6rem;flex-wrap:wrap">${offer.plans.map((p) => `<div class="card card-quiet small" style="flex:1;min-width:150px">
      <b>${esc(p.name)}</b><div>${esc(offer.currency)} ${esc(n(p.price_monthly))} a month</div>
      <div class="muted xs">${p.limits.projects == null ? 'Any number of' : esc(n(p.limits.projects))} projects · ${esc(n(p.limits.listings))} listings on offer · ${esc(n(p.limits.staff))} staff</div></div>`).join('')}</div>
    <p class="xs muted" style="margin:.5rem 0 0">Nothing to pay now. Connect your business to Clik after sign-up; once Clik has verified it, your trial starts and your site can go live.</p>`;
  el.hidden = false;
}

// ---------- 1. company ----------
function company() {
  planPanel();
  const c = state.company;
  const o = state.owner;
  $('body').innerHTML = `
    <h2>Your company</h2>
    <div id="planpanel" class="card" style="margin-bottom:1rem" hidden></div>
    <form id="f">
      <div class="grid2">
        <div><label>Company name</label><input name="name" required value="${esc(c.name)}" placeholder="e.g. Baraka Land (test)" /></div>
        <div><label>Web address</label><input name="slug" required value="${esc(c.slug)}" pattern="[a-z][a-z0-9\\-]{1,28}[a-z0-9]" />
          <p class="hint" id="slughint"></p></div>
        <div><label>Phone for buyers</label><input name="phone" value="${esc(c.phone)}" placeholder="+254 7…" /></div>
        <div><label>Sales email</label><input name="email" type="email" value="${esc(c.email)}" /></div>
      </div>
      <h3>Your sign-in (you'll be the owner)</h3>
      <div class="grid2">
        <div><label>Your name</label><input name="oname" required value="${esc(o.name)}" /></div>
        <div><label>Your email</label><input name="oemail" type="email" required value="${esc(o.email)}" autocomplete="username" /></div>
        <div><label>Password (10+ characters)</label><input name="opassword" type="password" required minlength="10" value="${esc(o.password)}" autocomplete="new-password" /></div>
      </div>
      <div class="nav"><span></span><button class="btn">Next: brand</button></div>
    </form>`;
  const f = $('f');
  bind(f, c);
  f.oname.oninput = () => (o.name = f.oname.value);
  f.oemail.oninput = () => (o.email = f.oemail.value);
  f.opassword.oninput = () => (o.password = f.opassword.value);
  let typedSlug = Boolean(c.slug);
  let timer;
  const check = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const q = typedSlug ? `slug=${encodeURIComponent(f.slug.value)}` : `name=${encodeURIComponent(f.name.value)}`;
      const r = await api(`/api/platform/slug?${q}`).catch(() => null);
      if (!r) return;
      if (!typedSlug) f.slug.value = c.slug = r.slug;
      $('slughint').innerHTML = r.available ? `<span class="ok">${esc(r.host)} is free</span>` : `<span class="bad">${esc(r.reason)}</span>`;
      f.slug.setCustomValidity(r.available ? '' : r.reason);
    }, 250);
  };
  f.name.addEventListener('input', check);
  f.slug.addEventListener('input', () => ((typedSlug = true), check()));
  if (c.name || c.slug) check();
  f.onsubmit = (e) => {
    e.preventDefault();
    if (!state.brand.logoText) state.brand.logoText = initials(c.name);
    go(2);
  };
}

// ---------- 2. brand ----------
function brand() {
  const b = state.brand;
  $('body').innerHTML = `
    <h2>Your brand</h2>
    <div class="preview-bar" id="pv"></div>
    <form id="f">
      <div class="grid2">
        <div><label>Main colour</label><input name="primaryColor" type="color" value="${esc(b.primaryColor)}" /></div>
        <div><label>Accent colour</label><input name="accentColor" type="color" value="${esc(b.accentColor)}" /></div>
        <div><label>Initials (if no logo)</label><input name="logoText" maxlength="3" value="${esc(b.logoText)}" /></div>
        <div><label>Logo (PNG, JPEG, WebP or SVG, under 150 KB here; up to 1 MB later in Settings)</label><input id="logo" type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" /></div>
      </div>
      <label>Tagline</label><input name="tagline" maxlength="160" value="${esc(b.tagline)}" />
      <div class="nav"><button type="button" class="btn btn-ghost" id="back">Back</button><button class="btn">Next: first project</button></div>
    </form>`;
  const f = $('f');
  bind(f, b);
  const paint = () => ($('pv').innerHTML = `<div class="pl" style="background:${esc(b.primaryColor)};color:${textOn(b.primaryColor)}">${b.logoUrl ? `<img src="${esc(b.logoUrl)}" alt="" />` : esc(b.logoText)}</div>
    <div><b>${esc(state.company.name)}</b><div class="small muted">${esc(b.tagline)}</div></div>
    <span class="btn btn-sm" style="margin-left:auto;background:${esc(b.accentColor)};color:${textOn(b.accentColor)}">Book a site visit</span>`);
  f.addEventListener('input', paint);
  $('logo').onchange = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    if (file.size > 150_000) return toast('That logo is over 150 KB. Use a smaller file now, or add it later in Settings (up to 1 MB).', 'error');
    const r = new FileReader();
    r.onload = () => ((b.logoUrl = r.result), paint());
    r.readAsDataURL(file);
  };
  paint();
  $('back').onclick = () => go(1);
  f.onsubmit = (e) => (e.preventDefault(), go(3));
}

// ---------- 3. first project ----------
const LAND_CSV = 'number,size_label,area_m2,price,polygon\nBL001,1/8 acre,465,1450000,\nBL002,1/8 acre,465,1450000,\nBL003,1/4 acre,929,2700000,';
const HOUSES_CSV = 'number,unit_type,property_type,area_m2,price,rent_monthly,nightly_rate,polygon\nH01,3 bedroom,house,165,12800000,,,\nH02,3 bedroom,house,165,12800000,75000,,\nH03,4 bedroom,house,210,16500000,,9500,';
const COMMERCIAL_CSV = 'number,unit_type,property_type,area_m2,price,rent_monthly,polygon\nS01,Shop,shop,72,6800000,,\nS02,Shop,shop,72,6800000,85000,\nO01,Office suite,office,140,11500000,120000,';
const sampleCsv = (kind) => ({ apartments: APT_CSV, houses: HOUSES_CSV, commercial: COMMERCIAL_CSV }[kind] || LAND_CSV);
const UNIT_WORD = { land: 'plot', houses: 'house', commercial: 'unit' };
const APT_CSV = 'floor,unit,type,area_m2,price,rent_monthly\n1,A,2 bedroom,95,9500000,\n1,B,3 bedroom,130,14000000,\n2,A,2 bedroom,95,9600000,\n2,B,3 bedroom,130,14100000,85000';

let drawCtl = null;
let siteCtl = null;
let lastPreview = null;

// The site pin both maps move: the project's latitude, longitude and turn.
const siteOf = (p) => ({
  get lon() { return Number(p.lon); }, set lon(v) { p.lon = v; },
  get lat() { return Number(p.lat); }, set lat(v) { p.lat = v; },
  get rot() { return Number(p.rotation) || 0; }, set rot(v) { p.rotation = v; },
});
const syncCoords = () => {
  const f = $('f');
  const p = state.project;
  if (!f) return;
  f.lat.value = p.lat;
  f.lon.value = p.lon;
  f.rotation.value = p.rotation;
};
// Fill in "Where" and "County" from the map, unless they were typed by hand.
const autoFilled = { location: '', county: '' };
async function nameThePlace(found) {
  const p = state.project;
  const r = found?.location || found?.county ? found : await reverseLookup(p.lon, p.lat).catch(() => null);
  if (!r) return;
  const f = $('f');
  for (const k of ['location', 'county']) {
    if (!r[k] || (p[k] && p[k] !== autoFilled[k])) continue;
    p[k] = autoFilled[k] = r[k];
    if (f?.[k]) f[k].value = r[k];
  }
}

function project() {
  drawCtl?.destroy();
  drawCtl = null;
  siteCtl?.destroy();
  siteCtl = null;
  const p = state.project;
  const apt = p.kind === 'apartments';
  const one = p.kind === 'single';
  if (apt && p.source === 'draw') p.source = 'layout';
  if (one && p.source === 'draw') p.source = 'layout';
  const csv = p.source === 'csv';
  const draw = p.source === 'draw';
  $('body').innerHTML = `
    <h2>Your first project</h2>
    <form id="f">
      <div class="seg" role="radiogroup" aria-label="Kind">
        ${[['land', 'Land (plots)'], ['apartments', 'Apartments'], ['houses', 'Houses'], ['commercial', 'Shops and offices'], ['single', 'One property']].map(([k, l]) =>
          `<label><input type="radio" name="kind" value="${k}" ${p.kind === k ? 'checked' : ''} /> ${l}</label>`).join('')}
      </div>
      <div class="grid2">
        <div><label>${one ? 'Listing title, e.g. "3 bedroom house, Kitengela"' : 'Project name'}</label><input name="name" required value="${esc(p.name)}" /></div>
        <div><label>Where (area, road)</label><input name="location" required value="${esc(p.location)}" /></div>
        <div><label>County</label><input name="county" required value="${esc(p.county)}" /></div>
        <div class="row"><div style="flex:1"><label>Latitude</label><input name="lat" type="number" step="0.000001" value="${p.lat}" /></div>
          <div style="flex:1"><label>Longitude</label><input name="lon" type="number" step="0.000001" value="${p.lon}" /></div>
          <div style="flex:1"><label>Turn (°)</label><input name="rotation" type="number" step="1" value="${p.rotation}" /></div></div>
      </div>
      <div id="placesearch"></div>
      ${draw ? '' : `<div id="sitemap" class="drawmap sitemap" aria-label="Map of the site: drag the pin to move it, drag the yellow handle to turn the layout"></div>
      <p class="hint">${one ? 'Drag the pin onto the property. The lot is drawn as a square of its size round the pin; you can trace it exactly later.' : "The pin is the layout's first corner. Drag it onto the site, and drag the yellow handle to turn the layout about it (or type the turn above)."}</p>`}
      <div class="seg" role="radiogroup" aria-label="How" ${one ? 'hidden' : ''}>
        <label><input type="radio" name="source" value="layout" ${!csv ? 'checked' : ''} /> ${apt ? 'Stacking plan' : `Lay out ${UNIT_WORD[p.kind]}s`}</label>
        <label><input type="radio" name="source" value="csv" ${csv ? 'checked' : ''} /> Import a CSV</label>
        ${apt ? '' : `<label><input type="radio" name="source" value="draw" ${draw ? 'checked' : ''} /> Draw on the map</label>`}
      </div>
      <div id="how"></div>
      <svg id="plan" role="img" aria-label="Preview of the layout" ${draw ? 'hidden' : ''}></svg>
      <p class="hint" id="summary"></p>
      ${draw ? '' : '<button type="button" class="btn btn-ghost btn-sm" id="tomap" hidden>Adjust this layout on the map</button>'}
      <div class="nav"><button type="button" class="btn btn-ghost" id="back">Back</button>
        <span><button type="button" class="btn btn-ghost" id="skip">Skip for now</button> <button class="btn" id="create">Create my site</button></span></div>
    </form>`;
  const how = $('how');
  const terms = p.kind === 'land' ? `<div class="row"><div style="flex:1"><label>Deposit %</label><input name="deposit_pct" type="number" value="${p.deposit_pct}" /></div>
        <div style="flex:1"><label>Booking fee</label><input name="booking_fee" type="number" value="${p.booking_fee}" /></div>
        <div style="flex:1"><label>Title fee</label><input name="title_fee" type="number" value="${p.title_fee}" /></div></div>` : '';
  if (one) {
    const o = p.one;
    how.innerHTML = `<div class="grid2" id="onefields">
      <div><label>What it is</label><select data-one="property_type">${[['house', 'House'], ['apartment', 'Apartment'], ['plot', 'Plot of land'], ['shop', 'Shop'], ['office', 'Office'], ['warehouse', 'Warehouse']]
        .map(([v, l]) => `<option value="${v}" ${o.property_type === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div><label>Bedrooms</label><input data-one="bedrooms" type="number" min="0" max="30" value="${esc(o.bedrooms)}" /></div>
      <div><label>${o.property_type === 'plot' ? 'Plot size (m²)' : 'Lot size (m²)'}</label><input data-one="area_m2" type="number" min="5" value="${esc(o.area_m2)}" placeholder="e.g. 450" /></div>
      <div><label>Price to buy (KES)</label><input data-one="price" type="number" value="${esc(o.price)}" placeholder="Leave blank if only to let" /></div>
      ${o.property_type === 'plot' ? '' : `<div><label>Rent a month (KES)</label><input data-one="rent_monthly" type="number" value="${esc(o.rent_monthly)}" placeholder="If to let" /></div>
      <div><label>Rate a night (KES)</label><input data-one="nightly_rate" type="number" value="${esc(o.nightly_rate)}" placeholder="If let by the night" /></div>`}
    </div><p class="hint">Add photos and a walk-through from the staff area once the site is ready.</p>`;
    how.querySelectorAll('[data-one]').forEach((el) => el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', () => {
      o[el.dataset.one] = el.type === 'number' ? (el.value === '' ? '' : Number(el.value)) : el.value;
      if (el.tagName === 'SELECT') project();
    }));
  } else if (draw) {
    how.innerHTML = `<div class="grid2"><div><label>Price for each new ${UNIT_WORD[p.kind]} (KES)</label><input name="drawPrice" type="number" value="${p.drawPrice}" /></div><div>${terms}</div></div>
      <div id="drawtools"></div>
      <div id="drawmap" class="drawmap" aria-label="Map for drawing plots"></div>
      <div id="shapeedit"></div>
      <div id="drawlist" class="drawlist"></div>
      <p class="hint">Trace the plots from the surveyor's plan or the fences you can see. Shared sides snap together; overlapping plots turn red.</p>`;
  } else if (csv) {
    how.innerHTML = `<label>${apt ? 'One row per unit: floor, unit, type, area_m2, price, rent_monthly (blank if for sale)'
      : p.kind === 'land' ? 'One row per plot: number, size_label, area_m2, price, polygon ("lon lat; lon lat; …" from the surveyor, or blank for placeholders)'
      : `One row per ${UNIT_WORD[p.kind]}: number, unit_type, property_type (house, shop, office, warehouse), area_m2, price, rent_monthly (to let), nightly_rate (by the night), polygon (the lot outline, or blank)`}</label>
      <textarea name="csv" rows="8">${esc(p.csv || sampleCsv(p.kind))}</textarea>
      <input type="file" id="csvfile" accept=".csv,text/csv" />`;
    if (!p.csv) p.csv = sampleCsv(p.kind);
  } else if (apt) {
    how.innerHTML = `<div class="grid2"><div><label>Floors</label><input name="floors" type="number" min="1" max="60" value="${p.floors}" /></div></div>
      <label>Units on a typical floor (higher floors are priced a little higher)</label>
      <div class="unithead" aria-hidden="true"><span>Type</span><span>Size (m²)</span><span>Price (KES)</span><span>Rent a month, if to let</span><span></span></div>
      <div id="units">${p.units.map((u, i) => `<div class="unitrow" data-i="${i}">
        <div data-label="Type"><input data-k="type" value="${esc(u.type)}" aria-label="Type" /></div>
        <div data-label="Size (m²)"><input data-k="area" type="number" inputmode="numeric" value="${u.area}" aria-label="Size m²" /></div>
        <div data-label="Price (KES)"><input data-k="price" type="number" inputmode="numeric" value="${u.price}" aria-label="Price in KES" /></div>
        <div data-label="Rent a month"><input data-k="rent" type="number" inputmode="numeric" value="${u.rent}" placeholder="Not to let" aria-label="Rent a month, if to let" /></div>
        <button type="button" class="btn btn-ghost btn-sm" data-del="${i}" aria-label="Remove unit">✕</button></div>`).join('')}</div>
      <button type="button" class="btn btn-ghost btn-sm" id="addunit">Add a unit</button>`;
  } else {
    how.innerHTML = `<div class="grid2">
      <div class="row"><div style="flex:1"><label>Rows</label><input name="rows" type="number" min="1" max="20" value="${p.rows}" /></div>
        <div style="flex:1"><label>${UNIT_WORD[p.kind][0].toUpperCase() + UNIT_WORD[p.kind].slice(1)}s per row</label><input name="perRow" type="number" min="1" max="60" value="${p.perRow}" /></div></div>
      <div class="row"><div style="flex:1"><label>Lot width (ft)</label><input name="plotWidthFt" type="number" value="${p.plotWidthFt}" /></div>
        <div style="flex:1"><label>Lot depth (ft)</label><input name="plotDepthFt" type="number" value="${p.plotDepthFt}" /></div></div>
      <div><label>Cash price per ${UNIT_WORD[p.kind]} (KES)</label><input name="price" type="number" value="${p.price}" /></div>
      ${terms}
    </div><p class="hint">This makes a starting layout. Replace it with the surveyor's outlines (CSV), or draw them on the map, before you sell.${p.kind === 'land' ? '' : ' To let some of them, or let one by the night, use a CSV with rent_monthly or nightly_rate.'}</p>`;
  }
  const f = $('f');
  bind(f, p);
  f.querySelectorAll('[name=kind],[name=source]').forEach((r) => r.addEventListener('change', () => {
    if (r.name === 'kind') p.csv = '';
    project();
  }));
  f.querySelectorAll('.unitrow input').forEach((el) => el.addEventListener('input', () => {
    const u = p.units[el.closest('.unitrow').dataset.i];
    u[el.dataset.k] = el.type === 'number' ? (el.value === '' ? '' : Number(el.value)) : el.value;
  }));
  f.querySelectorAll('[data-del]').forEach((b) => (b.onclick = () => (p.units.length > 1 && p.units.splice(b.dataset.del, 1), project())));
  if ($('addunit')) $('addunit').onclick = () => (p.units.length < 12 && p.units.push({ type: '2 bedroom', area: 95, price: 9500000, rent: '' }), project());
  if ($('csvfile')) $('csvfile').onchange = async (e) => {
    const file = e.target.files[0];
    if (file) ((p.csv = await file.text()), project());
  };
  let timer;
  const refresh = () => {
    clearTimeout(timer);
    timer = setTimeout(preview, 300);
  };
  f.addEventListener('input', refresh);
  if (draw) mountDraw(refresh);
  else mountSite(refresh);
  if ($('tomap')) $('tomap').onclick = toMap;
  preview();
  $('back').onclick = () => go(2);
  $('skip').onclick = async () => {
    if (await confirmDialog({ title: 'Create the site without a project?', message: 'You can add projects later with Kweli support.', confirmLabel: 'Create the site', cancelLabel: 'Go back' })) create(true);
  };
  f.onsubmit = (e) => (e.preventDefault(), create(false));
}

const projectBody = () => {
  const p = state.project;
  if (p.kind === 'single') {
    const o = p.one;
    const blank = (v) => (v === '' || v == null ? undefined : v);
    return { source: 'single', name: p.name, location: p.location, county: p.county, lat: p.lat, lon: p.lon, rotation: p.rotation,
      property_type: o.property_type, bedrooms: o.property_type === 'plot' ? undefined : blank(o.bedrooms), area_m2: blank(o.area_m2), price: blank(o.price),
      rent_monthly: o.property_type === 'plot' ? undefined : blank(o.rent_monthly), nightly_rate: o.property_type === 'plot' ? undefined : blank(o.nightly_rate) };
  }
  const { drawn, ...rest } = p;
  return { ...rest, units: p.units.map((u) => ({ ...u, rent: u.rent || null })), ...(p.source === 'draw' && { plots: drawn.plots, roads: drawn.roads, boundary: drawn.boundary, entrance: drawn.entrance || null }) };
};

// ---------- drawing on the map ----------
async function mountDraw(refresh) {
  const p = state.project;
  const prefix = (initials(state.company.name || 'K') + 'X').slice(0, 2);
  const nextNumber = (plots) => {
    const n = Math.max(0, ...plots.map((x) => Number(String(x.number).match(/(\d+)$/)?.[1] || 0))) + 1;
    return `${prefix}${String(n).padStart(3, '0')}`;
  };
  try {
    const { mountDrawMap } = await import('./drawmap.js');
    drawCtl = await mountDrawMap({
      mapEl: $('drawmap'), toolsEl: $('drawtools'), listEl: $('drawlist'), searchEl: $('placesearch'), editEl: $('shapeedit'),
      site: siteOf(p), value: p.drawn, color: state.brand.primaryColor,
      onSite: (_s, { picked }) => (syncCoords(), nameThePlace(picked || null)),
      showRents: () => state.project.kind !== 'land',
      newPlot: (plots) => ({ number: nextNumber(plots), price: Number(state.project.drawPrice) || 1000000,
        ...(p.kind === 'houses' && { property_type: 'house', unit_type: 'House' }), ...(p.kind === 'commercial' && { property_type: 'shop', unit_type: 'Shop' }) }),
      onChange: refresh,
    });
    const f = $('f');
    for (const k of ['lat', 'lon']) f[k].addEventListener('change', () => drawCtl?.setSite([Number(p.lon), Number(p.lat)]));
  } catch (e) {
    $('drawmap').textContent = e.message;
  }
}

// ---------- the site map (layout, stacking plan or CSV) ----------
async function mountSite(refresh) {
  const p = state.project;
  placeSearch($('placesearch'), {
    onPick: (r) => {
      p.lon = r.lon;
      p.lat = r.lat;
      syncCoords();
      siteCtl?.goTo([r.lon, r.lat]);
      nameThePlace(r);
      refresh();
    },
  });
  try {
    siteCtl = await mountSiteMap({
      mapEl: $('sitemap'), state: siteOf(p), color: state.brand.primaryColor,
      footprint: () => lastPreview?.at && {
        at: lastPreview.at,
        rings: [[lastPreview.project.boundary, 'boundary'], ...lastPreview.project.roads.map((r) => [r, 'road']),
          ...lastPreview.plots.filter((x) => x.floor == null || x.floor === 1).map((x) => [x.polygon, 'plot'])],
      },
      onMove: () => (syncCoords(), nameThePlace(), refresh()),
      onTurn: () => (syncCoords(), refresh()),
    });
    const f = $('f');
    for (const k of ['lat', 'lon']) f[k].addEventListener('change', () => siteCtl?.goTo([Number(p.lon), Number(p.lat)]));
  } catch (e) {
    $('sitemap').textContent = e.message;
  }
}

/** Take the generated layout (or CSV) into the drawing tool, to adjust it by hand. */
function toMap() {
  const r = lastPreview;
  if (!r) return;
  const pr = projector(r.project.center_lat, r.project.center_lon);
  import('./drawmap.js').then(({ roadFromRect }) => {
    const p = state.project;
    p.drawn = {
      plots: r.plots.map((x) => ({ number: x.number, polygon: x.polygon, price: x.price, property_type: x.property_type || undefined, unit_type: x.unit_type || undefined,
        rent_monthly: x.rent_monthly || null, nightly_rate: x.nightly_rate || null })),
      roads: r.project.roads.filter((x) => x.length === 4).map((x) => roadFromRect(x, pr)),
      boundary: [],
    };
    p.source = 'draw';
    project();
  });
}

async function preview() {
  const svg = $('plan');
  if (!svg) return;
  let r;
  const p = state.project;
  const at = { lon: Number(p.lon), lat: Number(p.lat), rot: Number(p.rotation) || 0 };
  try {
    r = await api('/api/platform/preview', { method: 'POST', body: { ...projectBody(), name: state.project.name || 'Preview', location: state.project.location || '-', county: state.project.county || '-' } });
  } catch (e) {
    svg.innerHTML = '';
    lastPreview = null;
    siteCtl?.refresh();
    $('summary').innerHTML = `<span class="bad">${esc(e.message)}</span>`;
    if ($('tomap')) $('tomap').hidden = true;
    return;
  }
  lastPreview = r;
  r.at = at;
  siteCtl?.refresh();
  if ($('tomap')) $('tomap').hidden = false;
  // Draw in local metres so shapes keep their proportions.
  const lat0 = r.project.center_lat;
  const k = Math.cos((lat0 * Math.PI) / 180);
  const xy = ([lon, lat]) => [(lon - r.project.center_lon) * 111320 * k, -(lat - lat0) * 111320];
  const groundFloor = r.plots.filter((p) => p.floor == null || p.floor === 1);
  const shapes = [r.project.boundary, ...r.project.roads, ...groundFloor.map((p) => p.polygon)].flat().map(xy);
  const xs = shapes.map((p) => p[0]);
  const ys = shapes.map((p) => p[1]);
  const pad = 6;
  svg.setAttribute('viewBox', `${Math.min(...xs) - pad} ${Math.min(...ys) - pad} ${Math.max(...xs) - Math.min(...xs) + 2 * pad} ${Math.max(...ys) - Math.min(...ys) + 2 * pad}`);
  const path = (poly) => poly.map(xy).map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('') + 'Z';
  const color = state.brand.primaryColor;
  svg.innerHTML = `<path d="${path(r.project.boundary)}" fill="none" stroke="#9aa" stroke-dasharray="3 2" stroke-width=".6" />
    ${r.project.roads.map((rd) => `<path d="${path(rd)}" fill="#d8d2c4" />`).join('')}
    ${groundFloor.map((p) => `<path d="${path(p.polygon)}" fill="${esc(color)}" fill-opacity=".25" stroke="${esc(color)}" stroke-width=".5"><title>${esc(p.number)} · ${esc(kes(p.price))}</title></path>`).join('')}`;
  if (r.project.single) {
    const u = r.plots[0];
    const ask = [u.price ? kes(u.price) : '', u.rent_monthly ? `${kes(u.rent_monthly)} a month` : '', u.nightly_rate ? `${kes(u.nightly_rate)} a night` : ''].filter(Boolean).join(' · ');
    $('summary').textContent = `One listing: ${u.unit_type || u.size_label}${ask ? ` · ${ask}` : ''}${r.approximate ? ' · lot drawn as a square round the pin' : ''}`;
    return;
  }
  const apt = r.project.kind === 'apartments';
  const prices = r.plots.map((p) => p.price);
  const toLet = r.plots.filter((p) => p.rent_monthly || p.nightly_rate).length;
  $('summary').textContent = `${r.plots.length} ${apt ? `units on ${r.project.building?.floors} floors (floor plan shown)` : `${UNIT_WORD[r.project.kind] || 'plot'}s`} · ${kes(Math.min(...prices))} to ${kes(Math.max(...prices))}${toLet ? ` · ${toLet} to let` : ''}`;
}

// ---------- 4. create ----------
async function create(skip) {
  const btn = $('create');
  btn.disabled = true;
  btn.textContent = 'Creating…';
  try {
    const r = await api('/api/platform/signup', { method: 'POST', body: {
      company: state.company, owner: state.owner, brand: state.brand, project: skip ? null : projectBody() } });
    state.step = 4;
    document.querySelectorAll('.steps li').forEach((li) => li.setAttribute('aria-current', li.dataset.step === '4' ? 'step' : 'false'));
    $('body').innerHTML = `
      <h2>Your site is ready</h2>
      <p>${r.listings ? `${r.listings} listings are live on ` : 'Your site is live at '}<a href="${esc(r.site)}" target="_blank" rel="noopener">${esc(r.site)}</a>.</p>
      <div class="card card-quiet" style="margin:1rem 0">
        <div class="eyebrow">Next step</div>
        <h3 style="margin:.2rem 0">Connect your business to Clik</h3>
        <p class="small">Clik runs identity, consent, deals and chat for your buyers. Connect once and every listing syncs to Clik, buyers can commit, rent or book with Clik, and their deals show live in your pipeline.</p>
        <div class="row"><a class="btn btn-clik" href="${esc(r.admin)}&connect=clik">Connect your business to Clik</a><a class="btn btn-ghost" href="${esc(r.admin)}">Skip for now</a></div>
      </div>
      <p class="small muted">You can also add your team and adjust the brand in the staff area.</p>
      <p class="hint">The button signs you in once and works for 5 minutes. After that, sign in with your email and password at ${esc(r.site)}/admin.html.</p>`;
  } catch (e) {
    toast(e.message, 'error');
    btn.disabled = false;
    btn.textContent = 'Create my site';
    if (/web address|company name|email|password/i.test(e.message)) go(1);
  }
}

go(1);
