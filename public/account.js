import { api, esc, kes, date, planLabel, loadBrand, toast, paymentPrompt, icon, openDocument } from './common.js';
import { timelineHtml, chatHtml, scrollChat, stateBadge } from './clik-ui.js';
import { promptDialog } from './ui.js';

const $ = (id) => document.getElementById(id);
let brand;
let creds = JSON.parse(sessionStorage.getItem('pv-account') || 'null');

function login(error = '') {
  $('page').innerHTML = `
    <div class="card" style="max-width:440px;margin:2rem auto;padding:1.6rem">
      <div class="eyebrow">My account</div>
      <h2 style="margin-top:.2rem">See your home, plot or stay</h2>
      ${brand.signInWithClik ? `<p class="small muted">Sign in with Clik to see every deal you have with ${esc(brand.companyName)}: its progress, documents, payments and messages.</p>
        <a class="btn btn-clik btn-block btn-lg" href="./clik/auth/start?for=buyer&return=/account.html">Sign in with Clik</a>
        <div class="row" style="margin:1.1rem 0 .2rem;color:var(--muted)"><hr style="flex:1;border:0;border-top:1px solid var(--line)"><span class="xs">or open one booking</span><hr style="flex:1;border:0;border-top:1px solid var(--line)"></div>` : ''}
      <p class="muted small">Enter the booking reference from your receipt and the phone number you booked with.</p>
      <form id="login">
        <label for="l-ref">Booking or tenancy reference</label><input id="l-ref" name="ref" required autocomplete="off" class="upper" placeholder="e.g. SPAB12CD" />
        <label for="l-phone">Phone number</label><input id="l-phone" name="phone" required inputmode="tel" autocomplete="tel" />
        <div class="error" role="alert">${esc(error)}</div>
        <button class="btn btn-block" type="submit">Open my account</button>
      </form>
    </div>`;
  $('login').onsubmit = (e) => {
    e.preventDefault();
    creds = Object.fromEntries(new FormData(e.target));
    load();
  };
}

async function loadTenancy() {
  let t;
  try {
    t = await api('/api/tenancy', { method: 'POST', body: creds });
  } catch (e) {
    sessionStorage.removeItem('pv-account');
    return login(e.message);
  }
  sessionStorage.setItem('pv-account', JSON.stringify(creds));
  $('page').innerHTML = `
    <div class="muted small">${esc(t.project)} · tenancy ${esc(t.ref)}</div>
    <h1>${esc(t.unit)}</h1>
    <div class="figures"><div class="figure"><b>${esc(kes(t.rent))}</b><span>Rent a month, due on day ${t.dueDay}</span></div>
      <div class="figure"><b style="color:${t.arrears ? 'var(--bad)' : 'inherit'}">${esc(kes(t.arrears))}</b><span>Overdue</span></div>
      <div class="figure"><b>${esc(kes(t.balance))}</b><span>Balance</span></div></div>
    ${brand.paybill ? `<p class="small">Pay with M-Pesa Paybill <b>${esc(brand.paybill)}</b>, account <b>${esc(t.ref)}</b>, then keep the M-Pesa message: we record it here.</p>` : ''}
    <h3 style="margin-top:1rem">Rent</h3><div class="card" style="overflow:auto"><table><tbody>${t.lines.map((x) => `<tr><td class="small">${esc(date(x.date))}</td><td>${esc(x.what)}</td><td class="num">${x.charge ? esc(kes(x.charge)) : `−${esc(kes(x.paid))}`}</td><td class="num muted">${esc(kes(x.balance))}</td></tr>`).join('')}</tbody></table></div>
    <h3 style="margin-top:1rem">Repairs</h3><div class="card">
      ${t.repairs.map((r) => `<div class="small">${esc(date(r.created_at))}: <b>${esc(r.title)}</b> · ${esc({ open: 'Reported', in_progress: 'Being fixed', done: 'Fixed' }[r.status] || r.status)}${r.note ? ` · ${esc(r.note)}` : ''}</div>`).join('') || '<p class="small muted">Nothing reported.</p>'}
      ${t.status === 'active' ? `<form id="repform" style="margin-top:.6rem"><label for="rp-title">What needs fixing?</label><input id="rp-title" name="title" required maxlength="120">
        <label for="rp-details">Details (optional)</label><textarea id="rp-details" name="details" rows="2" maxlength="2000"></textarea>
        <label class="check"><input type="checkbox" name="urgent"> <span class="small">Urgent (water, power, security)</span></label>
        <button class="btn btn-sm" style="margin-top:.4rem">Report it</button></form>` : ''}</div>
    <p class="small" style="margin-top:1.2rem"><a href="#" id="logout">Not you? Switch</a></p>`;
  $('logout').onclick = (e) => { e.preventDefault(); sessionStorage.removeItem('pv-account'); creds = null; login(); };
  if ($('repform')) $('repform').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    try { await api('/api/tenancy/repairs', { method: 'POST', body: { ...creds, title: f.title, details: f.details, priority: f.urgent ? 'urgent' : 'normal' } }); toast('Reported. We will be in touch.', 'ok'); loadTenancy(); } catch (err) { toast(err.message, 'error'); }
  };
}

