// Shared helpers for Kweli pages.
import { textOn } from './contrast.js';
export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const kes = (n) => (n == null ? '—' : 'KES ' + Math.round(n).toLocaleString('en-KE'));
// A guide in other currencies at the company's own rates (switched on in Settings); empty when off.
const FX_SYMBOL = { USD: 'US$', GBP: '£', EUR: '€' };
export const abroad = (n, fx) => {
  if (!fx?.enabled || !n) return '';
  const parts = Object.entries(FX_SYMBOL).filter(([c]) => fx.rates?.[c] > 0).map(([c, s]) => `${s}${Math.round(n / fx.rates[c]).toLocaleString('en-GB')}`);
  return parts.length ? `≈ ${parts.join(' · ')}` : '';
};
export const date = (iso) => (iso ? new Date(iso).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
export const dateTime = (iso) => (iso ? new Date(iso).toLocaleString('en-KE', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
/** One icon set for the whole site: simple stroke icons that take the text colour. */
const PATHS = {
  message: '<path d="M4 5h16v11H8l-4 4z"/>',
  key: '<circle cx="8" cy="14" r="4"/><path d="M11 11l9-9M17 5l2 2M15 7l2 2"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3.5 6.5L12 13l8.5-6.5"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .9-1 1.7M12 17h.01"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  money: '<rect x="3" y="6" width="18" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/>',
  terms: '<path d="M6 3h9l3 3v15H6z"/><path d="M9 11h6M9 15h6"/>',
  star: '<path d="M12 4l2.4 5 5.4.6-4 3.7 1.1 5.4L12 16l-4.9 2.7 1.1-5.4-4-3.7 5.4-.6z"/>',
  doc: '<path d="M6 3h9l3 3v15H6z"/><path d="M14 3v4h4"/>',
  dot: '<circle cx="12" cy="12" r="4"/>',
  bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  home: '<path d="M3 11l9-7 9 7"/><path d="M5 10v10h14V10"/>',
  sync: '<path d="M4 12a8 8 0 0 1 14-5.3L20 9M20 12a8 8 0 0 1-14 5.3L4 15"/><path d="M20 4v5h-5M4 20v-5h5"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  board: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M15 4v10"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  alert: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/>',
  card: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18M7 15h4"/>',
  pulse: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  building: '<path d="M4 21V5l8-2v18M12 8l8 2v11M3 21h18"/><path d="M7 8h2M7 12h2M7 16h2M15 13h2M15 17h2"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  cube: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5 8-4.5M12 12v9"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4 6h.01M4 12h.01M4 18h.01"/>',
  camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
  collapse: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M15 10l-2 2 2 2"/>',
  megaphone: '<path d="M3 10v4h3l7 4V6L6 10z"/><path d="M16 9a4 4 0 0 1 0 6M6 14l1 5h3l-1-5"/>',
  share: '<circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M8.2 10.9l7.6-3.8M8.2 13.1l7.6 3.8"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
};
export const icon = (name, size = 18) =>
  `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATHS[name] || PATHS.dot}</svg>`;
/** A status code as a label: "not_for_sale" -> "Not for sale" (badges are sentence case, not uppercase). */
export const statusLabel = (s) => { const t = String(s ?? '').replace(/_/g, ' '); return t.charAt(0).toUpperCase() + t.slice(1); };
export const planLabel = (m) => (m === 0 ? 'Cash' : `${m} months`);

export async function api(path, { method = 'GET', body, token } = {}) {
  const res = await fetch(path, {
    method,
    headers: { ...(body && { 'Content-Type': 'application/json' }), ...(token && { Authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status });
  return data;
}

export async function loadBrand() {
  const b = await api('/api/brand');
  const r = document.documentElement.style;
  r.setProperty('--brand', b.primaryColor);
  r.setProperty('--accent', b.accentColor);
  r.setProperty('--brand-contrast', textOn(b.primaryColor));
  r.setProperty('--accent-contrast', textOn(b.accentColor));
  document.querySelectorAll('[data-brand="name"]').forEach((el) => (el.textContent = b.companyName));
  document.querySelectorAll('[data-brand="logo"]').forEach((el) => {
    // An uploaded logo (a data: image, checked on the server) or the company's initials.
    if (b.logoUrl) {
      const img = document.createElement('img');
      img.src = b.logoUrl;
      img.alt = b.companyName;
      el.replaceChildren(img);
      el.classList.add('logo-img');
    } else el.textContent = b.logoText;
  });
  document.querySelectorAll('[data-brand="tagline"]').forEach((el) => (el.textContent = b.tagline));
  document.querySelectorAll('[data-brand="phone"]').forEach((el) => {
    el.textContent = b.phone;
    el.href = 'tel:' + String(b.phone || '').replace(/\s/g, '');
  });
  document.querySelectorAll('[data-brand="whatsapp"]').forEach((el) => (el.href = `https://wa.me/${b.whatsapp}`));
  const banner = document.querySelector('[data-brand="banner"]');
  if (banner) {
    banner.textContent = b.demoBanner || '';
    banner.hidden = !b.demoBanner;
  }
  if (b.legalFooter && !document.querySelector('.legal-footer')) {
    const f = document.createElement('footer');
    f.className = 'legal-footer';
    f.textContent = b.legalFooter;
    document.body.append(f);
  }
  document.title = `${document.title} · ${b.companyName}`;
  return b;
}

/** Open an HTML document fetched with POST or a staff token in a new tab (the tab must open on the click). */
export async function openDocument(url, opts = {}) {
  const w = window.open('', '_blank');
  try {
    const res = await fetch(url, opts);
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Could not open that document');
    const href = URL.createObjectURL(new Blob([await res.text()], { type: 'text/html' }));
    if (w) w.location = href; else location.href = href;
    setTimeout(() => URL.revokeObjectURL(href), 60000);
  } catch (e) {
    if (w) w.close();
    throw e;
  }
}

export { toast } from './ui.js';

/** Wait for an M-Pesa request to finish. Resolves with the final payment row. */
export async function waitForPayment(checkoutId, { timeoutMs = 120000 } = {}) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const p = await api(`/api/payments/${encodeURIComponent(checkoutId)}`);
    if (p.status !== 'pending') return p;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return { status: 'timeout' };
}

/**
 * Show the "check your phone" step. In simulate mode it includes a stand-in phone
 * prompt with Approve / Decline; with real M-Pesa the buyer approves on their handset.
 */
export function paymentPrompt(container, { checkoutId, simulated, amount, ref, company, phone }) {
  container.innerHTML = `
    <div class="pay-wait">
      <div class="spinner" aria-hidden="true"></div>
      <h3>Check your phone</h3>
      <p>We've sent an M-Pesa request for <b>${esc(kes(amount))}</b> to <b>${esc(phone)}</b>. Enter your M-Pesa PIN to approve it.</p>
      ${simulated ? `
      <div class="sim-phone" role="group" aria-label="Simulated phone">
        <div class="sim-tag">SIMULATED PHONE · demo mode, no real money</div>
        <p>Pay <b>${esc(kes(amount))}</b> to <b>${esc(company)}</b>, account <b>${esc(ref)}</b>?</p>
        <div class="row">
          <button class="btn" data-sim="1">Approve</button>
          <button class="btn btn-ghost" data-sim="0">Decline</button>
        </div>
      </div>` : ''}
    </div>`;
  container.querySelectorAll('[data-sim]').forEach((b) =>
    b.addEventListener('click', async () => {
      container.querySelectorAll('[data-sim]').forEach((x) => (x.disabled = true));
      await api(`/api/mpesa/simulate/${encodeURIComponent(checkoutId)}`, { method: 'POST', body: { approve: b.dataset.sim === '1' } });
    }),
  );
  return waitForPayment(checkoutId);
}

// Every label names its field: a <label> followed by its input gets for/id, as pages are drawn.
let labelSeq = 0;
function wireLabels(root) {
  root.querySelectorAll?.('label:not([for])').forEach((l) => {
    if (l.querySelector('input, select, textarea')) return;
    const n = l.nextElementSibling;
    if (!n || !n.matches('input, select, textarea')) return;
    if (!n.id) n.id = `f${++labelSeq}`;
    l.htmlFor = n.id;
  });
}
// A box that scrolls sideways (the pipeline board, a wide table in a card) must be reachable with the keyboard, so
// arrow keys can scroll it. It joins the tab order only while it actually overflows.
// It gets a role and a name (its heading, if it has one) so a screen reader says what it is.
// Tables marked .cards-sm show each row as a card on a phone (styles.css): every cell carries its column's
// heading as data-label, and explicit roles keep the table readable as a table once it is restyled.
function labelCells() {
  document.querySelectorAll('table.cards-sm').forEach((t) => {
    const heads = [...t.querySelectorAll(':scope > thead > tr > th')].map((th) => th.textContent.trim());
    if (!t.hasAttribute('role')) t.setAttribute('role', 'table');
    t.querySelectorAll(':scope > thead > tr:not([role]), :scope > tbody > tr:not([role])').forEach((tr) => tr.setAttribute('role', 'row'));
    t.querySelectorAll(':scope > thead > tr > th').forEach((th) => th.setAttribute('role', 'columnheader'));
    // Only rows not seen before, so a long table costs nothing on later page changes.
    t.querySelectorAll(':scope > tbody > tr:not([data-labelled])').forEach((tr) => (tr.dataset.labelled = '') || [...tr.children].forEach((td, i) => {
      td.setAttribute('role', td.tagName === 'TH' ? 'rowheader' : 'cell');
      if (heads[i] && !td.hasAttribute('colspan')) td.dataset.label = heads[i];
    }));
  });
}

const SCROLLERS = '.board, .table-wrap, .card, section';
const hasTable = (el) => [...el.children].some((c) => c.tagName === 'TABLE');
let scrollTimer = 0;
function markScrollers() {
  clearTimeout(scrollTimer);
  labelCells();
  scrollTimer = setTimeout(() => document.querySelectorAll(SCROLLERS).forEach((el) => {
    if (!el.matches('.board, .table-wrap') && !hasTable(el)) return;
    const scrolls = el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== 'visible';
    if (scrolls && !el.hasAttribute('tabindex')) {
      el.tabIndex = 0;
      el.dataset.scroller = '1';
      if (!el.hasAttribute('role')) { el.setAttribute('role', 'region'); el.dataset.scrollerRole = '1'; }
      if (!el.hasAttribute('aria-label') && !el.hasAttribute('aria-labelledby')) {
        const h = el.querySelector(':scope > h2, :scope > h3, :scope > h4, :scope > table > caption');
        el.setAttribute('aria-label', `${h?.textContent.trim() || 'Table'} (scrolls sideways)`);
        el.dataset.scrollerLabel = '1';
      }
    } else if (!scrolls && el.dataset.scroller) {
      el.removeAttribute('tabindex');
      if (el.dataset.scrollerRole) el.removeAttribute('role');
      if (el.dataset.scrollerLabel) el.removeAttribute('aria-label');
      for (const k of ['scroller', 'scrollerRole', 'scrollerLabel']) delete el.dataset[k];
    }
  }), 50);
}
if (typeof document !== 'undefined') {
  new MutationObserver((ms) => {
    ms.forEach((m) => m.addedNodes.forEach((x) => x.nodeType === 1 && wireLabels(x.parentElement || x)));
    markScrollers();
  }).observe(document.documentElement, { childList: true, subtree: true });
  addEventListener('resize', markScrollers);
  wireLabels(document);
  markScrollers();
}

let tabFocus = null;
/** Pages call this after redrawing their tabs, so a tab chosen with the keyboard keeps focus. */
export function restoreTabFocus() {
  if (!tabFocus || Date.now() > tabFocus.until) return;
  document.querySelector(`[role="tab"][data-tab="${tabFocus.key}"]`)?.focus();
}
if (typeof document !== 'undefined') document.addEventListener('pointerdown', () => (tabFocus = null), true);
// Tabs: arrow keys, Home and End move between them (the page redraws on a click, so focus follows the new selection).
if (typeof document !== 'undefined') document.addEventListener('keydown', (e) => {
  const tab = e.target.closest?.('[role="tab"]');
  if (!tab || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  const tabs = [...tab.closest('[role="tablist"]').querySelectorAll('[role="tab"]')];
  const i = tabs.indexOf(tab);
  const next = tabs[e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
  e.preventDefault();
  const key = next.dataset.tab;
  tabFocus = { key, until: Date.now() + 3000 };
  next.focus();
  next.click();
  // Pages redraw their tab bar after loading: keep focus on the chosen tab when it is drawn again.
  const until = Date.now() + 3000;
  const keep = new MutationObserver(() => {
    const t = document.querySelector(`[role="tab"][data-tab="${key}"]`);
    if (t && document.activeElement !== t) t.focus();
    if (Date.now() > until) keep.disconnect();
  });
  keep.observe(document.body, { childList: true, subtree: true });
  setTimeout(() => keep.disconnect(), 3000);
  for (const ev of ['keydown', 'pointerdown']) document.addEventListener(ev, () => keep.disconnect(), { once: true, capture: true });
});
