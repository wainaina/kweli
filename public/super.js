import { api, esc, kes, date, dateTime, toast, icon, statusLabel } from './common.js';
import { createShell } from './shell.js';
import { confirmDialog, promptDialog } from './ui.js';

const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem('kweli-super') || '';
let tab = 'companies';
const call = (path, opts = {}) => api(path, { ...opts, token });

function login(error = '') {
  $('logout').hidden = true;
  shell.hide();
  built = false;
  $('page').innerHTML = `<div class="card" style="max-width:380px;margin:3rem auto"><h2>Super-admin</h2>
    <form id="login"><label for="pw">Password</label><input id="pw" type="password" required autocomplete="current-password" />
    <div class="error" role="alert">${esc(error)}</div><button class="btn btn-block">Sign in</button></form></div>`;
  $('login').onsubmit = (e) => {
    e.preventDefault();
    token = $('pw').value;
    sessionStorage.setItem('kweli-super', token);
    load();
  };
}

const SECTIONS = [
  { id: 'companies', label: 'Companies', icon: 'building' },
  { id: 'invoices', label: 'Invoices', icon: 'card' },
  { id: 'domains', label: 'Domains', icon: 'globe' },
  { id: 'processing', label: '3D processing', short: '3D', icon: 'cube' },
  { id: 'usage', label: 'Clik usage', icon: 'chart' },
  { id: 'clik', label: 'Clik platform', icon: 'link' },
  { id: 'audit', label: 'Audit log', icon: 'list' },
];
const shell = createShell({ foldKey: 'kweli-super-nav-folded', onGo: (id) => {
  tab = id;
  load().then(() => $('page').focus({ preventScroll: true }));
  window.scrollTo({ top: 0 });
} });
let built = false;

async function load() {
  let rows;
  try {
    rows = await call('/api/super/tenants');
  } catch (e) {
    sessionStorage.removeItem('kweli-super');
    token = '';
    return login(e.status === 401 ? 'Wrong password' : e.message);
  }
  $('logout').hidden = false;
  if (!built) { shell.build(SECTIONS, { primary: ['companies', 'invoices', 'domains', 'processing'], foot: [] }); built = true; }
  shell.setCurrent(tab);
  const sum = (k) => rows.reduce((s, r) => s + Number(r[k] || 0), 0);
  $('page').innerHTML = `
    <div class="spread section-head"><h1 class="page-title">${esc(SECTIONS.find((x) => x.id === tab).label)}</h1></div>
    <div class="totals">
      <div class="card"><b>${rows.length}</b><span>Companies (${rows.filter((r) => r.status === 'active').length} active)</span></div>
      <div class="card"><b>${sum('listings')}</b><span>Listings (${sum('available')} available)</span></div>
      <div class="card"><b>${sum('deals_30d')}</b><span>New deals, last 30 days</span></div>
      <div class="card"><b>${esc(kes(sum('collected')))}</b><span>Collected through Kweli</span></div>
      <div class="card"><b>${sum('open_invoices')}</b><span>Open invoices</span></div>
    </div>
    <div id="tabbody"></div>`;
  $('tabbody').innerHTML = '<div class="card"><div class="skeleton sk-line short"></div><div class="skeleton sk-block"></div></div>';
  ({ companies, invoices, domains, processing, usage, clik, audit })[tab](rows).catch((e) => {
    $('tabbody').innerHTML = `<div class="alert alert-bad">${esc(e.message)}</div>`;
  });
}

const act = async (fn, ok) => {
  try {
    await fn();
    if (ok) toast(ok, 'ok');
    load();
  } catch (e) {
    toast(e.message, 'error');
  }
};

