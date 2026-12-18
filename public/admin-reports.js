// Staff portal: Reports. Everything can be seen for all property or one type (land, apartments, houses,
// commercial) and one project: sales and collections, money expected and overdue, stock, where leads come
// from, lettings, the team, a printable monthly summary and CSV downloads (owners only: they hold contacts).
import { api, esc, kes, toast, openDocument } from './common.js';

let ctx = null;
const call = (path, opts = {}) => api(path, { ...opts, token: ctx.token() });
const MONTH = (m) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-KE', { month: 'short', year: '2-digit', timeZone: 'UTC' });
const LONG = (m) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-KE', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const short = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}bn` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}m` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)));
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
const EXPORTS = [
  ['deals', 'Deals', 'Every lead and sale: stage, price, paid, balance, overdue, where it came from'],
  ['payments', 'Payments', 'Every payment with its M-Pesa or bank receipt'],
  ['arrears', 'Arrears', 'Buyers behind on their plan, most overdue first'],
  ['customers', 'Customers', 'Names and contacts, deals and total paid'],
  ['monthly', 'Monthly by project', 'The month-by-month table, for each project'],
  ['agents', 'Team and commission', 'Leads, sales and commission per person, last 12 months'],
];
const VIEWS = [['sales', 'Sales'], ['money', 'Money expected'], ['stock', 'Stock'], ['leads', 'Leads and sources'], ['lettings', 'Lettings'], ['team', 'Team'], ['downloads', 'Downloads']];
const state = { months: 12, type: '', project: '', view: 'sales' };

/** Up or down on the period before, in words. */
function change(now, then) {
  if (!then && !now) return '<span class="xs muted">No change</span>';
  if (!then) return '<span class="xs muted">None in the period before</span>';
  const d = Math.round(((now - then) / then) * 100);
  if (d === 0) return '<span class="xs muted">Same as the period before</span>';
  return `<span class="xs ${d > 0 ? 'rp-up' : 'rp-down'}">${d > 0 ? '▲' : '▼'} ${Math.abs(d)}% on the period before</span>`;
}

/** Bars for each month: value sold, and money in (buyers plus rent). */
function chart(rows) {
  const w = 720, h = 190, pad = 26, n = rows.length;
  const max = Math.max(1, ...rows.map((r) => Math.max(r.sold, r.collected + r.rent)));
  const step = (w - pad) / n;
  const bw = Math.max(3, Math.min(22, (step - 8) / 2));
  const y = (v) => h - 22 - (Math.max(0, v) / max) * (h - 40);
  const bars = rows.map((r, i) => {
    const x = pad + i * step + (step - bw * 2 - 2) / 2;
    const inn = r.collected + r.rent;
    return `<g><title>${esc(LONG(r.month))}: sold ${esc(kes(r.sold))}, money in ${esc(kes(inn))}</title>
      <rect x="${x}" y="${y(r.sold)}" width="${bw}" height="${h - 22 - y(r.sold)}" rx="2" class="rp-c-sold"/>
      <rect x="${x + bw + 2}" y="${y(inn)}" width="${bw}" height="${h - 22 - y(inn)}" rx="2" class="rp-c-in"/>
      ${n <= 12 || i % 2 === 0 ? `<text x="${x + bw}" y="${h - 6}" text-anchor="middle">${esc(MONTH(r.month))}</text>` : ''}</g>`;
  }).join('');
  return `<svg viewBox="0 0 ${w} ${h}" class="rp-chart" role="img" aria-label="Value sold and money in, month by month">
    <line x1="${pad}" x2="${w}" y1="${h - 22}" y2="${h - 22}" class="rp-axis"/>
    <text x="0" y="${y(max) + 4}">${short(max)}</text><text x="0" y="${h - 22}">0</text>${bars}</svg>
    <div class="rp-legend xs"><span><i class="rp-c-sold"></i>Value sold</span><span><i class="rp-c-in"></i>Money in (buyers after refunds, plus rent)</span></div>`;
}

const table = (head, body, foot = '') => `<table class="rp-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody>${foot}</table>`;

