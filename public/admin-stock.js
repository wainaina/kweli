// Staff portal: Projects and prices. Each project's terms and words, its units with prices and
// on/off sale, many prices changed at once (with a preview), the price list as a CSV to edit in
// Excel and load back, and a new project or phase; its roads (names, reserves, building lines) and the site
// entrance, drawn on the map. Owners change things; everyone else can look.
import { api, esc, kes, toast } from './common.js';
import { filterBar, matchesText, typeOf, PROPERTY_TYPES } from './filters.js';

let ctx = null;          // { token, canEdit, isOwner, body, note }
let data = null;
let team = [];           // who a project's leads can go to
let open = '';           // the project shown
let filter = { type: '', status: '', q: '' };
let typing = null;        // the unit search waits a moment after each key
const $ = (id) => document.getElementById(id);
const call = (path, opts = {}) => api(path, { ...opts, token: ctx.token() });
const STATUS = { for_sale: 'For sale', coming_soon: 'Coming soon', sold_out: 'Sold out' };
const UNIT = { available: 'Available', reserved: 'Reserved', held: 'Reserved', sold: 'Sold', let: 'Let', not_for_sale: 'Off sale' };

export async function renderStock(c, projectId = open) {
  ctx = c;
  [data, team] = await Promise.all([call('/api/admin/stock'), call('/api/admin/team').catch(() => [])]);
  open = data.some((p) => p.id === projectId) ? projectId : '';
  ctx.note(`${data.length} project${data.length === 1 ? '' : 's'} · ${data.reduce((n, p) => n + p.units.length, 0)} units`);
  if (open) return projectView(data.find((p) => p.id === open));
  const own = ctx.isOwner();
  ctx.body.innerHTML = `
    <div class="spread" style="margin-bottom:.8rem"><p class="muted" style="margin:0">Prices, terms and what is on sale. Changes show on the site straight away${data.some(() => true) ? ' and reach Clik shortly' : ''}.</p>
      ${own ? '<span class="row" style="gap:.4rem"><button class="btn btn-sm btn-ghost" id="stk-one">Add a listing</button><button class="btn btn-sm" id="stk-add">Add a project or phase</button></span>' : ''}</div>
    <div id="fbar"></div><div id="fres"></div>
    <div id="stk-new"></div>`;
  const bar = filterBar($('fbar'), 'stock', [
    { key: 'q', type: 'search', label: 'Search', placeholder: 'Search project or place' },
    { key: 'type', type: 'select', label: 'Property type', all: 'All property types', options: PROPERTY_TYPES.filter(([k]) => data.some((p) => typeOf(p.kind) === k)) },
    { key: 'status', type: 'select', label: 'Selling', all: 'Any', options: Object.entries(STATUS).filter(([k]) => data.some((p) => p.status === k)) },
    { key: 'avail', type: 'check', label: 'Only with units available' },
  ], draw);
  function draw(f) {
    const rows = data.filter((p) => matchesText(f.q, p.name, p.location, p.county) && (!f.type || typeOf(p.kind) === f.type) && (!f.status || p.status === f.status)
      && (!f.avail || p.units.some((u) => u.status === 'available')));
    bar.count(rows.length, data.length, 'projects');
    $('fres').innerHTML = `<div class="grid2">${rows.map((p) => {
      const avail = p.units.filter((u) => u.status === 'available');
      const prices = avail.map((u) => u.price).filter((x) => x != null);
      return `<button class="card stk-proj" data-open="${esc(p.id)}" style="text-align:left">
        <div class="spread"><b>${esc(p.name)}</b><span class="badge b-${esc(p.status)}">${esc(STATUS[p.status] || p.status)}</span></div>
        <div class="small muted">${esc(p.location)} · ${esc(p.kind)}</div>
        <div class="small" style="margin-top:.4rem">${avail.length} of ${p.units.length} available${prices.length ? ` · from ${esc(kes(Math.min(...prices)))}` : ''}</div>
      </button>`;
    }).join('') || '<div class="card muted">No projects match these filters.</div>'}</div>`;
    $('fres').querySelectorAll('[data-open]').forEach((b) => (b.onclick = () => renderStock(ctx, b.dataset.open)));
  }
  draw(bar.filters);
  if (own) $('stk-add').onclick = newProjectForm;
  if (own) $('stk-one').onclick = newListingForm;
}