async function load() {
  if (/^TN/i.test(String(creds.ref || '').trim())) return loadTenancy();
  let a;
  try {
    a = await api(`/api/account?ref=${encodeURIComponent(creds.ref)}&phone=${encodeURIComponent(creds.phone)}`);
  } catch (e) {
    sessionStorage.removeItem('pv-account');
    return login(e.message);
  }
  sessionStorage.setItem('pv-account', JSON.stringify(creds));
  render(a);
}

function render(a) {
  const pct = a.total ? Math.min(100, Math.round((a.paid / a.total) * 100)) : 0;
  const canPay = ['reserved', 'deposit_paid'].includes(a.stage) && a.balance > 0;
  const suggested = a.arrears || (a.nextDue ? Math.max(0, a.nextDue.cumulative - a.paid) : a.balance);
  $('page').innerHTML = `
    <div class="spread"><div>
      <div class="muted small">${esc(a.project.name)} · ${esc(a.project.location)}</div>
      <h1>${a.plot ? `${esc(a.noun)} ${esc(a.plot.number)}` : 'Site visit booking'}</h1>
    </div><div style="text-align:right"><div class="small muted">Booking reference</div><span class="refbox">${esc(a.ref)}</span></div></div>
    <p><span class="badge b-reserved">${esc(a.stageLabel)}</span> <span class="small muted">${esc(a.customer.name)}</span>${a.plot?.tour ? ` <a class="btn btn-sm" style="margin-left:.5rem" href="./tour.html?unit=${encodeURIComponent(a.plot.id)}">▶ Walk through it again</a>` : ''}</p>
    ${a.stage === 'lost' ? `<div class="card"><b>This booking has closed.</b> <span class="muted">${esc(a.lostReason)}</span> Contact us on WhatsApp about a refund or a new choice.</div>` : ''}
    ${a.plot ? `
    <div class="card" style="margin:1rem 0">
      <div class="spread"><b>${esc(kes(a.paid))} paid of ${esc(kes(a.total))}</b><span class="small muted">${pct}%</span></div>
      <div class="progress" aria-label="${pct}% paid"><div style="width:${pct}%"></div></div>
      <div class="figures" style="margin:.8rem 0 0">
        <div class="figure"><b>${esc(kes(a.balance))}</b><span>Balance (incl. title fee)</span></div>
        <div class="figure"><b style="color:${a.arrears ? 'var(--bad)' : 'inherit'}">${esc(kes(a.arrears))}</b><span>Overdue now</span></div>
        <div class="figure"><b>${esc(a.nextDue ? kes(a.nextDue.amount) : '—')}</b><span>${a.nextDue ? `${esc(a.nextDue.label)}, due ${esc(date(a.nextDue.due))}` : 'Nothing due'}</span></div>
        <div class="figure"><b>${esc(planLabel(a.planMonths))}</b><span>${a.stage === 'reserved' ? `Deposit due by ${esc(date(a.reservedUntil))}` : 'Payment plan'}</span></div>
      </div>
      ${canPay && brand.mpesaPay ? `
      <form id="payform" class="row" style="margin-top:1rem;align-items:flex-end">
        <div style="flex:1;min-width:140px"><label for="p-amount">Amount (KES)</label><input id="p-amount" name="amount" type="number" min="1" max="${a.balance}" step="1" value="${Math.min(suggested || a.balance, brand.maxPerTransaction)}" required /></div>
        <div style="flex:1;min-width:160px"><label for="p-phone">M-Pesa number</label><input id="p-phone" name="payPhone" inputmode="tel" value="${esc(creds.phone)}" /></div>
        <button class="btn" type="submit">Pay with M-Pesa${brand.mpesaDemo ? ' (demo)' : ''}</button>
      </form>
      <p class="small muted" style="margin-top:.6rem">Up to ${esc(kes(brand.maxPerTransaction))} per M-Pesa payment. Or pay on Paybill <b>${esc(brand.paybill)}</b>, account number <b>${esc(a.ref)}</b>; it shows here automatically.</p>` : ''}
      ${canPay && !brand.mpesaPay ? `<p class="small muted" style="margin-top:.8rem">Pay through Clik: ${brand.signInWithClik ? 'sign in with Clik to see what is due and pay it.' : 'the company will send you a Clik payment link. Call them if you have not had it.'}</p>` : ''}
      ${a.stage === 'paid_in_full' || a.stage === 'title_processing' ? `<p style="margin-top:.8rem">🎉 Fully paid. Your title is processed within ${esc(a.project.titleDays)}. We'll call you to collect it.</p>` : ''}
      ${a.stage === 'title_issued' ? `<p style="margin-top:.8rem">🎉 Your title deed is ready.</p>` : ''}
    </div>
    <h3>Payment schedule</h3>
    <div class="card"><table>
      <thead><tr><th>Item</th><th>Due</th><th class="num">Amount</th><th>Status</th></tr></thead>
      <tbody>${a.schedule.map((r) => `<tr><td>${esc(r.label)}</td><td>${esc(date(r.due))}</td><td class="num">${esc(kes(r.amount))}</td><td class="st-${esc(r.status)}">${esc(r.status.replace('_', ' '))}</td></tr>`).join('')}</tbody>
    </table></div>
    <h3 style="margin-top:1rem">Receipts</h3>
    <div class="card"><table>
      <thead><tr><th>Date</th><th>Method</th><th>Receipt</th><th class="num">Amount</th><th>Status</th></tr></thead>
      <tbody>${a.payments.length ? a.payments.map((p) => `<tr><td>${esc(date(p.completed_at || p.created_at))}</td><td>${esc(p.method.replace('mpesa_stk', 'M-Pesa').replace('mpesa_paybill', 'M-Pesa Paybill'))}</td><td>${esc(p.receipt || '—')}</td><td class="num">${esc(kes(p.amount))}</td><td class="${p.status === 'success' ? 'st-paid' : p.status === 'failed' ? 'st-overdue' : ''}">${esc(p.status)}</td></tr>`).join('') : '<tr><td colspan="5" class="muted">No payments yet</td></tr>'}</tbody>
    </table></div>
    <div id="docs" class="row" style="margin-top:1rem;flex-wrap:wrap;gap:.4rem"></div>` : ''}
    ${a.visits.length ? `<h3 style="margin-top:1rem">Site visits</h3><div class="card">${a.visits.map((v) => `<div>${esc(date(v.visit_date))}, pickup at ${esc(v.pickup)} <span class="muted small">(${esc(v.status)})</span></div>`).join('')}</div>` : ''}
    <details class="card" style="margin-top:1rem"><summary><b>Your details and privacy</b></summary>
      <p class="small muted">${esc(brand.companyName)} keeps your details as its <a href="./privacy" target="_blank" rel="noopener">privacy notice</a> explains.</p>
      <div class="row" style="flex-wrap:wrap;gap:.4rem">
        <button class="btn btn-ghost btn-sm" id="pv-export">Download my details</button>
        <button class="btn btn-ghost btn-sm" id="pv-stop">Stop SMS and email reminders</button>
        <button class="btn btn-ghost btn-sm" id="pv-erase">Ask to delete my details</button>
      </div>
      <p class="xs muted" style="margin-top:.4rem">Deleting is done by the company once nothing is left to pay or transfer; payment records are kept as the law requires.</p></details>
    <p class="small" style="margin-top:1.2rem"><a href="#" id="logout">Not you? Switch booking</a></p>`;
  $('pv-export').onclick = async () => {
    try {
      const res = await fetch('/api/account/privacy/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(creds) });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Could not download');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(await res.blob());
      link.download = 'my-details.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 5000);
    } catch (e) { toast(e.message, 'error'); }
  };
  $('pv-stop').onclick = async () => {
    try { await api('/api/account/privacy/messages', { method: 'POST', body: { ...creds, stop: true } }); toast('Done: no more SMS or email reminders', 'ok'); } catch (e) { toast(e.message, 'error'); }
  };
  $('pv-erase').onclick = async () => {
    const reason = await promptDialog({ title: 'Ask the company to delete your details?', label: 'Anything to add? (optional)', multiline: true, confirmLabel: 'Send request' });
    if (reason === null) return;
    try { const r = await api('/api/account/privacy/erase', { method: 'POST', body: { ...creds, reason } }); toast(r.already ? 'Your request is already with the company' : 'Sent. The company will reply.', 'ok'); } catch (e) { toast(e.message, 'error'); }
  };
  if ($('docs')) api('/api/account/documents', { method: 'POST', body: creds }).then((docs) => {
    const items = [
      docs.statement && ['statement', '', 'Statement of account'],
      docs.allotment && ['allotment', '', 'Allotment letter'],
      ...docs.receipts.map((r) => ['receipt', r.id, `Receipt ${r.no}`]),
    ].filter(Boolean);
    $('docs').innerHTML = items.map(([k, p, l]) => `<button class="btn btn-ghost btn-sm" data-doc="${k}" data-pay="${p}">${esc(l)}</button>`).join('');
    $('docs').querySelectorAll('[data-doc]').forEach((b) => (b.onclick = () =>
      openDocument(`/api/account/documents/${b.dataset.doc}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...creds, payment: b.dataset.pay || undefined }) })
        .catch((e) => toast(e.message, 'error'))));
  }).catch(() => {});
  $('logout').onclick = (e) => {
    e.preventDefault();
    sessionStorage.removeItem('pv-account');
    creds = null;
    login();
  };
  const form = $('payform');
  if (form)
    form.onsubmit = async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(form));
      const btn = form.querySelector('button');
      btn.disabled = true;
      let pay;
      try {
        pay = await api('/api/account/pay', { method: 'POST', body: { ...creds, amount: Number(f.amount), payPhone: f.payPhone } });
      } catch (err) {
        btn.disabled = false;
        return toast(err.message, 'error');
      }
      $('modal').hidden = false;
      const result = await paymentPrompt($('modalcard'), { ...pay, amount: Number(f.amount), ref: a.ref, company: brand.companyName, phone: f.payPhone || creds.phone });
      $('modal').hidden = true;
      toast(result.status === 'success' ? `Payment received. Receipt ${result.receipt}` : result.result_desc || 'Payment not completed', result.status === 'success' ? 'ok' : 'error');
      load();
    };
}

// ---------------- signed in with Clik: all my deals ----------------
const STAGE_WORDS = { enquiry: 'Question sent', visit_booked: 'Visit booked', visited: 'Interested', reserved: 'Reserved', deposit_paid: 'Deposit paid', paid_in_full: 'Paid in full', title_processing: 'Title in progress', title_issued: 'Title issued', lost: 'Closed' };
let mine = null;

async function loadMine() {
  try {
    mine = await api('/api/me');
    mine.saved = await api('/api/me/saved').catch(() => []);
  } catch (e) {
    if (e.status === 401) return false;
    throw e;
  }
  route();
  return true;
}

function route() {
  const ref = location.hash.match(/^#deal=([\w-]+)/)?.[1];
  ref ? renderDeal(ref) : renderMine();
}
window.addEventListener('hashchange', () => mine && route());

const contact = () => `<div class="card card-quiet"><h4>Talk to ${esc(brand.companyName)}</h4>
  <div class="row">${brand.phone ? `<a class="btn btn-ghost btn-sm" href="tel:${esc(String(brand.phone).replace(/\s/g, ''))}">Call ${esc(brand.phone)}</a>` : ''}
  ${brand.whatsapp ? `<a class="btn btn-ghost btn-sm" href="https://wa.me/${esc(brand.whatsapp)}" target="_blank" rel="noopener">WhatsApp</a>` : ''}
  ${brand.email ? `<a class="btn btn-ghost btn-sm" href="mailto:${esc(brand.email)}">Email</a>` : ''}</div></div>`;

function renderMine() {
  const m = mine;
  const unread = m.notifications.items.filter((n) => !n.read_at);
  const onClik = m.deals.filter((d) => d.onClik);
  const other = m.deals.filter((d) => !d.onClik);
  $('page').innerHTML = `
    <div class="page-head"><div><div class="eyebrow">Signed in</div><h1>Karibu, ${esc((m.customer.name || 'there').replace(/ \(test\)$/, '').split(' ')[0])}</h1></div>
      <button class="btn btn-ghost btn-sm" id="signout">Sign out</button></div>
    ${unread.length ? `<section class="card" style="margin-bottom:1rem" aria-label="What's new"><div class="spread"><h4 style="margin:0">What's new</h4><button class="btn btn-quiet btn-sm" id="readall">Mark all read</button></div>
      ${unread.slice(0, 4).map((n) => `<div class="row" style="padding:.45rem 0;border-bottom:1px solid var(--line);flex-wrap:nowrap"><span class="dot" style="color:var(--brand)"></span><div><b class="small">${esc(n.title)}</b>${n.body ? `<div class="xs muted">${esc(n.body)}</div>` : ''}</div></div>`).join('')}</section>` : ''}
    <div class="section-title"><h3>My deals</h3><span class="small muted">${onClik.length} on Clik</span></div>
    ${onClik.length ? `<div class="vstack">${onClik.map((d) => {
      const t = d.timeline;
      return `<a class="card project" style="display:block;text-decoration:none;color:inherit" href="#deal=${esc(d.ref)}">
        <div class="spread"><div><div class="eyebrow">${esc(t?.templateLabel || 'Deal')} · ${esc(d.project)}</div><h3 style="margin:.2rem 0">${esc(d.plot ? `${d.unitType || d.propertyType || 'Unit'} ${d.plot}`.replace(/^(\w)/, (c) => c.toUpperCase()) : d.project)}</h3></div>${t ? stateBadge(t) : ''}</div>
        ${t ? `<div class="progress" aria-hidden="true"><div style="width:${Number(t.progress) || 0}%"></div></div><p class="small" style="margin:0"><b>Next:</b> ${esc(t.next)}</p>` : '<p class="small muted">Waiting for the details from Clik.</p>'}
      </a>`;
    }).join('')}</div>`
    : `<div class="card empty"><div class="icon">${icon('home', 22)}</div><h3>No deals on Clik yet</h3><p class="small">When you commit to a plot, rent a home or book a stay with Clik, it shows here with every step.</p><a class="btn" href="./">Browse homes and land</a></div>`}
    ${other.length ? `<div class="section-title"><h3>Other bookings</h3></div><div class="card"><table><tbody>${other.map((d) => `<tr><td><b>${esc(d.project)}</b>${d.plot ? ` · ${esc(d.plot)}` : ''}</td><td>${esc(STAGE_WORDS[d.stage] || d.stage)}</td><td class="num"><span class="refbox" style="font-size:.85rem">${esc(d.ref)}</span></td></tr>`).join('')}</tbody></table>
      <p class="hint">Open one of these with its reference and your phone number to pay with M-Pesa.</p></div>` : ''}
    ${m.saved.length ? `<div class="section-title"><h3>Saved homes</h3><span class="small muted">${m.saved.length}</span></div>
      <div class="card"><table><tbody>${m.saved.map((h) => `<tr><td><a href="./?project=${encodeURIComponent(h.project_id)}&unit=${encodeURIComponent(h.id)}"><b>${esc(h.project)}</b> · ${esc(h.unit_type || h.size_label)} ${esc(h.number)}</a></td>
        <td>${h.status === 'available' ? esc(h.rent_monthly ? `${kes(h.rent_monthly)} a month` : h.nightly_rate ? `${kes(h.nightly_rate)} a night` : kes(h.price)) : '<span class="muted">Taken</span>'}</td>
        <td class="num">${h.tour ? `<a class="btn btn-ghost btn-sm" href="./tour.html?unit=${encodeURIComponent(h.id)}">Walk through</a>` : ''} <button class="btn btn-quiet btn-sm" data-unsave="${esc(h.id)}">Remove</button></td></tr>`).join('')}</tbody></table></div>` : ''}
    <div style="margin-top:1rem">${contact()}</div>`;
  $('signout').onclick = signOut;
  document.querySelectorAll('[data-unsave]').forEach((b) => (b.onclick = async () => {
    await api('/api/me/saved', { method: 'POST', body: { unit: b.dataset.unsave, saved: false } }).catch(() => {});
    loadMine();
  }));
  if ($('readall')) $('readall').onclick = async () => {
    await api('/api/me/notifications/read', { method: 'POST', body: {} }).catch(() => {});
    loadMine();
  };
}

async function renderDeal(ref) {
  $('page').innerHTML = '<a href="#" class="small">← All my deals</a><div class="card" style="margin-top:.8rem"><div class="skeleton sk-line short"></div><div class="skeleton sk-block"></div><div class="skeleton sk-line"></div></div>';
  let d;
  try {
    d = await api(`/api/me/deals/${encodeURIComponent(ref)}`);
  } catch (e) {
    $('page').innerHTML = `<a href="#" class="small">← All my deals</a><div class="card empty" style="margin-top:.8rem"><div class="icon">${icon('help', 22)}</div><h3>We couldn't open this deal</h3><p class="small">${esc(e.message)}</p></div>`;
    return;
  }
  const t = d.timeline;
  $('page').innerHTML = `
    <a href="#" class="small">← All my deals</a>
    <div class="page-head" style="margin-top:.6rem"><div><div class="eyebrow">${esc(d.project)}${d.location ? ` · ${esc(d.location)}` : ''}</div>
      <h1>${esc(d.plot ? `${d.unitType || d.propertyType || 'Unit'} ${d.plot}`.replace(/^(\w)/, (c) => c.toUpperCase()) : d.project)}</h1></div>
      <div class="row">${d.tour ? `<a class="btn btn-ghost btn-sm" href="./tour.html?unit=${encodeURIComponent(d.tour)}">▶ Walk through it</a>` : ''}<span class="xs muted">Ref ${esc(d.ref)}</span></div></div>
    <div class="deal-layout">
      <section class="card">${t ? timelineHtml(t, { side: 'customer' }) : '<p class="muted">Waiting for the details from Clik.</p>'}</section>
      <div class="vstack">
        <section class="card">
          <div class="spread"><h4 style="margin:0">Messages</h4>${t?.clikUrl ? `<a class="btn btn-clik btn-sm" href="${esc(t.clikUrl)}" target="_blank" rel="noopener">Reply in Clik ↗</a>` : ''}</div>
          <p class="xs muted" style="margin:.3rem 0 .5rem">Your chat with ${esc(brand.companyName)} on Clik. Reply in Clik, where it stays with the deal.</p>
          ${chatHtml(d.messages, { mine: 'customer', empty: 'No messages yet.', company: brand.companyName })}
        </section>
        <section class="card">
          <h4>Need help with this deal?</h4>
          <form id="help">
            <label for="h-topic">About</label>
            <select id="h-topic" name="topic"><option value="payment">A payment</option><option value="documents">Documents or the title</option><option value="visit">A visit or moving in</option><option value="terms">The terms</option><option value="other">Something else</option></select>
            <label for="h-text">Your question</label><textarea id="h-text" name="text" rows="3" maxlength="1000" required></textarea>
            <div class="error" role="alert"></div>
            <button class="btn btn-block">Send to ${esc(brand.companyName)}</button>
          </form>
          ${d.help.length ? `<details style="margin-top:.6rem"><summary class="small">Questions you've sent (${d.help.length})</summary>${d.help.map((h) => `<div class="small" style="padding:.3rem 0;border-bottom:1px solid var(--line)">${esc(h.note.replace(/^\[\w+\] /, ''))} <span class="xs muted">${esc(date(h.created_at))}</span></div>`).join('')}</details>` : ''}
          <p class="hint">Your question goes straight to the ${esc(brand.companyName)} team. They reply in the Messages on this deal.</p>
        </section>
        ${contact()}
      </div>
    </div>`;
  scrollChat($('page'));
  $('help').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const btn = f.querySelector('button');
    btn.disabled = true;
    try {
      await api(`/api/me/deals/${encodeURIComponent(ref)}/help`, { method: 'POST', body: Object.fromEntries(new FormData(f)) });
      toast(`Sent. ${brand.companyName} will reply in the chat.`, 'ok');
      renderDeal(ref);
    } catch (err) {
      f.querySelector('.error').textContent = err.message;
      btn.disabled = false;
    }
  };
}

async function signOut() {
  await api('/api/me/logout', { method: 'POST', body: {} }).catch(() => {});
  mine = null;
  history.replaceState(null, '', location.pathname);
  login();
}

(async () => {
  brand = await loadBrand();
  const error = location.hash.match(/^#error=(.*)$/)?.[1];
  if (error) {
    history.replaceState(null, '', location.pathname);
    return login(decodeURIComponent(error));
  }
  $('page').innerHTML = '<div class="card" style="max-width:640px;margin:2rem auto"><div class="skeleton sk-line short"></div><div class="skeleton sk-block"></div></div>';
  if (await loadMine()) return;
  creds ? load() : login();
})().catch((e) => toast(e.message, 'error'));