// ---------- companies ----------
async function companies(rows) {
  $('tabbody').innerHTML = `<div class="card"><table class="cards-sm">
      <thead><tr><th>Company</th><th>Address</th><th>Status</th><th>Plan</th><th>Clik</th><th class="num">Projects</th><th class="num">Listings</th>
        <th class="num">Deals (30 d)</th><th class="num">Collected</th><th class="num">Staff</th><th>Last activity</th><th></th></tr></thead>
      <tbody>${rows.map((r) => {
        // Until it has paid and its DNS record exists, a company's site is at /s/<slug>/ on this host.
        const host = r.subdomain_live ? (r.hosts || '').split(' ')[0] : `${location.host}/s/${r.id}`;
        const href = r.subdomain_live ? (host ? `${location.protocol}//${host}${location.port ? ':' + location.port : ''}/` : '') : `/s/${encodeURIComponent(r.id)}/`;
        const billing = r.billing_state === 'trial' ? `trial to ${date(r.trial_ends_at)}` : r.billing_state;
        return `<tr>
        <td><b>${esc(r.name)}</b><div class="small muted">${esc(r.id)} · since ${esc(date(r.created_at))}</div></td>
        <td>${href ? `<a href="${esc(href)}" target="_blank" rel="noopener">${esc(host)}</a>` : '—'}</td>
        <td><span class="pill ${esc(r.status)}">${esc(statusLabel(r.status))}</span>${r.suspended_reason ? `<div class="small muted">${esc(r.suspended_reason)}</div>` : ''}</td>
        <td>${esc(r.plan)}<div class="small muted">${esc(billing)}${Number(r.open_invoices) ? ` · ${r.open_invoices} open` : ''}</div></td>
        <td class="small">${esc({ none: 'not connected', manual_key: 'API key', platform: 'linked' }[r.clik_link] || r.clik_link)}</td>
        <td class="num">${r.projects}</td><td class="num">${r.listings} <span class="small muted">(${r.available} free)</span></td>
        <td class="num">${r.deals} <span class="small muted">(${r.deals_30d})</span></td><td class="num">${esc(kes(r.collected))}</td>
        <td class="num">${r.staff}</td><td class="small">${esc(r.last_activity ? date(r.last_activity) : '—')}</td>
        <td style="white-space:nowrap"><button class="btn btn-ghost btn-sm" data-bill="${esc(r.id)}">Billing</button>
          <button class="btn btn-ghost btn-sm" data-sub="${esc(r.id)}" data-live="${r.subdomain_live ? '' : '1'}">${r.subdomain_live ? 'Back to /s/ address' : 'Own subdomain live'}</button>
          <button class="btn btn-sm ${r.status === 'active' ? 'btn-ghost' : ''}" data-id="${esc(r.id)}" data-to="${r.status === 'active' ? 'suspended' : 'active'}">
          ${r.status === 'active' ? 'Suspend' : 'Unsuspend'}</button></td></tr>`;
      }).join('')}</tbody></table></div>
    <div id="billbox"></div>
    <p class="small muted">A company's own subdomain needs a DNS record, added once it has paid. Until then its site and staff area are
      at this host's /s/&lt;slug&gt;/ address; press "Own subdomain live" after adding the record (and the app's domain).</p>
    <p class="small muted">Suspending closes the company's public site and staff area and signs its staff out. Nothing is deleted.
      A company suspended for an unpaid invoice can still sign in to see it, and is unsuspended when the invoice is marked paid.</p>`;
  document.querySelectorAll('[data-to]').forEach((b) => (b.onclick = async () => {
    const to = b.dataset.to;
    if (to === 'suspended' && !(await confirmDialog({ title: `Suspend ${b.dataset.id}?`, message: 'Their site goes offline and their staff are signed out until you unsuspend it.', confirmLabel: 'Suspend', destructive: true }))) return;
    act(() => call(`/api/super/tenants/${encodeURIComponent(b.dataset.id)}/status`, { method: 'POST', body: { status: to } }), to === 'suspended' ? 'Suspended' : 'Active again');
  }));
  document.querySelectorAll('[data-bill]').forEach((b) => (b.onclick = () => billingBox(b.dataset.bill)));
  document.querySelectorAll('[data-sub]').forEach((b) => (b.onclick = async () => {
    const id = b.dataset.sub, live = Boolean(b.dataset.live);
    if (live && !(await confirmDialog({ title: `Move ${id} to its own subdomain?`, message: "Only once it has paid and its DNS record and the app's domain are in place, or its site stops loading.", confirmLabel: 'Move it' }))) return;
    act(() => call(`/api/super/tenants/${encodeURIComponent(id)}/subdomain`, { method: 'POST', body: { live } }), live ? 'Now on its own subdomain' : 'Back on the /s/ address');
  }));
}

async function billingBox(id) {
  const b = await call(`/api/super/tenants/${encodeURIComponent(id)}/billing`);
  $('billbox').innerHTML = `<div class="card" style="margin-top:.8rem"><h3>Billing: ${esc(id)}</h3>
    <p>${esc(b.planName)} · ${esc(b.state)}${b.state === 'trial' ? ` until ${esc(date(b.trialEndsAt))}` : ''}</p>
    <form id="billform" class="row" style="align-items:flex-end">
      <div><label>Plan</label><select name="plan">${b.plans.map((p) => `<option value="${esc(p.id)}" ${p.id === b.plan ? 'selected' : ''}>${esc(p.name)} (${esc(kes(p.price_monthly))})</option>`).join('')}</select></div>
      <div><label>State</label><select name="state"><option value="">(unchanged)</option><option value="trial">Restart trial</option><option value="active">Active (invoiced)</option><option value="comp">Complimentary</option></select></div>
      <div><label>Trial days</label><input name="trialDays" type="number" min="1" max="365" value="14" style="width:6rem" /></div>
      <button class="btn btn-sm">Save</button></form></div>`;
  $('billform').onsubmit = (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    act(() => call(`/api/super/tenants/${encodeURIComponent(id)}/billing`, { method: 'POST', body: { plan: f.plan, state: f.state || undefined, trialDays: Number(f.trialDays) } }), 'Saved');
  };
}

// ---------- invoices ----------
async function invoices() {
  const rows = await call('/api/super/invoices');
  $('tabbody').innerHTML = `<div class="card">
    <div class="row spread"><h3 style="margin:0">Invoices</h3><button class="btn btn-ghost btn-sm" id="runbilling">Run billing now</button></div>
    <p class="small muted">Kweli takes no payments itself: record each payment here when it arrives.</p>
    <table class="cards-sm"><thead><tr><th>Number</th><th>Company</th><th>Period</th><th>Plan</th><th class="num">Amount</th><th>Due</th><th>Status</th><th></th></tr></thead><tbody>
    ${rows.map((i) => `<tr><td>${esc(i.number)}</td><td>${esc(i.tenant_name)}</td><td class="small">${esc(date(i.period_start))} to ${esc(date(i.period_end))}</td>
      <td>${esc(i.plan)}</td><td class="num">${esc(kes(i.amount))}</td>
      <td class="${i.status === 'open' && new Date(i.due_at) < new Date() ? 'bad' : ''}">${esc(date(i.due_at))}</td>
      <td>${esc(i.status)}${i.paid_ref ? ` <span class="small muted">${esc(i.paid_ref)}</span>` : ''}</td>
      <td>${i.status === 'open' ? `<button class="btn btn-sm" data-paid="${i.id}">Mark paid</button> <button class="btn btn-ghost btn-sm" data-void="${i.id}">Void</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="8" class="muted">No invoices yet.</td></tr>'}
    </tbody></table></div>`;
  $('runbilling').onclick = () => act(async () => {
    const r = await call('/api/super/billing/run', { method: 'POST' });
    toast(`Invoiced ${r.invoiced.length}, suspended ${r.suspended.length}`, 'ok');
  });
  document.querySelectorAll('[data-paid]').forEach((b) => (b.onclick = async () => {
    const ref = await promptDialog({ title: 'Mark this invoice paid', label: 'Payment reference', placeholder: 'For example, the M-Pesa receipt', maxLength: 60, confirmLabel: 'Mark paid' });
    if (ref === null) return;
    act(() => call(`/api/super/invoices/${b.dataset.paid}/paid`, { method: 'POST', body: { ref } }), 'Recorded');
  }));
  document.querySelectorAll('[data-void]').forEach((b) => (b.onclick = async () => {
    const note = await promptDialog({ title: 'Void this invoice?', label: 'Why?', multiline: true, maxLength: 300, confirmLabel: 'Void invoice', destructive: true });
    if (note === null) return;
    act(() => call(`/api/super/invoices/${b.dataset.void}/void`, { method: 'POST', body: { note } }), 'Voided');
  }));
}

// ---------- domains ----------
async function domains() {
  const rows = await call('/api/super/domains');
  $('tabbody').innerHTML = `<div class="card"><h3>Custom domains</h3>
    <table class="cards-sm"><thead><tr><th>Domain</th><th>Company</th><th>Status</th><th>Last check</th><th></th></tr></thead><tbody>
    ${rows.map((d) => `<tr><td>${esc(d.host)}</td><td>${esc(d.tenant_id)}</td><td>${d.verified ? `live since ${esc(date(d.verified_at))}` : 'waiting for DNS'}</td>
      <td class="small">${d.checked_at ? esc(date(d.checked_at)) : '—'} ${d.last_error ? `<span class="bad">${esc(d.last_error)}</span>` : ''}</td>
      <td>${d.verified ? '' : `<button class="btn btn-ghost btn-sm" data-force="${esc(d.host)}">Mark verified</button>`}
        <button class="btn btn-ghost btn-sm" data-drop="${esc(d.host)}">Remove</button></td></tr>`).join('') || '<tr><td colspan="5" class="muted">No custom domains yet.</td></tr>'}
    </tbody></table>
    <p class="small muted">Certificates are issued by the TLS proxy only for live domains (it asks <code>/api/platform/domain-check</code>).</p></div>`;
  document.querySelectorAll('[data-drop]').forEach((b) => (b.onclick = async () => {
    if (await confirmDialog({ title: `Remove ${b.dataset.drop}?`, message: "The company's site stops answering at this address.", confirmLabel: 'Remove', destructive: true })) act(() => call('/api/super/domains/remove', { method: 'POST', body: { host: b.dataset.drop } }), 'Removed');
  }));
  document.querySelectorAll('[data-force]').forEach((b) => (b.onclick = async () => {
    if (await confirmDialog({ title: `Route ${b.dataset.force} without the DNS check?`, message: 'Only if you have confirmed the company owns it.', confirmLabel: 'Mark verified' })) act(() => call('/api/super/domains/verify', { method: 'POST', body: { host: b.dataset.force } }), 'Verified');
  }));
}

// ---------- 3D processing: where scans are made ----------
async function processing() {
  const s = await call('/api/super/compute');
  const q = s.queue || {};
  const live = (w) => (w.online ? '<span class="pill ok">Online</span>' : w.state === 'starting' ? '<span class="pill warn">Starting</span>' : '<span class="pill muted">Offline</span>');
  $('tabbody').innerHTML = `<div class="card"><h3>Where 3D scans are processed</h3>
    <p class="small muted">Phone videos become 3D scans on a computer with a GPU, never on this server. Your own computers always take scans when they are on.</p>
    <form id="cmode" class="vstack" style="gap:.5rem">
      <label class="row"><input type="radio" name="mode" value="own" ${s.mode === 'own' ? 'checked' : ''} style="width:auto"> <span><b>Own computers only</b> · free; scans wait until one of your computers is on</span></label>
      <label class="row"><input type="radio" name="mode" value="cloud" ${s.mode === 'cloud' ? 'checked' : ''} ${s.cloudReady ? '' : 'disabled'} style="width:auto"> <span><b>Also rent cloud GPUs when scans are waiting</b> · RunPod, billed by the hour, stopped when idle</span></label>
      ${s.cloudReady ? '' : `<div class="alert alert-info small">Cloud GPUs aren't set up yet:<ul style="margin:.3rem 0 0">${s.cloudProblems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></div>`}
      <fieldset class="grid2" style="border:0;padding:0;margin:0">
        <label>GPU <input name="gpu" value="${esc(s.cloud.gpu)}"></label>
        <label>Worker image <input name="image" value="${esc(s.cloud.image)}" placeholder="ghcr.io/you/kweli-worker:1"></label>
        <label>Machines at once <input name="maxMachines" type="number" min="1" max="4" value="${s.cloud.maxMachines}"></label>
        <label>Hard stop after (hours) <input name="maxHours" type="number" min="1" max="12" value="${s.cloud.maxHours}"></label>
        <label>Stop when idle for (minutes) <input name="idleMinutes" type="number" min="1" max="60" value="${s.cloud.idleMinutes}"></label>
      </fieldset>
      <div><button class="btn btn-sm">Save</button></div>
    </form></div>
  <div class="card" style="margin-top:1rem"><div class="spread"><h3 style="margin:0">Computers</h3><button class="btn btn-sm" id="addw">Add a computer</button></div>
    <div id="newkey"></div>
    <table class="cards-sm"><thead><tr><th>Name</th><th>Kind</th><th>State</th><th>Last seen</th><th>Doing</th><th></th></tr></thead><tbody>
    ${s.workers.map((w) => `<tr><td>${esc(w.name)}${w.info?.os ? `<br><span class="xs muted">${esc(w.info.os)} · ${esc(String(w.info.memGb || ''))} GB</span>` : ''}</td>
      <td>${w.kind === 'cloud' ? `Rented${w.hourlyUsd ? ` · $${w.hourlyUsd.toFixed(2)}/h` : ''}` : 'Own'}</td><td>${w.state === 'stopped' ? '<span class="pill muted">Stopped</span>' : live(w)}</td>
      <td class="small">${w.lastSeenAt ? esc(dateTime(w.lastSeenAt)) : 'never'}</td><td class="small">${w.currentJob ? 'Making a scan' : '—'}</td>
      <td>${w.state === 'stopped' ? '' : `<button class="btn btn-ghost btn-sm" data-revoke="${esc(w.id)}">${w.kind === 'cloud' ? 'Stop' : 'Remove'}</button>`}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No computers yet. Add one, then run the worker on it (worker/README.md).</td></tr>'}
    </tbody></table>
    <p class="small muted">Scans: ${q.queued || 0} waiting · ${q.running || 0} being made · ${q.done || 0} done and ${q.failed || 0} failed in the last 7 days.</p></div>`;
  $('cmode').onsubmit = (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    act(() => call('/api/super/compute', { method: 'POST', body: { mode: f.mode, cloud: { gpu: f.gpu, image: f.image, maxMachines: Number(f.maxMachines), maxHours: Number(f.maxHours), idleMinutes: Number(f.idleMinutes) } } }), 'Saved');
  };
  $('addw').onclick = async () => {
    const name = await promptDialog({ title: 'Add a computer', label: 'Name', placeholder: 'For example, Office Mac', required: true, maxLength: 80, confirmLabel: 'Add' });
    if (!name) return;
    try {
      const r = await call('/api/super/compute/workers', { method: 'POST', body: { name } });
      $('newkey').innerHTML = `<div class="alert alert-ok small" style="margin:.6rem 0">Key for <b>${esc(name)}</b>, shown only now. On that computer, in the Kweli folder, run:
        <pre style="white-space:pre-wrap;margin:.4rem 0 0">KWELI_URL=${esc(location.origin)} KWELI_WORKER_KEY=${esc(r.key)} node worker/capture-worker.mjs</pre></div>`;
    } catch (e) { toast(e.message, 'error'); }
  };
  document.querySelectorAll('[data-revoke]').forEach((b) => (b.onclick = async () => {
    if (await confirmDialog({ title: 'Remove this computer?', message: 'Its key stops working and any scan it was making goes back to the queue.', confirmLabel: 'Remove', destructive: true })) act(() => call(`/api/super/compute/workers/${b.dataset.revoke}`, { method: 'DELETE' }), 'Removed');
  }));
}

// ---------- Clik platform ----------
async function clik() {
  const [c, k] = await Promise.all([call('/api/super/clik'), call('/api/super/clik/check').catch((e) => ({ error: e.message, features: [] }))]);
  const STATE = { live: ['ok', 'Live'], waiting: ['warn', 'Waiting'], missing: ['muted', 'Not in Clik yet'] };
  $('tabbody').innerHTML = `<div class="card"><h3>What live Clik can do now</h3>
    <p class="small muted">Checked ${esc(dateTime(k.checkedAt))} against ${esc(k.clik || 'no Clik')}. Each feature switches on by itself once Clik can do it.</p>
    ${k.error ? `<p class="bad">${esc(k.error)}</p>` : ''}
    <table><thead><tr><th>Feature</th><th>State</th><th>Detail</th></tr></thead><tbody>
    ${k.features.map((f) => `<tr><td>${esc(f.label)}</td><td><span class="pill ${STATE[f.state][0]}">${STATE[f.state][1]}</span></td>
      <td class="small">${esc(f.detail)}${f.needs ? `<br><span class="muted">Needs: ${esc(f.needs)}</span>` : ''}</td></tr>`).join('')}
    </tbody></table></div>
  <div class="card" style="margin-top:1rem"><h3>Clik platform</h3>
    <p>${c.platform ? 'Platform key set' : '<b>No platform key</b> (CLIK_PLATFORM_KEY)'} · ${c.webhooks ? 'webhook secret set' : '<b>No webhook secret</b> (CLIK_WEBHOOK_SECRET)'}</p>
    ${c.error ? `<p class="bad">${esc(c.error)}</p>` : ''}
    ${c.businesses ? `<table><thead><tr><th>Business</th><th>Company</th><th>Status</th><th>Mode</th></tr></thead><tbody>
      ${c.businesses.map((b) => `<tr><td><code>${esc(b.id)}</code> ${esc(b.name || '')}</td><td>${esc(b.external_id || '')}</td><td>${esc(b.status)}</td><td>${b.livemode ? 'live' : 'test'}</td></tr>`).join('')}
      </tbody></table>` : ''}
    <h3>Recent webhook events</h3>
    <table class="cards-sm"><thead><tr><th>Received</th><th>Event</th><th>Company</th><th>Status</th><th></th></tr></thead><tbody>
    ${c.events.map((e) => `<tr><td class="small">${esc(dateTime(e.received_at))}</td><td><code>${esc(e.type)}</code></td><td>${esc(e.tenant_id || e.business)}</td>
      <td>${esc(e.status)}${e.attempts > 1 ? ` (${e.attempts} tries)` : ''}</td><td class="small bad">${esc(e.error || '')}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">None yet.</td></tr>'}
    </tbody></table></div>`;
}

// ---------- Clik usage per company (#691) ----------
let usageMonth = new Date().toISOString().slice(0, 7);
async function usage() {
  const [y, m] = usageMonth.split('-').map(Number);
  const to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const u = await call(`/api/super/clik/usage?from=${usageMonth}-01&to=${to}`);
  if (!u.available) {
    $('tabbody').innerHTML = `<div class="card empty"><div class="icon">${icon('chart', 22)}</div><h3>No usage from Clik</h3><p class="small">${esc(u.reason)}</p></div>`;
    return;
  }
  const t = u.totals;
  const CLASS = { land_sale: 'Land', property_sale: 'Homes for sale', long_rental: 'Rentals', short_stay: 'Stays' };
  $('tabbody').innerHTML = `<div class="card">
    <div class="spread"><div><h3 style="margin:0">Clik usage per company</h3><p class="small muted" style="margin:.2rem 0 0">What each company did on Clik through Kweli, ${esc(date(u.period.from))} to ${esc(date(u.period.to))} (${esc(u.period.timezone)}). Read from Clik's platform usage API.</p></div>
      <label class="row" style="margin:0;font-weight:500">Month <input type="month" id="umonth" value="${esc(usageMonth)}" style="width:auto" /></label></div>
    <div class="totals" style="margin-top:1rem">
      <div class="card card-quiet"><b>${Number(t.businesses) || 0}</b><span>Businesses (${Number(t.businesses_by_status.active) || 0} active, ${Number(t.businesses_by_status.suspended) || 0} suspended, ${Number(t.businesses_by_status.revoked) || 0} disconnected)</span></div>
      <div class="card card-quiet"><b>${Number(t.listings_active) || 0}</b><span>Live listings: ${Object.entries(CLASS).map(([k, l]) => `${Number(t.listings_by_class[k]) || 0} ${l.toLowerCase()}`).join(', ')}</span></div>
      <div class="card card-quiet"><b>${Number(t.deals_started) || 0}</b><span>Deals started</span></div>
      <div class="card card-quiet"><b>${Number(t.deals_enacted) || 0}</b><span>Deals running (agreed)</span></div>
      <div class="card card-quiet"><b>${Number(t.deals_completed) || 0}</b><span>Deals completed</span></div>
    </div>
    <div class="table-wrap"><table><thead><tr><th>Company</th><th>Status</th><th class="num">Live listings</th>${Object.values(CLASS).map((l) => `<th class="num">${l}</th>`).join('')}<th class="num">Started</th><th class="num">Running</th><th class="num">Completed</th></tr></thead><tbody>
    ${u.businesses.map((b) => `<tr><td><b>${esc(b.tenant || b.external_id || '—')}</b><div class="xs muted"><code>${esc(b.business)}</code>${b.kweli ? '' : ' · not a Kweli company'}</div></td>
      <td><span class="badge b-${b.status === 'active' ? 'ok' : b.status === 'suspended' ? 'warn' : 'bad'}">${esc(statusLabel(b.status))}</span></td>
      <td class="num">${b.listings_active == null ? '—' : Number(b.listings_active)}</td>${Object.keys(CLASS).map((k) => `<td class="num">${Number(b.listings_by_class?.[k]) || 0}</td>`).join('')}
      <td class="num">${Number(b.deals_started) || 0}</td><td class="num">${Number(b.deals_enacted) || 0}</td><td class="num">${Number(b.deals_completed) || 0}</td></tr>`).join('') || '<tr><td colspan="10" class="muted">No company has linked to Clik yet.</td></tr>'}
    </tbody></table></div></div>`;
  $('umonth').onchange = (e) => {
    if (/^\d{4}-\d{2}$/.test(e.target.value)) {
      usageMonth = e.target.value;
      usage();
    }
  };
}

// ---------- audit ----------
async function audit(_rows, before = null) {
  const rows = await call(`/api/super/audit${before ? `?before=${before}` : ''}`);
  const html = rows.map((e) => `<tr><td class="small">${esc(dateTime(e.created_at))}</td><td>${esc(e.tenant_id || '—')}</td>
    <td>${esc(e.actor || e.actor_kind)} <span class="small muted">${esc(e.actor_kind)}</span></td><td><code>${esc(e.action)}</code></td><td>${esc(e.target)}</td>
    <td class="small muted">${esc(Object.entries(e.detail).map(([k, v]) => `${k}: ${v}`).join(', '))}</td><td class="small muted">${esc(e.ip)}</td></tr>`).join('');
  if (!before) {
    $('tabbody').innerHTML = `<div class="card"><h3>Audit log</h3><table class="cards-sm"><thead><tr><th>When</th><th>Company</th><th>Who</th><th>What</th><th>On</th><th>Details</th><th>IP</th></tr></thead>
      <tbody id="auditrows"></tbody></table><button class="btn btn-ghost btn-sm" id="auditmore" hidden>Older</button></div>`;
  }
  $('auditrows').insertAdjacentHTML('beforeend', html);
  $('auditmore').hidden = rows.length < 100;
  $('auditmore').onclick = () => audit(null, rows.at(-1).id);
}

$('logout').onclick = () => {
  sessionStorage.removeItem('kweli-super');
  token = '';
  login();
};
token ? load() : login();
