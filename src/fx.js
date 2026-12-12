// Optional prices in other currencies, for buyers abroad. The company sets its own rates (KES for one
// unit of each currency) and the date it set them; Kweli never fetches rates. Shown as a guide only:
// every price and every payment stays in KES.
export const CURRENCIES = { USD: 'US$', GBP: '£', EUR: '€' };

/** Clean what an owner typed. Returns the stored form, or throws a message. */
export function parse(input = {}, today = new Date().toISOString().slice(0, 10), before = null) {
  const out = { enabled: Boolean(input.enabled), rates: {}, asOf: '' };
  for (const c of Object.keys(CURRENCIES)) {
    const raw = input.rates?.[c];
    if (raw === undefined || raw === null || raw === '') continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 1 || n > 100000) throw new Error(`Enter how many KES make one ${c} (for example 129.5)`);
    out.rates[c] = Math.round(n * 100) / 100;
  }
  if (out.enabled && !Object.keys(out.rates).length) throw new Error('Enter at least one exchange rate, or switch other currencies off');
  const d = String(input.asOf || '');
  // The date the rates were set: kept while the rates stay the same.
  const same = before?.asOf && JSON.stringify(before.rates || {}) === JSON.stringify(out.rates);
  out.asOf = /^\d{4}-\d{2}-\d{2}$/.test(d) && d <= today ? d : same ? before.asOf : today;
  return out;
}

/** "≈ US$ 3,480 · £2,740" for a KES amount, or '' when switched off. */
export function abroad(kes, fx) {
  if (!fx?.enabled || !kes) return '';
  const parts = Object.entries(CURRENCIES).filter(([c]) => fx.rates?.[c] > 0)
    .map(([c, sym]) => `${sym}${Math.round(kes / fx.rates[c]).toLocaleString('en-GB')}`);
  return parts.length ? `≈ ${parts.join(' · ')}` : '';
}