function projectView(p) {
  const own = ctx.isOwner();
  const types = [...new Set(p.units.map((u) => u.unit_type).filter(Boolean))];
  if (filter.type && !types.includes(filter.type)) filter.type = '';  // a type from another project
  const shown = p.units.filter((u) => matchesText(filter.q, u.number, u.unit_type, u.size_label, u.title_no) && (!filter.type || u.unit_type === filter.type) && (!filter.status || (filter.status === 'available' ? u.status === 'available' : u.status === filter.status)));
  const lets = p.units.some((u) => u.rent_monthly != null);
  const dis = own ? '' : 'disabled';
  ctx.body.innerHTML = `
    <button class="btn btn-ghost btn-sm" id="stk-back">← All projects</button>
    <div class="spread" style="margin:.6rem 0"><h2 style="margin:0">${esc(p.name)}</h2>
      <div class="row" style="gap:.4rem"><a class="btn btn-ghost btn-sm" href="./p/${encodeURIComponent(p.id)}" target="_blank" rel="noopener">Its page</a>
      <a class="btn btn-ghost btn-sm" id="stk-csv" href="#">Download the price list (CSV)</a></div></div>
    ${own ? '' : '<div class="alert alert-info small">Only an owner can change prices and terms.</div>'}
    <details class="card" ${own ? '' : 'open'}><summary><b>Terms and description</b></summary>
      <form id="stk-terms" class="vstack" style="gap:.6rem;margin-top:.7rem">
        <div class="grid2">
          <label>Name <input name="name" value="${esc(p.name)}" ${dis}></label>
          <label>Selling <select name="status" ${dis}>${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${p.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
          <label>Location <input name="location" value="${esc(p.location)}" ${dis}></label>
          <label>County <input name="county" value="${esc(p.county)}" ${dis}></label>
          <label>Deposit % <input name="deposit_pct" type="number" min="0" max="100" value="${p.deposit_pct}" ${dis}></label>
          <label>Booking fee (KES) <input name="booking_fee" type="number" min="0" value="${p.booking_fee}" ${dis}></label>
          <label>Title fee (KES) <input name="title_fee" type="number" min="0" value="${p.title_fee}" ${dis}></label>
          <label>Instalment mark-up % <input name="instalment_markup_pct" type="number" min="0" max="100" value="${p.instalment_markup_pct}" ${dis}></label>
          <label>Payment plans, in months <span class="xs muted">0 = cash</span><input name="plans" value="${esc(p.plans.join(', '))}" ${dis}></label>
          <label>A reservation holds for (days) <input name="reservation_days" type="number" min="1" max="120" value="${p.reservation_days}" ${dis}></label>
          <label>Title takes <input name="title_days" value="${esc(p.title_days)}" ${dis}></label>
          <label>Ready <input name="completion" value="${esc(p.completion)}" placeholder="e.g. Ready to move in, or Q3 2027" ${dis}></label>
          <label>New leads go to <select name="agent_id" ${dis}><option value="">Nobody yet</option>${team.map((u) => `<option value="${u.id}" ${String(p.agent_id) === String(u.id) ? 'selected' : ''}>${esc(u.name || u.email)}</option>`).join('')}</select></label>
        </div>
        ${p.single ? `<fieldset class="card card-quiet"><legend class="small"><b>Seller</b> <span class="xs muted">private: never shown on the site or sent to Clik</span></legend>
          <div class="grid2"><label>Name <input name="seller_name" value="${esc(p.seller?.name || '')}" ${dis}></label>
          <label>Phone <input name="seller_phone" value="${esc(p.seller?.phone || '')}" ${dis}></label>
          <label>Agency agreement ref. <input name="seller_agreement" value="${esc(p.seller?.agreement || '')}" ${dis}></label></div></fieldset>` : ''}
        <label>Description <textarea name="description" rows="3" ${dis}>${esc(p.description)}</textarea></label>
        <label>Nearby and included <span class="xs muted">one per line</span><textarea name="amenities" rows="3" ${dis}>${esc(p.amenities.join('\n'))}</textarea></label>
        <label>Directions <textarea name="directions" rows="2" ${dis}>${esc(p.directions)}</textarea></label>
        ${own ? '<div><button class="btn btn-sm">Save the terms</button></div>' : ''}
      </form></details>
    ${own && !p.single ? `<details class="card" id="stk-roads" style="margin-top:1rem"><summary><b>Roads and entrance</b> <span class="small muted">names, road reserves, building lines and the gate, on the map</span></summary>
      <p class="small muted" style="margin:.6rem 0">Plots stay as they are. A road whose reserve would take in part of a plot is refused, so buyers never see a plot that is partly road. Plots facing a named road say so on the site.</p>
      <div id="rd-tools"></div>
      <div id="rd-map" style="height:440px;border-radius:10px;overflow:hidden;border:1px solid var(--line);margin:.4rem 0"></div>
      <div id="rd-edit"></div><div id="rd-list"></div>
      <div class="row" style="gap:.5rem;margin-top:.6rem"><button class="btn btn-sm" id="rd-save">Save roads and entrance</button><span class="small muted" id="rd-state"></span></div>
    </details>` : ''}
    <div class="card" style="margin-top:1rem">
      <div class="spread" style="flex-wrap:wrap;gap:.5rem"><h3 style="margin:0">Units</h3>
        <div class="row" style="gap:.4rem;flex-wrap:wrap">
          <input type="search" id="stk-q" value="${esc(filter.q)}" placeholder="Unit number, type or title no." aria-label="Search units" style="width:14rem">
          <select id="stk-ftype" style="width:auto"><option value="">All types</option>${types.map((t) => `<option ${filter.type === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>
          <select id="stk-fstatus" style="width:auto"><option value="">Any status</option>${Object.entries({ available: 'Available', not_for_sale: 'Off sale', reserved: 'Reserved', sold: 'Sold', let: 'Let' }).map(([k, v]) => `<option value="${k}" ${filter.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
        </div></div>
      ${own ? `<form id="stk-bulk" class="stk-bulk">
        <span class="small"><b id="stk-count">0</b> selected (none = all shown)</span>
        <select name="by"><option value="pct">Raise or cut by %</option><option value="amount">Raise or cut by KES</option><option value="set">Set to KES</option></select>
        <input name="value" type="number" step="any" placeholder="e.g. 5 or -2" style="width:8rem" required>
        ${lets ? '<select name="field"><option value="price">Sale price</option><option value="rent_monthly">Monthly rent</option></select>' : ''}
        <select name="round"><option value="1000">Round to 1,000</option><option value="10000">Round to 10,000</option><option value="50000">Round to 50,000</option><option value="100">Round to 100</option></select>
        <button class="btn btn-sm">Preview</button></form><div id="stk-preview"></div>` : ''}
      <div style="overflow:auto"><table class="stk-units"><thead><tr>${own ? '<th><input type="checkbox" id="stk-all" aria-label="Select all"></th>' : ''}<th>Unit</th><th>Type and size</th><th>Price</th>${lets ? '<th>Rent / month</th>' : ''}<th>Status</th><th>Title no.</th>${own ? '<th></th>' : ''}</tr></thead>
      <tbody>${shown.map((u) => `<tr data-unit="${esc(u.id)}">
        ${own ? `<td><input type="checkbox" data-pick value="${esc(u.id)}" aria-label="Select ${esc(u.number)}"></td>` : ''}
        <td><b>${esc(u.number)}</b></td><td class="small">${esc(u.unit_type || '')}${u.unit_type && u.size_label ? ' · ' : ''}${esc(u.size_label)}</td>
        <td>${own && ['available', 'not_for_sale'].includes(u.status) && !u.in_deal ? `<input class="stk-num" data-f="price" type="number" min="0" value="${u.price}" aria-label="Price of ${esc(u.number)}">` : esc(kes(u.price))}</td>
        ${lets ? `<td>${own && ['available', 'not_for_sale'].includes(u.status) && !u.in_deal ? `<input class="stk-num" data-f="rent_monthly" type="number" min="0" value="${u.rent_monthly ?? ''}" placeholder="—" aria-label="Rent of ${esc(u.number)}">` : esc(u.rent_monthly == null ? '—' : kes(u.rent_monthly))}</td>` : ''}
        <td><span class="badge b-${esc(u.status)}">${esc(UNIT[u.status] || u.status)}</span>${u.in_deal ? ' <span class="xs muted">sale under way</span>' : ''}</td>
        <td>${own ? `<input data-f="title_no" value="${esc(u.title_no)}" style="width:9rem" aria-label="Title number of ${esc(u.number)}">` : esc(u.title_no)}</td>
        ${own ? `<td style="white-space:nowrap"><button class="btn btn-ghost btn-sm" data-photos>Photos${u.photos?.length ? ` (${u.photos.length})` : ''}</button>
          ${!u.in_deal && u.status === 'available' ? '<button class="btn btn-ghost btn-sm" data-off>Take off sale</button>' : !u.in_deal && u.status === 'not_for_sale' ? '<button class="btn btn-ghost btn-sm" data-on>Put on sale</button>' : ''}</td>` : ''}
      </tr>`).join('') || `<tr><td colspan="8" class="muted">No units match.</td></tr>`}</tbody></table></div>
      <div id="stk-photos"></div>
      ${own ? `<details style="margin-top:.8rem"><summary class="small"><b>Load a price list from a CSV</b></summary>
        <p class="small muted">Download the price list, change prices in Excel or Google Sheets, save as CSV and load it here. Units are matched by number. You see every change before it is made.</p>
        <input type="file" id="stk-file" accept=".csv,text/csv"><div id="stk-import"></div></details>` : ''}
    </div>`;

  $('stk-back').onclick = () => { clearTimeout(typing); renderStock(ctx, ''); };
  $('stk-csv').onclick = (e) => { e.preventDefault(); download(p); };
  $('stk-ftype').onchange = (e) => { filter.type = e.target.value; projectView(p); };
  $('stk-fstatus').onchange = (e) => { filter.status = e.target.value; projectView(p); };
  clearTimeout(typing);
  $('stk-q').oninput = (e) => {
    clearTimeout(typing);
    typing = setTimeout(() => { if (!e.target.isConnected) return; filter.q = e.target.value; projectView(p); const q = $('stk-q'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); }, 250);
  };
  if (!own) return;
  if ($('stk-roads')) $('stk-roads').ontoggle = (e) => e.target.open && mountRoads(p);

  $('stk-terms').onsubmit = async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    if (!team.length) delete body.agent_id;   // the team list didn't load: don't clear who has the leads
    if (p.single) {
      body.seller = { name: body.seller_name, phone: body.seller_phone, agreement: body.seller_agreement };
      delete body.seller_name; delete body.seller_phone; delete body.seller_agreement;
    }
    try {
      const r = await call(`/api/admin/projects/${encodeURIComponent(p.id)}`, { method: 'PATCH', body });
      toast(Object.keys(r.changed).length ? 'Saved' : 'Nothing changed', 'ok');
      renderStock(ctx, p.id);
    } catch (err) { toast(err.message, 'error'); }
  };
  // One unit at a time: saved when a field is left.
  ctx.body.querySelectorAll('tr[data-unit] input[data-f]').forEach((inp) => (inp.onchange = async () => {
    const id = inp.closest('tr').dataset.unit;
    try {
      await call(`/api/admin/units/${encodeURIComponent(id)}`, { method: 'PATCH', body: { [inp.dataset.f]: inp.value } });
      inp.classList.add('stk-saved');
      setTimeout(() => inp.classList.remove('stk-saved'), 1200);
    } catch (err) { toast(err.message, 'error'); }
  }));
  const setStatus = (status) => async (e) => {
    const id = e.target.closest('tr').dataset.unit;
    try {
      await call(`/api/admin/units/${encodeURIComponent(id)}`, { method: 'PATCH', body: { status } });
      renderStock(ctx, p.id);
    } catch (err) { toast(err.message, 'error'); }
  };
  ctx.body.querySelectorAll('[data-off]').forEach((b) => (b.onclick = setStatus('not_for_sale')));
  ctx.body.querySelectorAll('[data-on]').forEach((b) => (b.onclick = setStatus('available')));

  const picked = () => [...ctx.body.querySelectorAll('[data-pick]:checked')].map((x) => x.value);
  const count = () => ($('stk-count').textContent = picked().length);
  ctx.body.querySelectorAll('[data-pick]').forEach((x) => (x.onchange = count));
  $('stk-all').onchange = (e) => { ctx.body.querySelectorAll('[data-pick]').forEach((x) => (x.checked = e.target.checked)); count(); };
  $('stk-bulk').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const ids = picked().length ? picked() : shown.map((u) => u.id);
    const body = { which: { ids }, change: { by: f.by, value: Number(f.value), field: f.field || 'price', round: Number(f.round) } };
    try {
      const r = await call(`/api/admin/projects/${encodeURIComponent(p.id)}/prices`, { method: 'POST', body });
      if (!r.rows.length) { $('stk-preview').innerHTML = '<p class="small muted">No price would change.</p>'; return; }
      $('stk-preview').innerHTML = `<div class="alert alert-info small stk-box"><b>${r.rows.length} price${r.rows.length === 1 ? '' : 's'} will change.</b> Units already reserved or sold keep their price.
        <table style="margin:.4rem 0;width:auto">${r.rows.slice(0, 12).map((x) => `<tr><td>${esc(x.number)}</td><td>${esc(kes(x.from))}</td><td>→ <b>${esc(kes(x.to))}</b></td></tr>`).join('')}</table>
        ${r.rows.length > 12 ? `<p>…and ${r.rows.length - 12} more.</p>` : ''}
        <button class="btn btn-sm" id="stk-apply">Change ${r.rows.length} price${r.rows.length === 1 ? '' : 's'}</button> <button class="btn btn-ghost btn-sm" id="stk-cancel">Cancel</button></div>`;
      $('stk-cancel').onclick = () => ($('stk-preview').innerHTML = '');
      $('stk-apply').onclick = async () => {
        try {
          await call(`/api/admin/projects/${encodeURIComponent(p.id)}/prices`, { method: 'POST', body: { ...body, apply: true } });
          toast('Prices changed', 'ok');
          renderStock(ctx, p.id);
        } catch (err) { toast(err.message, 'error'); }
      };
    } catch (err) { toast(err.message, 'error'); }
  };
  ctx.body.querySelectorAll('[data-photos]').forEach((b) => (b.onclick = () => photoEditor(p, p.units.find((u) => u.id === b.closest('tr').dataset.unit))));
  $('stk-file').onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    if (file.size > 900_000) return toast('That CSV is too big: up to about 900 KB', 'error');
    const csv = await file.text();
    try {
      const r = await call(`/api/admin/projects/${encodeURIComponent(p.id)}/price-list`, { method: 'POST', body: { csv } });
      const fmt = (k, v) => (v == null || v === '' ? '—' : ['price', 'rent_monthly', 'nightly_rate'].includes(k) ? kes(v) : k === 'status' ? UNIT[v] || v : v);
      $('stk-import').innerHTML = `${r.problems.length ? `<div class="alert alert-bad small stk-box"><b>Fix these first:</b><ul>${r.problems.slice(0, 10).map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : ''}
        ${r.changes.length ? `<div class="alert alert-info small stk-box"><b>${r.changes.length} unit${r.changes.length === 1 ? '' : 's'} will change.</b>
          <table style="margin:.4rem 0">${r.changes.slice(0, 15).map((c) => `<tr><td>${esc(c.number)}</td><td>${Object.entries(c.diff).map(([k, d]) => `${esc(k.replace('_', ' '))}: ${esc(fmt(k, d.from))} → <b>${esc(fmt(k, d.to))}</b>`).join('<br>')}</td></tr>`).join('')}</table>
          ${r.changes.length > 15 ? `<p>…and ${r.changes.length - 15} more.</p>` : ''}
          ${r.problems.length ? '' : '<button class="btn btn-sm" id="stk-load">Make these changes</button>'}</div>` : '<p class="small muted">Nothing in the CSV differs from the site.</p>'}`;
      if ($('stk-load')) $('stk-load').onclick = async () => {
        try {
          await call(`/api/admin/projects/${encodeURIComponent(p.id)}/price-list`, { method: 'POST', body: { csv, apply: true } });
          toast('Price list loaded', 'ok');
          renderStock(ctx, p.id);
        } catch (err) { toast(err.message, 'error'); }
      };
    } catch (err) { toast(err.message, 'error'); }
  };
}

async function download(p) {
  try {
    const res = await fetch(`/api/admin/projects/${encodeURIComponent(p.id)}/price-list.csv`, { headers: { Authorization: `Bearer ${ctx.token()}` } });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Download failed');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await res.blob());
    a.download = `${p.id}-price-list.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } catch (err) { toast(err.message, 'error'); }
}

/** One property on its own: a house, a flat, a plot or a shop, listed for its owner or the company. */
function newListingForm() {
  $('stk-new').innerHTML = `<div class="card" style="margin-top:1rem"><h3>Add a listing</h3>
    <p class="small muted">One property on its own. It gets its own page and goes to Clik like any unit. Add photos and a walk-through from its page afterwards.</p>
    <form id="nl" class="vstack" style="gap:.6rem">
      <div class="grid2">
        <label>Title <input name="name" required maxlength="80" placeholder="3 bedroom house, Kitengela"></label>
        <label>What it is <select name="property_type"><option value="house">House</option><option value="apartment">Apartment</option><option value="plot">Plot of land</option><option value="shop">Shop</option><option value="office">Office</option><option value="warehouse">Warehouse</option></select></label>
        <label>Location <input name="location" required placeholder="e.g. Kitengela, off Namanga Road"></label>
        <label>County <input name="county" required></label>
        <label>Latitude <input name="lat" required inputmode="decimal" placeholder="-1.4741"></label>
        <label>Longitude <input name="lon" required inputmode="decimal" placeholder="36.9612"></label>
        <label>Bedrooms <input name="bedrooms" type="number" min="0" max="30"></label>
        <label>Lot size (m²) <input name="area_m2" type="number" min="5"></label>
        <label>Price to buy (KES) <input name="price" type="number" min="0" placeholder="Blank if only to let"></label>
        <label>Rent a month (KES) <input name="rent_monthly" type="number" min="0" placeholder="If to let"></label>
        <label>Rate a night (KES) <input name="nightly_rate" type="number" min="0" placeholder="If let by the night"></label>
        <label>Title no. <input name="title_no" maxlength="80"></label>
        <label>New leads go to <select name="agent_id"><option value="">Nobody yet</option>${team.map((u) => `<option value="${u.id}">${esc(u.name || u.email)}</option>`).join('')}</select></label>
      </div>
      <fieldset class="card card-quiet"><legend class="small"><b>Seller</b> <span class="xs muted">optional, private</span></legend>
        <div class="grid2"><label>Name <input name="seller_name"></label><label>Phone <input name="seller_phone"></label><label>Agency agreement ref. <input name="seller_agreement"></label></div></fieldset>
      <div class="row" style="gap:.4rem"><button class="btn btn-sm">Check it</button><span id="nl-msg" class="small"></span></div>
    </form></div>`;
  $('nl').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const blank = (v) => (v === '' ? undefined : v);
    const input = { source: 'single', name: f.name, property_type: f.property_type, location: f.location, county: f.county, lat: Number(f.lat), lon: Number(f.lon),
      bedrooms: blank(f.bedrooms), area_m2: blank(f.area_m2), price: blank(f.price), rent_monthly: blank(f.rent_monthly), nightly_rate: blank(f.nightly_rate),
      title_no: f.title_no, agent_id: blank(f.agent_id), seller: { name: f.seller_name, phone: f.seller_phone, agreement: f.seller_agreement } };
    try {
      const r = await call('/api/admin/projects', { method: 'POST', body: { ...input, preview: true } });
      $('nl-msg').innerHTML = `${esc(r.project.name)}${r.approximate ? ' <span class="xs muted">(lot drawn as a square round the pin)</span>' : ''}. <button type="button" class="btn btn-sm" id="nl-go">Add it</button>`;
      $('nl-go').onclick = async () => {
        try {
          const done = await call('/api/admin/projects', { method: 'POST', body: input });
          toast('Listing added', 'ok');
          renderStock(ctx, done.id);
        } catch (err) { toast(err.message, 'error'); }
      };
    } catch (err) { $('nl-msg').textContent = err.message; }
  };
}

