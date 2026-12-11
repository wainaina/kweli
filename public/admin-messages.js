// Staff portal: Messages. SMS (or WhatsApp) and email templates the owner edits, which automatic messages
// go out, and the outbox. Nothing is really sent yet: every message is simulated and shown here.
import { api, esc, dateTime, toast } from './common.js';

let ctx = null;
const call = (path, opts = {}) => api(path, { ...opts, token: ctx.token() });
const CHANNEL = { sms: 'SMS', whatsapp: 'WhatsApp', email: 'Email' };

export async function renderMessages(c, view = 'outbox') {
  ctx = c;
  const { settings: s, sample, outbox } = await call('/api/admin/messages?limit=200');
  const own = ctx.isOwner();
  ctx.note(`${outbox.length} in the outbox`);
  const tabs = `<div class="row" style="gap:.4rem;margin-bottom:.8rem">
    <button class="btn btn-sm ${view === 'outbox' ? '' : 'btn-ghost'}" data-view="outbox">Outbox</button>
    <button class="btn btn-sm ${view === 'templates' ? '' : 'btn-ghost'}" data-view="templates">Templates and automatic messages</button></div>`;
  const banner = `<div class="alert alert-info small">Simulation: no SMS, WhatsApp or email is sent yet, and nothing is charged. Each message is kept here exactly as it would go out. Connecting a provider comes later.</div>`;
  if (view === 'outbox') {
    ctx.body.innerHTML = `${banner}${tabs}<div class="card" style="overflow:auto"><table><thead><tr><th>When</th><th>To</th><th>How</th><th>Message</th><th>Status</th></tr></thead><tbody>
      ${outbox.map((m) => `<tr><td class="small" style="white-space:nowrap">${esc(dateTime(m.created_at))}</td>
        <td><button class="linkish" data-deal="${m.deal_id}">${esc(m.customer)}</button><div class="xs muted">${esc(m.channel === 'email' ? m.to_addr : `+${m.to_addr}`)}</div></td>
        <td class="small">${esc(CHANNEL[m.channel] || m.channel)}<div class="xs muted">${esc(s.kinds[m.kind]?.label || 'Own message')}${m.created_by === 'automatic' ? ' · automatic' : m.created_by ? ` · ${esc(m.created_by)}` : ''}</div></td>
        <td class="small msg-body">${m.subject ? `<b>${esc(m.subject)}</b><br>` : ''}${esc(m.body)}</td>
        <td><span class="badge">${esc(m.status === 'simulated' ? 'Simulated' : m.status)}</span></td></tr>`).join('') || '<tr><td colspan="5" class="muted">Nothing yet. Automatic messages appear here as payments come in and installments fall due; staff can also send one from any deal.</td></tr>'}
      </tbody></table></div>`;
  } else {
    ctx.body.innerHTML = `${banner}${tabs}
      <form id="msg-set">
      <div class="card"><h3>How messages go</h3>
        <label class="check"><input type="checkbox" name="ch_text" ${s.channels.text ? 'checked' : ''} ${own ? '' : 'disabled'}> Text messages, by
          <select name="textVia" style="width:auto" ${own ? '' : 'disabled'}><option value="sms" ${s.textVia === 'sms' ? 'selected' : ''}>SMS</option><option value="whatsapp" ${s.textVia === 'whatsapp' ? 'selected' : ''}>WhatsApp</option></select></label>
        <label class="check"><input type="checkbox" name="ch_email" ${s.channels.email ? 'checked' : ''} ${own ? '' : 'disabled'}> Email, to buyers who gave an address</label>
        <p class="xs muted">Buyers who use Clik get no text messages here; they talk to you in the Clik chat. A buyer who asks not to be messaged gets none.</p></div>
      <p class="small muted" style="margin:1rem 0 .4rem">Use these in any message: ${s.fields.map((f) => `<code>{${esc(f)}}</code>`).join(' ')}</p>
      ${Object.entries(s.kinds).map(([k, info]) => `<div class="card msg-kind" style="margin-top:.8rem" data-kind="${k}">
        <div class="spread"><h3 style="margin:0">${esc(info.label)}</h3>
          <label class="check small"><input type="checkbox" name="auto_${k}" ${s.auto[k] ? 'checked' : ''} ${own ? '' : 'disabled'}> Send automatically</label></div>
        <p class="xs muted">${esc(info.when)}</p>
        <div class="msg-grid">
          <div><label>Text message <span class="xs muted" data-count="${k}"></span><textarea name="sms_${k}" rows="3" maxlength="480" ${own ? '' : 'readonly'}>${esc(s.templates[k].sms)}</textarea></label>
            <label>Email subject<input name="subject_${k}" maxlength="150" value="${esc(s.templates[k].subject)}" ${own ? '' : 'readonly'}></label>
            <label>Email<textarea name="email_${k}" rows="7" maxlength="4000" ${own ? '' : 'readonly'}>${esc(s.templates[k].email)}</textarea></label>
            ${own ? `<button type="button" class="btn btn-ghost btn-sm" data-reset="${k}">Back to the first draft</button>` : ''}</div>
          <div class="msg-preview" aria-live="polite"><div class="xs muted">Preview with sample details</div><div class="msg-phone" data-prev-sms="${k}"></div><div class="msg-mail"><b data-prev-subject="${k}"></b><pre data-prev-email="${k}"></pre></div></div>
        </div></div>`).join('')}
      ${own ? '<div class="row" style="margin-top:1rem"><button class="btn">Save messages</button></div>' : '<p class="small muted" style="margin-top:1rem">Only an owner can change these.</p>'}
      </form>`;
    const form = document.getElementById('msg-set');
    const tplOf = (k) => ({ sms: form[`sms_${k}`].value, subject: form[`subject_${k}`].value, email: form[`email_${k}`].value });
    // The same filling as the server: {field} → sample value, spaces tidied (the email keeps its lines).
    const fill = (t, lines) => { const o = t.replace(/\{(\w+)\}/g, (m, f) => (f in sample ? sample[f] : m)); return lines ? o.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim() : o.replace(/\s+/g, ' ').trim(); };
    const refresh = (k) => {
      const t = tplOf(k);
      const p = { sms: fill(t.sms), subject: fill(t.subject), email: fill(t.email, true) };
      ctx.body.querySelector(`[data-prev-sms="${k}"]`).textContent = p.sms;
      ctx.body.querySelector(`[data-prev-subject="${k}"]`).textContent = p.subject;
      ctx.body.querySelector(`[data-prev-email="${k}"]`).textContent = p.email;
      const n = p.sms.length;
      ctx.body.querySelector(`[data-count="${k}"]`).textContent = `${n} characters${n > 160 ? `, ${Math.ceil(n / 153)} SMS` : ''}`;
    };
    const timers = {};
    for (const k of Object.keys(s.kinds)) {
      refresh(k);
      ctx.body.querySelectorAll(`[data-kind="${k}"] textarea, [data-kind="${k}"] input:not([type=checkbox])`).forEach((el) => (el.oninput = () => { clearTimeout(timers[k]); timers[k] = setTimeout(() => refresh(k), 300); }));
    }
    ctx.body.querySelectorAll('[data-reset]').forEach((b) => (b.onclick = () => {
      const k = b.dataset.reset;
      form[`sms_${k}`].value = s.defaults[k].sms;
      form[`subject_${k}`].value = s.defaults[k].subject;
      form[`email_${k}`].value = s.defaults[k].email;
      refresh(k);
    }));
    form.onsubmit = async (e) => {
      e.preventDefault();
      const body = {
        textVia: form.textVia.value,
        channels: { text: form.ch_text.checked, email: form.ch_email.checked },
        auto: Object.fromEntries(Object.keys(s.kinds).map((k) => [k, form[`auto_${k}`].checked])),
        templates: Object.fromEntries(Object.keys(s.kinds).map((k) => [k, tplOf(k)])),
      };
      try {
        await call('/api/admin/messages/settings', { method: 'PUT', body });
        toast('Messages saved', 'ok');
      } catch (err) { toast(err.message, 'error'); }
    };
  }
  ctx.body.querySelectorAll('[data-view]').forEach((b) => (b.onclick = () => renderMessages(ctx, b.dataset.view)));
  ctx.body.querySelectorAll('[data-deal]').forEach((b) => (b.onclick = () => ctx.openDeal(b.dataset.deal)));
}

