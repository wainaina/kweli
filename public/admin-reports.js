// Staff portal: Reports. Leads, sales and collections month by month (all projects or one), and CSV
// downloads for Excel. Downloads hold customers' contact details, so only owners get them.
import { api, esc, kes, toast } from './common.js';

let ctx = null;
const call = (path, opts = {}) => api(path, { ...opts, token: ctx.token() });
const MONTH = (m) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-KE', { month: 'short', year: '2-digit', timeZone: 'UTC' });
const EXPORTS = [
  ['deals', 'Deals', 'Every lead and sale: stage, price, paid, balance, overdue, where it came from'],
  ['payments', 'Payments', 'Every payment with its M-Pesa or bank receipt'],
  ['arrears', 'Arrears', 'Buyers behind on their plan, most overdue first'],
  ['customers', 'Customers', 'Names and contacts, deals and total paid'],
  ['monthly', 'Monthly by project', 'The month-by-month table, for each project'],
  ['agents', 'Team and commission', 'Leads, sales and commission per person, last 12 months'],
];

export async function renderReports(c, months = 12, project = '') {
  ctx = c;
  const [r, ag] = await Promise.all([call(`/api/admin/reports?months=${months}`), call(`/api/admin/reports/agents?months=${months}`)]);
  const rows = project ? r.projects.find((p) => p.id === project)?.rows || r.total : r.total;
  const sum = (k) => rows.reduce((s, x) => s + x[k], 0);
  const max = Math.max(1, ...rows.map((x) => x.collected));
  ctx.note(`Last ${months} months`);
  ctx.body.innerHTML = `
    <div class="row" style="gap:.5rem;margin-bottom:.8rem;flex-wrap:wrap">
      <select id="rp-project" style="width:auto"><option value="">All projects</option>${r.projects.map((p) => `<option value="${esc(p.id)}" ${p.id === project ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select>
      <select id="rp-months" style="width:auto">${[3, 6, 12, 24].map((m) => `<option value="${m}" ${m === months ? 'selected' : ''}>Last ${m} months</option>`).join('')}</select>
    </div>
    <div class="kpis">
      <div class="card kpi"><b>${sum('leads')}</b><span>Leads</span></div>
      <div class="card kpi"><b>${sum('sales')}</b><span>Sales (reserved)</span></div>
      <div class="card kpi"><b>${esc(kes(sum('sold')))}</b><span>Value sold</span></div>
      <div class="card kpi"><b>${esc(kes(sum('collected')))}</b><span>Collected</span></div>
    </div>
    <div class="card" style="margin-top:1rem;overflow:auto"><h3>Month by month</h3>
      <table class="rp-table"><thead><tr><th>Month</th><th>Leads</th><th>Sales</th><th>Value sold</th><th>Collected</th><th style="width:30%"></th></tr></thead><tbody>
      ${rows.slice().reverse().map((x) => `<tr><td>${esc(MONTH(x.month))}</td><td>${x.leads}</td><td>${x.sales}</td><td>${esc(kes(x.sold))}</td><td><b>${esc(kes(x.collected))}</b></td>
        <td><span class="rp-bar" style="width:${Math.round((x.collected / max) * 100)}%" aria-hidden="true"></span></td></tr>`).join('')}
      </tbody></table>
      <p class="xs muted">A sale counts in the month its booking fee was paid. Collected is every successful payment that month, booking fees and deposits included.</p></div>
    <div class="card" style="margin-top:1rem;overflow:auto"><h3>Team</h3>
      <table class="rp-table"><thead><tr><th>Person</th><th>Leads looked after</th><th>Sales</th><th>Value sold</th><th>Commission rate</th><th>Commission</th></tr></thead><tbody>
      ${ag.people.map((p) => `<tr><td>${esc(p.name)}</td><td>${p.leads}</td><td>${p.sales}</td><td>${esc(kes(p.sold))}</td>
        <td>${ctx.isOwner() ? `<input class="stk-num" type="number" min="0" max="20" step="0.25" value="${p.rate}" data-rate="${p.id}" aria-label="Commission % for ${esc(p.name)}" style="width:5.5rem"> %` : `${p.rate}%`}</td>
        <td><b>${esc(kes(p.commission))}</b></td></tr>`).join('')}
      <tr class="muted"><td>Not assigned</td><td>${ag.unassigned.leads}</td><td>${ag.unassigned.sales}</td><td colspan="3"></td></tr></tbody></table>
      <p class="xs muted">Leads count for whoever looks after them now; a sale counts for whoever looked after it when it was reserved (an owner can move it). Commission is the rate on the price of each sale once its deposit is paid. These figures cover all projects.</p></div>
    <div class="card" style="margin-top:1rem"><h3>Download for Excel</h3>
      ${ctx.isOwner() ? `<div class="rp-dl">${EXPORTS.map(([k, label, note]) => `<div><button class="btn btn-ghost btn-sm" data-dl="${k}">${esc(label)} (CSV)</button><div class="xs muted">${esc(note)}</div></div>`).join('')}</div>`
        : '<p class="small muted">Downloads include customers\' phone numbers, so only an owner can make them.</p>'}
    </div>`;
  ctx.body.querySelectorAll('[data-rate]').forEach((i) => (i.onchange = async () => {
    try {
      await call(`/api/admin/staff/${i.dataset.rate}/commission`, { method: 'PUT', body: { rate: i.value } });
      toast('Commission rate saved', 'ok');
      renderReports(ctx, months, project);
    } catch (e) { toast(e.message, 'error'); }
  }));
  document.getElementById('rp-project').onchange = (e) => renderReports(ctx, months, e.target.value);
  document.getElementById('rp-months').onchange = (e) => renderReports(ctx, Number(e.target.value), project);
  ctx.body.querySelectorAll('[data-dl]').forEach((b) => (b.onclick = async () => {
    try {
      const res = await fetch(`/api/admin/exports/${b.dataset.dl}.csv`, { headers: { Authorization: `Bearer ${ctx.token()}` } });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Download failed');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(await res.blob());
      a.download = (res.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/)?.[1] || `${b.dataset.dl}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch (e) { toast(e.message, 'error'); }
  }));
}
