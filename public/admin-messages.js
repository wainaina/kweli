// Staff portal: Messages. The outbox; SMS and email templates for each stage of a sale or tenancy, the
// email as plain text or the owner's own HTML, with a live preview in the company's email layout; the
// look of every email; and the email and SMS providers that send them (keys kept secret on the server).
import { filterBar, optionsOf, matchesText, inDates, localDay } from './filters.js';
import { api, esc, dateTime, toast } from './common.js';

let ctx = null;
const call = (path, opts = {}) => api(path, { ...opts, token: ctx.token() });
const CHANNEL = { sms: 'SMS', whatsapp: 'WhatsApp', email: 'Email' };
const STATUS = { simulated: ['Simulated', ''], queued: ['Waiting to send', 'b-warn'], sending: ['Sending', 'b-warn'], sent: ['Sent', 'b-ok'], failed: ['Failed', 'b-bad'] };
let openKind = '';

/** Show one finished email in a sandboxed frame (no scripts, links open outside). */
function frame(el, html) {
  el.innerHTML = '';
  const f = document.createElement('iframe');
  f.setAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
  f.setAttribute('title', 'Email preview');
  f.className = 'mail-frame';
  f.srcdoc = html;
  el.append(f);
}

export async function renderMessages(c, view = 'outbox') {
  ctx = c;
  const { settings: s, sample, outbox } = await call('/api/admin/messages?limit=500');
  const own = ctx.isOwner();
  const can = ctx.canEdit ? ctx.canEdit() : own;
  const failed = outbox.filter((m) => m.status === 'failed').length;
  ctx.note(`${outbox.length} in the outbox${failed ? ` · ${failed} failed` : ''}`);
  const tabs = `<div class="row" style="gap:.4rem;margin-bottom:.8rem;flex-wrap:wrap">
    ${[['outbox', 'Outbox'], ['templates', 'Messages for each stage'], ['look', 'Email look'], ['providers', 'Providers']].map(([k, l]) => `<button class="btn btn-sm ${view === k ? '' : 'btn-ghost'}" data-view="${k}">${l}</button>`).join('')}</div>`;
  const liveWords = s.live.email && s.live.text ? 'Live: emails and texts are really sent.' : s.live.email ? 'Live for email; texts are simulated.' : s.live.text ? 'Live for texts; emails are simulated.' : '';
  const banner = liveWords
    ? `<div class="alert alert-ok small">${liveWords} Every message is also kept here.</div>`
    : `<div class="alert alert-info small">Simulation: nothing is sent and nothing is charged. Each message is kept here exactly as it would go out. ${s.liveOnServer ? 'Set up and switch on a provider under Providers to send for real.' : 'Real sending also needs to be switched on for this server.'}</div>`;

  if (view === 'outbox') {
    ctx.body.innerHTML = `${banner}${tabs}<div id="fbar"></div><div id="fres"></div><div id="mail-view"></div>`;
    const kindLabel = (m) => s.kinds[m.kind]?.label || (m.kind === 'test' ? 'Test' : 'Own message');
    const bar = filterBar(document.getElementById('fbar'), 'outbox', [
      { key: 'q', type: 'search', label: 'Search', placeholder: 'Search name, phone, email or words in the message' },
      { key: 'channel', type: 'select', label: 'How', all: 'Texts and emails', options: optionsOf(outbox, (m) => m.channel).map(([k]) => [k, CHANNEL[k] || k]) },
      { key: 'status', type: 'select', label: 'Status', all: 'Any status', options: optionsOf(outbox, (m) => m.status).map(([k]) => [k, STATUS[k]?.[0] || k]) },
      { key: 'kind', type: 'select', label: 'Message', all: 'Every message', options: optionsOf(outbox, kindLabel) },
      { key: 'by', type: 'select', label: 'Sent by', all: 'Anyone', options: [['automatic', 'Automatic'], ...optionsOf(outbox, (m) => (m.created_by && m.created_by !== 'automatic' ? m.created_by : ''))] },
      { key: 'from', type: 'date', label: 'From' },
      { key: 'to', type: 'date', label: 'To' },
    ], draw);
    function draw(f) {
      const rows = outbox.filter((m) => matchesText(f.q, m.customer, m.to_addr, m.subject, m.body) && (!f.channel || m.channel === f.channel) && (!f.status || m.status === f.status)
        && (!f.kind || kindLabel(m) === f.kind) && (!f.by || (f.by === 'automatic' ? m.created_by === 'automatic' : m.created_by === f.by)) && inDates(localDay(m.created_at), f.from, f.to));
      bar.count(rows.length, outbox.length, outbox.length >= 500 ? 'messages (the newest 500)' : 'messages');
      document.getElementById('fres').innerHTML = `<div class="card" style="overflow:auto"><table><thead><tr><th>When</th><th>To</th><th>How</th><th>Message</th><th>Status</th></tr></thead><tbody>
      ${rows.map((m) => `<tr><td class="small" style="white-space:nowrap">${esc(dateTime(m.created_at))}</td>
        <td>${m.deal_id ? `<button class="linkish" data-deal="${m.deal_id}">${esc(m.customer)}</button>` : esc(m.kind === 'test' ? 'Test' : m.customer)}<div class="xs muted">${esc(m.channel === 'email' ? m.to_addr : `+${m.to_addr}`)}</div></td>
        <td class="small">${esc(CHANNEL[m.channel] || m.channel)}<div class="xs muted">${esc(s.kinds[m.kind]?.label || (m.kind === 'test' ? 'Test' : 'Own message'))}${m.created_by === 'automatic' ? ' · automatic' : m.created_by ? ` · ${esc(m.created_by)}` : ''}</div></td>
        <td class="small msg-body">${m.subject ? `<b>${esc(m.subject)}</b><br>` : ''}${esc(m.body.split('\n--\n')[0])}${m.channel === 'email' ? `<div><button class="linkish xs" data-view-mail="${m.id}">View the email</button></div>` : ''}</td>
        <td><span class="badge ${STATUS[m.status]?.[1] || ''}">${esc(STATUS[m.status]?.[0] || m.status)}</span>${m.error ? `<div class="xs muted" style="max-width:14rem">${esc(m.error)}</div>` : ''}
          ${m.delivery ? `<div class="xs ${m.delivery === 'failed' ? 'st-overdue' : 'muted'}" style="max-width:14rem">${esc({ delivered: 'Delivered to the phone', failed: 'Not delivered', pending: 'On its way' }[m.delivery])}${m.delivery_note ? `: ${esc(m.delivery_note)}` : ''}</div>` : ''}
          ${m.status === 'failed' && can ? `<button class="btn btn-ghost btn-sm" data-retry="${m.id}">Try again</button>` : ''}</td></tr>`).join('') || `<tr><td colspan="5" class="muted">${outbox.length ? 'No messages match these filters.' : 'Nothing yet. Messages appear here as deals move through each stage, payments come in and rent falls due; staff can also send one from any deal.'}</td></tr>`}
      </tbody></table></div>`;
      wireRows();
    }
    function wireRows() {
    const res = document.getElementById('fres');
    res.querySelectorAll('[data-deal]').forEach((b) => (b.onclick = () => ctx.openDeal(b.dataset.deal)));
    res.querySelectorAll('[data-view-mail]').forEach((b) => (b.onclick = async () => {
      const { html } = await call(`/api/admin/outbox/${b.dataset.viewMail}/html`);
      const box = document.getElementById('mail-view');
      box.innerHTML = '<div class="card" style="margin-top:.8rem"><div class="spread"><h3 style="margin:0">The email</h3><button class="btn btn-ghost btn-sm" id="mail-close">Close</button></div><div id="mail-frame"></div></div>';
      frame(document.getElementById('mail-frame'), html);
      document.getElementById('mail-close').onclick = () => (box.innerHTML = '');
      box.scrollIntoView({ behavior: 'smooth' });
    }));
    res.querySelectorAll('[data-retry]').forEach((b) => (b.onclick = async () => {
      try { await call(`/api/admin/outbox/${b.dataset.retry}/retry`, { method: 'POST' }); toast('It will be tried again shortly', 'ok'); renderMessages(ctx, 'outbox'); } catch (e) { toast(e.message, 'error'); }
    }));
    }
    draw(bar.filters);
  } else if (view === 'templates') {
    renderTemplates(s, sample, own, can, banner + tabs);
  } else if (view === 'look') {
    renderLook(s, own, can, banner + tabs);
  } else {
    renderProviders(s, own, banner + tabs);
  }
  ctx.body.querySelectorAll('[data-view]').forEach((b) => (b.onclick = () => renderMessages(ctx, b.dataset.view)));
  ctx.body.querySelectorAll('[data-deal]').forEach((b) => (b.onclick = () => ctx.openDeal(b.dataset.deal)));
}