function salesView(o) {
  const rows = o.rows.filter((r) => r.leads || r.sales || r.collected || r.rent);
  const quiet = o.rows.length - rows.length;
  const quietAll = !o.rows.some((r) => r.sold || r.collected || r.rent);
  return `<div class="card">${quietAll ? '<div class="empty"><h3>No sales or money in yet</h3><p class="muted">The chart fills in month by month as buyers reserve and pay, and tenants pay rent.</p></div>' : chart(o.rows)}</div>
    <div class="card" style="margin-top:1rem;overflow:auto"><h3>Month by month</h3>
    ${rows.length ? table('<th>Month</th><th>Leads</th><th>Sales</th><th>Value sold</th><th>Collected</th><th>Rent</th>',
      rows.slice().reverse().map((x) => `<tr><td>${esc(LONG(x.month))}</td><td>${x.leads}</td><td>${x.sales}</td><td>${esc(kes(x.sold))}</td><td><b>${esc(kes(x.collected))}</b></td><td>${esc(kes(x.rent))}</td></tr>`).join(''))
      : '<p class="small muted">Nothing happened in this period yet.</p>'}
    ${quiet && rows.length ? `<p class="xs muted">${quiet} month${quiet === 1 ? '' : 's'} with nothing in ${quiet === 1 ? 'it' : 'them'} not shown.</p>` : ''}
    <p class="xs muted">A sale counts in the month its booking fee was paid. Collected is every successful payment from buyers that month, after refunds. Rent is what tenants paid.</p></div>`;
}

function moneyView(o) {
  const e = o.expected;
  const max = Math.max(1, ...e.months.map((m) => m.sales + m.rent));
  const total = e.months.reduce((s, m) => s + m.sales + m.rent, 0);
  return `<div class="rp-two">
    <div class="card" style="overflow:auto"><h3>Expected in the next 6 months</h3>
      ${table('<th>Month</th><th>From buyers</th><th>Rent</th><th>Total</th><th style="width:18%"></th>',
        e.months.map((m) => `<tr><td>${esc(LONG(m.month))}</td><td>${esc(kes(m.sales))}</td><td>${esc(kes(m.rent))}</td><td><b>${esc(kes(m.sales + m.rent))}</b></td>
          <td><span class="rp-bar" style="width:${pct(m.sales + m.rent, max)}%" aria-hidden="true"></span></td></tr>`).join(''),
        `<tfoot><tr><th>6 months</th><th></th><th></th><th>${esc(kes(total))}</th><th></th></tr></tfoot>`)}
      <p class="xs muted">What payment plans and rent say falls due and isn't paid yet (this month counts only what's still to come). Overdue money is shown separately.</p></div>
    <div class="card" style="overflow:auto"><h3>Overdue now: ${esc(kes(e.overdue))}</h3>
      ${table('<th>Late by</th><th>Buyers</th><th>Rent</th><th>People</th>',
        e.aging.map((a, i) => `<tr class="${i === 3 && (a.sales || a.rent) ? 'rp-bad' : ''}"><td>${esc(a.label)}</td><td>${esc(kes(a.sales))}</td><td>${esc(kes(a.rent))}</td><td>${a.people}</td></tr>`).join(''))}
      <p class="xs muted">Each person is counted once, by their oldest unpaid amount.</p>
      ${o.owing.length ? `<h3 style="margin-top:1rem">Largest amounts overdue</h3>${table('<th>Who</th><th>What</th><th>Overdue</th><th>Oldest</th>',
        o.owing.map((w) => `<tr><td>${esc(w.name)}${w.ref ? `<div class="xs muted">${esc(w.ref)}</div>` : ''}</td><td class="small">${w.kind === 'rent' ? 'Rent' : 'Purchase'} · ${esc(w.project)}${w.unit ? ` · ${esc(w.unit)}` : ''}</td>
          <td><b>${esc(kes(w.amount))}</b></td><td>${w.days} days</td></tr>`).join(''))}` : '<p class="small muted">No one is behind.</p>'}</div></div>`;
}

