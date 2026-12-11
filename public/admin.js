import { api, esc, kes, date, planLabel, loadBrand, toast } from './common.js';

const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem('kweli-staff') || '';
let tab = ['#settings', '#plan', '#activity'].includes(location.hash) ? location.hash.slice(1) : 'pipeline';
let data = null;
let me = null;

const call = (path, opts = {}) =>
  api(path, { ...opts, token }).catch((e) => {
    if (e.status === 401) {
      sessionStorage.removeItem('kweli-staff');
      token = '';
      login('Please sign in again');
    }
    throw e;
  });

function login(error = '') {
  $('logout').hidden = true;
  $('page').innerHTML = `
    <div class="card" style="max-width:380px;margin:3rem auto">
      <h2>Staff sign in</h2>
      <form id="login">
        <label for="em">Email</label><input id="em" type="email" required autocomplete="username" />
        <label for="pw">Password</label><input id="pw" type="password" required autocomplete="current-password" />
        <div class="error" role="alert">${esc(error)}</div><button class="btn btn-block">Sign in</button></form>
    </div>`;
  $('login').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const r = await api('/api/admin/login', { method: 'POST', body: { email: $('em').value, password: $('pw').value } });
      token = r.token;
      sessionStorage.setItem('kweli-staff', token);
      await load();
    } catch (err) {
      login(err.message);
    }
  };
}

async function load() {
  me = await call('/api/admin/me');
  $('logout').hidden = false;
  $('who').textContent = `${me.name || me.email} · ${me.role}`;
  // Paused for an unpaid invoice: only the plan and invoices are open, so the owner can settle it.
  if (me.suspended === 'billing') return renderSuspended();
  data = await call('/api/admin/pipeline');
  render();
}

function renderSuspended() {
  $('page').innerHTML = `<p class="banner" style="border-radius:8px">Your site is paused because an invoice is overdue. Buyers see a "paused" page until it is paid.</p>
    ${me.role === 'owner' ? '<div id="tabbody"></div>' : '<p>Ask an owner of your company to settle the invoice.</p>'}`;
  if (me.role === 'owner') renderPlan();
}

// Raw file upload (an image) to the company's media store; returns its URL.
async function upload(file) {
  const res = await fetch('/api/admin/media', { method: 'POST', headers: { 'Content-Type': file.type, Authorization: `Bearer ${token}` }, body: file });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || `Upload failed (${res.status})`);
  return out.url;
}

