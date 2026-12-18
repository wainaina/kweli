// Clik deal pieces shared by the staff area and the buyer's account: the timeline (stages, terms, documents,
// payments), the deal chat, and the notifications panel. Everything shown comes from Clik's deal JSON.
import { esc, kes, date, icon, statusLabel } from './common.js';

const when = (iso) => (iso ? new Date(iso).toLocaleString('en-KE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const ICON = { complete: '✓', open: '●', failed: '!', not_started: '', locked: '' };

/** A one-line status badge for a Clik deal state. */
export const stateBadge = (t) => `<span class="badge b-${esc(t.state)}">${esc(t.stateLabel)}</span>`;

/** The whole timeline. side: 'business' (staff) or 'customer' (buyer). */
export function timelineHtml(t, { side = 'business' } = {}) {
  if (!t) return '';
  const me = side === 'business' ? 'Company' : 'You';
  return `
  <div class="deal-head">
    <div><div class="eyebrow">${esc(t.templateLabel)} on Clik</div>
      <div class="row" style="margin-top:.2rem">${stateBadge(t)}${t.terms.version && side === 'business' ? `<span class="pill">Terms v${esc(t.terms.version)}</span>` : ''}${t.price ? `<span class="pill">${esc(kes(t.price.amount ?? t.price))}</span>` : ''}</div></div>
    <div style="min-width:140px;flex:0 1 200px"><div class="small muted">${esc(t.progress)}% done</div><div class="progress" role="progressbar" aria-valuenow="${esc(t.progress)}" aria-valuemin="0" aria-valuemax="100"><div style="width:${Number(t.progress) || 0}%"></div></div></div>
  </div>
  ${t.next ? `<div class="next"><div class="icon" aria-hidden="true">${icon('arrow', 16)}</div><div style="flex:1"><p><b>Next:</b> ${esc(t.next)}</p>
    ${side === 'customer' && t.clikUrl && /your step/i.test(t.next) ? `<a class="btn btn-clik btn-sm" style="margin-top:.5rem" href="${esc(t.clikUrl)}" target="_blank" rel="noopener">Continue in Clik ↗</a>` : ''}</div></div>` : ''}
  ${t.terms.parties.length ? `<div class="section-title"><h4>Agreement</h4><span class="small muted">${esc(t.terms.approvals.replace(/_/g, ' '))}</span></div>
    <div class="parties">${t.terms.parties.map((p) => `<span class="party ${p.approved ? 'yes' : ''}">${p.approved ? '✓' : '○'} ${esc(p.role)}${(side === 'business' ? p.side === 'business' : p.side === 'customer') ? ` <span class="xs">(${me.toLowerCase()})</span>` : ''}${p.at ? ` <span class="xs muted">${esc(date(p.at))}</span>` : ''}</span>`).join('')}</div>` : ''}
  ${t.stages.length ? `<div class="section-title"><h4>Stages</h4></div>
  <ol class="tl">${t.stages.map((s, i) => `<li class="${esc(s.status)}">
      <span class="mark" aria-hidden="true">${ICON[s.status] ?? ''}${s.status === 'not_started' || s.status === 'locked' ? i + 1 : ''}</span>
      <div class="title">${esc(s.label)} <span class="badge b-${esc(s.status)}">${esc(s.statusLabel)}</span></div>
      ${s.about ? `<p class="about">${esc(s.about)}${s.who ? ` · ${esc(s.who)}` : ''}</p>` : ''}
      ${s.completedAt || s.openedAt ? `<div class="when">${s.completedAt ? `Done ${esc(when(s.completedAt))}` : `Opened ${esc(when(s.openedAt))}`}</div>` : ''}
    </li>`).join('')}</ol>` : ''}
  ${t.booking ? `<div class="section-title"><h4>Booking</h4></div><p class="small">${esc(date(t.booking.check_in))} to ${esc(date(t.booking.check_out))}${t.booking.guests ? ` · ${esc(t.booking.guests)} guest${t.booking.guests > 1 ? 's' : ''}` : ''}</p>` : ''}
  ${t.documents.length ? `<div class="section-title"><h4>Documents and checks</h4></div><div class="vstack" style="gap:.4rem">${t.documents.map((d) => `<div class="doc"><span class="icon" aria-hidden="true">${icon('doc', 16)}</span>
      <div style="flex:1"><b>${esc(d.title)}</b>${d.outcome ? ` <span class="badge b-${d.outcome === 'clear' ? 'ok' : 'warn'}">${esc(statusLabel(d.outcome))}</span>` : ''}
      <div class="xs muted">${esc(date(d.addedAt))}${d.recordedBy ? ` · recorded by ${esc(d.recordedBy)}` : ''}${d.confirmedBy ? ` · confirmed by ${esc(d.confirmedBy)}` : ''}</div></div></div>`).join('')}</div>` : ''}
  ${t.payments.length ? `<div class="section-title"><h4>Payments</h4><span class="small muted">${esc(kes(t.totals.paid))} paid</span></div>
    <div class="money-list">${t.payments.map((p) => `<div class="money"><span><b>${esc(p.label)}</b>${p.dueStage ? `<div class="xs muted">at ${esc(p.dueStage)}</div>` : ''}</span>
      <b>${esc(kes(p.amount))}</b><span class="st"><span class="badge b-${p.paid ? 'ok' : p.status === 'due' ? 'due' : 'muted'}">${esc(p.statusLabel)}</span></span></div>`).join('')}</div>
    <p class="hint">${esc(t.moneyNote)}</p>` : ''}
  ${t.history?.length ? `<details class="history"><summary class="section-title"><h4>What happened</h4><span class="small muted">${t.history.length} on Clik's record</span></summary>
    <ol class="hist">${t.history.map((h) => `<li><span class="xs muted">${esc(when(h.at))}</span> ${esc(h.text)}${h.who ? ` <span class="xs muted">· ${esc(h.who)}</span>` : ''}</li>`).join('')}</ol></details>` : ''}`;
}
const size = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** The deal chat. mine: which `from` is the viewer ('business' for staff, 'customer' for buyers). */
export function chatHtml(messages, { mine = 'business', empty = 'No messages yet.', company = 'Company' } = {}) {
  if (!messages.length) return `<div class="chat" aria-live="polite"><p class="bubble system">${esc(empty)}</p></div>`;
  return `<div class="chat" aria-live="polite">${messages.map((m) => {
    const who = m.from === mine ? 'mine' : m.from === 'system' ? 'system' : 'theirs';
    const name = m.from === 'business' ? (m.via && mine === 'business' ? `${company} · via ${m.via}` : company) : m.from === 'customer' ? (mine === 'customer' ? 'You' : 'Buyer') : '';
    // Clik lists a file's name, type and size, never the file: it opens in Clik.
    return `<div class="bubble ${who}">${esc(m.text || '')}${m.attachment ? `<div class="attach">${icon('doc', 14)} ${esc(m.attachment.name || 'File')}${m.attachment.size ? ` <span class="xs muted">${esc(size(m.attachment.size))}</span>` : ''}</div>` : ''}
      <div class="meta">${esc(name)}${name ? ' · ' : ''}${esc(when(m.createdAt || m.created_at))}</div></div>`;
  }).join('')}</div>`;
}
/** Keep a chat scrolled to its newest message. */
export const scrollChat = (root) => root.querySelectorAll('.chat').forEach((c) => (c.scrollTop = c.scrollHeight));

const NOTE_ICON = { message: 'message', support: 'help', stage: 'check', payment: 'money', terms: 'terms', deal: 'star', document: 'doc', state: 'dot' };
/** The notifications panel. onOpen(item) when one is chosen; onReadAll() to mark all read. */
export function notesPanel(anchor, feed, { onOpen, onReadAll }) {
  document.querySelector('.notes')?.remove();
  const p = document.createElement('div');
  p.className = 'notes';
  p.setAttribute('role', 'dialog');
  p.setAttribute('aria-label', 'Notifications');
  p.innerHTML = `<header><b>Notifications</b>${feed.unread ? '<button class="btn btn-quiet btn-sm" data-readall>Mark all read</button>' : ''}</header>
    ${feed.items.length ? feed.items.map((n) => `<button class="note ${n.read_at ? '' : 'unread'}" data-note="${n.id}">
      <span class="i" aria-hidden="true">${icon(NOTE_ICON[n.kind] || 'dot', 16)}</span>
      <span><div class="t">${esc(n.title)}</div>${n.body ? `<div class="b">${esc(n.body)}</div>` : ''}<div class="b">${esc(when(n.created_at))}</div></span></button>`).join('')
    : `<div class="empty"><div class="icon">${icon('bell', 22)}</div><h4>All quiet</h4><p class="small">Deal news from Clik will show up here.</p></div>`}`;
  document.body.append(p);
  p.querySelector('[data-readall]')?.addEventListener('click', () => (onReadAll(), p.remove()));
  p.querySelectorAll('[data-note]').forEach((b) => b.addEventListener('click', () => {
    p.remove();
    onOpen(feed.items.find((n) => String(n.id) === b.dataset.note));
  }));
  const close = (e) => {
    if (e.type === 'keydown' ? e.key === 'Escape' : !p.contains(e.target) && !anchor.contains(e.target)) {
      p.remove();
      document.removeEventListener('click', close, true);
      document.removeEventListener('keydown', close, true);
      if (e.type === 'keydown') anchor.focus();
    }
  };
  setTimeout(() => {
    document.addEventListener('click', close, true);
    document.addEventListener('keydown', close, true);
  });
  p.querySelector('button')?.focus();
}

/** The bell button's count. */
export function setBell(btn, unread) {
  btn.querySelector('.count')?.remove();
  btn.setAttribute('aria-label', unread ? `Notifications, ${unread} unread` : 'Notifications');
  if (unread) btn.insertAdjacentHTML('beforeend', `<span class="count">${unread > 99 ? '99+' : unread}</span>`);
}
