import { api, esc, kes, date, planLabel, loadBrand, toast } from './common.js';

const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem('pv-admin') || '';
let tab = 'pipeline';
let data = null;

const call = (path, opts = {}) =>
  api(path, { ...opts, token }).catch((e) => {
    if (e.status === 401) {
      sessionStorage.removeItem('pv-admin');
      token = '';
      login('Wrong password');
    }
    throw e;
  });

function login(error = '') {
  $('logout').hidden = true;
  $('page').innerHTML = `
    <div class="card" style="max-width:380px;margin:3rem auto">
      <h2>Staff sign in</h2>
      <form id="login"><label for="pw">Password</label><input id="pw" type="password" required autocomplete="current-password" />
      <div class="error" role="alert">${esc(error)}</div><button class="btn btn-block">Sign in</button></form>
    </div>`;
  $('login').onsubmit = (e) => {
    e.preventDefault();
    token = $('pw').value;
    sessionStorage.setItem('pv-admin', token);
    load();
  };
}

async function load() {
  data = await call('/api/admin/pipeline');
  $('logout').hidden = false;
  render();
}

function kpis() {
  const plots = Object.fromEntries(data.plots.map((p) => [p.status, p]));
  const open = data.deals.filter((d) => ['reserved', 'deposit_paid'].includes(d.stage));
  const receivable = open.reduce((s, d) => s + (d.price + d.title_fee - d.paid), 0);
  const arrears = data.deals.reduce((s, d) => s + (d.arrears || 0), 0);
  const leads = data.deals.filter((d) => ['visit_booked', 'visited'].includes(d.stage)).length;
  return `<div class="kpis">
    <div class="card kpi"><b>${(plots.available?.n || 0)}</b><span>Plots and apartments available (${esc(kes(plots.available?.v))})</span></div>
    <div class="card kpi"><b>${(plots.reserved?.n || 0) + (plots.held?.n || 0)}</b><span>Reserved</span></div>
    <div class="card kpi"><b>${plots.sold?.n || 0}</b><span>Sold</span></div>
    <div class="card kpi"><b>${leads}</b><span>Open leads (site visits)</span></div>
    <div class="card kpi"><b>${esc(kes(data.collected30))}</b><span>Collected, last 30 days</span></div>
    <div class="card kpi"><b>${esc(kes(receivable))}</b><span>Still to collect on open sales</span></div>
    <div class="card kpi"><b style="color:${arrears ? 'var(--bad)' : 'inherit'}">${esc(kes(arrears))}</b><span>Overdue instalments</span></div>
  </div>`;
}

function render() {
  $('page').innerHTML = `
    ${data.mpesaMode === 'simulate' ? '<p class="banner" style="border-radius:8px">M-Pesa is in simulation mode: payments are not real.</p>' : ''}
    ${kpis()}
    <div class="tabs" role="tablist">
      <button class="btn btn-ghost btn-sm" role="tab" aria-selected="${tab === 'pipeline'}" data-tab="pipeline">Pipeline</button>
      <button class="btn btn-ghost btn-sm" role="tab" aria-selected="${tab === 'visits'}" data-tab="visits">Site visits</button>
      <button class="btn btn-ghost btn-sm" role="tab" aria-selected="${tab === 'arrears'}" data-tab="arrears">Arrears</button>
      <button class="btn btn-ghost btn-sm" id="refresh" style="margin-left:auto">Refresh</button>
    </div>
    <div id="tabbody"></div>`;
  document.querySelectorAll('[data-tab]').forEach((b) => (b.onclick = () => ((tab = b.dataset.tab), render())));
  $('refresh').onclick = () => load();
  if (tab === 'pipeline') renderBoard();
  else if (tab === 'visits') renderVisits();
  else renderArrears();
}

function card(d) {
  return `<button class="deal" data-deal="${d.id}">
    <div class="spread"><span class="who">${esc(d.customer)}</span><span class="small muted">${esc(d.ref)}</span></div>
    <div class="small muted">${esc(d.project)}${d.plot ? ` · ${esc(d.plot)}` : ''}</div>
    ${d.price ? `<div class="small">${esc(kes(d.paid))} / ${esc(kes(d.price + d.title_fee))} · ${esc(planLabel(d.plan_months))}</div>` : ''}
    ${d.visit_date && !d.plot ? `<div class="small">Visit ${esc(date(d.visit_date))}</div>` : ''}
    ${d.stage === 'reserved' ? `<div class="small">Deposit due ${esc(date(d.reserved_until))}</div>` : ''}
    ${d.arrears ? `<div class="arrears">${esc(kes(d.arrears))} overdue</div>` : ''}
    ${d.stage === 'lost' ? `<div class="small muted">${esc(d.lost_reason)}</div>` : ''}
  </button>`;
}