function renderTemplates(s, sample, own, can, top) {
  const ro = own ? '' : 'readonly';
  const dis = own ? '' : 'disabled';
  const kindCard = (k, info) => {
    const t = s.templates[k];
    const html = Boolean(t.html);
    return `<details class="card msg-kind" data-kind="${k}" ${openKind === k ? 'open' : ''}><summary class="spread"><span><b>${esc(info.label)}</b> <span class="xs muted">${esc(info.when)}</span></span>
        <span class="badge ${s.auto[k] ? 'b-ok' : ''}">${s.auto[k] ? 'Automatic' : 'Off'}</span></summary>
      <label class="check small" style="margin:.5rem 0"><input type="checkbox" name="auto_${k}" ${s.auto[k] ? 'checked' : ''} ${dis}> Send automatically</label>
      <div class="msg-grid">
        <div><label>Text message <span class="xs muted" data-count="${k}"></span><textarea name="sms_${k}" rows="3" maxlength="480" ${ro}>${esc(t.sms)}</textarea></label>
          <label>Email subject<input name="subject_${k}" maxlength="150" value="${esc(t.subject)}" ${ro}></label>
          <div class="row" role="radiogroup" aria-label="Email written as" style="gap:.8rem;margin:.2rem 0 .3rem">
            <label class="check small"><input type="radio" name="fmt_${k}" value="text" ${html ? '' : 'checked'} ${dis}> Plain text</label>
            <label class="check small"><input type="radio" name="fmt_${k}" value="html" ${html ? 'checked' : ''} ${dis}> HTML</label></div>
          <label data-part="text">Email<textarea name="email_${k}" rows="7" maxlength="4000" ${ro}>${esc(t.email)}</textarea></label>
          <label data-part="html">Email HTML <span class="xs muted">safe tags only: scripts, forms and frames are removed</span><textarea name="html_${k}" rows="9" maxlength="20000" class="mono" ${ro} placeholder="&lt;p&gt;Dear {name},&lt;/p&gt;">${esc(t.html || '')}</textarea></label>
          ${own ? `<button type="button" class="btn btn-ghost btn-sm" data-reset="${k}">Back to the first draft</button>` : ''}</div>
        <div class="msg-preview" aria-live="polite"><div class="xs muted">Preview with sample details</div><div class="msg-phone" data-prev-sms="${k}"></div>
          <div class="xs muted"><b data-prev-subject="${k}"></b></div><div data-prev-mail="${k}" class="mail-slot"></div></div>
      </div></details>`;
  };
  ctx.body.innerHTML = `${top}<form id="msg-set">
    <div class="card"><h3>How messages go</h3>
      <label class="check"><input type="checkbox" name="ch_text" ${s.channels.text ? 'checked' : ''} ${dis}> Text messages, by
        <select name="textVia" style="width:auto" ${dis}><option value="sms" ${s.textVia === 'sms' ? 'selected' : ''}>SMS</option><option value="whatsapp" ${s.textVia === 'whatsapp' ? 'selected' : ''}>WhatsApp</option></select></label>
      <label class="check"><input type="checkbox" name="ch_email" ${s.channels.email ? 'checked' : ''} ${dis}> Email, to people who gave an address</label>
      <p class="xs muted">Buyers on Clik get no texts here; they talk to you in the Clik chat. Anyone who asks not to be messaged gets none. Replies to a question or a visit go only to people who agreed to be contacted.</p></div>
    <p class="small muted" style="margin:1rem 0 .4rem">Use these in any message: ${s.fields.map((f) => `<code>{${esc(f)}}</code>`).join(' ')}</p>
    ${Object.entries(s.groups).map(([g, label]) => `<h3 style="margin:1.2rem 0 .4rem">${esc(label)}</h3>
      <div class="vstack" style="gap:.5rem">${Object.entries(s.kinds).filter(([, i]) => i.group === g).map(([k, i]) => kindCard(k, i)).join('')}</div>`).join('')}
    ${own ? '<div class="row sticky-save" style="margin-top:1rem"><button class="btn">Save messages</button></div>' : '<p class="small muted" style="margin-top:1rem">Only an owner can change these.</p>'}
    </form>`;
  const form = document.getElementById('msg-set');
  const fmt = (k) => form.querySelector(`[name=fmt_${k}]:checked`).value;
  const tplOf = (k) => ({ sms: form[`sms_${k}`].value, subject: form[`subject_${k}`].value, email: form[`email_${k}`].value, html: fmt(k) === 'html' ? form[`html_${k}`].value : '' });
  // The same filling as the server: {field} → sample value, spaces tidied.
  const fill = (t) => t.replace(/\{(\w+)\}/g, (m, f) => (f in sample ? sample[f] : m)).replace(/\s+/g, ' ').trim();
  const showParts = (k) => {
    const card = ctx.body.querySelector(`[data-kind="${k}"]`);
    card.querySelector('[data-part="text"]').hidden = fmt(k) === 'html';
    card.querySelector('[data-part="html"]').hidden = fmt(k) !== 'html';
  };
  const mailPreview = async (k) => {
    const slot = ctx.body.querySelector(`[data-prev-mail="${k}"]`);
    if (!can) { slot.innerHTML = `<pre class="msg-mail">${esc(fill(tplOf(k).email))}</pre>`; return; }
    try {
      const p = await call('/api/admin/messages/preview', { method: 'POST', body: { template: tplOf(k) } });
      ctx.body.querySelector(`[data-prev-subject="${k}"]`).textContent = `Subject: ${p.subject}`;
      frame(slot, p.html);
    } catch (e) { slot.textContent = e.message; }
  };
  const refresh = (k, withMail = true) => {
    const t = tplOf(k);
    const sms = fill(t.sms);
    ctx.body.querySelector(`[data-prev-sms="${k}"]`).textContent = sms;
    ctx.body.querySelector(`[data-prev-subject="${k}"]`).textContent = `Subject: ${fill(t.subject)}`;
    ctx.body.querySelector(`[data-count="${k}"]`).textContent = `${sms.length} characters${sms.length > 160 ? `, ${Math.ceil(sms.length / 153)} SMS` : ''}`;
    showParts(k);
    if (withMail) mailPreview(k);
  };
  const timers = {};
  for (const k of Object.keys(s.kinds)) {
    const card = ctx.body.querySelector(`[data-kind="${k}"]`);
    refresh(k, false);
    // Email previews are drawn when a card is opened (one request each), then as the owner types.
    card.addEventListener('toggle', () => { if (card.open) { openKind = k; mailPreview(k); } });
    if (card.open) mailPreview(k);
    card.querySelectorAll('textarea, input:not([type=checkbox])').forEach((el) => (el.oninput = el.onchange = () => { clearTimeout(timers[k]); timers[k] = setTimeout(() => refresh(k), 400); }));
  }
  ctx.body.querySelectorAll('[data-reset]').forEach((b) => (b.onclick = () => {
    const k = b.dataset.reset;
    for (const part of ['sms', 'subject', 'email']) form[`${part}_${k}`].value = s.defaults[k][part];
    form[`html_${k}`].value = '';
    form.querySelector(`[name=fmt_${k}][value=text]`).checked = true;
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
      renderMessages(ctx, 'templates');
    } catch (err) { toast(err.message, 'error'); }
  };
}

function renderLook(s, own, can, top) {
  const L = s.email.layout;
  const dis = own ? '' : 'disabled';
  const kinds = Object.entries(s.kinds);
  ctx.body.innerHTML = `${top}<div class="msg-grid">
    <form id="look" class="card"><h3>How every email looks</h3>
      <label>Sender name <span class="xs muted">shown as who it is from</span><input name="fromName" maxlength="80" value="${esc(s.email.fromName)}" placeholder="Your company name" ${dis}></label>
      <label>Replies go to <span class="xs muted">optional</span><input name="replyTo" type="email" value="${esc(s.email.replyTo)}" placeholder="sales@yourcompany.co.ke" ${dis}></label>
      <label>Colour <span class="xs muted">empty: your brand colour</span><span class="row" style="gap:.4rem"><input name="accent" maxlength="7" value="${esc(L.accent)}" placeholder="#1f7a4d" style="width:8rem" ${dis}><input type="color" aria-label="Pick the colour" value="${esc(L.accent || '#1f7a4d')}" data-pick ${dis}></span></label>
      <label>Heading <span class="xs muted">empty: your logo, or your name</span><input name="header" maxlength="120" value="${esc(L.header)}" ${dis}></label>
      <label>Button text <span class="xs muted">the button to the account page; empty for none</span><input name="button" maxlength="40" value="${esc(L.button)}" ${dis}></label>
      <label>Footer<textarea name="footer" rows="3" maxlength="600" ${dis}>${esc(L.footer)}</textarea></label>
      <p class="xs muted">Your legal footer from Settings is added under it. {fields} work here too.</p>
      ${own ? '<div class="row" style="gap:.5rem"><button class="btn">Save the look</button><button type="button" class="btn btn-ghost" id="look-reset">Back to the first draft</button></div>' : '<p class="small muted">Only an owner can change this.</p>'}
    </form>
    <div class="card"><div class="spread"><h3 style="margin:0">Preview</h3>
      <select id="look-kind" aria-label="Message to preview" style="width:auto">${kinds.map(([k, i]) => `<option value="${k}">${esc(i.label)}</option>`).join('')}</select></div>
      <div id="look-frame" style="margin-top:.5rem"></div></div></div>`;
  const f = document.getElementById('look');
  const layoutOf = () => ({ accent: f.accent.value.trim(), header: f.header.value, footer: f.footer.value, button: f.button.value });
  const draw = async () => {
    const k = document.getElementById('look-kind').value;
    if (!can) return;
    try { frame(document.getElementById('look-frame'), (await call('/api/admin/messages/preview', { method: 'POST', body: { template: s.templates[k], layout: layoutOf() } })).html); } catch (e) { toast(e.message, 'error'); }
  };
  let timer;
  f.oninput = (e) => {
    if (e.target.matches('[data-pick]')) f.accent.value = e.target.value;
    clearTimeout(timer); timer = setTimeout(draw, 400);
  };
  document.getElementById('look-kind').onchange = draw;
  draw();
  const reset = document.getElementById('look-reset');
  if (reset) reset.onclick = () => { for (const k of ['accent', 'header', 'footer', 'button']) f[k].value = s.defaultLayout[k]; draw(); };
  f.onsubmit = async (e) => {
    e.preventDefault();
    try { await call('/api/admin/messages/settings', { method: 'PUT', body: { email: { fromName: f.fromName.value, replyTo: f.replyTo.value, layout: layoutOf() } } }); toast('Saved', 'ok'); } catch (err) { toast(err.message, 'error'); }
  };
}

function renderProviders(s, own, top) {
  const dis = own ? '' : 'disabled';
  const card = (ch, title, fromLabel, fromHint) => {
    const p = s.providers[ch];
    const cat = s.catalogue[ch];
    const live = ch === 'email' ? s.live.email : s.live.text;
    return `<form class="card prov" data-ch="${ch}"><div class="spread"><h3 style="margin:0">${title}</h3>
        <span class="badge ${live ? 'b-ok' : p.type === 'none' ? '' : 'b-warn'}">${live ? 'Sending' : p.type === 'none' ? 'Not set up' : p.enabled ? (s.liveOnServer ? 'Ready' : 'Ready: server not live') : 'Switched off'}</span></div>
      <label>Provider<select name="type" ${dis}><option value="none">None: simulate only</option>${Object.entries(cat).map(([k, v]) => `<option value="${k}" ${p.type === k ? 'selected' : ''}>${esc(v.label)}</option>`).join('')}</select></label>
      <div data-fields></div>
      <div data-at class="xs muted" style="margin-top:.4rem"></div>
      <label data-from>${fromLabel} <span class="xs muted">${fromHint}</span><input name="from" value="${esc(p.from || '')}" ${dis}></label>
      <label class="check" data-on><input type="checkbox" name="enabled" ${p.enabled ? 'checked' : ''} ${dis}> Send through this provider</label>
      ${own ? `<div class="row" style="gap:.5rem;flex-wrap:wrap;margin-top:.4rem"><button class="btn btn-sm">Save</button></div>
        <details style="margin-top:.8rem"><summary class="small"><b>Send a test</b></summary>
          <div class="row" style="gap:.4rem;flex-wrap:wrap;margin-top:.4rem;align-items:flex-end">
            <label style="flex:1">${ch === 'email' ? 'To (email)' : 'To (phone)'}<input data-test-to ${ch === 'email' ? 'type="email" placeholder="you@yourcompany.co.ke"' : 'inputmode="tel" placeholder="07…"'}></label>
            <label>Message<select data-test-kind>${Object.entries(s.kinds).map(([k, i]) => `<option value="${k}">${esc(i.label)}</option>`).join('')}</select></label>
            <button type="button" class="btn btn-ghost btn-sm" data-test>Send test</button></div>
          <div data-test-out class="small" style="margin-top:.5rem"></div></details>` : ''}
    </form>`;
  };
  ctx.body.innerHTML = `${top}
    ${s.liveOnServer ? '' : '<div class="alert alert-warn small">Real sending is switched off for this whole server, so even a provider that is set up and on only simulates. Tests show the exact request that would go to the provider.</div>'}
    <div class="msg-grid">${card('email', 'Email', 'From address', 'must be one your provider has verified')}${card('sms', s.textVia === 'whatsapp' ? 'Texts (WhatsApp)' : 'Texts (SMS)', 'Sender ID or number', 'the name or number people see, as your provider registered it')}</div>
    <p class="xs muted" style="margin-top:.8rem">Keys and passwords are encrypted on the server and never shown again; leave a saved one empty to keep it. Each provider bills you directly.${s.textVia === 'whatsapp' ? ' For WhatsApp, use Twilio or your own service; WhatsApp only lets businesses start a conversation with templates it has approved.' : ''}</p>`;
  for (const form of ctx.body.querySelectorAll('.prov')) {
    const ch = form.dataset.ch;
    const p = s.providers[ch];
    const drawFields = () => {
      const type = form.type.value;
      const spec = s.catalogue[ch][type];
      form.querySelector('[data-from]').hidden = !spec || (ch === 'sms' && type === 'webhook');
      form.querySelector('[data-on]').hidden = !spec;
      const at = form.querySelector('[data-at]');
      at.innerHTML = type === 'africastalking'
        ? `To test first, use the user name <b>sandbox</b> with your sandbox API key and Africa's Talking's phone simulator; nothing reaches real phones. The sender ID is optional: until Africa's Talking approves yours, texts come from its shared number.
          ${p.type === 'africastalking' && p.deliveryPath ? `<div style="margin-top:.4rem">Delivery reports: in your Africa's Talking dashboard, under SMS, Callback URLs, Delivery Reports, paste<br><code class="req" style="display:block;padding:.3rem .4rem;user-select:all">${esc(location.origin + p.deliveryPath)}</code>Keep this address private.</div>` : '<div style="margin-top:.4rem">Save to get the address for delivery reports.</div>'}`
        : '';
      form.querySelector('[data-fields]').innerHTML = spec ? spec.fields.map((fl) => {
        const val = p.type === type ? p.config?.[fl.name] ?? '' : '';
        const saved = p.type === type && p.saved?.[fl.name];
        const id = `pv-${ch}-${fl.name}`;
        const input = fl.options
          ? `<select id="${id}" name="cfg_${fl.name}" ${dis}>${fl.options.map((o) => `<option ${val === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`
          : `<input id="${id}" name="cfg_${fl.name}" ${fl.secret ? 'type="password" autocomplete="new-password"' : ''} value="${fl.secret ? '' : esc(val)}" placeholder="${esc(saved ? `Saved (${saved}): leave empty to keep` : fl.placeholder || '')}" ${dis}>`;
        return `<label for="${id}">${esc(fl.label)}${fl.required ? '' : ' <span class="xs muted">optional</span>'}</label>${input}`;
      }).join('') : '';
    };
    drawFields();
    form.type.onchange = drawFields;
    form.onsubmit = async (e) => {
      e.preventDefault();
      const type = form.type.value;
      const config = {};
      for (const el of form.querySelectorAll('[name^=cfg_]')) config[el.name.slice(4)] = el.value;
      try {
        await call(`/api/admin/messages/providers/${ch}`, { method: 'PUT', body: { type, enabled: form.enabled.checked, from: form.from.value, config } });
        toast('Saved', 'ok');
        renderMessages(ctx, 'providers');
      } catch (err) { toast(err.message, 'error'); }
    };
    const testBtn = form.querySelector('[data-test]');
    if (testBtn) testBtn.onclick = async () => {
      const out = form.querySelector('[data-test-out]');
      try {
        const r = await call('/api/admin/messages/test', { method: 'POST', body: { channel: ch === 'email' ? 'email' : 'text', to: form.querySelector('[data-test-to]').value, kind: form.querySelector('[data-test-kind]').value } });
        out.innerHTML = r.sent ? `<span class="badge b-ok">Sent</span> through ${esc(r.provider)}${r.id ? `, id ${esc(r.id)}` : ''}.`
          : `<span class="badge">Simulated</span> ${esc(r.why)}.${r.request ? ` This is what would go to the provider (keys hidden):<pre class="mono xs req">${esc(`POST ${r.request.url}\n${Object.entries(r.request.headers).map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${r.request.body}`)}</pre>` : ''}`;
      } catch (err) { out.innerHTML = `<span class="badge b-bad">Failed</span> ${esc(err.message)}`; }
    };
  }
}

/** "Send a message" on a deal: a template or own words, by text or email. */
export function messageBox(el, { token, dealId, hasPhone, hasEmail, after }) {
  if (!hasPhone && !hasEmail) return;
  el.innerHTML = `<details class="msg-send"><summary>Send a message</summary>
    <form class="vstack" style="gap:.5rem;margin-top:.5rem">
      <div class="row" style="gap:.5rem;flex-wrap:wrap">
        <select name="channel" style="width:auto" aria-label="How">${hasPhone ? '<option value="text">Text message</option>' : ''}${hasEmail ? '<option value="email">Email</option>' : ''}</select>
        <select name="kind" style="width:auto" aria-label="Which message"><option value="custom">My own words</option>
          <optgroup label="Reservation"><option value="reservation_made">Reservation confirmed</option><option value="reservation_ending">Deposit deadline near</option></optgroup>
          <optgroup label="Payments"><option value="due_soon">Installment due</option><option value="overdue">Overdue</option><option value="payment_received">Payment received</option><option value="deposit_paid">Deposit complete</option><option value="paid_in_full">Paid in full</option></optgroup>
          <optgroup label="Title"><option value="title_processing">Title being processed</option><option value="title_issued">Title ready</option></optgroup></select>
      </div>
      <input name="subject" placeholder="Email subject" aria-label="Email subject" maxlength="150" hidden>
      <textarea name="text" rows="3" maxlength="4000" placeholder="Your message" aria-label="Your message"></textarea>
      <div class="row"><button class="btn btn-sm">Send</button><span class="xs muted">It goes to the outbox; see Messages for whether it is really sent.</span></div>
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
      const r = await api(`/api/admin/deals/${dealId}/messages`, { method: 'POST', token: token(), body: Object.fromEntries(new FormData(f)) });
      toast(r.mode === 'live' ? 'Sending' : 'Added to the outbox (simulated)', 'ok');
      after();
    } catch (err) { toast(err.message, 'error'); }
  };
}