/** "Send a message" on a deal: a template or own words, by text or email. */
export function messageBox(el, { token, dealId, hasPhone, hasEmail, after }) {
  if (!hasPhone && !hasEmail) return;
  el.innerHTML = `<details class="msg-send"><summary>Send a message</summary>
    <form class="vstack" style="gap:.5rem;margin-top:.5rem">
      <div class="row" style="gap:.5rem;flex-wrap:wrap">
        <select name="channel" style="width:auto">${hasPhone ? '<option value="text">Text message</option>' : ''}${hasEmail ? '<option value="email">Email</option>' : ''}</select>
        <select name="kind" style="width:auto"><option value="custom">My own words</option><option value="due_soon">Installment due</option><option value="overdue">Overdue</option><option value="payment_received">Payment received</option></select>
      </div>
      <input name="subject" placeholder="Email subject" maxlength="150" hidden>
      <textarea name="text" rows="3" maxlength="4000" placeholder="Your message"></textarea>
      <div class="row"><button class="btn btn-sm">Send (simulated)</button><span class="xs muted">Nothing is really sent yet: it goes to the outbox.</span></div>
    </form></details>`;
  const f = el.querySelector('form');
  const sync = () => {
    f.subject.hidden = f.channel.value !== 'email' || f.kind.value !== 'custom';
    f.text.hidden = f.kind.value !== 'custom';
  };
  f.channel.onchange = sync;
  f.kind.onchange = sync;
  sync();
  f.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api(`/api/admin/deals/${dealId}/messages`, { method: 'POST', token: token(), body: Object.fromEntries(new FormData(f)) });
      toast('Added to the outbox (simulated)', 'ok');
      after();
    } catch (err) { toast(err.message, 'error'); }
  };
}
