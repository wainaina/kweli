// The small UI kit every page shares: toasts, dialogs (in place of alert/confirm/prompt),
// and the loading, empty and error states. Everything is built from DOM nodes with
// textContent, so no caller text is ever read as HTML. Safe to import in Node (no DOM
// work until a function is called).

const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids) if (k != null) n.append(k);
  return n;
};

// ---------- toasts ----------
let region = null;
function toastRegion() {
  if (region?.isConnected) return region;
  region = el('div', { className: 'toasts' });
  region.setAttribute('role', 'status');
  region.setAttribute('aria-live', 'polite');
  document.body.append(region);
  return region;
}

/** Show a short message. kind: 'ok' (or 'success'), 'error' or 'info'. Errors stay longer. */
export function toast(message, kind = 'info', { timeout } = {}) {
  const k = kind === 'success' ? 'ok' : kind;
  const host = toastRegion();
  // A dialog is in the top layer: put the toasts inside it so they show above it.
  const open = [...document.querySelectorAll('dialog.ui-dialog[open]')].pop();
  if (open && host.parentElement !== open) open.append(host);
  else if (!open && host.parentElement !== document.body) document.body.append(host);
  const t = el('div', { className: `toast toast-${k}`, textContent: String(message) });
  host.append(t);
  while (host.children.length > 3) host.firstElementChild.remove();
  setTimeout(() => t.remove(), timeout ?? (k === 'error' ? 7000 : 4500));
  return t;
}

// ---------- dialogs ----------
/**
 * Open a modal dialog built on the native <dialog>: focus stays inside it, Escape and
 * Cancel close it, focus goes back where it was. On a phone it is a bottom sheet.
 * body: a string (shown as text) or a Node. actions: [{ label, value, variant }], last is
 * the main one. Resolves with the chosen action's value, or null when dismissed.
 * onSubmit(value) may return false to keep the dialog open (e.g. a required field is empty).
 */
export function dialog({ title, body, actions = [{ label: 'OK', value: true }], onSubmit, destructive = false, describe = true } = {}) {
  return new Promise((resolve) => {
    const opener = document.activeElement;
    const id = `uid-${Math.random().toString(36).slice(2, 9)}`;
    const head = el('h2', { id: `${id}-t`, className: 'ui-dialog-title', textContent: title || '' });
    const content = el('div', { className: 'ui-dialog-body', id: `${id}-b` });
    if (body instanceof Node) content.append(body);
    else if (body) content.append(el('p', { textContent: String(body) }));
    const form = el('form', { method: 'dialog', className: 'ui-dialog-form', noValidate: true });
    const bar = el('div', { className: 'ui-dialog-actions' });
    actions.forEach((a, i) => {
      const main = i === actions.length - 1;
      const variant = a.variant || (main ? (destructive ? 'btn-danger-solid' : 'btn-primary') : 'btn-ghost');
      const b = el('button', { type: main ? 'submit' : 'button', className: `btn ${variant}`, textContent: a.label });
      b.dataset.i = String(i);
      if (!main) b.onclick = () => finish(a.value);
      bar.append(b);
    });
    form.append(head, content, bar);
    const d = el('dialog', { className: 'ui-dialog' + (destructive ? ' ui-dialog-destructive' : '') }, form);
    d.setAttribute('aria-labelledby', head.id);
    if (body && describe) d.setAttribute('aria-describedby', describe === true ? content.id : describe);

    let done = false;
    function finish(value) {
      if (done) return;
      done = true;
      if (d.open) d.close();
      d.remove();
      resolve(value);
      // Give focus back once the caller has run on: it may have disabled the opener while it asked.
      const back = () => { if (opener?.isConnected && typeof opener.focus === 'function') opener.focus(); };
      back();
      setTimeout(() => { if (document.activeElement === document.body || !document.activeElement) back(); });
    }
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const value = actions[actions.length - 1]?.value;
      if (onSubmit && onSubmit(value) === false) return;
      finish(value);
    });
    // Escape closes this dialog only, not a page overlay underneath that also listens for it.
    d.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') e.stopPropagation();
      if (e.key !== 'Tab') return;
      // Keep Tab inside the dialog: from the last control back to the first, and the other way with Shift.
      const items = [...d.querySelectorAll('button, input, textarea, select, a[href]')].filter((n) => !n.disabled && !n.hidden);
      const at = items.indexOf(document.activeElement);
      if (e.shiftKey && at <= 0) { e.preventDefault(); items[items.length - 1]?.focus(); }
      else if (!e.shiftKey && at === items.length - 1) { e.preventDefault(); items[0]?.focus(); }
    });
    d.addEventListener('cancel', (e) => { e.preventDefault(); finish(null); });
    // The backdrop closes it, but only a press that started there: a text selection dragged past the edge must not.
    let downOnBackdrop = false;
    d.addEventListener('pointerdown', (e) => { downOnBackdrop = e.target === d; });
    d.addEventListener('click', (e) => { if (e.target === d && downOnBackdrop) finish(null); downOnBackdrop = false; });
    document.body.append(d);
    d.showModal();
    // Start on the field if there is one; on a destructive question, on the safe choice.
    const first = d.querySelector('input, textarea, select') || (destructive && actions.length > 1 ? bar.firstElementChild : bar.lastElementChild);
    first?.focus();
  });
}

