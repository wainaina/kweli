import { api, esc, kes, date, dateTime, planLabel, statusLabel, loadBrand, toast, icon, openDocument } from './common.js';
import { confirmDialog, promptDialog } from './ui.js';
import { renderCaptures } from './admin-captures.js';
import { renderShare } from './admin-share.js';
import { renderStock } from './admin-stock.js';
import { renderReports } from './admin-reports.js';
import { renderMessages, messageBox } from './admin-messages.js';
import { changeBox, changeRows, wireDecisions } from './admin-changes.js';
import { renderLettings } from './admin-lettings.js';
import { filterBar, filtersFor, optionsOf, matchesText, inDates, typeOf, PROPERTY_TYPES } from './filters.js';
import { timelineHtml, chatHtml, scrollChat, notesPanel, setBell, stateBadge } from './clik-ui.js';

const $ = (id) => document.getElementById(id);
// One sign-in per company, also when several share the platform host under /s/<slug>/.
const STAFF_KEY = `kweli-staff${location.pathname.match(/^\/s\/[a-z0-9-]+/)?.[0] || ''}`;
let token = sessionStorage.getItem(STAFF_KEY) || '';
let tab = ['#settings', '#plan', '#activity', '#clik', '#captures'].includes(location.hash) ? location.hash.slice(1) : 'pipeline';
let brand = {};
let data = null;
let me = null;

const call = (path, opts = {}) =>
  api(path, { ...opts, token }).catch((e) => {
    if (e.status === 401) {
      sessionStorage.removeItem(STAFF_KEY);
      token = '';
      login('Your session ended. Please sign in.');
    }
    throw e;
  });

