// Staff portal: one filter bar for every page that lists things. A search box, drop-downs, dates and
// tick boxes; what each page keeps is remembered for the session, so Refresh or going back keeps it.
import { esc } from './common.js';

const KEY = 'kweli-filters';
let store = {};
try { store = JSON.parse(sessionStorage.getItem(KEY) || '{}') || {}; } catch { store = {}; }
const save = () => { try { sessionStorage.setItem(KEY, JSON.stringify(store)); } catch { /* private mode */ } };

export const PROPERTY_TYPES = [['land', 'Land'], ['apartments', 'Apartments'], ['houses', 'Houses'], ['commercial', 'Commercial']];
/** A project's kind as one of the four property types (older projects without one are land). */
export const typeOf = (kind) => (PROPERTY_TYPES.some(([k]) => k === kind) ? kind : 'land');

/** The filters a page has now (an object it may read; change them through the bar). */
export function filtersFor(page, defaults = {}) {
  store[page] = { ...defaults, ...(store[page] || {}) };
  return store[page];
}

/** Distinct values of rows as drop-down options, sorted. */
export const optionsOf = (rows, pick) => [...new Set(rows.map(pick).filter((v) => v !== null && v !== undefined && v !== ''))]
  .sort((a, b) => String(a).localeCompare(String(b))).map((v) => [String(v), String(v)]);

const norm = (s) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
/** True when every word of the search is in one of the values. Phone numbers match with or without 0, 254 or spaces. */
export function matchesText(q, ...values) {
  const words = norm(q).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = values.map(norm).join(' ');
  const digits = hay.replace(/\D/g, '');
  return words.every((w) => {
    if (hay.includes(w)) return true;
    const d = w.replace(/\D/g, '');
    if (d.length < 3 || d.length !== w.replace(/[\s+()-]/g, '').length) return false;
    return digits.includes(d) || (d.startsWith('0') && digits.includes(`254${d.slice(1)}`));
  });
}

/** The day (YYYY-MM-DD) a time falls on where the user is, or today. */
export const localDay = (iso) => { const n = iso ? new Date(iso) : new Date(); return Number.isNaN(n.getTime()) ? '' : `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`; };

/** True when a YYYY-MM-DD (or longer) day is within from..to, either of which may be empty. */
export function inDates(day, from, to) {
  const d = String(day || '').slice(0, 10);
  if (!d) return !from && !to;
  return (!from || d >= from) && (!to || d <= to);
}

function control(f, x) {
  const id = `f-${x.key}`;
  const v = f[x.key] ?? '';
  if (x.type === 'search') {
    return `<label class="f-search"><span class="sr-only">${esc(x.label || 'Search')}</span>
      <input type="search" id="${id}" data-f="${x.key}" value="${esc(v)}" placeholder="${esc(x.placeholder || 'Search')}" autocomplete="off" enterkeyhint="search"></label>`;
  }
  if (x.type === 'check') {
    return `<label class="f-check small"><input type="checkbox" id="${id}" data-f="${x.key}" ${v ? 'checked' : ''}> ${esc(x.label)}</label>`;
  }
  if (x.type === 'date') {
    return `<label class="f-date small"><span>${esc(x.label)}</span><input type="date" id="${id}" data-f="${x.key}" value="${esc(v)}"></label>`;
  }
  // select
  const opts = x.options || [];
  return `<label class="f-select"><span class="sr-only">${esc(x.label)}</span>
    <select id="${id}" data-f="${x.key}" aria-label="${esc(x.label)}">${x.all === false ? '' : `<option value="">${esc(x.all || `Any ${x.label.toLowerCase()}`)}</option>`}
    ${opts.map(([k, l]) => `<option value="${esc(k)}" ${String(v) === String(k) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
}

/**
 * Puts a filter bar in el and calls onChange(filters) whenever one changes (search after a short pause).
 * fields: [{ key, type: 'search' | 'select' | 'date' | 'check', label, placeholder, options: [[value, label]], all }]
 * A drop-down with fewer than two choices is left out unless it is set. Returns { count(shown, total, noun), filters }.
 */
export function filterBar(el, page, fields, onChange, defaults = {}) {
  const f = filtersFor(page, defaults);
  const usable = fields.filter((x) => {
    if (x.type !== 'select') return true;
    const opts = x.options || [];
    if (f[x.key] && !opts.some(([k]) => String(k) === String(f[x.key]))) f[x.key] = defaults[x.key] ?? '';
    return opts.length >= (x.all === false ? 1 : 2) || f[x.key];
  });
  for (const x of fields) if (!usable.includes(x) && x.type !== 'select') f[x.key] = defaults[x.key] ?? '';
  save();
  const set = () => fields.some((x) => (f[x.key] ?? '') !== (defaults[x.key] ?? '') && f[x.key] !== false);
  el.innerHTML = `<form class="filters" role="search" aria-label="Filter">
    ${usable.map((x) => control(f, x)).join('')}
    <span class="f-end"><span class="small muted f-count" aria-live="polite"></span>
    <button type="button" class="btn btn-ghost btn-sm f-clear" ${set() ? '' : 'hidden'}>Clear filters</button></span></form>`;
  el.querySelector('form').onsubmit = (e) => e.preventDefault();
  const clear = el.querySelector('.f-clear');
  let timer = null;
  const changed = (later) => {
    save();
    clear.hidden = !set();
    clearTimeout(timer);
    // Nothing happens once the bar has left the page (another tab was opened meanwhile).
    if (later) timer = setTimeout(() => el.isConnected && el.contains(clear) && onChange(f), 180);
    else onChange(f);
  };
  el.querySelectorAll('[data-f]').forEach((inp) => {
    const k = inp.dataset.f;
    if (inp.type === 'search') inp.oninput = () => { f[k] = inp.value; changed(true); };
    else if (inp.type === 'checkbox') inp.onchange = () => { f[k] = inp.checked; changed(false); };
    else inp.onchange = () => { f[k] = inp.value; changed(false); };
  });
  clear.onclick = () => {
    for (const x of fields) f[x.key] = defaults[x.key] ?? '';
    el.querySelectorAll('[data-f]').forEach((inp) => {
      if (inp.type === 'checkbox') inp.checked = !!f[inp.dataset.f];
      else inp.value = f[inp.dataset.f] ?? '';
    });
    changed(false);
    el.querySelector('[data-f]')?.focus();
  };
  return {
    filters: f,
    count(shown, total, noun = 'items') {
      const c = el.querySelector('.f-count');
      // "1 deal", "1 tenancy": only the first word of the noun changes.
      const word = total === 1 ? noun.replace(/^(\S*?)ies\b/, '$1y').replace(/^(\S*?)s\b/, '$1') : noun;
      if (c) c.textContent = shown === total ? `${total} ${word}` : `Showing ${shown} of ${total} ${word}`;
    },
  };
}
