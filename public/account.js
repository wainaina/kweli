import { api, esc, kes, date, planLabel, loadBrand, toast, paymentPrompt } from './common.js';

const $ = (id) => document.getElementById(id);
let brand;
let creds = JSON.parse(sessionStorage.getItem('pv-account') || 'null');

function login(error = '') {
  $('page').innerHTML = `
    <div class="card" style="max-width:420px;margin:2rem auto">
      <h2>View my booking</h2>
      <p class="muted small">Enter the booking reference from your receipt and the phone number you booked with.</p>
      <form id="login">
        <label for="l-ref">Booking reference</label><input id="l-ref" name="ref" required autocomplete="off" style="text-transform:uppercase" placeholder="e.g. SPAB12CD" />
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

async function load() {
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
    <p><span class="badge b-reserved">${esc(a.stageLabel)}</span> <span class="small muted">${esc(a.customer.name)}</span>${a.plot?.tour ? ` <a class="btn btn-sm" style="margin-left:.5rem" href="/tour.html?unit=${encodeURIComponent(a.plot.id)}">▶ Walk through it again</a>` : ''}</p>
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
      ${canPay ? `
      <form id="payform" class="row" style="margin-top:1rem;align-items:flex-end">
        <div style="flex:1;min-width:140px"><label for="p-amount">Amount (KES)</label><input id="p-amount" name="amount" type="number" min="1" max="${a.balance}" step="1" value="${Math.min(suggested || a.balance, brand.maxPerTransaction)}" required /></div>
        <div style="flex:1;min-width:160px"><label for="p-phone">M-Pesa number</label><input id="p-phone" name="payPhone" inputmode="tel" value="${esc(creds.phone)}" /></div>
        <button class="btn" type="submit">Pay with M-Pesa</button>
      </form>
      <p class="small muted" style="margin-top:.6rem">Up to ${esc(kes(brand.maxPerTransaction))} per M-Pesa payment. Or pay on Paybill <b>${esc(brand.paybill)}</b>, account number <b>${esc(a.ref)}</b>; it shows here automatically.</p>` : ''}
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
    <p style="margin-top:1rem"><button class="btn btn-ghost btn-sm" onclick="window.print()">Print statement</button></p>` : ''}
    ${a.visits.length ? `<h3 style="margin-top:1rem">Site visits</h3><div class="card">${a.visits.map((v) => `<div>${esc(date(v.visit_date))}, pickup at ${esc(v.pickup)} <span class="muted small">(${esc(v.status)})</span></div>`).join('')}</div>` : ''}
    <p class="small" style="margin-top:1.2rem"><a href="#" id="logout">Not you? Switch booking</a></p>`;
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

(async () => {
  brand = await loadBrand();
  creds ? load() : login();
})().catch((e) => toast(e.message, 'error'));