function login(error = '') {
  hideNav();
  $('logout').hidden = true;
  $('bell').hidden = true;
  $('page').innerHTML = `
    <div class="card" style="max-width:400px;margin:3rem auto;padding:1.6rem">
      <div class="eyebrow">Staff area</div>
      <h2 style="margin-top:.2rem">Sign in</h2>
      ${brand.signInWithClik ? `<a class="btn btn-clik btn-block" href="./clik/auth/start?for=staff">Sign in with Clik</a>
        <div class="row" style="margin:1rem 0 .2rem;color:var(--muted)"><hr style="flex:1;border:0;border-top:1px solid var(--line)"><span class="xs">or with your password</span><hr style="flex:1;border:0;border-top:1px solid var(--line)"></div>` : ''}
      <form id="login">
        <label for="em">Email</label><input id="em" type="email" required autocomplete="username" />
        <label for="pw">Password</label><input id="pw" type="password" required autocomplete="current-password" />
        <div class="error" role="alert">${esc(error)}</div><button class="btn btn-block">Sign in</button></form>
      ${brand.signInWithClik ? '<p class="hint">Sign in with Clik works for staff whose Clik email matches their staff email.</p>' : ''}
    </div>`;
  $('login').onsubmit = async (e) => {
    e.preventDefault();
    try {
      e.submitter && (e.submitter.disabled = true);
      const r = await api('/api/admin/login', { method: 'POST', body: { email: $('em').value, password: $('pw').value } });
      token = r.token;
      sessionStorage.setItem(STAFF_KEY, token);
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
  $('bell').hidden = false;
  refreshBell();
  buildNav();
  // Paused for an unpaid invoice: only the plan and invoices are open, so the owner can settle it.
  if (me.suspended === 'billing') { tab = 'plan'; syncNav(); return renderSuspended(); }
  if (!data) $('page').innerHTML = `<div class="kpis">${'<div class="card"><div class="skeleton sk-line short"></div><div class="skeleton sk-line"></div></div>'.repeat(4)}</div><div class="skeleton sk-block"></div>`;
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
  const leads = data.deals.filter((d) => ['enquiry', 'visit_booked', 'visited'].includes(d.stage)).length;
  return `<div class="kpis">
    <div class="card kpi"><b>${(plots.available?.n || 0)}</b><span>Plots and apartments available (${esc(kes(plots.available?.v))})</span></div>
    <div class="card kpi"><b>${(plots.reserved?.n || 0) + (plots.held?.n || 0)}</b><span>Reserved</span></div>
    <div class="card kpi"><b>${plots.sold?.n || 0}</b><span>Sold</span></div>
    <div class="card kpi"><b>${leads}</b><span>Open leads</span></div>
    <div class="card kpi"><b>${esc(kes(data.collected30))}</b><span>Collected, last 30 days</span></div>
    <div class="card kpi"><b>${esc(kes(receivable))}</b><span>Still to collect on open sales</span></div>
    <div class="card kpi"><b style="color:${arrears ? 'var(--bad)' : 'inherit'}">${esc(kes(arrears))}</b><span>Overdue installments</span></div>
  </div>`;
}

// ---------------- Left drawer menu ----------------
// Desktop: always there on the left, folds down to icons (remembered). Phone and tablet: slides in over the page.
const SECTIONS = [
  { id: 'pipeline', label: 'Pipeline', icon: 'board' },
  { id: 'followups', label: 'Follow-ups', icon: 'bell' },
  { id: 'visits', label: 'Site visits', icon: 'calendar' },
  { id: 'arrears', label: 'Arrears', icon: 'alert' },
  { id: 'stock', label: 'Projects and prices', icon: 'home' },
  { id: 'lettings', label: 'Lettings', icon: 'key' },
  { id: 'captures', label: 'Walk-throughs', icon: 'camera' },
  { id: 'share', label: 'Share and ads', icon: 'megaphone' },
  { id: 'reports', label: 'Reports', icon: 'chart' },
  { id: 'messages', label: 'Messages', icon: 'mail' },
  { id: 'clik', label: 'Clik', icon: 'link', owner: true },
  { id: 'settings', label: 'Settings', icon: 'gear', owner: true },
  { id: 'plan', label: 'Plan and invoices', icon: 'card', owner: true },
  { id: 'activity', label: 'Activity', icon: 'pulse', owner: true },
];
const sectionLabel = (id) => SECTIONS.find((x) => x.id === id)?.label || '';
const narrow = () => matchMedia('(max-width: 900px)').matches;

function buildNav() {
  const list = me.suspended === 'billing' ? SECTIONS.filter((x) => x.id === 'plan') : SECTIONS.filter((x) => !x.owner || me.role === 'owner');
  $('sidenav').innerHTML = `<div class="nav-items">${list.map((x) => `<button class="nav-item" data-tab="${x.id}" title="${esc(x.label)}">${icon(x.icon, 19)}<span>${esc(x.label)}</span></button>`).join('')}</div>
    <div class="nav-foot">
      <a class="nav-item" href="./" target="_blank" title="Public site">${icon('external', 19)}<span>Public site</span></a>
      <button class="nav-item nav-fold" id="navfold" title="Fold the menu">${icon('collapse', 19)}<span>Fold the menu</span></button>
    </div>`;
  $('sidenav').querySelectorAll('[data-tab]').forEach((b) => (b.onclick = () => go(b.dataset.tab)));
  $('navfold').onclick = () => {
    const folded = document.body.classList.toggle('nav-folded');
    localStorage.setItem('kweli-nav-folded', folded ? '1' : '');
    $('navfold').querySelector('span').textContent = folded ? 'Open the menu' : 'Fold the menu';
  };
  if (localStorage.getItem('kweli-nav-folded')) { document.body.classList.add('nav-folded'); $('navfold').querySelector('span').textContent = 'Open the menu'; }
  $('sidenav').hidden = false;
  $('navtoggle').hidden = false;
  document.body.classList.add('has-nav');
  syncNav();
}

function syncNav() {
  $('sidenav').querySelectorAll('[data-tab]').forEach((b) => {
    if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
}

function hideNav() {
  $('sidenav').hidden = true;
  $('navtoggle').hidden = true;
  document.body.classList.remove('has-nav');
  setDrawer(false);
}

function setDrawer(open) {
  document.body.classList.toggle('nav-open', open);
  $('navtoggle').setAttribute('aria-expanded', String(open));
  $('scrim').hidden = !open;
  if (open) $('sidenav').querySelector('[aria-current]')?.focus() || $('sidenav').querySelector('.nav-item')?.focus();
}

function go(id) {
  tab = id;
  if (narrow()) setDrawer(false);
  if (me.suspended === 'billing') { tab = 'plan'; syncNav(); return renderSuspended(); }
  render();
  $('page').focus({ preventScroll: true });
  window.scrollTo({ top: 0 });
}

$('navtoggle').onclick = () => {
  if (narrow()) setDrawer(!document.body.classList.contains('nav-open'));
  else $('navfold')?.click();
};
$('scrim').onclick = () => setDrawer(false);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.body.classList.contains('nav-open')) { setDrawer(false); $('navtoggle').focus(); }
});

// Each time a page is drawn it gets a new number; a slow answer for a page no longer shown is dropped.
let renderSeq = 0;
const stillOn = (seq) => seq === renderSeq;

function render() {
  renderSeq++;
  $('page').innerHTML = `
    ${data.mpesaMode === 'simulate' ? '<p class="banner" style="border-radius:8px">M-Pesa is in simulation mode: payments are not real.</p>' : ''}
    <div class="spread section-head">
      <div><h1 class="page-title">${esc(sectionLabel(tab))}</h1><span class="small muted" id="tabnote"></span></div>
      <span class="row">${tab === 'pipeline' && canEdit() ? '<button class="btn btn-clik btn-sm" id="newoffer">New offer on Clik</button>' : ''}<button class="btn btn-ghost btn-sm" id="refresh">Refresh</button></span>
    </div>
    ${tab === 'pipeline' ? kpis() : ''}
    <div id="tabbody"></div>`;
  $('page').querySelectorAll('[data-tab]').forEach((b) => (b.onclick = () => go(b.dataset.tab)));
  $('refresh').onclick = () => load();
  syncNav();
  if ($('newoffer')) $('newoffer').onclick = () => newOffer();
  if (tab === 'pipeline') renderBoard();
  else if (tab === 'visits') renderVisits();
  else if (tab === 'followups') renderFollowUps();
  else if (tab === 'settings') renderSettings();
  else if (tab === 'plan') renderPlan();
  else if (tab === 'activity') renderActivity();
  else if (tab === 'clik') renderClik();
  else if (tab === 'lettings') renderLettings({ token: () => token, canEdit, body: $('tabbody'), note: (t) => ($('tabnote').textContent = t) }).catch((e) => ($('tabbody').innerHTML = `<div class="alert alert-bad">${esc(e.message)}</div>`));
  else if (tab === 'messages') renderMessages({ token: () => token, isOwner: () => me?.role === 'owner', canEdit, body: $('tabbody'), note: (t) => ($('tabnote').textContent = t), openDeal: (id) => openDeal(id) }).catch((e) => ($('tabbody').innerHTML = `<div class="alert alert-bad">${esc(e.message)}</div>`));
  else if (tab === 'reports') renderReports({ token: () => token, isOwner: () => me?.role === 'owner', body: $('tabbody'), note: (t) => ($('tabnote').textContent = t) }).catch((e) => ($('tabbody').innerHTML = `<div class="alert alert-bad">${esc(e.message)}</div>`));
  else if (tab === 'stock') renderStock({ token: () => token, canEdit, isOwner: () => me?.role === 'owner', body: $('tabbody'), note: (t) => ($('tabnote').textContent = t) }).catch((e) => ($('tabbody').innerHTML = `<div class="alert alert-bad">${esc(e.message)}</div>`));
  else if (tab === 'share') renderShare({ token: () => token, canEdit, body: $('tabbody'), note: (t) => ($('tabnote').textContent = t) }).catch((e) => ($('tabbody').innerHTML = `<div class="alert alert-bad">${esc(e.message)}</div>`));
  else if (tab === 'captures') renderCaptures({ token: () => token, canEdit, body: $('tabbody'), note: (t) => ($('tabnote').textContent = t) }).catch((e) => ($('tabbody').innerHTML = `<div class="alert alert-bad">${esc(e.message)}</div>`));
  else renderArrears();
}

function card(d) {
  return `<button class="deal" data-deal="${d.id}" aria-label="${esc(`${d.customer}, ${d.project}${d.plot ? ` ${d.plot}` : ''}, ${d.ref}${d.clik ? `, on Clik: ${d.clik.stateLabel}` : ''}`)}">
    <div class="spread"><span class="who">${esc(d.customer)}</span><span class="small muted">${esc(d.ref)}</span></div>
    <div class="small muted">${esc(d.project)}${d.plot ? ` · ${esc(d.plot)}` : ''}</div>
    ${d.price && !d.clik ? `<div class="small">${esc(kes(d.paid))} / ${esc(kes(d.price + d.title_fee))} · ${esc(planLabel(d.plan_months))}</div>` : d.price ? `<div class="small">${esc(kes(d.price))}</div>` : ''}
    ${d.visit_date && !d.plot ? `<div class="small">Visit ${esc(date(d.visit_date))}</div>` : ''}
    ${d.stage === 'reserved' && d.reserved_until ? `<div class="small">Deposit due ${esc(date(d.reserved_until))}</div>` : ''}
    ${d.arrears ? `<div class="arrears">${esc(kes(d.arrears))} overdue</div>` : ''}
    ${d.stage === 'lost' ? `<div class="small muted">${esc(d.lost_reason)}</div>` : ''}
    ${d.cameFrom ? `<div class="xs muted">From ${esc(d.cameFrom)}</div>` : ''}
    ${d.follow_up_on || d.assignee ? `<div class="xs ${d.follow_up_on && d.follow_up_on <= localDay() ? 'st-overdue' : 'muted'}">${d.follow_up_on ? `Call ${esc(date(d.follow_up_on))}` : ''}${d.follow_up_on && d.assignee ? ' · ' : ''}${esc(d.assignee || '')}</div>` : ''}
    ${d.clik ? `<div class="row" style="margin-top:.35rem;gap:.3rem"><span class="badge b-clik">Clik</span>${stateBadge(d.clik)}${d.clik.progress ? `<span class="xs muted">${d.clik.progress}%</span>` : ''}</div>` : ''}
  </button>`;
}

/** Fields shared by the pages that list deals: search, project, property type and who has the lead. */
const dealFields = (rows, extra = []) => [
  { key: 'q', type: 'search', label: 'Search', placeholder: 'Search name, phone, reference or unit' },
  { key: 'project', type: 'select', label: 'Project', all: 'All projects', options: optionsOf(rows, (d) => d.project) },
  { key: 'type', type: 'select', label: 'Property type', all: 'All property types', options: PROPERTY_TYPES.filter(([k]) => rows.some((d) => typeOf(d.kind) === k)) },
  { key: 'who', type: 'select', label: 'Assigned to', all: 'Anyone', options: [...optionsOf(rows, (d) => d.assignee), ...(rows.some((d) => !d.assignee) ? [['-', 'Not assigned']] : [])] },
  ...extra,
];
const dealMatches = (d, f) => matchesText(f.q, d.customer, d.name, d.phone, d.ref, d.project, d.plot, d.pickup)
  && (!f.project || d.project === f.project) && (!f.type || typeOf(d.kind) === f.type)
  && (!f.who || (f.who === '-' ? !d.assignee : d.assignee === f.who));

function renderBoard() {
  $('tabbody').innerHTML = '<div id="fbar"></div><div id="fres"></div>';
  const bar = filterBar($('fbar'), 'pipeline', dealFields(data.deals, [
    { key: 'source', type: 'select', label: 'Came from', all: 'Any source', options: optionsOf(data.deals, (d) => d.cameFrom) },
    { key: 'flag', type: 'select', label: 'Needs', all: 'Everything', options: [['behind', 'Behind on payments'], ['call', 'Call due'], ['clik', 'On Clik']] },
  ]), draw);
  function draw(f) {
    const today = localDay();
    const rows = data.deals.filter((d) => dealMatches(d, f) && (!f.source || d.cameFrom === f.source)
      && (!f.flag || (f.flag === 'behind' ? d.arrears > 0 : f.flag === 'call' ? d.follow_up_on && d.follow_up_on <= today : !!d.clik)));
    bar.count(rows.length, data.deals.length, 'deals');
    $('fres').innerHTML = `<div class="board" role="region" aria-label="Pipeline stages">${data.stages
      .map((s) => {
        const ds = rows.filter((d) => d.stage === s.id);
        return `<section class="col" aria-label="${esc(s.label)}"><h4><span>${esc(s.label)}</span><span class="pill">${ds.length}</span></h4>${ds.map(card).join('') || '<p class="xs muted" style="text-align:center;margin:1.2rem 0">None</p>'}</section>`;
      })
      .join('')}</div>`;
    $('fres').querySelectorAll('[data-deal]').forEach((b) => (b.onclick = () => openDeal(b.dataset.deal)));
  }
  draw(bar.filters);
}

// Follow-ups: calls to make, overdue first. "Only mine" shows the leads assigned to me.
/** Today as YYYY-MM-DD where the user is (not UTC). */
const localDay = () => { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`; };
async function renderFollowUps() {
  const [all, waiting, priv] = await Promise.all([call('/api/admin/follow-ups?days=60'), call('/api/admin/changes?status=pending').catch(() => []), call('/api/admin/privacy').catch(() => [])]);
  const openPriv = priv.filter((r) => r.status === 'open');
  const today = localDay();
  const due = (d) => String(d).slice(0, 10);
  const group = (label, list) => (list.length ? `<h3 style="margin:1rem 0 .4rem">${esc(label)} <span class="muted small">${list.length}</span></h3>
    <div class="card"><table><tbody>${list.map((r) => `<tr><td style="width:7rem">${esc(date(due(r.follow_up_on)))}</td><td><b>${esc(r.customer)}</b><br><span class="small muted">${esc(r.project)}${r.plot ? ` · ${esc(r.plot)}` : ''}</span></td>
      <td class="small">${esc(r.follow_up_note || '')}</td><td class="small">${esc(r.assignee || 'Not assigned')}</td>
      <td>${String(r.phone).startsWith('clik:') ? '' : `<a class="btn btn-ghost btn-sm" href="tel:+${esc(r.phone)}">Call</a>`} <button class="btn btn-ghost btn-sm" data-deal="${r.id}">Open</button></td></tr>`).join('')}</tbody></table></div>` : '');
  $('tabbody').innerHTML = `${waiting.length ? `<h3 style="margin:1rem 0 .4rem">Changes waiting for an owner <span class="muted small">${waiting.length}</span></h3><div class="card"><table><tbody>${changeRows(waiting, { isOwner: me?.role === 'owner', showDeal: true })}</tbody></table></div>` : ''}
    ${openPriv.length ? `<h3 style="margin:1rem 0 .4rem">Requests to delete details <span class="muted small">${openPriv.length}</span></h3><div class="card"><table><tbody>${openPriv.map((r) => `<tr><td class="small">${esc(date(r.created_at))}</td><td><b>${esc(r.customer)}</b>${r.note ? `<div class="xs muted">“${esc(r.note)}”</div>` : ''}</td>
      <td class="small">${r.live ? 'Has a sale under way: keep the details until it is finished, and tell them so.' : 'No sale under way.'}</td>
      <td>${me?.role === 'owner' ? `${r.live ? '' : `<button class="btn btn-sm" data-erase="${r.id}">Delete their details</button> `}<button class="btn btn-ghost btn-sm" data-pclose="${r.id}">Close</button>` : '<span class="xs muted">For an owner</span>'}</td></tr>`).join('')}</tbody></table></div>` : ''}
    <div id="fbar" style="margin-top:1rem"></div><div id="fres"></div>`;
  const bar = filterBar($('fbar'), 'followups', dealFields(all, [
    { key: 'when', type: 'select', label: 'When', all: false, options: [['14', 'Overdue and next 2 weeks'], ['due', 'Overdue and today'], ['7', 'Overdue and next 7 days'], ['60', 'Overdue and next 60 days']] },
    { key: 'mine', type: 'check', label: 'Only leads assigned to me' },
  ]), draw, { when: '14' });
  function draw(f) {
    const until = f.when === 'due' ? today : (() => { const n = new Date(); n.setDate(n.getDate() + Number(f.when || 14)); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`; })();
    const rows = all.filter((r) => due(r.follow_up_on) <= until && dealMatches(r, f) && (!f.mine || r.assigned_to === me?.id));
    bar.count(rows.length, all.filter((r) => due(r.follow_up_on) <= until).length, 'calls');
    $('fres').innerHTML = `${group('Overdue', rows.filter((r) => due(r.follow_up_on) < today))}${group('Today', rows.filter((r) => due(r.follow_up_on) === today))}${group('Coming up', rows.filter((r) => due(r.follow_up_on) > today))}
      ${rows.length ? '' : `<div class="card muted">${all.length ? 'No calls match these filters.' : 'No follow-ups coming up. Set one on any lead from the pipeline.'}</div>`}`;
    $('fres').querySelectorAll('[data-deal]').forEach((b) => (b.onclick = () => openDeal(b.dataset.deal)));
    $('tabnote').textContent = `${rows.filter((r) => due(r.follow_up_on) <= today).length} due`;
  }
  draw(bar.filters);
  wireDecisions($('tabbody'), { token: () => token, after: () => renderFollowUps() });
  document.querySelectorAll('[data-erase]').forEach((b) => (b.onclick = async () => {
    if (!(await confirmDialog({ title: "Delete this buyer's details?", message: "Their name, phone, email and messages are deleted. Payment records stay, without their name. This can't be undone.", confirmLabel: 'Delete', destructive: true }))) return;
    try { await call(`/api/admin/privacy/${b.dataset.erase}/erase`, { method: 'POST' }); toast('Deleted', 'ok'); renderFollowUps(); } catch (e) { toast(e.message, 'error'); }
  }));
  document.querySelectorAll('[data-pclose]').forEach((b) => (b.onclick = async () => {
    const outcome = await promptDialog({ title: 'Close this request', label: 'What did you tell them? (kept with the request)', multiline: true, maxLength: 300, confirmLabel: 'Close request' });
    if (outcome === null) return;
    try { await call(`/api/admin/privacy/${b.dataset.pclose}/close`, { method: 'POST', body: { outcome } }); renderFollowUps(); } catch (e) { toast(e.message, 'error'); }
  }));
  $('tabbody').querySelectorAll('[data-deal]:not(#fres [data-deal])').forEach((b) => (b.onclick = () => openDeal(b.dataset.deal)));
}

