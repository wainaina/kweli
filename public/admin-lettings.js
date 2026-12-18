// Staff portal: Lettings. Tenancies with what they owe, a rent ledger each, record a payment, end a
// tenancy, let a unit, and repairs. Staff record rent paid; Kweli moves no money.
import { filterBar, optionsOf, matchesText } from './filters.js';
import { api, esc, kes, date, dateTime, toast } from './common.js';
import { confirmDialog } from './ui.js';

let ctx = null;
const call = (path, opts = {}) => api(path, { ...opts, token: ctx.token() });
const today = () => { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`; };
const REPAIR = { open: 'Open', in_progress: 'Being fixed', done: 'Done' };

export async function renderLettings(c, view = 'tenancies') {
  ctx = c;
  const { tenancies, lettable, repairs } = await call('/api/admin/lettings');
  const active = tenancies.filter((t) => t.status === 'active');
  const owed = active.reduce((s, t) => s + t.arrears, 0);
  const openRep = repairs.filter((r) => r.status !== 'done');
  ctx.note(`${active.length} let · ${kes(owed)} rent overdue · ${openRep.length} repair${openRep.length === 1 ? "" : "s"} open`);
  const tabs = `<div class="row" style="gap:.4rem;margin-bottom:.8rem">
    <button class="btn btn-sm ${view === 'tenancies' ? '' : 'btn-ghost'}" data-view="tenancies">Tenancies</button>
    <button class="btn btn-sm ${view === 'repairs' ? '' : 'btn-ghost'}" data-view="repairs">Repairs${openRep.length ? ` (${openRep.length})` : ''}</button>
    ${ctx.canEdit() && lettable.length ? `<button class="btn btn-sm ${view === 'new' ? '' : 'btn-ghost'}" data-view="new">Let a unit</button>` : ''}</div>`;
  if (view === 'tenancies') {
    ctx.body.innerHTML = `${tabs}<div id="fbar"></div><div id="fres"></div>`;
    const bar = filterBar(document.getElementById('fbar'), 'tenancies', [
      { key: 'q', type: 'search', label: 'Search', placeholder: 'Search tenant, reference or unit' },
      { key: 'project', type: 'select', label: 'Project', all: 'All projects', options: optionsOf(tenancies, (t) => t.project) },
      { key: 'status', type: 'select', label: 'Status', all: 'Let now and ended', options: [['active', 'Let now'], ['ended', 'Ended']] },
      { key: 'behind', type: 'check', label: 'Only behind on rent' },
      { key: 'repairs', type: 'check', label: 'Only with repairs open' },
    ], draw);
    function draw(f) {
      const rows = tenancies.filter((t) => matchesText(f.q, t.tenant, t.ref, t.unit, t.project) && (!f.project || t.project === f.project)
        && (!f.status || (f.status === 'active' ? t.status === 'active' : t.status !== 'active')) && (!f.behind || t.arrears > 0) && (!f.repairs || t.openRepairs > 0));
      bar.count(rows.length, tenancies.length, 'tenancies');
      document.getElementById('fres').innerHTML = `<div class="card" style="overflow:auto"><table><thead><tr><th>Tenant</th><th>Unit</th><th class="num">Rent</th><th class="num">Overdue</th><th class="num">Balance</th><th>Since</th><th></th></tr></thead><tbody>
      ${rows.map((t) => `<tr class="${t.status === 'active' ? '' : 'muted'}"><td><b>${esc(t.tenant)}</b><div class="xs muted">${esc(t.ref)}${t.status === 'active' ? '' : ' · ended'}</div></td>
        <td>${esc(t.project)} ${esc(t.unit)}${t.openRepairs ? `<div class="xs st-overdue">${t.openRepairs} repair${t.openRepairs > 1 ? 's' : ''} open</div>` : ''}</td>
        <td class="num">${esc(kes(t.rent))}</td><td class="num ${t.arrears ? 'st-overdue' : ''}">${esc(kes(t.arrears))}</td><td class="num">${esc(kes(t.balance))}</td>
        <td class="small">${esc(date(t.start))}</td><td><button class="btn btn-ghost btn-sm" data-ten="${t.id}">Open</button></td></tr>`).join('')
        || `<tr><td colspan="7" class="muted">${tenancies.length ? 'No tenancies match these filters.' : `No tenancies yet. ${lettable.length ? 'Use "Let a unit" to start one.' : 'Give a unit a monthly rent in Projects and prices first.'}`}</td></tr>`}</tbody></table></div>`;
      wire();
    }
    draw(bar.filters);
  } else if (view === 'repairs') {
    ctx.body.innerHTML = `${tabs}<div id="fbar"></div><div id="fres"></div>`;
    const bar = filterBar(document.getElementById('fbar'), 'repairs', [
      { key: 'q', type: 'search', label: 'Search', placeholder: 'Search the repair, unit or tenant' },
      { key: 'project', type: 'select', label: 'Project', all: 'All projects', options: optionsOf(repairs, (r) => r.project) },
      { key: 'status', type: 'select', label: 'Status', all: 'Not done yet', options: [['all', 'All, done too'], ...Object.entries(REPAIR)] },
      { key: 'priority', type: 'select', label: 'Priority', all: 'Any priority', options: [['urgent', 'Urgent'], ['normal', 'Normal'], ['low', 'Low']].filter(([k]) => repairs.some((r) => r.priority === k)) },
    ], draw);
    function draw(f) {
      const rows = repairs.filter((r) => matchesText(f.q, r.title, r.details, r.note, r.unit, r.project, r.tenant, r.reported_by) && (!f.project || r.project === f.project)
        && (f.status === 'all' || (f.status ? r.status === f.status : r.status !== 'done')) && (!f.priority || r.priority === f.priority));
      bar.count(rows.length, repairs.length, 'repairs');
      document.getElementById('fres').innerHTML = `<div class="card" style="overflow:auto"><table><thead><tr><th>Reported</th><th>Where</th><th>What</th><th>Status</th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td class="small">${esc(dateTime(r.created_at))}<div class="xs muted">by ${esc(r.reported_by)}</div></td>
        <td>${esc(r.project)} ${esc(r.unit)}<div class="xs muted">${esc(r.tenant || '')}</div></td>
        <td><b>${esc(r.title)}</b>${r.priority === 'urgent' ? ' <span class="badge b-warn">Urgent</span>' : ''}<div class="small">${esc(r.details)}</div>${r.note ? `<div class="xs muted">Note: ${esc(r.note)}</div>` : ''}</td>
        <td>${ctx.canEdit() ? `<select data-repair="${r.id}" style="width:auto" aria-label="Status of ${esc(r.title)}">${Object.entries(REPAIR).map(([k, l]) => `<option value="${k}" ${r.status === k ? 'selected' : ''}>${l}</option>`).join('')}</select>` : esc(REPAIR[r.status])}</td></tr>`).join('')
        || `<tr><td colspan="4" class="muted">${repairs.length ? 'No repairs match these filters.' : 'No repairs reported.'}</td></tr>`}</tbody></table></div>`;
      wire();
    }
    draw(bar.filters);
  } else {
    ctx.body.innerHTML = `${tabs}<form id="let-new" class="card" style="max-width:640px">
      <h3>Let a unit</h3>
      <label>Unit<select name="plotId">${lettable.map((u) => `<option value="${esc(u.id)}" data-rent="${u.rent_monthly}">${esc(u.project)} ${esc(u.number)} · ${esc(kes(u.rent_monthly))} a month</option>`).join('')}</select></label>
      <div class="row" style="gap:.5rem"><label style="flex:1">Tenant's name<input name="name" required maxlength="80"></label><label style="flex:1">Phone<input name="phone" required inputmode="tel"></label></div>
      <label>Email (optional)<input name="email" type="email"></label>
      <div class="row" style="gap:.5rem;flex-wrap:wrap"><label style="flex:1">Monthly rent (KES)<input name="rent" type="number" min="1" value="${lettable[0]?.rent_monthly ?? ''}"></label>
        <label style="flex:1">Deposit held (KES)<input name="deposit" type="number" min="0" value="0"></label>
        <label style="flex:1">Rent due on day<input name="dueDay" type="number" min="1" max="28" value="5"></label></div>
      <div class="row" style="gap:.5rem"><label style="flex:1">Starts<input name="start" type="date" required value="${today()}"></label><label style="flex:1">Ends (optional)<input name="end" type="date"></label></div>
      <p class="xs muted">Rent is charged each month from the start, on the due day. The tenant gets a reference to see their rent and report repairs on the "My account" page.</p>
      <button class="btn">Start the tenancy</button></form>`;
    const f = document.getElementById('let-new');
    f.plotId.onchange = () => (f.rent.value = f.plotId.selectedOptions[0].dataset.rent);
    f.onsubmit = async (e) => {
      e.preventDefault();
      try {
        const r = await call('/api/admin/lettings', { method: 'POST', body: Object.fromEntries(new FormData(f)) });
        toast(`Tenancy ${r.ref} started`, 'ok');
        openTenancy(r.id);
      } catch (err) { toast(err.message, 'error'); }
    };
  }
  ctx.body.querySelectorAll('[data-view]').forEach((b) => (b.onclick = () => renderLettings(ctx, b.dataset.view)));
}