function stockView(o) {
  if (!o.stock.length) return '<div class="card muted">No projects of this type yet.</div>';
  const t = o.stock.reduce((s, p) => ({ forSale: s.forSale + p.forSale, available: s.available + p.available, held: s.held + p.held, sold: s.sold + p.sold, value: s.value + p.unsoldValue }), { forSale: 0, available: 0, held: 0, sold: 0, value: 0 });
  return `<div class="card" style="overflow:auto"><h3>Stock</h3>
    ${table('<th>Project</th><th>Type</th><th>Available</th><th>Reserved</th><th>Sold</th><th style="width:16%">Progress</th><th>Unsold value</th><th>Sales a month</th><th>Stock left</th>',
      o.stock.map((p) => `<tr><td>${esc(p.name)}${p.off ? `<div class="xs muted">${p.off} off sale</div>` : ''}</td><td>${esc(p.typeLabel)}</td>
        <td>${p.available} of ${p.forSale}</td><td>${p.held}</td><td>${p.sold}</td>
        <td><div class="rp-stack" role="img" aria-label="${pct(p.sold, p.forSale)}% sold, ${pct(p.held, p.forSale)}% reserved"><span class="rp-s-sold" style="width:${pct(p.sold, p.forSale)}%"></span><span class="rp-s-held" style="width:${pct(p.held, p.forSale)}%"></span></div><span class="xs muted">${pct(p.sold, p.forSale)}% sold</span></td>
        <td>${esc(kes(p.unsoldValue))}</td><td>${p.salesPerMonth}</td>
        <td>${p.monthsLeft == null ? (p.available ? '<span class="xs muted">No sales lately</span>' : 'Sold out') : `${p.monthsLeft} months`}</td></tr>`).join(''),
      `<tfoot><tr><th>All</th><th></th><th>${t.available} of ${t.forSale}</th><th>${t.held}</th><th>${t.sold}</th><th></th><th>${esc(kes(t.value))}</th><th></th><th></th></tr></tfoot>`)}
    <p class="xs muted">Units for sale, including units with a rent that aren't let now (those also appear under Lettings). Sales a month is the average of the last 3 months; stock left is how long the available units would last at that pace.</p></div>`;
}

function leadsView(o) {
  const s = o.sources;
  return `<div class="card" style="overflow:auto"><h3>Where leads came from</h3>
    ${s.length ? table('<th>Source</th><th>Leads</th><th>Visited</th><th>Reserved</th><th>Deposit paid</th><th>Became a sale</th><th>Value</th><th>Lost</th>',
      s.map((x) => `<tr><td>${esc(x.source)}</td><td>${x.leads}</td><td>${x.visits}</td><td>${x.reserved}</td><td>${x.deposit}</td>
        <td><b>${pct(x.deposit, x.leads)}%</b></td><td>${esc(kes(x.sold))}</td><td>${x.lost}</td></tr>`).join(''))
      : '<p class="small muted">No new leads in this period.</p>'}
    <p class="xs muted">Leads that came in during the period, followed to where they are now. The source is the ad or share link they came from, otherwise how they reached you. "Became a sale" means they paid the deposit.</p></div>
    <div class="card" style="margin-top:1rem"><h3>Why leads were lost</h3>
    ${o.lost.length ? table('<th>Reason</th><th>Leads</th>', o.lost.map((l) => `<tr><td>${esc(l.reason)}</td><td>${l.n}</td></tr>`).join('')) : '<p class="small muted">No lost leads in this period.</p>'}</div>`;
}

function lettingsView(o) {
  const l = o.lettings;
  if (!l.units) return '<div class="card muted">No units to let in this selection. Set a monthly rent on a unit to let it.</div>';
  const charged = l.months.reduce((s, m) => s + m.charged, 0);
  const got = l.months.reduce((s, m) => s + m.collected, 0);
  const rows = l.months.filter((m) => m.charged || m.collected);
  return `<div class="kpis rp-kpis">
      <div class="card kpi"><b>${pct(l.let, l.units)}%</b><span>Let (${l.let} of ${l.units} units)</span></div>
      <div class="card kpi"><b>${esc(kes(l.rentRoll))}</b><span>Rent a month (current tenancies)</span></div>
      <div class="card kpi"><b>${charged ? `${pct(got, charged)}%` : '—'}</b><span>Of rent due collected, this period</span></div>
      <div class="card kpi"><b>${esc(kes(o.expected.aging.reduce((s, a) => s + a.rent, 0)))}</b><span>Rent overdue now</span></div></div>
    <div class="card" style="margin-top:1rem;overflow:auto"><h3>Rent month by month</h3>
    ${rows.length ? table('<th>Month</th><th>Rent due</th><th>Collected</th><th>Collected of due</th>',
      rows.slice().reverse().map((m) => `<tr><td>${esc(LONG(m.month))}</td><td>${esc(kes(m.charged))}</td><td>${esc(kes(m.collected))}</td><td>${m.charged ? `${pct(m.collected, m.charged)}%` : '—'}</td></tr>`).join(''))
      : '<p class="small muted">No rent due or paid in this period.</p>'}
    <p class="xs muted">Rent due is the rent for that month; collected is what tenants paid that month (it may cover other months). Tenants who owe most are under Money expected.</p></div>`;
}

