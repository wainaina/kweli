// Buyer documents as printable pages: a receipt for each payment, a statement of account and an
// allotment letter once the deposit is paid. Plain HTML with print styles, so "Print → Save as PDF"
// in any browser makes the PDF; no PDF library and nothing leaves the server but the page.
// The wording here is a first draft for the company to confirm; it is not a contract.
import { db } from './db.js';
import { SalesError, dealSummary } from './sales.js';
import * as mpesa from './mpesa.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const kes = (n) => `KES ${Math.round(Number(n) || 0).toLocaleString('en-KE')}`;
const day = (d) => (d ? new Date(d).toLocaleDateString('en-KE', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Nairobi' }) : '');
const METHOD = { mpesa_stk: 'M-Pesa', mpesa_paybill: 'M-Pesa Paybill', bank: 'Bank transfer', cash: 'Cash', refund: 'Refund to you' };
const OWNED = ['deposit_paid', 'paid_in_full', 'title_processing', 'title_issued'];

const ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
function under1000(n) {
  const h = Math.floor(n / 100);
  const r = n % 100;
  const rest = r < 20 ? ONES[r] : `${TENS[Math.floor(r / 10)]}${r % 10 ? `-${ONES[r % 10]}` : ''}`;
  return [h ? `${ONES[h]} hundred` : '', rest].filter(Boolean).join(' and ');
}
/** 1250000 → "One million, two hundred and fifty thousand shillings only" */
export function inWords(n) {
  n = Math.round(Number(n) || 0);
  if (n === 0) return 'Zero shillings only';
  const parts = [];
  for (const [size, name] of [[1e9, 'billion'], [1e6, 'million'], [1e3, 'thousand'], [1, '']]) {
    const k = Math.floor(n / size);
    n %= size;
    if (k) parts.push(`${under1000(k)}${name ? ` ${name}` : ''}`);
  }
  const s = parts.join(', ');
  return `${s[0].toUpperCase()}${s.slice(1)} shillings only`;
}

export function page(brand, base, title, body) {
  const logo = brand.logoUrl ? `<img src="${esc(new URL(brand.logoUrl, base).href)}" alt="" style="max-height:56px;max-width:180px">` : '';
  const contacts = [brand.phone && `Tel ${esc(brand.phone)}`, brand.email && esc(brand.email), brand.paybill && `Paybill ${esc(brand.paybill)}`].filter(Boolean).join(' · ');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>
  *{box-sizing:border-box} body{font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1b1f1d;margin:0;background:#eef0ed}
  .sheet{max-width:780px;margin:24px auto;background:#fff;padding:40px 48px;border-radius:8px}
  header{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;border-bottom:3px solid ${esc(brand.primaryColor)};padding-bottom:14px;margin-bottom:22px}
  header .co{font-size:20px;font-weight:700} header .small{color:#5b625e;font-size:12px}
  h1{font-size:22px;margin:0 0 4px} .muted{color:#5b625e} table{width:100%;border-collapse:collapse;margin:12px 0}
  th,td{text-align:left;padding:7px 8px;border-bottom:1px solid #e3e6e2;vertical-align:top} th{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#5b625e}
  td.num,th.num{text-align:right;white-space:nowrap} .big{font-size:28px;font-weight:700} .box{background:#f4f6f3;border-radius:6px;padding:12px 14px;margin:14px 0}
  footer{margin-top:28px;border-top:1px solid #e3e6e2;padding-top:10px;font-size:11px;color:#5b625e}
  .sign{margin-top:42px;display:flex;gap:48px} .sign div{flex:1;border-top:1px solid #1b1f1d;padding-top:4px;font-size:12px}
  .hint{max-width:780px;margin:12px auto 0;font-size:12px;color:#5b625e;text-align:center}
  @media print{body{background:#fff}.sheet{margin:0;padding:0;max-width:none;border-radius:0}.hint{display:none}}
</style></head><body>
<p class="hint">To keep a copy, print this page or choose "Save as PDF" in the print window (Ctrl+P or ⌘P).</p>
<div class="sheet"><header><div>${logo}<div class="co">${esc(brand.companyName)}</div><div class="small">${contacts}</div></div>
<div class="small" style="text-align:right">${esc(title)}<br>Printed ${esc(day(new Date()))}</div></header>
${body}
<footer>${esc(brand.legalFooter || '')}${brand.legalFooter ? '<br>' : ''}Made with Kweli. Check any payment with ${esc(brand.companyName)} before relying on this page.</footer></div></body></html>`;
}

async function load(tenantId, deal) {
  const s = await dealSummary(deal);
  const plot = deal.plot_id ? await db.get('SELECT title_no FROM plots WHERE tenant_id = ? AND id = ?', [tenantId, deal.plot_id]) : null;
  return { s, titleNo: plot?.title_no || '' };
}

/** What a buyer (or staff) can print for this deal now. */
export async function available(deal) {
  const pays = await db.all("SELECT id, amount, receipt, completed_at FROM payments WHERE tenant_id = ? AND deal_id = ? AND status = 'success' AND amount > 0 ORDER BY completed_at, id", [deal.tenant_id, deal.id]);
  return {
    receipts: pays.map((p, i) => ({ id: p.id, no: `${deal.ref}-${i + 1}`, amount: p.amount, date: p.completed_at, receipt: p.receipt })),
    statement: Boolean(deal.price),
    allotment: Boolean(deal.plot_id) && OWNED.includes(deal.stage),
  };
}

export async function render(tenant, deal, kind, { paymentId, base } = {}) {
  // Buyers who pay through Clik (production) aren't shown a Paybill.
  const brand = mpesa.allowedFor(tenant) ? tenant.brand : { ...tenant.brand, paybill: '' };
  const { s, titleNo } = await load(tenant.id, deal);
  const unit = s.plot ? `${s.noun} ${s.plot.number}${s.plot.sizeLabel ? ` (${s.plot.sizeLabel})` : ''}, ${s.project.name}${s.project.location ? `, ${s.project.location}` : ''}` : s.project.name;
  if (kind === 'receipt') {
    const list = (await available(deal)).receipts;
    const r = list.find((x) => String(x.id) === String(paymentId));
    if (!r) throw new SalesError('Receipt not found', 404);
    const p = await db.get('SELECT method FROM payments WHERE tenant_id = ? AND id = ?', [tenant.id, r.id]);
    const refunded = (await db.get("SELECT COALESCE(sum(amount), 0)::bigint AS n FROM payments WHERE tenant_id = ? AND deal_id = ? AND status = 'success' AND amount < 0 AND completed_at <= ?", [tenant.id, deal.id, r.date])).n;
    const before = list.slice(0, list.indexOf(r) + 1).reduce((t, x) => t + x.amount, 0) + Number(refunded);
    return page(brand, base, `Receipt ${r.no}`, `
      <h1>Payment receipt</h1><p class="muted">Receipt no. <b>${esc(r.no)}</b> · ${esc(day(r.date))}</p>
      <div class="box"><div class="muted">Received from</div><div style="font-size:17px;font-weight:600">${esc(s.customer.name)}</div></div>
      <p>The sum of <b>${esc(kes(r.amount))}</b><br><span class="muted">${esc(inWords(r.amount))}</span></p>
      <table><tbody>
        <tr><th>For</th><td>${esc(unit)}</td></tr>
        <tr><th>Booking reference</th><td>${esc(s.ref)}</td></tr>
        <tr><th>Paid by</th><td>${esc(METHOD[p.method] || p.method)}${r.receipt ? ` · ref ${esc(r.receipt)}` : ''}</td></tr>
        ${s.price ? `<tr><th>Paid to date</th><td>${esc(kes(before))} of ${esc(kes(s.total))}</td></tr>
        <tr><th>Balance after this payment</th><td>${esc(kes(Math.max(0, s.total - before)))}</td></tr>` : ''}
      </tbody></table>`);
  }
  if (kind === 'statement') {
    if (!s.price) throw new SalesError('Nothing to show yet: choose a unit first', 404);
    let run = 0;
    const rows = s.payments.filter((p) => p.status === 'success').reverse().map((p) => {
      run += p.amount;
      return `<tr><td>${esc(day(p.completed_at || p.created_at))}</td><td>${esc(METHOD[p.method] || p.method)}${p.receipt ? ` · ${esc(p.receipt)}` : ''}</td><td class="num">${esc(kes(p.amount))}</td><td class="num">${esc(kes(Math.max(0, s.total - run)))}</td></tr>`;
    }).join('');
    return page(brand, base, `Statement ${s.ref}`, `
      <h1>Statement of account</h1><p class="muted">${esc(s.customer.name)} · booking reference <b>${esc(s.ref)}</b></p>
      <p>${esc(unit)}</p>
      <table><tbody>
        <tr><th>Price</th><td class="num">${esc(kes(s.price))}</td></tr>
        ${s.titleFee ? `<tr><th>Title fee</th><td class="num">${esc(kes(s.titleFee))}</td></tr>` : ''}
        ${s.charges ? `<tr><th>Late-payment charges</th><td class="num">${esc(kes(s.charges))}</td></tr>` : ''}
        <tr><th>Total</th><td class="num"><b>${esc(kes(s.total))}</b></td></tr>
        <tr><th>Paid</th><td class="num">${esc(kes(s.paid))}</td></tr>
        <tr><th>Balance</th><td class="num"><b>${esc(kes(s.balance))}</b></td></tr>
        ${s.arrears ? `<tr><th>Overdue now</th><td class="num" style="color:#b3261e"><b>${esc(kes(s.arrears))}</b></td></tr>` : ''}
      </tbody></table>
      <h3>Payments</h3>
      <table><thead><tr><th>Date</th><th>How</th><th class="num">Amount</th><th class="num">Balance after</th></tr></thead><tbody>${rows || '<tr><td colspan="4" class="muted">No payments yet</td></tr>'}</tbody></table>
      ${s.schedule.length ? `<h3>Payment plan</h3><table><thead><tr><th>Due</th><th>For</th><th class="num">Amount</th><th>Status</th></tr></thead><tbody>
        ${s.schedule.map((r) => `<tr><td>${esc(day(r.due))}</td><td>${esc(r.label)}</td><td class="num">${esc(kes(r.amount))}</td><td>${esc({ paid: 'Paid', part_paid: 'Part paid', overdue: 'Overdue', due: 'Due' }[r.status] || r.status)}</td></tr>`).join('')}</tbody></table>` : ''}`);
  }
  if (kind === 'allotment') {
    if (!deal.plot_id || !OWNED.includes(deal.stage)) throw new SalesError('The allotment letter is ready once the deposit is paid', 404);
    return page(brand, base, `Allotment letter ${s.ref}`, `
      <p>${esc(day(new Date()))}</p>
      <p>${esc(s.customer.name)}${s.customer.email ? `<br>${esc(s.customer.email)}` : ''}</p>
      <h1 style="margin-top:18px">Letter of allotment</h1>
      <p class="muted">Booking reference ${esc(s.ref)}</p>
      <p>Dear ${esc(s.customer.name)},</p>
      <p>We confirm that ${esc(s.noun.toLowerCase())} <b>${esc(s.plot.number)}</b>${s.plot.sizeLabel ? ` (${esc(s.plot.sizeLabel)})` : ''} at <b>${esc(s.project.name)}</b>${s.project.location ? `, ${esc(s.project.location)}` : ''} has been allotted to you.</p>
      <table><tbody>
        ${titleNo ? `<tr><th>Title or parcel no.</th><td>${esc(titleNo)}</td></tr>` : ''}
        <tr><th>Price</th><td>${esc(kes(s.price))}</td></tr>
        ${s.titleFee ? `<tr><th>Title fee</th><td>${esc(kes(s.titleFee))}</td></tr>` : ''}
        <tr><th>Paid so far</th><td>${esc(kes(s.paid))}</td></tr>
        <tr><th>Balance</th><td>${esc(kes(s.balance))}${s.nextDue ? `, next due ${esc(day(s.nextDue.due))}` : ''}</td></tr>
        ${s.project.titleDays ? `<tr><th>Title</th><td>Processing starts once the balance is paid in full and usually takes about ${esc(/^\d+$/.test(String(s.project.titleDays)) ? `${s.project.titleDays} days` : s.project.titleDays)}.</td></tr>` : ''}
      </tbody></table>
      <p>This allotment stands while payments follow the agreed plan. The sale agreement sets out the full terms.</p>
      <p>Yours faithfully,</p>
      <div class="sign"><div>For ${esc(brand.companyName)}</div><div>Received by ${esc(s.customer.name)}</div></div>`);
  }
  throw new SalesError('Not found', 404);
}