let team = null;
const VISIT_STATUS = { booked: 'Booked', attended: 'Attended', no_show: "Didn't come", cancelled: 'Cancelled' };
async function renderVisits() {
  const seq = renderSeq;
  $('tabbody').innerHTML = '<div id="fbar"></div><div id="fres"></div>';
  let visits = [];
  let fetchedFrom = null;
  let loading = 0;
  const fields = () => [
    { key: 'q', type: 'search', label: 'Search', placeholder: 'Search name, phone, reference or pickup' },
    { key: 'project', type: 'select', label: 'Estate', all: 'All estates', options: optionsOf(visits, (v) => v.project) },
    { key: 'type', type: 'select', label: 'Property type', all: 'All property types', options: PROPERTY_TYPES.filter(([k]) => visits.some((v) => typeOf(v.kind) === k)) },
    { key: 'pickup', type: 'select', label: 'Pickup', all: 'Any pickup', options: optionsOf(visits, (v) => v.pickup) },
    { key: 'status', type: 'select', label: 'Status', all: 'Any status', options: optionsOf(visits, (v) => v.status).map(([k]) => [k, VISIT_STATUS[k] || k]) },
    { key: 'from', type: 'date', label: 'From' },
    { key: 'to', type: 'date', label: 'To' },
  ];
  // Visits from a week ago unless an earlier "From" day is picked; then those are loaded too.
  // A date still being typed (year 0002, 0020…) is not a day to load from. Returns false when a newer load overtook this one.
  const load = async (from) => {
    const want = /^(19|20)\d\d-\d\d-\d\d$/.test(from || '') ? from : '';
    if (fetchedFrom === want) return true;
    const mine = ++loading;
    const rows = await call(`/api/admin/site-visits${want ? `?from=${encodeURIComponent(want)}` : ''}`);
    if (mine !== loading || !stillOn(seq)) return false;
    visits = rows.sort((a, b) => String(a.visit_date).localeCompare(String(b.visit_date)) || String(a.pickup).localeCompare(String(b.pickup)));
    fetchedFrom = want;
    return true;
  };
  const mount = () => filterBar($('fbar'), 'visits', fields(), async (f) => {
    const before = fetchedFrom;
    if (!(await load(f.from))) return;
    if (fetchedFrom !== before) {
      // New visits may bring new estates or pickups: redraw the bar, keeping the box being typed in.
      const at = document.activeElement?.dataset?.f;
      bar = mount();
      if (at) $('fbar').querySelector(`[data-f="${at}"]`)?.focus();
    }
    draw(f);
  });
  await load(filtersFor('visits').from);
  if (!stillOn(seq)) return;
  let bar = mount();
  function draw(f) {
    const rows = visits.filter((v) => matchesText(f.q, v.name, v.phone, v.ref, v.pickup, v.project) && (!f.project || v.project === f.project)
      && (!f.type || typeOf(v.kind) === f.type) && (!f.pickup || v.pickup === f.pickup) && (!f.status || v.status === f.status) && inDates(v.visit_date, f.from, f.to));
    bar.count(rows.length, visits.length, visits.length >= 2000 ? 'visits (the newest 2,000)' : 'visits');
    $('fres').innerHTML = `<div class="card"><table>
      <thead><tr><th>Date</th><th>Pickup</th><th>Name</th><th>Phone</th><th>Estate</th><th>Status</th><th></th></tr></thead>
      <tbody>${rows.length ? rows.map((v) => `<tr><td>${esc(date(v.visit_date))}</td><td>${esc(v.pickup)}</td><td>${esc(v.name)}</td>
        <td><a href="tel:+${esc(v.phone)}">+${esc(v.phone)}</a></td><td>${esc(v.project)}</td><td>${esc(VISIT_STATUS[v.status] || v.status)}</td>
        <td><button class="btn btn-ghost btn-sm" data-deal="${v.deal_id}">Open</button></td></tr>`).join('') : `<tr><td colspan="7" class="muted">${visits.length ? 'No visits match these filters.' : 'No visits booked'}</td></tr>`}</tbody></table></div>`;
    $('fres').querySelectorAll('[data-deal]').forEach((b) => (b.onclick = () => openDeal(b.dataset.deal)));
  }
  draw(bar.filters);
}