/** The project's roads, boundary and entrance on the drawing map; plots are shown but stay put. */
let roadsCtl = null;
async function mountRoads(p) {
  if (roadsCtl?.projectId === p.id && document.body.contains($('rd-map').firstChild)) return;
  roadsCtl?.destroy?.();
  roadsCtl = null;
  $('rd-state').textContent = 'Loading the map…';
  try {
    const [pub, { mountDrawMap, roadFromRect }, { projector }] = await Promise.all([
      api(`/api/projects/${encodeURIComponent(p.id)}`), import('./drawmap.js'), import('./shapes.js')]);
    const pr = projector(pub.center_lat, pub.center_lon);
    // Projects set up before roads kept their lines have only the road surfaces: start from those.
    const roads = pub.roadLines?.length ? structuredClone(pub.roadLines) : (pub.roads || []).filter((x) => x.length === 4).map((x) => roadFromRect(x, pr));
    const value = { plots: pub.plots.map((u) => ({ number: u.number, polygon: u.polygon, floor: u.floor, price: u.price })), roads, boundary: structuredClone(pub.boundary || []), entrance: pub.entrance || null };
    const ctl = await mountDrawMap({
      mapEl: $('rd-map'), toolsEl: $('rd-tools'), listEl: $('rd-list'), editEl: $('rd-edit'),
      site: { lon: pub.center_lon, lat: pub.center_lat }, value, roadsOnly: true, newPlot: () => ({}),
      onChange: () => { $('rd-state').textContent = 'Not saved yet'; },
    });
    roadsCtl = { ...ctl, projectId: p.id };
    $('rd-state').textContent = pub.roadLines?.length ? '' : 'Roads drawn before were turned into lines: check their widths, name them, then save.';
    $('rd-save').onclick = async () => {
      if (value.boundary.length < 3) return toast('Draw the site boundary before saving: an estate needs one.', 'error');
      try {
        const r = await call(`/api/admin/projects/${encodeURIComponent(p.id)}/roads`, { method: 'PUT',
          body: { roads: value.roads.map(({ line, width, name, reserve, buildingLine }) => ({ line, width, name, reserve, buildingLine })), boundary: value.boundary.length >= 3 ? value.boundary : undefined, entrance: value.entrance } });
        $('rd-state').textContent = `Saved: ${r.roads} road${r.roads === 1 ? '' : 's'}${r.named ? `, ${r.named} named` : ''}${r.entrance ? ', the entrance' : ''}${r.frontages ? `; ${r.frontages} plot${r.frontages === 1 ? '' : 's'} now say which road they face` : ''}.`;
        toast('Roads saved');
      } catch (e) { toast(e.message, 'error'); }
    };
  } catch (e) {
    $('rd-state').textContent = e.message;
  }
}