function teamView(ag) {
  return `<div class="card" style="overflow:auto"><h3>Team</h3>
    ${table('<th>Person</th><th>Leads looked after</th><th>Sales</th><th>Value sold</th><th>Commission rate</th><th>Commission</th>',
      ag.people.map((p) => `<tr><td>${esc(p.name)}</td><td>${p.leads}</td><td>${p.sales}</td><td>${esc(kes(p.sold))}</td>
        <td>${ctx.isOwner() ? `<input class="stk-num" type="number" min="0" max="20" step="0.25" value="${p.rate}" data-rate="${p.id}" aria-label="Commission % for ${esc(p.name)}" style="width:5rem;padding:.25rem .4rem"> %` : `${p.rate}%`}</td>
        <td><b>${esc(kes(p.commission))}</b></td></tr>`).join('') +
      `<tr class="muted"><td>Not assigned</td><td>${ag.unassigned.leads}</td><td>${ag.unassigned.sales}</td><td colspan="3"></td></tr>`)}
    <p class="xs muted">Leads count for whoever looks after them now; a sale counts for whoever looked after it when it was reserved (an owner can move it). Commission is the rate on the price of each sale once its deposit is paid. The type and project picked above apply here too.</p></div>`;
}

const downloadsView = () => `<div class="card"><h3>Download for Excel</h3>
  ${ctx.isOwner() ? `<div class="rp-dl">${EXPORTS.map(([k, label, note]) => `<div><button class="btn btn-ghost btn-sm" data-dl="${k}">${esc(label)} (CSV)</button><div class="xs muted">${esc(note)}</div></div>`).join('')}</div>
    <p class="xs muted">Downloads cover all property types and projects.</p>`
    : '<p class="small muted">Downloads include customers\' phone numbers, so only an owner can make them.</p>'}</div>`;

