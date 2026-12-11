import { api, esc, kes, date, toast } from './common.js';

const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem('kweli-super') || '';

function login(error = '') {
  $('logout').hidden = true;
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

async function load() {
  let rows;
  try {
    rows = await api('/api/super/tenants', { token });
  } catch (e) {
    sessionStorage.removeItem('kweli-super');
    token = '';
    return login(e.status === 401 ? 'Wrong password' : e.message);
  }
  $('logout').hidden = false;
  const sum = (k) => rows.reduce((s, r) => s + Number(r[k] || 0), 0);
  $('page').innerHTML = `
    <div class="totals">
      <div class="card"><b>${rows.length}</b><span>Tenants (${rows.filter((r) => r.status === 'active').length} active)</span></div>
      <div class="card"><b>${sum('listings')}</b><span>Listings (${sum('available')} available)</span></div>
      <div class="card"><b>${sum('deals_30d')}</b><span>New deals, last 30 days</span></div>
      <div class="card"><b>${esc(kes(sum('collected')))}</b><span>Collected through Kweli</span></div>
    </div>
    <div class="card"><table>
      <thead><tr><th>Company</th><th>Address</th><th>Status</th><th>Clik</th><th class="num">Projects</th><th class="num">Listings</th>
        <th class="num">Deals (30 d)</th><th class="num">Collected</th><th class="num">Staff</th><th>Last activity</th><th></th></tr></thead>
      <tbody>${rows.map((r) => {
        const host = (r.hosts || '').split(' ')[0];
        const href = host ? `${location.protocol}//${host}${location.port ? ':' + location.port : ''}/` : '';
        return `<tr>
        <td><b>${esc(r.name)}</b><div class="small muted">${esc(r.id)} · since ${esc(date(r.created_at))}</div></td>
        <td>${href ? `<a href="${esc(href)}" target="_blank" rel="noopener">${esc(host)}</a>` : '—'}</td>
        <td><span class="pill ${esc(r.status)}">${esc(r.status)}</span></td>
        <td class="small">${esc({ none: 'not connected', manual_key: 'API key', platform: 'linked' }[r.clik_link] || r.clik_link)}</td>
        <td class="num">${r.projects}</td><td class="num">${r.listings} <span class="small muted">(${r.available} free)</span></td>
        <td class="num">${r.deals} <span class="small muted">(${r.deals_30d})</span></td><td class="num">${esc(kes(r.collected))}</td>
        <td class="num">${r.staff}</td><td class="small">${esc(r.last_activity ? date(r.last_activity) : '—')}</td>
        <td><button class="btn btn-sm ${r.status === 'active' ? 'btn-ghost' : ''}" data-id="${esc(r.id)}" data-to="${r.status === 'active' ? 'suspended' : 'active'}">
          ${r.status === 'active' ? 'Suspend' : 'Unsuspend'}</button></td></tr>`;
      }).join('')}</tbody></table></div>
    <p class="small muted">Suspending closes the company's public site and staff area and signs its staff out. Nothing is deleted.</p>`;
  document.querySelectorAll('[data-to]').forEach((b) => (b.onclick = async () => {
    const to = b.dataset.to;
    if (to === 'suspended' && !confirm(`Suspend ${b.dataset.id}? Their site goes offline until you unsuspend it.`)) return;
    try {
      await api(`/api/super/tenants/${encodeURIComponent(b.dataset.id)}/status`, { method: 'POST', token, body: { status: to } });
      toast(to === 'suspended' ? 'Suspended' : 'Active again', 'ok');
      load();
    } catch (e) {
      toast(e.message, 'error');
    }
  }));
}

$('logout').onclick = () => {
  sessionStorage.removeItem('kweli-super');
  token = '';
  login();
};
token ? load() : login();