function renderBoard() {
  $('tabbody').innerHTML = `<div class="board">${data.stages
    .map((s) => {
      const ds = data.deals.filter((d) => d.stage === s.id);
      return `<section class="col" aria-label="${esc(s.label)}"><h4><span>${esc(s.label)}</span><span>${ds.length}</span></h4>${ds.map(card).join('')}</section>`;
    })
    .join('')}</div>`;
  document.querySelectorAll('[data-deal]').forEach((b) => (b.onclick = () => openDeal(b.dataset.deal)));
}

async function renderVisits() {
  const visits = await call('/api/admin/site-visits');
  $('tabbody').innerHTML = `<div class="card"><table>
    <thead><tr><th>Date</th><th>Pickup</th><th>Name</th><th>Phone</th><th>Estate</th><th>Status</th><th></th></tr></thead>
    <tbody>${visits.length ? visits.map((v) => `<tr><td>${esc(date(v.visit_date))}</td><td>${esc(v.pickup)}</td><td>${esc(v.name)}</td>
      <td><a href="tel:+${esc(v.phone)}">+${esc(v.phone)}</a></td><td>${esc(v.project)}</td><td>${esc(v.status)}</td>
      <td><button class="btn btn-ghost btn-sm" data-deal="${v.deal_id}">Open</button></td></tr>`).join('') : '<tr><td colspan="7" class="muted">No visits booked</td></tr>'}</tbody></table></div>`;
  document.querySelectorAll('[data-deal]').forEach((b) => (b.onclick = () => openDeal(b.dataset.deal)));
}

function renderArrears() {
  const rows = data.deals.filter((d) => d.arrears > 0).sort((a, b) => b.arrears - a.arrears);
  $('tabbody').innerHTML = `<div class="card"><table>
    <thead><tr><th>Buyer</th><th>Phone</th><th>Unit</th><th class="num">Overdue</th><th class="num">Paid</th><th></th></tr></thead>
    <tbody>${rows.length ? rows.map((d) => `<tr><td>${esc(d.customer)}</td><td><a href="tel:+${esc(d.phone)}">+${esc(d.phone)}</a></td><td>${esc(d.project)} ${esc(d.plot)}</td>
      <td class="num st-overdue">${esc(kes(d.arrears))}</td><td class="num">${esc(kes(d.paid))}</td><td><button class="btn btn-ghost btn-sm" data-deal="${d.id}">Open</button></td></tr>`).join('') : '<tr><td colspan="6" class="muted">No one is behind on payments.</td></tr>'}</tbody></table></div>`;
  document.querySelectorAll('[data-deal]').forEach((b) => (b.onclick = () => openDeal(b.dataset.deal)));
}

const NEXT_ACTIONS = {
  visit_booked: [['visited', 'Mark visit attended'], ['lost', 'Mark lost']],
  visited: [['lost', 'Mark lost']],
  reserved: [['lost', 'Cancel reservation (release it)']],
  paid_in_full: [['title_processing', 'Start title transfer']],
  title_processing: [['title_issued', 'Title issued to buyer']],
  lost: [['visit_booked', 'Reopen as lead']],
};

