// Shared helpers for Kweli pages.
export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const kes = (n) => (n == null ? '—' : 'KES ' + Math.round(n).toLocaleString('en-KE'));
export const date = (iso) => (iso ? new Date(iso).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
export const dateTime = (iso) => (iso ? new Date(iso).toLocaleString('en-KE', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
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

export function toast(msg, kind = 'info') {
  const t = document.createElement('div');
  t.className = `toast toast-${kind}`;
  t.textContent = msg;
  document.body.append(t);
  setTimeout(() => t.remove(), 4500);
}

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
if (typeof document !== 'undefined') {
  new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((x) => x.nodeType === 1 && wireLabels(x.parentElement || x)))).observe(document.documentElement, { childList: true, subtree: true });
  wireLabels(document);
}