export async function renderReports(c, opts = {}) {
  ctx = c;
  Object.assign(state, opts);
  const q = `months=${state.months}&type=${encodeURIComponent(state.type)}&project=${encodeURIComponent(state.project)}`;
  const [o, ag] = await Promise.all([call(`/api/admin/reports/overview?${q}`), call(`/api/admin/reports/agents?${q}`)]);
  const t = o.totals, b = o.before;
  const typeName = o.types.find((x) => x.id === state.type)?.label;
  ctx.note(`${typeName || 'All property'} · last ${state.months} months`);
  const view = { sales: () => salesView(o), money: () => moneyView(o), stock: () => stockView(o), leads: () => leadsView(o), lettings: () => lettingsView(o), team: () => teamView(ag), downloads: downloadsView }[state.view] || (() => salesView(o));
  ctx.body.innerHTML = `<p class="xs muted" style="margin:-.4rem 0 .6rem">Changes compare with the ${state.months} months before.</p>
    <div class="row rp-filters">
      ${o.types.length > 1 ? `<div class="seg" role="group" aria-label="Property type">${[['', 'All property'], ...o.types.map((x) => [x.id, x.label])].map(([id, l]) => `<button data-type="${id}" aria-pressed="${state.type === id}">${esc(l)}</button>`).join('')}</div>` : ''}
      <select id="rp-project" style="width:auto;max-width:100%" aria-label="Project"><option value="">All ${typeName ? `${esc(typeName.toLowerCase())} projects` : 'projects'}</option>${o.projects.map((p) => `<option value="${esc(p.id)}" ${p.id === state.project ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select>
      <select id="rp-months" style="width:auto" aria-label="Period">${[3, 6, 12, 24].map((m) => `<option value="${m}" ${m === state.months ? 'selected' : ''}>Last ${m} months</option>`).join('')}</select>
      <button class="btn btn-ghost btn-sm" id="rp-print" style="margin-left:auto" title="Last month, for ${esc(typeName || 'all property')}">Last month's summary (print or PDF)</button>
    </div>
    <div class="kpis rp-kpis">
      <div class="card kpi"><b>${t.leads}</b><span>Leads</span>${change(t.leads, b.leads)}</div>
      <div class="card kpi"><b>${t.sales}</b><span>Sales (reserved)</span>${change(t.sales, b.sales)}</div>
      <div class="card kpi"><b>${esc(kes(t.sold))}</b><span>Value sold</span>${change(t.sold, b.sold)}</div>
      <div class="card kpi"><b>${esc(kes(t.collected))}</b><span>Collected from buyers (after refunds)</span>${change(t.collected, b.collected)}</div>
      <div class="card kpi"><b>${esc(kes(t.rent))}</b><span>Rent collected</span>${change(t.rent, b.rent)}</div>
      <div class="card kpi ${o.expected.overdue ? 'rp-kpi-bad' : ''}"><b>${esc(kes(o.expected.overdue))}</b><span>Overdue now</span><span class="xs muted">Buyers and tenants</span></div>
    </div>
    ${!state.type && !state.project && o.byType.length > 1 ? `<div class="card" style="margin-top:1rem;overflow:auto"><h3>By property type</h3>
      ${table('<th>Type</th><th>Projects</th><th>Leads</th><th>Sales</th><th>Value sold</th><th>Collected</th><th>Rent</th><th>Overdue</th><th>Unsold stock</th>',
        o.byType.map((x) => `<tr class="rp-link" data-type="${x.type}" tabindex="0"><td><b>${esc(x.label)}</b></td><td>${x.projects}</td><td>${x.leads}</td><td>${x.sales}</td><td>${esc(kes(x.sold))}</td><td>${esc(kes(x.collected))}</td><td>${esc(kes(x.rent))}</td>
          <td>${x.overdue ? `<b class="st-overdue">${esc(kes(x.overdue))}</b>` : esc(kes(0))}</td><td>${x.available} unit${x.available === 1 ? '' : 's'} · ${esc(kes(x.unsoldValue))}</td></tr>`).join(''))}
      <p class="xs muted">Pick a type to see every report for it alone. Figures for the period chosen above; overdue and stock are as of now.</p></div>` : ''}
    <div class="tabs" role="tablist" style="margin-top:1rem">${VIEWS.map(([k, l]) => `<button role="tab" data-view="${k}" aria-selected="${state.view === k}">${l}</button>`).join('')}</div>
    <div id="rp-view">${view()}</div>`;

  const go = (o2) => renderReports(ctx, o2).catch((e) => toast(e.message, 'error'));
  ctx.body.querySelectorAll('[data-type]').forEach((el) => {
    el.onclick = () => go({ type: el.dataset.type, project: '' });
    if (el.tagName === 'TR') el.onkeydown = (e) => { if (e.key === 'Enter') el.onclick(); };
  });
  ctx.body.querySelectorAll('[data-view]').forEach((el) => (el.onclick = () => go({ view: el.dataset.view })));
  document.getElementById('rp-project').onchange = (e) => go({ project: e.target.value });
  document.getElementById('rp-months').onchange = (e) => go({ months: Number(e.target.value) });
  document.getElementById('rp-print').onclick = () => openDocument(`/api/admin/reports/summary?type=${encodeURIComponent(state.type)}&project=${encodeURIComponent(state.project)}`, { headers: { Authorization: `Bearer ${ctx.token()}` } }).catch((e) => toast(e.message, 'error'));
  ctx.body.querySelectorAll('[data-rate]').forEach((i) => (i.onchange = async () => {
    try {
      await call(`/api/admin/staff/${i.dataset.rate}/commission`, { method: 'PUT', body: { rate: i.value } });
      toast('Commission rate saved', 'ok');
      go({});
    } catch (e) { toast(e.message, 'error'); }
  }));
  ctx.body.querySelectorAll('[data-dl]').forEach((btn) => (btn.onclick = async () => {
    try {
      const res = await fetch(`/api/admin/exports/${btn.dataset.dl}.csv`, { headers: { Authorization: `Bearer ${ctx.token()}` } });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Download failed');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(await res.blob());
      a.download = (res.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/)?.[1] || `${btn.dataset.dl}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch (e) { toast(e.message, 'error'); }
  }));
}