const canEdit = () => me && me.role !== 'viewer';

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
      ${me.role === 'owner' ? ['settings', 'plan', 'activity'].map((t) => `<button class="btn btn-ghost btn-sm" role="tab" aria-selected="${tab === t}" data-tab="${t}">${{ settings: 'Settings', plan: 'Plan', activity: 'Activity' }[t]}</button>`).join('') : ''}
      <button class="btn btn-ghost btn-sm" id="refresh" style="margin-left:auto">Refresh</button>
    </div>
    <div id="tabbody"></div>`;
  document.querySelectorAll('[data-tab]').forEach((b) => (b.onclick = () => ((tab = b.dataset.tab), render())));
  $('refresh').onclick = () => load();
  if (tab === 'pipeline') renderBoard();
  else if (tab === 'visits') renderVisits();
  else if (tab === 'settings') renderSettings();
  else if (tab === 'plan') renderPlan();
  else if (tab === 'activity') renderActivity();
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
  const actions = canEdit() ? NEXT_ACTIONS[d.stage] || [] : [];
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
    ${canEdit() && d.plot && ['reserved', 'deposit_paid', 'checkout', 'lost'].includes(d.stage) ? `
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
    ${canEdit() ? `<form id="note" class="row"><input name="note" placeholder="Add a note (call outcome, documents received…)" style="flex:1" /><button class="btn btn-sm">Add</button></form>` : ''}
    <div class="events">${d.events.map((e) => `<div><span class="muted small">${esc(date(e.created_at))}</span> <b>${esc(e.kind)}</b> ${esc(e.note)}</div>`).join('')}</div>`;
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
  if ($('note')) $('note').onsubmit = async (e) => {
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
$('logout').onclick = async () => {
  await api('/api/admin/logout', { method: 'POST', token }).catch(() => {});
  sessionStorage.removeItem('kweli-staff');
  token = '';
  $('who').textContent = '';
  login();
};

// ---------------- settings (owners) ----------------
async function renderSettings() {
  const s = await call('/api/admin/settings');
  const b = s.brand;
  const c = s.clik;
  $('tabbody').innerHTML = `
  <div class="settings-grid">
    <section class="card">
      <h3>Brand</h3>
      <form id="brand">
        <label>Tagline</label><input name="tagline" value="${esc(b.tagline)}" maxlength="160" />
        <div class="row">
          <div style="flex:1"><label>Main colour</label><input name="primaryColor" type="color" value="${esc(b.primaryColor)}" /></div>
          <div style="flex:1"><label>Accent colour</label><input name="accentColor" type="color" value="${esc(b.accentColor)}" /></div>
          <div style="flex:1"><label>Initials</label><input name="logoText" value="${esc(b.logoText)}" maxlength="3" /></div>
        </div>
        <label>Logo (PNG, JPEG, WebP or SVG, up to 1 MB)</label>
        <div class="row" style="align-items:center"><div class="logo ${b.logoUrl ? 'logo-img' : ''}" id="logoprev">${b.logoUrl ? `<img src="${esc(b.logoUrl)}" alt="" />` : esc(b.logoText)}</div>
          <input id="logofile" type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" style="flex:1" />
          ${b.logoUrl ? '<button type="button" class="btn btn-ghost btn-sm" id="logoclear">Remove</button>' : ''}</div>
        <div class="row">
          <div style="flex:1"><label>Phone</label><input name="phone" value="${esc(b.phone)}" /></div>
          <div style="flex:1"><label>WhatsApp (digits)</label><input name="whatsapp" value="${esc(b.whatsapp)}" /></div>
        </div>
        <div class="row">
          <div style="flex:1"><label>Email</label><input name="email" type="email" value="${esc(b.email)}" /></div>
          <div style="flex:1"><label>M-Pesa Paybill</label><input name="paybill" value="${esc(b.paybill)}" /></div>
        </div>
        <label>Site-visit pickup points (one per line)</label><textarea name="pickups" rows="3">${esc(b.siteVisitPickupPoints.join('\n'))}</textarea>
        <label>Legal footer</label><textarea name="legalFooter" rows="2" maxlength="500">${esc(b.legalFooter)}</textarea>
        <button class="btn" style="margin-top:.6rem">Save brand</button>
      </form>
    </section>
    <section class="card">
      <h3>Clik</h3>
      <p class="small muted">Clik runs identity, consent, deals and chat for your buyers. Your listings sync to your business on Clik.</p>
      <p>${c.enabled ? `<b>Connected</b> (${c.link === 'platform' ? 'linked through Kweli' : 'with an API key'}, ${esc(c.mode)} mode) · key ${esc(c.keyHint)}` : '<b>Not connected</b>'}</p>
      <button class="btn btn-block" id="cliklink" ${c.platformAvailable ? '' : 'disabled'}>Connect your business to Clik</button>
      ${c.linkPending ? `<p class="small">Approved it on Clik but came back another way? <button type="button" class="btn btn-ghost btn-sm" id="clikcheck">Check the link now</button></p>` : ''}
      ${c.platformAvailable ? '' : '<p class="small muted">One-click connection is coming soon. Until then, paste a Clik key from your business\'s Developers page on Clik (use a test key while you set up).</p>'}
      <form id="clikkey" class="row" style="align-items:flex-end">
        <div style="flex:1"><label>Clik API key</label><input name="key" type="password" autocomplete="off" placeholder="clik_test_…" /></div>
        <button class="btn btn-sm">Save key</button>
        ${c.keyHint ? '<button type="button" class="btn btn-ghost btn-sm" id="clikremove">Remove</button>' : ''}
      </form>
      ${c.enabled ? '<button class="btn btn-ghost btn-sm" id="cliksync" style="margin-top:.6rem">Sync listings to Clik now</button>' : ''}
    </section>
    <section class="card">
      <h3>Team</h3>
      <table><thead><tr><th>Name</th><th>Email</th><th>Role</th><th></th></tr></thead><tbody>
      ${s.staff.map((u) => `<tr><td>${esc(u.name)}</td><td>${esc(u.email)}</td><td>${esc(u.role)}</td>
        <td>${u.email === me.email ? '<span class="small muted">you</span>' : `<button class="btn btn-ghost btn-sm" data-unstaff="${u.id}">Remove</button>`}</td></tr>`).join('')}
      </tbody></table>
      <p class="small muted">Owners manage settings and the team; sales staff work the pipeline; viewers can only look.</p>
      <form id="addstaff">
        <div class="row"><div style="flex:1"><label>Name</label><input name="name" required /></div><div style="flex:1"><label>Email</label><input name="email" type="email" required /></div></div>
        <div class="row" style="align-items:flex-end">
          <div style="flex:1"><label>Role</label><select name="role"><option value="sales">Sales</option><option value="viewer">Viewer</option><option value="owner">Owner</option></select></div>
          <div style="flex:1"><label>First password (10+ characters)</label><input name="password" type="password" minlength="10" autocomplete="new-password" required /></div>
          <button class="btn btn-sm">Add</button>
        </div>
      </form>
    </section>
    <section class="card">
      <h3>Web addresses</h3>
      <div id="domains" class="small muted">Loading…</div>
      <form id="adddomain" class="row" style="align-items:flex-end">
        <div style="flex:1"><label>Your own domain</label><input name="host" placeholder="homes.yourcompany.co.ke" required /></div>
        <button class="btn btn-sm">Add</button>
      </form>
      <p class="small muted">Add a domain, set the two DNS records shown at your DNS provider, then check it. It goes live once the TXT record matches.</p>
    </section>
  </div>`;
  renderDomains();
  $('adddomain').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await call('/api/admin/domains', { method: 'POST', body: { host: new FormData(e.target).get('host') } });
      e.target.reset();
      renderDomains();
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  let logoUrl;
  $('logofile').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    if (f.size > 1_000_000) return toast('That logo is over 1 MB. Use a smaller file.', 'error');
    try {
      logoUrl = await upload(f);
    } catch (err) {
      return toast(err.message, 'error');
    }
    $('logoprev').className = 'logo logo-img';
    $('logoprev').innerHTML = `<img src="${esc(logoUrl)}" alt="" />`;
  };
  if ($('logoclear')) $('logoclear').onclick = () => {
    logoUrl = '';
    $('logoprev').className = 'logo';
    $('logoprev').textContent = b.logoText;
  };
  $('brand').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const body = { ...f, siteVisitPickupPoints: f.pickups.split('\n').map((x) => x.trim()).filter(Boolean) };
    delete body.pickups;
    if (logoUrl !== undefined) body.logoUrl = logoUrl;
    try {
      await call('/api/admin/settings/brand', { method: 'PUT', body });
      toast('Brand saved', 'ok');
      await loadBrand();
      renderSettings();
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  $('cliklink').onclick = async () => {
    try {
      const r = await call('/api/admin/clik/link', { method: 'POST' });
      location.href = r.url;
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  if ($('clikcheck')) $('clikcheck').onclick = async () => {
    try {
      const r = await call('/api/admin/clik/link/check', { method: 'POST' });
      toast(r.status === 'completed' ? 'Connected to Clik. Your listings are syncing.' : r.status === 'open' ? 'Not approved on Clik yet.' : `The link was ${r.status}. Start again.`, r.status === 'completed' ? 'ok' : 'error');
      renderSettings();
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  $('clikkey').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await call('/api/admin/clik/key', { method: 'PUT', body: { key: new FormData(e.target).get('key') } });
      toast('Clik key saved', 'ok');
      renderSettings();
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  if ($('clikremove')) $('clikremove').onclick = async () => {
    if (!confirm('Disconnect Clik? Listings stay on Clik until you remove them there.')) return;
    await call('/api/admin/clik/key', { method: 'PUT', body: { key: '' } }).catch((err) => toast(err.message, 'error'));
    renderSettings();
  };
  if ($('cliksync')) $('cliksync').onclick = async () => {
    try {
      const r = await call('/api/admin/clik/sync', { method: 'POST' });
      toast(`Synced: ${Object.entries(r).map(([k, v]) => `${v} ${k}`).join(', ') || 'nothing to send'}`, 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  $('addstaff').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await call('/api/admin/staff', { method: 'POST', body: Object.fromEntries(new FormData(e.target)) });
      toast('Added. Share the first password with them privately.', 'ok');
      renderSettings();
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  document.querySelectorAll('[data-unstaff]').forEach((btn) => (btn.onclick = async () => {
    if (!confirm('Remove this person from the team?')) return;
    await call(`/api/admin/staff/${btn.dataset.unstaff}`, { method: 'DELETE' }).catch((err) => toast(err.message, 'error'));
    renderSettings();
  }));
}

(async () => {
  await loadBrand().catch(() => {}); // a site paused for billing still lets staff in to see the invoice
  // Arriving from onboarding: swap the one-use code in the URL for a session, then drop it from the address bar.
  const handoff = location.hash.match(/^#handoff=([\w-]+)/)?.[1];
  if (handoff) {
    history.replaceState(null, '', location.pathname);
    try {
      const r = await api('/api/admin/handoff', { method: 'POST', body: { code: handoff } });
      token = r.token;
      sessionStorage.setItem('kweli-staff', token);
      tab = 'settings';
    } catch (e) {
      return login(e.message);
    }
  }
  token ? load().catch(() => {}) : login();
})();

// ---------- web addresses ----------
async function renderDomains() {
  const list = await call('/api/admin/domains').catch(() => []);
  $('domains').classList.remove('muted');
  $('domains').innerHTML = `<table><tbody>${list.map((d) => `<tr><td><b>${esc(d.host)}</b>${d.kind === 'subdomain' ? ' <span class="small muted">(given by Kweli)</span>' : ''}
      ${d.kind === 'custom' && !d.verified ? `<div class="small">TXT <code>${esc(d.dns.txt.name)}</code> = <code>${esc(d.dns.txt.value)}</code><br>CNAME <code>${esc(d.dns.cname.name)}</code> → <code>${esc(d.dns.cname.value)}</code>
        ${d.last_error ? `<br><span class="bad">${esc(d.last_error)}</span>` : ''}</div>` : ''}</td>
      <td>${d.verified ? '<span class="badge b-available">live</span>' : '<span class="badge b-reserved">waiting for DNS</span>'}</td>
      <td>${d.kind === 'custom' ? `${d.verified ? '' : `<button class="btn btn-ghost btn-sm" data-verify="${esc(d.host)}">Check</button>`}
        <button class="btn btn-ghost btn-sm" data-undomain="${esc(d.host)}">Remove</button>` : ''}</td></tr>`).join('')}</tbody></table>`;
  document.querySelectorAll('[data-verify]').forEach((btn) => (btn.onclick = async () => {
    const r = await call('/api/admin/domains/verify', { method: 'POST', body: { host: btn.dataset.verify } }).catch((err) => toast(err.message, 'error'));
    if (r) toast(r.verified ? `${r.host} is live` : r.error, r.verified ? 'ok' : 'error');
    renderDomains();
  }));
  document.querySelectorAll('[data-undomain]').forEach((btn) => (btn.onclick = async () => {
    if (!confirm(`Stop serving your site at ${btn.dataset.undomain}?`)) return;
    await call(`/api/admin/domains/${encodeURIComponent(btn.dataset.undomain)}`, { method: 'DELETE' }).catch((err) => toast(err.message, 'error'));
    renderDomains();
  }));
}

// ---------- plan and invoices ----------
const LIMIT_WORDS = { projects: 'Projects', listings: 'Listings', staff: 'Team members', media_mb: 'Photos and files (MB)', custom_domains: 'Own domains' };
async function renderPlan() {
  const b = await call('/api/admin/billing');
  const state = b.state === 'trial' ? `Free trial until ${date(b.trialEndsAt)}` : b.state === 'comp' ? 'Complimentary' : 'Active';
  $('tabbody').innerHTML = `<div class="settings-grid">
    <section class="card">
      <h3>${esc(b.planName)} plan</h3>
      <p>${esc(state)}</p>
      <table><thead><tr><th>Using</th><th class="num">Now</th><th class="num">Plan allows</th></tr></thead><tbody>
      ${Object.entries(LIMIT_WORDS).map(([k, w]) => `<tr><td>${w}</td><td class="num">${esc(String(b.usage[k]))}</td><td class="num">${b.limits[k] ?? 'No limit'}</td></tr>`).join('')}
      </tbody></table>
    </section>
    <section class="card">
      <h3>Change plan</h3>
      ${b.plans.map((p) => `<div class="row spread" style="padding:.3rem 0;border-bottom:1px dashed var(--line)">
        <div><b>${esc(p.name)}</b> · ${esc(kes(p.price_monthly))} a month<div class="small muted">${p.limits.listings ?? 'Unlimited'} listings, ${p.limits.staff} team members, ${p.limits.custom_domains} own domain${p.limits.custom_domains === 1 ? '' : 's'}</div></div>
        ${p.id === b.plan ? '<span class="badge b-available">current</span>' : `<button class="btn btn-ghost btn-sm" data-plan="${esc(p.id)}">Choose</button>`}</div>`).join('')}
      <p class="small muted">A new plan applies from the next invoice.</p>
    </section>
    <section class="card" style="grid-column:1/-1">
      <h3>Invoices</h3>
      ${b.invoices.length ? `<table><thead><tr><th>Number</th><th>Period</th><th>Plan</th><th class="num">Amount</th><th>Due</th><th>Status</th></tr></thead><tbody>
      ${b.invoices.map((i) => `<tr><td>${esc(i.number)}</td><td>${esc(date(i.period_start))} to ${esc(date(i.period_end))}</td><td>${esc(i.plan)}</td>
        <td class="num">${esc(kes(i.amount))}</td><td>${esc(date(i.due_at))}</td>
        <td><span class="badge ${i.status === 'paid' ? 'b-available' : i.status === 'open' ? 'b-reserved' : 'b-not_for_sale'}">${esc(i.status)}</span>${i.paid_ref ? ` <span class="small muted">${esc(i.paid_ref)}</span>` : ''}</td></tr>`).join('')}
      </tbody></table>` : '<p class="small muted">No invoices yet.</p>'}
      <p class="small"><b>How to pay:</b> ${esc(b.payTo)}</p>
    </section></div>`;
  document.querySelectorAll('[data-plan]').forEach((btn) => (btn.onclick = async () => {
    try {
      await call('/api/admin/billing/plan', { method: 'PUT', body: { plan: btn.dataset.plan } });
      toast('Plan changed', 'ok');
      renderPlan();
    } catch (err) {
      toast(err.message, 'error');
    }
  }));
}

// ---------- activity ----------
async function renderActivity(before = null) {
  const rows = await call(`/api/admin/audit${before ? `?before=${before}` : ''}`);
  const html = rows.map((e) => `<tr><td class="small">${esc(new Date(e.created_at).toLocaleString())}</td><td>${esc(e.actor || e.actor_kind)}</td>
    <td><code>${esc(e.action)}</code></td><td>${esc(e.target)}</td><td class="small muted">${esc(Object.entries(e.detail).map(([k, v]) => `${k}: ${v}`).join(', '))}</td></tr>`).join('');
  if (!before) {
    $('tabbody').innerHTML = `<section class="card"><h3>Activity</h3><p class="small muted">Who did what in your staff area, and what Kweli did for you (billing, Clik).</p>
      <table><thead><tr><th>When</th><th>Who</th><th>What</th><th>On</th><th>Details</th></tr></thead><tbody id="auditrows"></tbody></table>
      <button class="btn btn-ghost btn-sm" id="auditmore" hidden>Older</button></section>`;
  }
  $('auditrows').insertAdjacentHTML('beforeend', html);
  $('auditmore').hidden = rows.length < 100;
  $('auditmore').onclick = () => renderActivity(rows.at(-1).id);
}