function newProjectForm() {
  $('stk-new').innerHTML = `<div class="card" style="margin-top:1rem"><h3>Add a project or phase</h3>
    <p class="small muted">A new phase is a project of its own, e.g. "Acacia Ridge Phase 2", so it can have its own prices and terms.
      To draw plots on the map, use the sign-up map tool's layout, then load the surveyor's list here as a CSV.</p>
    <form id="np" class="vstack" style="gap:.6rem">
      <div class="grid2">
        <label>Name <input name="name" required maxlength="80"></label>
        <label>Kind <select name="kind"><option value="land">Land (plots)</option><option value="apartments">Apartments</option><option value="houses">Houses</option><option value="commercial">Commercial</option></select></label>
        <label>Location <input name="location" required placeholder="e.g. Kitengela, off Namanga Road"></label>
        <label>County <input name="county" required></label>
        <label>Latitude <input name="lat" required inputmode="decimal" placeholder="-1.4741"></label>
        <label>Longitude <input name="lon" required inputmode="decimal" placeholder="36.9612"></label>
      </div>
      <p class="xs muted" style="margin:0">Find the spot in Google Maps, press and hold, and copy the two numbers it shows.</p>
      <label>Selling <select name="status"><option value="for_sale">For sale now</option><option value="coming_soon">Coming soon</option></select></label>
      <label>Units, as a CSV <span class="xs muted">land, houses, commercial: number, size_label, area_m2, price · apartments: floor, unit, type, area_m2, price[, rent_monthly]</span>
        <input type="file" name="csvfile" accept=".csv,text/csv" required></label>
      <div class="row" style="gap:.4rem"><button class="btn btn-sm">Check it</button><span id="np-msg" class="small"></span></div>
    </form></div>`;
  $('np').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const input = { name: f.name, kind: f.kind, location: f.location, county: f.county, lat: Number(f.lat), lon: Number(f.lon), source: 'csv', csv: await f.csvfile.text(), status: f.status };
    try {
      const r = await call('/api/admin/projects', { method: 'POST', body: { ...input, preview: true } });
      $('np-msg').innerHTML = `${esc(r.project.name)}: <b>${r.units}</b> units. <button type="button" class="btn btn-sm" id="np-go">Add it</button>`;
      $('np-go').onclick = async () => {
        try {
          const done = await call('/api/admin/projects', { method: 'POST', body: input });
          toast(`Added with ${done.units} units`, 'ok');
          renderStock(ctx, done.id);
        } catch (err) { toast(err.message, 'error'); }
      };
    } catch (err) { $('np-msg').textContent = err.message; }
  };
}