async function openDeal(id) {
  const d = await call(`/api/admin/deals/${id}`);
  const actions = NEXT_ACTIONS[d.stage] || [];
  $('modalcard').innerHTML = `
    <button class="btn btn-ghost btn-sm" style="position:absolute;top:.5rem;right:.5rem" id="mclose" aria-label="Close">✕</button>
    <div class="muted small">${esc(d.ref)} · ${esc(d.stageLabel)}</div>
    <h2>${esc(d.customer.name)}</h2>
    <p class="small"><a href="tel:+${esc(d.customer.phone)}">+${esc(d.customer.phone)}</a> ${d.customer.email ? `· <a href="mailto:${esc(d.customer.email)}">${esc(d.customer.email)}</a>` : ''}
      · <a href="https://wa.me/${esc(d.customer.phone)}" target="_blank" rel="noopener">WhatsApp</a></p>
    <p class="small">${esc(d.project.name)}${d.plot ? ` · ${esc(d.noun.toLowerCase())} <b>${esc(d.plot.number)}</b> (${esc(d.plot.sizeLabel)})` : ' · nothing chosen yet'}
      ${d.price ? ` · ${esc(planLabel(d.planMonths))} · price ${esc(kes(d.price))}` : ''}</p>
    ${d.price ? `<div class="figures">
      <div class="figure"><b>${esc(kes(d.paid))}</b><span>Paid</span></div>
      <div class="figure"><b>${esc(kes(d.balance))}</b><span>Balance incl. title fee</span></div>
      <div class="figure"><b style="color:${d.arrears ? 'var(--bad)' : 'inherit'}">${esc(kes(d.arrears))}</b><span>Overdue</span></div>
      <div class="figure"><b>${esc(d.nextDue ? date(d.nextDue.due) : '—')}</b><span>${esc(d.nextDue?.label || 'Nothing due')}</span></div>
    </div>` : ''}
    ${actions.length ? `<div class="row" style="margin:.6rem 0">${actions.map(([s, l]) => `<button class="btn btn-sm ${s === 'lost' ? 'btn-ghost' : ''}" data-stage="${s}">${esc(l)}</button>`).join('')}</div>` : ''}
    ${d.plot && ['reserved', 'deposit_paid', 'checkout', 'lost'].includes(d.stage) ? `
    <details><summary>Record a bank, cash or Paybill payment</summary>
      <form id="manual" class="row" style="align-items:flex-end">
        <div style="flex:1"><label>Amount</label><input name="amount" type="number" min="1" required /></div>
        <div style="flex:1"><label>Method</label><select name="method"><option value="bank">Bank transfer</option><option value="mpesa_paybill">M-Pesa Paybill</option><option value="cash">Cash at office</option></select></div>
        <div style="flex:1"><label>Receipt / ref</label><input name="receipt" required /></div>
        <button class="btn btn-sm">Record</button>
      </form>
    </details>` : ''}
    ${d.schedule.length ? `<details><summary>Payment schedule</summary><table>${d.schedule.map((r) => `<tr><td>${esc(r.label)}</td><td>${esc(date(r.due))}</td><td class="num">${esc(kes(r.amount))}</td><td class="st-${esc(r.status)}">${esc(r.status)}</td></tr>`).join('')}</table></details>` : ''}
    <details ${d.payments.length ? 'open' : ''}><summary>Payments (${d.payments.length})</summary><table>${d.payments.map((p) => `<tr><td>${esc(date(p.completed_at || p.created_at))}</td><td>${esc(p.method)}</td><td>${esc(p.receipt || '')}</td><td class="num">${esc(kes(p.amount))}</td><td>${esc(p.status)}</td></tr>`).join('') || '<tr><td class="muted">None</td></tr>'}</table></details>
    <h4 style="margin-top:.8rem">Activity</h4>
    <form id="note" class="row"><input name="note" placeholder="Add a note (call outcome, documents received…)" style="flex:1" /><button class="btn btn-sm">Add</button></form>
    <div class="events">${d.events.map((e) => `<div><span class="muted small">${esc(date(e.created_at + 'Z'))}</span> <b>${esc(e.kind)}</b> ${esc(e.note)}</div>`).join('')}</div>`;
  $('modal').hidden = false;
  $('mclose').onclick = () => ($('modal').hidden = true);
  $('modalcard').querySelectorAll('[data-stage]').forEach(
    (b) =>
      (b.onclick = async () => {
        const note = b.dataset.stage === 'lost' ? prompt('Reason (e.g. chose another company, no response):') : '';
        if (note === null) return;
        try {
          await call(`/api/admin/deals/${id}/stage`, { method: 'POST', body: { stage: b.dataset.stage, note } });
          toast('Updated', 'ok');
          await load();
          openDeal(id);
        } catch (e) {
          toast(e.message, 'error');
        }
      }),
  );
  const manual = $('manual');
  if (manual)
    manual.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await call(`/api/admin/deals/${id}/payments`, { method: 'POST', body: Object.fromEntries(new FormData(manual)) });
        toast('Payment recorded', 'ok');
        await load();
        openDeal(id);
      } catch (err) {
        toast(err.message, 'error');
      }
    };
  $('note').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await call(`/api/admin/deals/${id}/notes`, { method: 'POST', body: Object.fromEntries(new FormData(e.target)) });
      openDeal(id);
    } catch (err) {
      toast(err.message, 'error');
    }
  };
}

$('modal').addEventListener('click', (e) => e.target === $('modal') && ($('modal').hidden = true));
$('logout').onclick = () => {
  sessionStorage.removeItem('pv-admin');
  token = '';
  login();
};

(async () => {
  await loadBrand();
  token ? load().catch(() => {}) : login();
})();