/** Ask a yes/no question. Resolves true only when the main button is chosen. */
export async function confirmDialog({ title, message, confirmLabel = 'Confirm', cancelLabel = 'Cancel', destructive = false } = {}) {
  const v = await dialog({ title, body: message, destructive, actions: [{ label: cancelLabel, value: false }, { label: confirmLabel, value: true }] });
  return v === true;
}

/**
 * Ask for a line (or lines) of text. Resolves with the trimmed text, or null when cancelled.
 * required: the main button does nothing until something is typed (the field says so).
 */
export async function promptDialog({ title, message, label, value = '', placeholder = '', required = false, multiline = false, maxLength = 500, confirmLabel = 'Save', cancelLabel = 'Cancel', destructive = false } = {}) {
  const fid = `uip-${Math.random().toString(36).slice(2, 9)}`;
  const field = el(multiline ? 'textarea' : 'input', { id: fid, name: 'value', value, placeholder, maxLength, required, autocomplete: 'off' });
  if (multiline) field.rows = 3;
  const wrap = el('div', { className: 'field' });
  const msgId = `${fid}-m`;
  if (message) wrap.append(el('p', { id: msgId, textContent: message }));
  wrap.append(el('label', { htmlFor: fid, textContent: label || title || 'Your answer' }), field);
  const hint = el('p', { className: 'small ui-dialog-error', hidden: true, textContent: 'Please fill this in.' });
  hint.id = `${fid}-e`;
  wrap.append(hint);
  const ok = await dialog({
    title, body: wrap, destructive, describe: message ? msgId : false,
    actions: [{ label: cancelLabel, value: false }, { label: confirmLabel, value: true }],
    onSubmit: () => {
      if (!required || field.value.trim()) return true;
      hint.hidden = false;
      field.setAttribute('aria-invalid', 'true');
      field.setAttribute('aria-describedby', hint.id);
      field.focus();
      return false;
    },
  });
  return ok ? field.value.trim() : null;
}

/** Copy text to the clipboard with a toast; if the browser refuses, show it selected to copy by hand. */
export async function copyText(text, { done = 'Copied', title = 'Copy this link' } = {}) {
  try {
    await navigator.clipboard.writeText(text);
    toast(done, 'ok');
    return true;
  } catch {
    const fid = `uic-${Math.random().toString(36).slice(2, 9)}`;
    const field = el('input', { id: fid, value: text, readOnly: true });
    const body = el('div', { className: 'field' }, el('label', { htmlFor: fid, textContent: 'Select it and copy' }), field);
    const p = dialog({ title, body, describe: false, actions: [{ label: 'Done', value: true }] });
    field.select();
    await p;
    return false;
  }
}

// ---------- loading, empty and error states ----------
/** A loading placeholder: `lines` grey bars, the last one short. Marks itself busy for screen readers. */
export function skeleton(lines = 3, { block = false } = {}) {
  const box = el('div', { className: 'ui-skeleton' });
  box.setAttribute('aria-busy', 'true');
  box.append(el('span', { className: 'sr-only', textContent: 'Loading…' }));
  if (block) box.append(el('div', { className: 'skeleton sk-block' }));
  for (let i = 0; i < lines; i++) box.append(el('div', { className: `skeleton sk-line${i === lines - 1 ? ' short' : ''}` }));
  return box;
}

/** Nothing to show yet: what this place is for and, when there is one, the next step. */
export function emptyState({ title, message, action } = {}) {
  const box = el('div', { className: 'empty' });
  if (title) box.append(el('h3', { textContent: title }));
  if (message) box.append(el('p', { className: 'muted', textContent: message }));
  if (action) {
    const b = el('button', { type: 'button', className: 'btn btn-primary btn-sm', textContent: action.label });
    b.onclick = action.onClick;
    box.append(b);
  }
  return box;
}

/** Something failed: say what in plain words and offer Retry when it can help. */
export function errorState({ message = 'Something went wrong.', onRetry } = {}) {
  const box = el('div', { className: 'alert alert-bad ui-error' });
  box.setAttribute('role', 'alert');
  box.append(el('span', { textContent: message }));
  if (onRetry) {
    const b = el('button', { type: 'button', className: 'btn btn-ghost btn-sm', textContent: 'Try again' });
    b.onclick = onRetry;
    box.append(b);
  }
  return box;
}