// ---------- a unit's photos ----------
/** A photo at most 2048 px on its long side, as a JPEG: phones take 12 MP photos, and a listing doesn't need them. */
async function shrinkPhoto(file) {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, 2048 / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * k);
  canvas.height = Math.round(bmp.height * k);
  const g = canvas.getContext('2d');
  // JPEG has no transparency: a PNG's clear parts would come out black.
  g.fillStyle = '#fff';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  return new Promise((ok, no) => canvas.toBlob((b) => (b ? ok(b) : no(new Error(`${file.name} could not be read`))), 'image/jpeg', 0.85));
}

function photoEditor(p, u) {
  const list = (u.photos || []).map((x) => ({ ...x }));
  const box = $('stk-photos');
  const draw = () => {
    box.innerHTML = `<div class="card card-quiet" style="margin-top:.8rem"><div class="spread"><b>Photos of ${esc(u.number)}</b><span class="xs muted">${list.length} of 20 · the first is the cover</span></div>
      <div class="stk-photos">${list.map((x, i) => `<figure data-i="${i}"><img src="${esc(x.url)}" alt="">
        <input data-cap value="${esc(x.caption)}" placeholder="Caption, e.g. Kitchen" maxlength="120" aria-label="Caption of photo ${i + 1}">
        <div class="row" style="gap:.2rem">${i ? '<button type="button" class="btn btn-ghost btn-sm" data-up aria-label="Move earlier">←</button>' : ''}
          <button type="button" class="btn btn-ghost btn-sm" data-rm aria-label="Remove photo ${i + 1}">Remove</button></div></figure>`).join('') || '<p class="small muted">No photos yet.</p>'}</div>
      <div class="row" style="gap:.4rem;margin-top:.6rem"><label class="btn btn-ghost btn-sm">Add photos<input type="file" id="ph-add" accept="image/jpeg,image/png,image/webp" multiple hidden></label>
        <button type="button" class="btn btn-sm" id="ph-save">Save the photos</button><button type="button" class="btn btn-ghost btn-sm" id="ph-close">Close</button><span id="ph-msg" class="small"></span></div></div>`;
    box.querySelectorAll('figure').forEach((fig) => {
      const i = Number(fig.dataset.i);
      fig.querySelector('[data-cap]').oninput = (e) => (list[i].caption = e.target.value);
      fig.querySelector('[data-rm]').onclick = () => (list.splice(i, 1), draw());
      const up = fig.querySelector('[data-up]');
      if (up) up.onclick = () => ([list[i - 1], list[i]] = [list[i], list[i - 1]], draw());
    });
    $('ph-add').onchange = async (e) => {
      const files = [...e.target.files].slice(0, 20 - list.length);
      for (const [n, f] of files.entries()) {
        $('ph-msg').textContent = `Uploading ${n + 1} of ${files.length}…`;
        try {
          const blob = await shrinkPhoto(f);
          const res = await fetch('/api/admin/media', { method: 'POST', headers: { 'Content-Type': 'image/jpeg', Authorization: `Bearer ${ctx.token()}` }, body: blob });
          const out = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(out.error || `Upload failed (${res.status})`);
          if (!list.some((x) => x.url === out.url)) list.push({ url: out.url, caption: '' });
        } catch (err) { toast(`${f.name}: ${err.message}`, 'error'); }
      }
      draw();
    };
    $('ph-close').onclick = () => (box.innerHTML = '');
    $('ph-save').onclick = async () => {
      try {
        await call(`/api/admin/units/${encodeURIComponent(u.id)}`, { method: 'PATCH', body: { photos: list } });
        toast('Photos saved', 'ok');
        renderStock(ctx, p.id);
      } catch (err) { toast(err.message, 'error'); }
    };
  };
  draw();
  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