function wire() {
  ctx.body.querySelectorAll('[data-ten]').forEach((b) => (b.onclick = () => openTenancy(b.dataset.ten)));
  ctx.body.querySelectorAll('[data-repair]').forEach((s) => (s.onchange = async () => {
    try { await call(`/api/admin/repairs/${s.dataset.repair}`, { method: 'PATCH', body: { status: s.value } }); toast('Updated', 'ok'); renderLettings(ctx, 'repairs'); } catch (e) { toast(e.message, 'error'); }
  }));
}

async function openTenancy(id) {
  const l = await call(`/api/admin/lettings/${id}`);
  const edit = ctx.canEdit() && l.status === 'active';
  ctx.body.innerHTML = `<button class="btn btn-ghost btn-sm" id="let-back">← All tenancies</button>
    <div class="spread" style="margin-top:.6rem"><div><h2 style="margin:0">${esc(l.tenant)}</h2><div class="muted small">${esc(l.project)} ${esc(l.unit)} · ${esc(l.ref)} · ${l.status === 'active' ? `since ${esc(date(l.start))}` : `ended ${esc(date(l.end))}`}</div>
      <div class="small">${l.phone && !String(l.phone).startsWith('clik:') ? `<a href="tel:+${esc(l.phone)}">+${esc(l.phone)}</a>` : ''}${l.email ? ` · ${esc(l.email)}` : ''}</div></div>
      ${edit ? '<button class="btn btn-ghost btn-sm" id="let-end">End the tenancy</button>' : ''}</div>
    <div class="figures" style="margin:.8rem 0"><div class="figure"><b>${esc(kes(l.rent))}</b><span>Rent a month (due day ${l.dueDay})</span></div>
      <div class="figure"><b style="color:${l.arrears ? 'var(--bad)' : 'inherit'}">${esc(kes(l.arrears))}</b><span>Overdue</span></div>
      <div class="figure"><b>${esc(kes(l.balance))}</b><span>Balance</span></div><div class="figure"><b>${esc(kes(l.deposit))}</b><span>Deposit held</span></div></div>
    ${edit ? `<details class="card"><summary><b>Record rent paid</b></summary><form id="let-pay" class="row" style="gap:.5rem;flex-wrap:wrap;align-items:flex-end;margin-top:.5rem">
      <label>Amount<input name="amount" type="number" min="1" required value="${Math.max(l.arrears, 0) || l.rent}"></label>
      <label>How<select name="method"><option value="mpesa_paybill">M-Pesa Paybill</option><option value="mpesa">M-Pesa (other)</option><option value="bank">Bank</option><option value="cash">Cash</option></select></label>
      <label>Receipt or ref<input name="receipt" required maxlength="60"></label><label>Paid on<input name="paidOn" type="date" value="${today()}"></label><button class="btn btn-sm">Record</button></form></details>` : ''}
    <div class="card" style="margin-top:.8rem;overflow:auto"><h3>Rent ledger</h3><table><thead><tr><th>Date</th><th>What</th><th class="num">Charged</th><th class="num">Paid</th><th class="num">Balance</th></tr></thead><tbody>
      ${l.lines.map((x) => `<tr><td class="small">${esc(date(x.date))}</td><td>${esc(x.what)}</td><td class="num">${x.charge ? esc(kes(x.charge)) : ''}</td><td class="num">${x.paid ? esc(kes(x.paid)) : ''}</td><td class="num">${esc(kes(x.balance))}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">Nothing yet</td></tr>'}</tbody></table></div>
    <div class="card" style="margin-top:.8rem"><h3>Repairs</h3>
      ${l.repairs.map((r) => `<div class="small" style="margin:.3rem 0"><b>${esc(r.title)}</b> · ${esc(REPAIR[r.status])} · ${esc(date(r.created_at))} by ${esc(r.reported_by)}${r.details ? `<div class="muted">${esc(r.details)}</div>` : ''}</div>`).join('') || '<p class="small muted">None reported.</p>'}
      ${ctx.canEdit() ? `<form id="let-rep" class="row" style="gap:.5rem;flex-wrap:wrap;margin-top:.5rem"><input name="title" placeholder="What needs fixing" aria-label="What needs fixing" required style="flex:2">
        <select name="priority" style="width:auto" aria-label="Priority"><option value="normal">Normal</option><option value="urgent">Urgent</option><option value="low">Low</option></select><button class="btn btn-sm">Add</button></form>` : ''}</div>`;
  document.getElementById('let-back').onclick = () => renderLettings(ctx);
  const pay = document.getElementById('let-pay');
  if (pay) pay.onsubmit = async (e) => {
    e.preventDefault();
    try { await call(`/api/admin/lettings/${id}/payments`, { method: 'POST', body: Object.fromEntries(new FormData(pay)) }); toast('Recorded', 'ok'); openTenancy(id); } catch (err) { toast(err.message, 'error'); }
  };
  const rep = document.getElementById('let-rep');
  if (rep) rep.onsubmit = async (e) => {
    e.preventDefault();
    try { await call(`/api/admin/lettings/${id}/repairs`, { method: 'POST', body: Object.fromEntries(new FormData(rep)) }); openTenancy(id); } catch (err) { toast(err.message, 'error'); }
  };
  const endBtn = document.getElementById('let-end');
  if (endBtn) endBtn.onclick = async () => {
    if (!(await confirmDialog({ title: `End ${l.tenant}'s tenancy today?`, message: 'The unit goes back on the list. Rent charged so far stays on the ledger.', confirmLabel: 'End tenancy', destructive: true }))) return;
    try { await call(`/api/admin/lettings/${id}/end`, { method: 'POST', body: {} }); toast('Tenancy ended', 'ok'); openTenancy(id); } catch (err) { toast(err.message, 'error'); }
  };
}