function renderArrears() {
  const all = data.deals.filter((d) => d.arrears > 0).sort((a, b) => b.arrears - a.arrears);
  $('tabbody').innerHTML = '<div id="fbar"></div><div id="fres"></div>';
  const bar = filterBar($('fbar'), 'arrears', dealFields(all, [
    { key: 'min', type: 'select', label: 'Overdue', all: 'Any amount', options: [['50000', 'Over KES 50,000'], ['200000', 'Over KES 200,000'], ['1000000', 'Over KES 1,000,000']] },
  ]), draw);
  function draw(f) {
    const rows = all.filter((d) => dealMatches(d, f) && (!f.min || d.arrears > Number(f.min)));
    bar.count(rows.length, all.length, 'buyers behind');
    $('tabnote').textContent = rows.length ? `${kes(rows.reduce((n, d) => n + d.arrears, 0))} overdue` : '';
    $('fres').innerHTML = `<div class="card"><table>
      <thead><tr><th>Buyer</th><th>Phone</th><th>Unit</th><th>Assigned to</th><th class="num">Overdue</th><th class="num">Paid</th><th></th></tr></thead>
      <tbody>${rows.length ? rows.map((d) => `<tr><td>${esc(d.customer)}<div class="xs muted">${esc(d.ref)}</div></td><td><a href="tel:+${esc(d.phone)}">+${esc(d.phone)}</a></td><td>${esc(d.project)} ${esc(d.plot)}</td>
        <td class="small">${esc(d.assignee || 'Not assigned')}</td><td class="num st-overdue">${esc(kes(d.arrears))}</td><td class="num">${esc(kes(d.paid))}</td><td><button class="btn btn-ghost btn-sm" data-deal="${d.id}">Open</button></td></tr>`).join('')
        : `<tr><td colspan="7" class="muted">${all.length ? 'No one matches these filters.' : 'No one is behind on payments.'}</td></tr>`}</tbody></table></div>`;
    $('fres').querySelectorAll('[data-deal]').forEach((b) => (b.onclick = () => openDeal(b.dataset.deal)));
  }
  draw(bar.filters);
}

const NEXT_ACTIONS = {
  enquiry: [['visited', 'Met them (visited)'], ['lost', 'Mark lost']],
  visit_booked: [['visited', 'Mark visit attended'], ['lost', 'Mark lost']],
  visited: [['lost', 'Mark lost']],
  reserved: [['lost', 'Cancel reservation (release it)']],
  paid_in_full: [['title_processing', 'Start title transfer']],
  title_processing: [['title_issued', 'Title issued to buyer']],
  lost: [['visit_booked', 'Reopen as lead']],
};

async function openDeal(id) {
  const opener = $('modal').hidden ? document.activeElement : lastOpener;
  lastOpener = opener;
  const d = await call(`/api/admin/deals/${id}`);
  team ||= await call('/api/admin/team').catch(() => []);
  const onClik = Boolean(d.clikDeal);
  const actions = canEdit() && !onClik ? NEXT_ACTIONS[d.stage] || [] : [];
  const realPhone = d.customer.phone && !String(d.customer.phone).startsWith('clik:');
  $('modalcard').innerHTML = `
    <button class="btn btn-ghost btn-sm" style="position:absolute;top:.7rem;right:.7rem" id="mclose" aria-label="Close">✕</button>
    <div class="eyebrow">${esc(d.ref)} · ${esc(d.stageLabel)}</div>
    <h2 id="mtitle" style="margin-top:.2rem">${esc(d.customer.name)}</h2>
    <p class="small">${realPhone ? `<a href="tel:+${esc(d.customer.phone)}">+${esc(d.customer.phone)}</a> · <a href="https://wa.me/${esc(d.customer.phone)}" target="_blank" rel="noopener">WhatsApp</a>` : '<span class="badge b-clik">Connected with Clik</span>'}
      ${d.customer.email ? ` · <a href="mailto:${esc(d.customer.email)}">${esc(d.customer.email)}</a>` : ''}</p>
    <p class="small">${esc(d.project.name)}${d.plot ? ` · ${esc(d.noun.toLowerCase())} <b>${esc(d.plot.number)}</b> (${esc(d.plot.sizeLabel)})` : ' · nothing chosen yet'}
      ${d.price && !onClik ? `${d.planMonths != null ? ` · ${esc(planLabel(d.planMonths))}` : ''} · price ${esc(kes(d.price))}` : ''}</p>
    ${d.cameFrom ? `<p class="small muted">Came from: ${esc(d.cameFrom)}</p>` : ''}
    ${canEdit() ? `<form id="fu" class="fu-form">
      <label>Looked after by <select name="assignedTo"><option value="">No one yet</option>${(team || []).map((u) => `<option value="${u.id}" ${String(u.id) === String(d.assignedTo) ? 'selected' : ''}>${esc(u.name || u.email)}</option>`).join('')}</select></label>
      <label>Call back on <input name="followUpOn" type="date" value="${esc(d.followUpOn || '')}"></label>
      <label style="flex:2">About <input name="followUpNote" maxlength="300" value="${esc(d.followUpNote || '')}" placeholder="e.g. send the price list, ask about the deposit"></label>
      <button class="btn btn-sm">Save</button></form>` : ''}
    ${onClik ? '<section id="clikpart" class="card card-quiet" style="margin:.8rem 0"><div class="skeleton sk-line short"></div><div class="skeleton sk-block"></div></section>' : ''}
    ${d.price && !onClik ? `<div class="figures">
      <div class="figure"><b>${esc(kes(d.paid))}</b><span>Paid</span></div>
      <div class="figure"><b>${esc(kes(d.balance))}</b><span>Balance incl. title fee</span></div>
      <div class="figure"><b style="color:${d.arrears ? 'var(--bad)' : 'inherit'}">${esc(kes(d.arrears))}</b><span>Overdue</span></div>
      <div class="figure"><b>${esc(d.nextDue ? date(d.nextDue.due) : '—')}</b><span>${esc(d.nextDue?.label || 'Nothing due')}</span></div>
    </div>` : ''}
    ${actions.length ? `<div class="row" style="margin:.6rem 0">${actions.map(([s, l]) => `<button class="btn btn-sm ${s === 'lost' ? 'btn-ghost' : ''}" data-stage="${s}">${esc(l)}</button>`).join('')}</div>` : ''}
    ${canEdit() && !onClik && d.plot && ['reserved', 'deposit_paid', 'checkout', 'lost'].includes(d.stage) ? `
    <details><summary>Record a bank, cash or Paybill payment</summary>
      <form id="manual" class="row" style="align-items:flex-end">
        <div style="flex:1"><label>Amount</label><input name="amount" type="number" min="1" required /></div>
        <div style="flex:1"><label>Method</label><select name="method"><option value="bank">Bank transfer</option><option value="mpesa_paybill">M-Pesa Paybill</option><option value="cash">Cash at office</option></select></div>
        <div style="flex:1"><label>Receipt / ref</label><input name="receipt" required /></div>
        <button class="btn btn-sm">Record</button>
      </form>
    </details>` : ''}
    ${d.schedule.length && !onClik ? `<details><summary>Payment schedule</summary><table>${d.schedule.map((r) => `<tr><td>${esc(r.label)}</td><td>${esc(date(r.due))}</td><td class="num">${esc(kes(r.amount))}</td><td class="st-${esc(r.status)}">${esc(r.status)}</td></tr>`).join('')}</table></details>` : ''}
    ${onClik && !d.payments.length ? '' : `<details ${d.payments.length ? 'open' : ''}><summary>Payments in Kweli (${d.payments.length})</summary><table>${d.payments.map((p) => `<tr><td>${esc(date(p.completed_at || p.created_at))}</td><td>${esc(p.method)}</td><td>${esc(p.receipt || '')}</td><td class="num">${esc(kes(p.amount))}</td><td>${esc(p.status)}</td></tr>`).join('') || '<tr><td class="muted">None</td></tr>'}</table></details>`}
    <div id="docs" class="row" style="flex-wrap:wrap;gap:.4rem;margin:.6rem 0"></div>
    ${canEdit() && !onClik ? '<div id="msgbox"></div>' : ''}
    ${canEdit() && !onClik && d.plot && !['enquiry', 'visit_booked', 'visited', 'checkout'].includes(d.stage) ? '<div id="chgbox"></div>' : ''}
    <h4 style="margin-top:.8rem">Activity</h4>
    ${canEdit() ? `<form id="note" class="row"><input name="note" aria-label="Add a note" placeholder="Add a note (call outcome, documents received…)" style="flex:1" /><button class="btn btn-sm">Add</button></form>` : ''}
    ${d.tourViews?.length ? `<div class="small" style="margin:.4rem 0"><b>Walk-throughs watched</b>${d.tourViews.map((v) => `<div>${esc(date(v.at))} · ${esc(v.title)}: ${v.total ? `${v.seen} of ${v.total} rooms, ` : ''}${Math.max(1, Math.round(v.seconds / 60))} min</div>`).join('')}</div>` : ''}
    <div class="events">${d.events.map((e) => `<div><span class="muted small">${esc(date(e.created_at))}</span> <b>${esc(e.kind)}</b> ${esc(e.note)}</div>`).join('')}</div>`;
  $('modal').hidden = false;
  if ($('fu')) $('fu').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await call(`/api/admin/deals/${id}/follow-up`, { method: 'POST', body: Object.fromEntries(new FormData(e.target)) });
      toast('Saved', 'ok');
      await load();
      openDeal(id);
    } catch (err) { toast(err.message, 'error'); }
  };
  $('mclose').onclick = () => closeModal(opener);
  $('mclose').focus();
  if (d.clikDeal) renderClikPart(id);
  if ($('chgbox')) changeBox($('chgbox'), { token: () => token, dealId: id, deal: d, isOwner: me?.role === 'owner', after: async () => { await load(); openDeal(id); } });
  if ($('msgbox')) messageBox($('msgbox'), { token: () => token, dealId: id, hasPhone: realPhone, hasEmail: Boolean(d.customer.email), after: () => openDeal(id) });
  call(`/api/admin/deals/${id}/documents`).then((docs) => {
    const items = [
      docs.statement && ['statement', '', 'Statement'],
      docs.allotment && ['allotment', '', 'Allotment letter'],
      ...docs.receipts.map((r) => ['receipt', r.id, `Receipt ${r.no}`]),
    ].filter(Boolean);
    if (!items.length || !$('docs')) return;
    $('docs').innerHTML = `<span class="small muted" style="align-self:center">Print:</span>${items.map(([k, p, l]) => `<button class="btn btn-ghost btn-sm" data-doc="${k}" data-pay="${p}">${esc(l)}</button>`).join('')}`;
    $('docs').querySelectorAll('[data-doc]').forEach((b) => (b.onclick = () =>
      openDocument(`/api/admin/deals/${id}/documents/${b.dataset.doc}${b.dataset.pay ? `?payment=${b.dataset.pay}` : ''}`, { headers: { Authorization: `Bearer ${token}` } }).catch((e) => toast(e.message, 'error'))));
  }).catch(() => {});
  $('modalcard').querySelectorAll('[data-stage]').forEach(
    (b) =>
      (b.onclick = async () => {
        const note = b.dataset.stage === 'lost' ? await promptDialog({ title: 'Mark as lost', label: 'Reason', placeholder: 'For example: chose another company, no response', confirmLabel: 'Mark as lost', destructive: true }) : '';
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

let lastOpener = null;
function closeModal(opener = lastOpener) {
  $('modal').hidden = true;
  if (opener && document.contains(opener)) opener.focus();
  else if (opener?.dataset?.deal) document.querySelector(`[data-deal="${opener.dataset.deal}"]`)?.focus();
}
$('modal').addEventListener('click', (e) => e.target === $('modal') && closeModal());
document.addEventListener('keydown', (e) => e.key === 'Escape' && !$('modal').hidden && closeModal());
$('logout').onclick = async () => {
  await api('/api/admin/logout', { method: 'POST', token }).catch(() => {});
  sessionStorage.removeItem(STAFF_KEY);
  token = '';
  $('who').textContent = '';
  login();
};

// ---------------- Clik: a deal's timeline and chat ----------------
async function renderClikPart(id) {
  const box = $('clikpart');
  let c;
  try {
    c = await call(`/api/admin/deals/${id}/clik`);
  } catch (e) {
    box.innerHTML = `<div class="alert alert-bad">Could not load this deal from Clik: ${esc(e.message)}</div>`;
    return;
  }
  if (!c.linked || !document.contains(box)) return;
  const t = c.timeline;
  const draft = t && ['draft'].includes(t.state);
  const open = t && ['draft', 'in_review'].includes(t.state);
  box.innerHTML = `
    ${c.live ? '' : `<div class="alert alert-warn" style="margin-bottom:.6rem">Showing the last copy Kweli saw${c.error ? ` (${esc(c.error)})` : ''}.</div>`}
    ${t ? timelineHtml(t, { side: 'business' }) : '<p class="muted">No details from Clik yet.</p>'}
    ${canEdit() && open ? `<div class="row" style="margin-top:.8rem">
      ${draft ? '<button class="btn btn-clik btn-sm" data-clik="send">Send the offer on Clik</button>' : ''}
      <button class="btn btn-danger btn-sm" data-clik="withdraw">Withdraw</button>
      ${t.clikUrl ? `<a class="btn btn-ghost btn-sm" href="${esc(t.clikUrl)}" target="_blank" rel="noopener">Open in Clik ↗</a>` : ''}</div>` : ''}
    <div class="section-title"><h4>Chat on Clik</h4><span class="xs muted">Your replies show on Clik as the company, via Kweli</span></div>
    ${c.chatError ? `<div class="alert alert-warn">${esc(c.chatError)}</div>` : chatHtml(c.messages, { mine: 'business', empty: 'No messages yet. Say hello to the buyer.' })}
    ${canEdit() ? `<form class="composer" id="clikchat"><label class="sr-only" for="chattext">Message</label><input id="chattext" name="text" maxlength="4000" placeholder="Reply to the buyer…" autocomplete="off" /><label class="btn btn-ghost btn-sm" title="Attach an image or a PDF (up to 10 MB)">${icon('doc', 14)}<span class="sr-only">Attach a file</span><input type="file" name="file" accept="image/jpeg,image/png,image/webp,image/gif,application/pdf" hidden /></label><button class="btn btn-sm">Send</button></form><p class="xs muted" id="chatfile" hidden></p>` : ''}`;
  scrollChat(box);
  box.querySelectorAll('[data-clik]').forEach((b) => (b.onclick = async () => {
    if (b.dataset.clik === 'withdraw' && !(await confirmDialog({ title: 'Withdraw this offer on Clik?', message: 'The buyer will see it is no longer open.', confirmLabel: 'Withdraw', destructive: true }))) return;
    b.disabled = true;
    try {
      await call(`/api/admin/deals/${id}/clik/${b.dataset.clik}`, { method: 'POST' });
      toast(b.dataset.clik === 'send' ? 'Sent to the buyer on Clik' : 'Offer withdrawn', 'ok');
      await load();
      openDeal(id);
    } catch (e) {
      toast(e.message, 'error');
      b.disabled = false;
    }
  }));
  const form = $('clikchat');
  if (form) form.file.onchange = () => {
    const f = form.file.files[0];
    $('chatfile').hidden = !f;
    $('chatfile').textContent = f ? `Attached: ${f.name}` : '';
  };
  if (form) form.onsubmit = async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button:not([type=button])') || form.querySelector('button');
    const file = form.file.files[0];
    if (!file && !form.text.value.trim()) return toast('Write a message or attach a file', 'error');
    if (file && file.size > 10 * 1048576) return toast('Files go up to 10 MB', 'error');
    btn.disabled = true;
    try {
      if (file) {
        const res = await fetch(`/api/admin/deals/${id}/clik/attachments`, { method: 'POST', body: file,
          headers: { 'Content-Type': file.type, Authorization: `Bearer ${token}`, 'X-File-Name': encodeURIComponent(file.name), 'X-Message': encodeURIComponent(form.text.value.trim()) } });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(out.error || `Upload failed (${res.status})`);
      } else await call(`/api/admin/deals/${id}/clik/messages`, { method: 'POST', body: { text: form.text.value } });
      renderClikPart(id);
    } catch (err) {
      toast(err.message, 'error');
      btn.disabled = false;
    }
  };
}

// ---------------- Clik: an offer to a connected customer ----------------
async function newOffer() {
  const opener = document.activeElement;
  lastOpener = opener;
  $('modalcard').innerHTML = '<div class="skeleton sk-line short"></div><div class="skeleton sk-block"></div>';
  $('modal').hidden = false;
  let o;
  try {
    o = await call('/api/admin/clik/offer-options');
  } catch (e) {
    $('modalcard').innerHTML = `<div class="alert alert-bad">${esc(e.message)}</div>`;
    return;
  }
  const kind = (p) => (p.clik_action === 'book' ? 'stay' : p.clik_action === 'rent' ? 'lease' : 'sale');
  $('modalcard').innerHTML = `
    <button class="btn btn-ghost btn-sm" style="position:absolute;top:.7rem;right:.7rem" id="mclose" aria-label="Close">✕</button>
    <div class="eyebrow">Clik</div><h2 id="mtitle" style="margin-top:.2rem">New offer</h2>
    <p class="small muted">Make a deal on Clik for a buyer who connected with Clik. It opens as a draft you can send, and shows in the pipeline at once.</p>
    ${!o.customers.length ? `<div class="empty"><div class="icon">${icon('user', 22)}</div><h3>No connected buyers yet</h3><p class="small">Buyers appear here once they connect with Clik or commit to a listing.</p></div>`
    : !o.plots.length ? `<div class="empty"><div class="icon">${icon('home', 22)}</div><h3>Nothing free on Clik</h3><p class="small">Available listings appear here once they have synced to Clik.</p></div>`
    : `<form id="offer">
      <label for="oc">Buyer</label><select id="oc" name="customer" required>${o.customers.map((c) => `<option value="${esc(c.id)}">${esc(c.name || c.id)}${c.email ? ` · ${esc(c.email)}` : ''}</option>`).join('')}</select>
      <label for="op">Listing</label><select id="op" name="plotId" required>${[...new Set(o.plots.map((p) => p.project))].map((g) => `<optgroup label="${esc(g)}">${o.plots.filter((p) => p.project === g).map((p) => `<option value="${esc(p.id)}" data-kind="${kind(p)}">${esc(p.number)} · ${esc(p.clik_action === 'book' ? `${kes(p.nightly_rate)} a night` : p.clik_action === 'rent' ? `${kes(p.rent_monthly)} a month` : kes(p.price))}</option>`).join('')}</optgroup>`).join('')}</select>
      <div id="opts"></div>
      <label for="om">How the buyer can respond</label>
      <select id="om" name="drafting_mode"><option value="propose">They can propose changes</option><option value="review">They review and accept</option><option value="fixed">Fixed terms</option><option value="codraft">We draft it together</option></select>
      <div class="error" role="alert"></div>
      <div class="row" style="justify-content:flex-end;margin-top:.6rem"><button type="button" class="btn btn-ghost" id="ocancel">Cancel</button><button class="btn btn-clik">Create the offer</button></div>
    </form>`}`;
  $('mclose').onclick = () => closeModal(opener);
  const f = $('offer');
  if (!f) return;
  $('ocancel').onclick = () => closeModal(opener);
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const opts = () => {
    const k = f.plotId.selectedOptions[0].dataset.kind;
    $('opts').innerHTML = k === 'stay' ? `<div class="grid2"><div><label for="ci">Check in</label><input id="ci" type="date" name="check_in" value="${day(7)}" required /></div><div><label for="co">Check out</label><input id="co" type="date" name="check_out" value="${day(9)}" required /></div></div><label for="gu">Guests</label><input id="gu" type="number" name="guests" min="1" value="2" />`
      : k === 'lease' ? `<label for="sd">Lease starts</label><input id="sd" type="date" name="start_date" value="${day(14)}" required />` : '';
  };
  f.plotId.onchange = opts;
  opts();
  f.onsubmit = async (e) => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(f));
    const btn = e.submitter;
    btn.disabled = true;
    btn.textContent = 'Creating…';
    try {
      const r = await call('/api/admin/clik/offers', { method: 'POST', body: { plotId: v.plotId, customer: v.customer, drafting_mode: v.drafting_mode,
        options: { start_date: v.start_date, check_in: v.check_in, check_out: v.check_out, guests: v.guests } } });
      toast('Offer created on Clik', 'ok');
      await load();
      openDeal(r.deal.id);
    } catch (err) {
      f.querySelector('.error').textContent = err.message;
      btn.disabled = false;
      btn.textContent = 'Create the offer';
    }
  };
}

// ---------------- notifications ----------------
let lastUnread = 0;
async function refreshBell() {
  if (!token) return;
  const f = await call('/api/admin/notifications').catch(() => null);
  if (!f) return;
  setBell($('bell'), f.unread);
  if (f.unread > lastUnread && lastUnread) toast(f.items[0]?.title || 'New on Clik');
  lastUnread = f.unread;
  return f;
}
setInterval(() => document.visibilityState === 'visible' && refreshBell(), 20000);
$('bell').onclick = async () => {
  const f = await refreshBell();
  if (!f) return;
  notesPanel($('bell'), f, {
    onOpen: async (n) => {
      await call('/api/admin/notifications/read', { method: 'POST', body: { upTo: n.id } }).catch(() => {});
      refreshBell();
      if (n.deal_id) openDeal(n.deal_id);
    },
    onReadAll: async () => {
      await call('/api/admin/notifications/read', { method: 'POST', body: {} });
      refreshBell();
    },
  });
};

// ---------------- Clik: the company's connection (owners) ----------------
const LINK_BADGE = { not_connected: 'Not connected', waiting: 'Waiting for approval', connected: 'Connected', suspended: 'Suspended', revoked: 'Disconnected' };
async function renderClik() {
  $('tabbody').innerHTML = '<div class="settings-grid"><div class="card"><div class="skeleton sk-line short"></div><div class="skeleton sk-block"></div></div><div class="card"><div class="skeleton sk-block"></div></div></div>';
  let s, st;
  try {
    [s, st] = await Promise.all([call('/api/admin/clik/state'), call('/api/admin/settings')]);
  } catch (e) {
    $('tabbody').innerHTML = `<div class="alert alert-bad">${esc(e.message)}</div>`;
    return;
  }
  const c = st.clik;
  const on = s.state === 'connected';
  const steps = [['not_connected', 'Start'], ['waiting', 'Approve on Clik'], ['connected', 'Connected']];
  const at = { not_connected: 0, waiting: 1, connected: 2, suspended: 2, revoked: 0 }[s.state];
  $('tabbody').innerHTML = `
  <div class="settings-grid">
    <section class="card" style="grid-column:1/-1">
      <div class="spread"><div><div class="eyebrow">Your business on Clik</div><h3 style="margin:.2rem 0 0">${on ? 'Connected to Clik' : 'Connect your business to Clik'}</h3></div>
        <span class="badge b-${esc(s.state)}"><span class="dot"></span> ${esc(LINK_BADGE[s.state])}</span></div>
      <p class="small muted" style="margin-top:.5rem">Clik runs identity, consent, deals and chat for your buyers. Once connected, every listing syncs to Clik by itself, buyers can commit, rent or book with Clik, and their deals show here live.</p>
      <ol class="row" style="list-style:none;padding:0;margin:.8rem 0;gap:.4rem" aria-label="Connection steps">${steps.map(([k, l], i) => `<li class="pill" ${i === at ? 'aria-current="step" style="background:var(--brand);color:var(--on-brand);border-color:var(--brand)"' : i < at ? 'style="background:var(--ok-bg);color:var(--ok)"' : ''}>${i < at ? '✓' : `${i + 1}.`} ${l}</li>`).join('')}</ol>
      <div class="alert ${{ connected: 'alert-ok', waiting: 'alert-info', suspended: 'alert-warn', revoked: 'alert-bad', not_connected: 'alert-info' }[s.state]}">${esc(s.words)}</div>
      <div class="row" style="margin-top:.8rem">
        ${!on && s.state !== 'suspended' ? `<button class="btn btn-clik" id="cliklink" ${s.platformAvailable ? '' : 'disabled'}>${s.state === 'waiting' ? 'Open the approval page again' : s.state === 'revoked' ? 'Connect again' : 'Connect your business to Clik'}</button>` : ''}
        ${s.state === 'waiting' ? '<button class="btn btn-ghost" id="clikcheck">I approved it, check now</button>' : ''}
        ${on ? '<button class="btn btn-ghost" id="cliksync">Sync listings now</button>' : ''}
      </div>
      ${s.platformAvailable ? '' : '<p class="hint">One-click connection needs Kweli\'s platform key on this server. Until then, paste a test key below.</p>'}
      <details style="margin-top:.8rem" ${s.how === 'key' || !s.platformAvailable ? 'open' : ''}><summary class="small">Use a Clik API key instead</summary>
        <form id="clikkey" class="row" style="align-items:flex-end">
          <div style="flex:1;min-width:220px"><label for="ck">Clik API key</label><input id="ck" name="key" type="password" autocomplete="off" placeholder="clik_test_…" /></div>
          <button class="btn btn-sm">Save key</button>
          ${c.keyHint ? '<button type="button" class="btn btn-danger btn-sm" id="clikremove">Remove</button>' : ''}
        </form>
        ${c.keyHint ? `<p class="hint">Saved key ${esc(c.keyHint)} (${esc(c.mode)} mode).</p>` : ''}
      </details>
    </section>
    <section class="card">
      <h3>Listings on Clik</h3>
      ${!s.sync ? `<div class="empty"><div class="icon">${icon('sync', 22)}</div><h4>Not syncing yet</h4><p class="small">Connect to Clik and every listing syncs by itself.</p></div>` : `
      <div class="figures"><div class="figure"><b>${s.sync.synced} / ${s.sync.total}</b><span>Synced</span></div>
        <div class="figure"><b style="color:${s.sync.errors ? 'var(--bad)' : 'inherit'}">${s.sync.errors}</b><span>Need attention</span></div></div>
      <div class="table-wrap"><table><thead><tr><th>Project</th><th class="num">Synced</th><th class="num">Commit</th><th class="num">Rent</th><th class="num">Book</th></tr></thead><tbody>
        ${s.sync.projects.map((p) => `<tr><td>${esc(p.name)}${p.errors ? ` <span class="badge b-bad">${p.errors} failed</span>` : ''}</td><td class="num">${p.synced}/${p.total}</td><td class="num">${p.commit}</td><td class="num">${p.rent}</td><td class="num">${p.book}</td></tr>`).join('')}
      </tbody></table></div>
      ${s.sync.failed.length ? `<details open><summary class="small">What failed</summary>${s.sync.failed.map((f) => `<div class="small"><b>${esc(f.project)} ${esc(f.number)}</b>: ${esc(f.error)}</div>`).join('')}</details>` : ''}
      <p class="hint">Last sync ${esc(s.sync.lastSyncedAt ? dateTime(s.sync.lastSyncedAt) : 'not yet')}. Changes go to Clik within a minute.</p>`}
    </section>
    <section class="card">
      <h3>Sign in with Clik</h3>
      <p class="small muted">Buyers sign in to their account with Clik and see their deals; your staff can sign in with Clik too.</p>
      ${s.signIn ? '<div class="alert alert-ok">On. Buyers see "Sign in with Clik" on your site.</div>' : `
        <div class="alert alert-info">Off.</div>
        ${on && s.how === 'platform' ? '<button class="btn btn-clik btn-sm" id="signinsetup" style="margin-top:.6rem">Turn on Sign in with Clik</button>' : ''}
        <form id="signinpaste" class="row" style="align-items:flex-end;margin-top:.4rem">
          <div style="flex:1;min-width:200px"><label for="sc">Or paste a client id from Clik</label><input id="sc" name="clientId" placeholder="oc_test_…" autocomplete="off" /></div><button class="btn btn-ghost btn-sm">Save</button></form>`}
    </section>
  </div>`;
  const act = (el, fn) => el && (el.onclick = async (e) => {
    el.disabled = true;
    try {
      await fn(e);
    } catch (err) {
      toast(err.message, 'error');
    }
    el.disabled = false;
  });
  act($('cliklink'), async () => {
    const r = await call('/api/admin/clik/link', { method: 'POST' });
    if (r.url) return (location.href = r.url);
    // Clik says this business is already connected to Kweli: show it, don't open another approval.
    toast(r.recovered ? 'Already connected on Clik. Kweli reconnected to it, and your listings are syncing.' : 'Already connected to Clik.', 'ok');
    renderClik();
  });
  act($('clikcheck'), async () => {
    const r = await call('/api/admin/clik/link/check', { method: 'POST' });
    toast(r.status === 'completed' ? 'Connected to Clik. Your listings are syncing.' : r.status === 'open' ? 'Not approved on Clik yet.' : `The link was ${r.status}. Start again.`, r.status === 'completed' ? 'ok' : 'error');
    renderClik();
  });
  act($('cliksync'), async () => {
    const r = await call('/api/admin/clik/sync', { method: 'POST' });
    toast(`Synced: ${Object.entries(r).map(([k, v]) => `${v} ${k}`).join(', ') || 'nothing to send'}`, 'ok');
    renderClik();
  });
  act($('signinsetup'), async () => {
    await call('/api/admin/clik/signin', { method: 'POST', body: {} });
    toast('Sign in with Clik is on', 'ok');
    renderClik();
  });
  if ($('signinpaste')) $('signinpaste').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await call('/api/admin/clik/signin', { method: 'POST', body: { clientId: e.target.clientId.value } });
      toast('Saved', 'ok');
      renderClik();
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  $('clikkey').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await call('/api/admin/clik/key', { method: 'PUT', body: { key: new FormData(e.target).get('key') } });
      toast('Clik key saved', 'ok');
      renderClik();
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  act($('clikremove'), async () => {
    if (!(await confirmDialog({ title: 'Disconnect Clik?', message: 'Listings stay on Clik until you remove them there.', confirmLabel: 'Disconnect', destructive: true }))) return;
    await call('/api/admin/clik/key', { method: 'PUT', body: { key: '' } });
    renderClik();
  });
}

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
        <label for="logofile">Logo (PNG, JPEG, WebP or SVG, up to 1 MB)</label>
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
        <fieldset class="card" style="margin:.6rem 0;padding:.6rem .8rem"><legend class="small"><b>Prices in other currencies</b> (optional)</legend>
          <label class="check small"><input type="checkbox" name="fxOn" ${b.fx?.enabled ? 'checked' : ''}> Show buyers abroad a guide price in other currencies</label>
          <div class="row" style="gap:.5rem;flex-wrap:wrap">${['USD', 'GBP', 'EUR'].map((c) => `<div style="flex:1;min-width:7rem"><label>KES for 1 ${c}</label><input name="fx_${c}" type="number" step="0.01" min="1" value="${esc(b.fx?.rates?.[c] ?? '')}" placeholder="leave empty to skip" /></div>`).join('')}</div>
          <p class="xs muted" style="margin:.3rem 0 0">Your own rates; Kweli doesn't fetch any. Update them when they move. Prices and payments stay in KES.${b.fx?.asOf ? ` Last set ${esc(b.fx.asOf)}.` : ''}</p>
        </fieldset>
        <label>Site-visit pickup points (one per line)</label><textarea name="pickups" rows="3">${esc(b.siteVisitPickupPoints.join('\n'))}</textarea>
        <label>Legal footer</label><textarea name="legalFooter" rows="2" maxlength="500">${esc(b.legalFooter)}</textarea>
        <label>Privacy notice <span class="xs muted">shown at /privacy and linked from every form. Leave empty for Kweli's first draft (have your lawyer check it). {company} and {contact} are filled in.</span></label><textarea name="privacyNotice" rows="6" maxlength="6000" placeholder="Kweli's first draft is used while this is empty">${esc(b.privacyNotice || '')}</textarea>
        <button class="btn" style="margin-top:.6rem">Save brand</button>
      </form>
    </section>
    <section class="card">
      <h3>Clik</h3>
      <p class="small muted">Connection, listing sync and Sign in with Clik are on the Clik tab.</p>
      <button type="button" class="btn btn-clik btn-sm" data-tab="clik">Open the Clik tab</button>
    </section>
    <section class="card">
      <h3>Team</h3>
      <table><thead><tr><th>Name</th><th>Email</th><th>Role</th><th></th></tr></thead><tbody>
      ${s.staff.map((u) => `<tr><td>${esc(u.name)}</td><td>${esc(u.email)}</td><td>${esc(u.role)}</td>
        <td>${u.email === me.email ? '<span class="small muted">you</span>' : `<button class="btn btn-ghost btn-sm" data-unstaff="${u.id}" data-who="${esc(u.name || u.email)}" aria-label="Remove ${esc(u.name || u.email)} from the team">Remove</button>`}</td></tr>`).join('')}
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
      <h3>Who sees the full walk-throughs</h3>
      <form id="tourgate" class="vstack" style="gap:.4rem">
        ${[['off', 'Everyone', 'No sign-in. You don\'t learn who looked.'],
          ['full', 'A free preview, then a quick sign-in', 'The first room (or a lighter scan) is free. Buyers confirm their phone to see the rest, agreeing that you may contact them about it, and become a lead.'],
          ['all', 'Signed-in buyers only', 'Only the title and a picture until they sign in.']].map(([v, l, d]) =>
          `<label class="row" style="align-items:flex-start;gap:.5rem"><input type="radio" name="gate" value="${v}" ${s.tours.gate === v ? 'checked' : ''} style="margin-top:.3rem"><span><b>${l}</b><br><span class="small muted">${d}</span></span></label>`).join('')}
        <p class="small ${s.tours.clikSignIn || s.tours.codes ? 'muted' : 'bad'}">Sign-in: ${[s.tours.clikSignIn ? 'Sign in with Clik' : '', s.tours.codes ? 'a code by text' : ''].filter(Boolean).join(' or ') || 'not available yet: connect Clik with sign-in, or switch on your SMS provider, before you turn this on'}.</p>
        <div><button class="btn btn-sm">Save</button></div>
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
  $('tourgate').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await call('/api/admin/settings/tours', { method: 'PUT', body: { gate: new FormData(e.target).get('gate') } });
      toast('Saved', 'ok');
    } catch (err) { toast(err.message, 'error'); }
  };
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
    body.fx = { enabled: Boolean(f.fxOn), rates: { USD: f.fx_USD, GBP: f.fx_GBP, EUR: f.fx_EUR } };
    for (const k of ['fxOn', 'fx_USD', 'fx_GBP', 'fx_EUR']) delete body[k];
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
  $('tabbody').querySelector('[data-tab="clik"]').onclick = () => go('clik');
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
    if (!(await confirmDialog({ title: `Remove ${btn.dataset.who} from the team?`, message: 'They can no longer sign in.', confirmLabel: 'Remove', destructive: true }))) return;
    await call(`/api/admin/staff/${btn.dataset.unstaff}`, { method: 'DELETE' }).catch((err) => toast(err.message, 'error'));
    renderSettings();
  }));
}

(async () => {
  brand = await loadBrand().catch(() => ({})); // a site paused for billing still lets staff in to see the invoice
  // Arriving from onboarding or Sign in with Clik: swap the one-use code in the URL for a session, then drop it from the address bar.
  const handoff = location.hash.match(/^#handoff=([\w-]+)/)?.[1];
  const connect = /[#&]connect=clik/.test(location.hash);
  const error = location.hash.match(/^#error=(.*)$/)?.[1];
  if (handoff || error) history.replaceState(null, '', location.pathname);
  if (error) return login(decodeURIComponent(error));
  if (handoff) {
    try {
      const r = await api('/api/admin/handoff', { method: 'POST', body: { code: handoff } });
      token = r.token;
      sessionStorage.setItem(STAFF_KEY, token);
      if (r.user?.role === 'owner' && connect) tab = 'clik';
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
      <td>${d.verified ? '<span class="badge b-available">Live</span>' : '<span class="badge b-reserved">Waiting for DNS</span>'}</td>
      <td>${d.kind === 'custom' ? `${d.verified ? '' : `<button class="btn btn-ghost btn-sm" data-verify="${esc(d.host)}">Check</button>`}
        <button class="btn btn-ghost btn-sm" data-undomain="${esc(d.host)}">Remove</button>` : ''}</td></tr>`).join('')}</tbody></table>`;
  document.querySelectorAll('[data-verify]').forEach((btn) => (btn.onclick = async () => {
    const r = await call('/api/admin/domains/verify', { method: 'POST', body: { host: btn.dataset.verify } }).catch((err) => toast(err.message, 'error'));
    if (r) toast(r.verified ? `${r.host} is live` : r.error, r.verified ? 'ok' : 'error');
    renderDomains();
  }));
  document.querySelectorAll('[data-undomain]').forEach((btn) => (btn.onclick = async () => {
    if (!(await confirmDialog({ title: `Stop serving your site at ${btn.dataset.undomain}?`, message: 'Visitors to that address will no longer reach your site.', confirmLabel: 'Stop serving', destructive: true }))) return;
    await call(`/api/admin/domains/${encodeURIComponent(btn.dataset.undomain)}`, { method: 'DELETE' }).catch((err) => toast(err.message, 'error'));
    renderDomains();
  }));
}

// ---------- plan and invoices ----------
const LIMIT_WORDS = { projects: 'Projects', listings: 'Listings', staff: 'Team members', media_mb: 'Photos and files (MB)', custom_domains: 'Own domains' };
async function renderPlan() {
  const b = await call('/api/admin/billing');
  const state = b.state === 'pending' ? `Waiting for Clik to verify your business: your free trial (${b.trial?.projects ?? 1} project, until your first sale on Clik or ${b.trial?.days ?? 90} days) starts then`
    : b.state === 'trial' ? `Free trial until ${date(b.trialEndsAt)} or your first sale on Clik, whichever comes first` : b.state === 'comp' ? 'Complimentary' : 'Active';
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
        ${p.id === b.plan ? '<span class="badge b-available">Current</span>' : `<button class="btn btn-ghost btn-sm" data-plan="${esc(p.id)}">Choose</button>`}</div>`).join('')}
      <p class="small muted">A new plan applies from the next invoice.</p>
    </section>
    <section class="card" style="grid-column:1/-1">
      <h3>Invoices</h3>
      ${b.invoices.length ? `<div id="invbar"></div><div id="invres"></div>` : '<p class="small muted">No invoices yet.</p>'}
      <p class="small"><b>How to pay:</b> ${esc(b.payTo)}</p>
    </section></div>`;
  const invoiceRows = (list) => `<div style="overflow-x:auto"><table><thead><tr><th>Number</th><th>Period</th><th>Plan</th><th class="num">Amount</th><th>Due</th><th>Status</th></tr></thead><tbody>
      ${list.map((i) => `<tr><td>${esc(i.number)}</td><td>${esc(date(i.period_start))} to ${esc(date(i.period_end))}</td><td>${esc(i.plan)}</td>
        <td class="num">${esc(kes(i.amount))}</td><td>${esc(date(i.due_at))}</td>
        <td><span class="badge ${i.status === 'paid' ? 'b-available' : i.status === 'open' ? 'b-reserved' : 'b-not_for_sale'}">${esc(statusLabel(i.status))}</span>${i.paid_ref ? ` <span class="small muted">${esc(i.paid_ref)}</span>` : ''}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No invoices match these filters.</td></tr>'}
      </tbody></table></div>`;
  if (b.invoices.length) {
    const bar = filterBar($('invbar'), 'invoices', [
      { key: 'q', type: 'search', label: 'Search', placeholder: 'Search invoice number or payment reference' },
      { key: 'status', type: 'select', label: 'Status', all: 'Any status', options: optionsOf(b.invoices, (i) => i.status) },
      { key: 'year', type: 'select', label: 'Year', all: 'Any year', options: optionsOf(b.invoices, (i) => String(i.period_start).slice(0, 4)).reverse() },
    ], draw);
    function draw(f) {
      const list = b.invoices.filter((i) => matchesText(f.q, i.number, i.paid_ref, i.plan) && (!f.status || i.status === f.status) && (!f.year || String(i.period_start).startsWith(f.year)));
      bar.count(list.length, b.invoices.length, 'invoices');
      $('invres').innerHTML = invoiceRows(list);
    }
    draw(bar.filters);
  }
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
const ACTION_WORDS = {
  'staff.login': 'Signed in', 'staff.login_failed': 'Failed sign-in', 'staff.add': 'Added a team member', 'staff.remove': 'Removed a team member',
  'brand.update': 'Changed the brand', 'media.upload': 'Uploaded a file', 'media.delete': 'Deleted a file',
  'domain.add': 'Added a domain', 'domain.remove': 'Removed a domain', 'domain.verified': 'Domain went live', 'domain.force_verify': 'Domain marked live by Kweli', 'domain.force_remove': 'Domain removed by Kweli',
  'deal.stage': 'Moved a deal', 'deal.payment': 'Recorded a payment',
  'clik.link_start': 'Started connecting to Clik', 'clik.linked': 'Connected to Clik', 'clik.offer': 'Made an offer on Clik', 'clik.signin_setup': 'Turned on Sign in with Clik',
  'clik.deal_send': 'Sent an offer on Clik', 'clik.deal_withdraw': 'Withdrew an offer on Clik',
  'billing.invoice': 'Invoice issued', 'billing.paid': 'Invoice paid', 'billing.plan': 'Changed plan', 'billing.state': 'Billing status changed', 'billing.void': 'Invoice cancelled',
  'tenant.create': 'Company created', 'tenant.suspend': 'Site paused', 'tenant.resume': 'Site resumed',
};
const ACTION_GROUPS = [['staff.', 'Sign-ins and team'], ['deal.', 'Deals and payments'], ['brand.', 'Brand and settings'], ['media.', 'Files'], ['domain.', 'Domains'], ['clik.', 'Clik'], ['billing.', 'Plan and invoices'], ['tenant.', 'Company']];
let activityFilters = null;
let activitySeq = 0;
async function renderActivity(before = null) {
  if (!before) {
    $('tabbody').innerHTML = '<div id="fbar"></div><div id="fres"></div>';
    const bar = filterBar($('fbar'), 'activity', [
      { key: 'q', type: 'search', label: 'Search', placeholder: 'Search who, what or on what' },
      { key: 'action', type: 'select', label: 'Kind', all: 'Everything', options: ACTION_GROUPS },
      { key: 'from', type: 'date', label: 'From' },
      { key: 'to', type: 'date', label: 'To' },
    ], () => loadActivity(null));
    activityFilters = bar;
  }
  return loadActivity(before);
}
async function loadActivity(before) {
  const f = activityFilters.filters;
  const page = renderSeq;
  const seq = ++activitySeq;
  const qs = new URLSearchParams(Object.entries({ before: before || '', q: f.q || '', action: f.action || '', from: f.from || '', to: f.to || '' }).filter(([, v]) => v));
  const rows = await call(`/api/admin/audit${qs.size ? `?${qs}` : ''}`);
  if (seq !== activitySeq || !stillOn(page)) return;
  const html = rows.map((e) => `<tr><td class="small">${esc(dateTime(e.created_at))}</td><td>${esc(e.actor || e.actor_kind)}</td>
    <td>${ACTION_WORDS[e.action] ? esc(ACTION_WORDS[e.action]) : `<code>${esc(e.action)}</code>`}</td><td>${esc(e.target)}</td><td class="small muted">${esc(Object.entries(e.detail).map(([k, v]) => `${k}: ${v}`).join(', '))}</td></tr>`).join('');
  if (!before) {
    activityFilters.count(rows.length, rows.length, rows.length >= 100 ? 'entries, the newest first ("Older" shows more)' : 'entries');
    $('fres').innerHTML = `<section class="card"><h3>Activity</h3><p class="small muted">Who did what in your staff area, and what Kweli did for you (billing, Clik).</p>
      <table><thead><tr><th>When</th><th>Who</th><th>What</th><th>On</th><th>Details</th></tr></thead><tbody id="auditrows"></tbody></table>
      <button class="btn btn-ghost btn-sm" id="auditmore" hidden>Older</button></section>`;
  }
  $('auditrows').insertAdjacentHTML('beforeend', html);
  $('auditmore').hidden = rows.length < 100;
  $('auditmore').onclick = () => loadActivity(rows.at(-1).id);
}
