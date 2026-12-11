// Staff portal: Walk-throughs (captures). List them; make a 360° photo tour: upload photos in parts
// (resumable), name rooms, set where each room starts, link rooms by clicking in the preview,
// publish after the checks only a person can make, and show it on listings.
import { api, esc, toast } from './common.js';

const LABEL = { pano: '360° photos', splat: '3D scan', drone_site: 'Drone site' };
const STATUS = { uploading: ['Add photos', 'b-muted'], ready_for_review: ['In review', 'b-warn'], published: ['Published', 'b-ok'], archived: ['Archived', 'b-muted'] };
const PART = 2 * 1024 * 1024;
const MAX_WIDTH = 5760; // 5760 × 2880 stays under the iPhone canvas limit and is plenty for a phone or laptop screen

let ctx = null;          // { token, canEdit, body }
let cur = null;          // the capture open in the editor: { capture, manifest, units }
let pick = null;         // waiting for a click in the preview: { kind: 'link' }
let frameRoom = '';      // the room the preview shows
let projects = null;

const $ = (id) => document.getElementById(id);
const call = (path, opts = {}) => api(path, { ...opts, token: ctx.token() });
const statusBadge = (s) => `<span class="badge ${STATUS[s]?.[1] || 'b-muted'}">${esc(STATUS[s]?.[0] || s)}</span>`;

export async function renderCaptures(c, openId = '') {
  ctx = c;
  window.removeEventListener('message', onFrame);
  window.addEventListener('message', onFrame);
  if (openId) return openEditor(openId);
  ctx.body.innerHTML = '<div class="skeleton sk-block"></div>';
  const list = await call('/api/admin/captures');
  ctx.note('Walk-throughs buyers open from a listing. Upload 360° photos, link the rooms, check them, then publish.');
  ctx.body.innerHTML = `
    ${ctx.canEdit() ? `<div class="row" style="margin-bottom:1rem"><button class="btn btn-sm" id="cap-new">New 360° photo tour</button>
      <span class="xs muted">3D scans and drone sites come next.</span></div>` : ''}
    ${list.length ? `<div class="cap-grid">${list.map((x) => `
      <button class="cap-card" data-cap="${esc(x.id)}">
        <span class="cap-thumb"${x.preview ? ` style="background-image:url('${esc(x.preview)}')"` : ''}>${x.preview ? '' : `<span class="xs muted">${x.kind === 'pano' ? 'No photos yet' : esc(LABEL[x.kind] || '')}</span>`}</span>
        <span class="cap-body">
          <span class="spread"><b>${esc(x.title)}</b>${statusBadge(x.status)}</span>
          <span class="small muted">${esc(LABEL[x.kind] || x.kind)} · ${x.kind === 'splat' ? `${x.stations} viewpoints` : `${x.rooms} room${x.rooms === 1 ? '' : 's'}`}${x.source === 'builtin' ? ' · Kweli demo' : ''}</span>
          <span class="small">${x.usedBy.length ? `On ${x.usedBy.length} listing${x.usedBy.length === 1 ? '' : 's'}: ${esc(x.usedBy.slice(0, 6).map((u) => u.number).join(', '))}${x.usedBy.length > 6 ? '…' : ''}` : '<span class="muted">Not on any listing</span>'}</span>
        </span>
      </button>`).join('')}</div>`
    : '<div class="card"><h3 style="margin-top:0">Show buyers inside your homes</h3><p class="muted">Take 360° photos of each room with a 360° camera, upload them here, and link the rooms. Buyers then walk through from the listing.</p></div>'}`;
  ctx.body.querySelectorAll('[data-cap]').forEach((b) => (b.onclick = () => openEditor(b.dataset.cap)));
  if ($('cap-new')) $('cap-new').onclick = newCapture;
}

async function newCapture() {
  projects ||= await api('/api/projects');
  ctx.body.innerHTML = `<div class="card" style="max-width:560px">
    <h3 style="margin-top:0">New 360° photo tour</h3>
    <form id="cap-form" class="vstack" style="gap:.8rem">
      <label>Name <input name="title" required maxlength="120" placeholder="3-bedroom show flat"></label>
      <label>Project <select name="projectId">${projects.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select></label>
      <fieldset class="vstack" style="gap:.3rem;border:0;padding:0;margin:0"><legend class="small" style="margin-bottom:.3rem">What was photographed</legend>
        <label class="row"><input type="radio" name="scope" value="show" checked style="width:auto"> A show unit; buyers see it on every unit of the same type</label>
        <label class="row"><input type="radio" name="scope" value="unit" style="width:auto"> One exact unit; buyers see exactly what they would buy</label></fieldset>
      <label>Photos taken by <input name="capturedBy" maxlength="120" placeholder="Name of the photographer or company"></label>
      <div class="row"><button class="btn">Create and add photos</button><button type="button" class="btn btn-ghost" id="cap-cancel">Cancel</button></div>
    </form></div>`;
  $('cap-cancel').onclick = () => renderCaptures(ctx);
  $('cap-form').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    try {
      const r = await call('/api/admin/captures', { method: 'POST', body: { kind: 'pano', ...f } });
      openEditor(r.capture.id);
    } catch (err) { toast(err.message, 'error'); }
  };
}

// ---------------- the editor ----------------
async function openEditor(id) {
  ctx.body.innerHTML = '<div class="skeleton sk-block"></div>';
  try {
    cur = await call(`/api/admin/captures/${encodeURIComponent(id)}`);
  } catch (e) {
    ctx.body.innerHTML = `<div class="alert alert-bad">${esc(e.message)}</div>`;
    return;
  }
  pick = null;
  drawEditor(true);
}

const rooms = () => cur.manifest.rooms || [];
const locked = () => cur.capture.source === 'builtin' || !ctx.canEdit();

function drawEditor(reloadFrame = false) {
  const c = cur.capture;
  const kindOk = c.kind === 'pano';
  ctx.note(c.source === 'builtin' ? 'A demo walk-through that comes with Kweli: you can show it on listings but not change it.' : '');
  // The preview frame survives redraws (reloading it would lose the room shown); only the panels around it change.
  if (reloadFrame || !$('cap-prev') || (kindOk && !rooms().length && $('cap-frame'))) {
    ctx.body.innerHTML = `<div id="cap-head" class="row" style="margin-bottom:.8rem"></div>
      <div class="cap-editor"><div id="cap-left" class="vstack" style="gap:.8rem;min-width:0"></div>
        <div class="vstack" style="gap:.8rem;min-width:0"><div class="card cap-preview" id="cap-prev"></div><div id="cap-side" class="vstack" style="gap:.8rem"></div></div></div>`;
    frameRoom = '';
    $('cap-prev').innerHTML = `<div class="spread" style="margin-bottom:.5rem"><b>Preview</b><span class="small muted" id="cap-pickhint"></span></div>
      ${rooms().length || !kindOk ? `<iframe id="cap-frame" title="Walk-through preview" src="/tour.html?tour=${encodeURIComponent(c.id)}&preview=1&edit=1"></iframe>` : '<div class="cap-empty muted">Upload a 360° photo to see it here</div>'}`;
  }
  $('cap-head').innerHTML = `<button class="btn btn-ghost btn-sm" id="cap-back">← All walk-throughs</button>${statusBadge(c.status)}
    <span class="small muted">${esc(LABEL[c.kind] || c.kind)}${c.publishedAt ? ` · published ${esc(new Date(c.publishedAt).toLocaleDateString())}` : ''}</span>`;
  $('cap-left').innerHTML = `<div class="card">
      <label>Name <input id="cap-title" value="${esc(c.title)}" maxlength="120" ${locked() ? 'disabled' : ''}></label>
      <div class="grid2" style="margin-top:.6rem">
        <label>Photos taken by <input id="cap-by" value="${esc(c.capturedBy)}" maxlength="120" ${locked() ? 'disabled' : ''}></label>
        <label>On <input id="cap-on" type="date" value="${esc(c.capturedOn)}" ${locked() ? 'disabled' : ''}></label>
      </div></div>
    ${kindOk ? roomsCard() : '<div class="card small muted">This kind of walk-through is set up by Kweli for now.</div>'}`;
  $('cap-side').innerHTML = publishCard() + unitsCard();
  setHint();
  wireEditor();
}

function setHint() {
  const h = $('cap-pickhint');
  if (!h) return;
  h.textContent = pick?.kind === 'link' ? `Click the doorway to ${pick.to} in the photo` : 'Drag to look around';
  h.classList.toggle('cap-picking', pick?.kind === 'link');
}

function roomsCard() {
  const rs = rooms();
  return `<div class="card">
    <div class="spread"><h3 style="margin:0">Rooms</h3><span class="small muted">${rs.length} of 30</span></div>
    ${rs.map((r, i) => `<div class="cap-room${r.name === frameRoom ? ' on' : ''}" data-room="${i}">
      <div class="row" style="gap:.5rem;align-items:center">
        <span class="cap-mini" style="background-image:url('${esc(r.file)}')"></span>
        <input class="cap-rname" data-i="${i}" value="${esc(r.name)}" maxlength="60" aria-label="Room name" ${locked() ? 'disabled' : ''}>
        <button class="btn btn-ghost btn-sm" data-show="${i}">Show</button>
        ${locked() ? '' : `<button class="btn btn-ghost btn-sm" data-del="${i}" aria-label="Remove ${esc(r.name)}">Remove</button>`}
      </div>
      <div class="small muted" style="margin:.35rem 0 .2rem">Starts facing ${Math.round(r.startYaw || 0)}°${locked() ? '' : ` · <button class="linkbtn" data-start="${i}">use the preview's direction</button>`}</div>
      ${(r.hotspots || []).map((h, j) => `<div class="row cap-link"><span>➜ ${esc(h.label || h.to)}</span><span class="xs muted">${Math.round(h.yaw)}°, ${Math.round(h.pitch)}°</span>
        ${locked() ? '' : `<button class="linkbtn" data-unlink="${i}:${j}">remove</button>`}</div>`).join('')}
      ${locked() || rs.length < 2 ? '' : `<div class="row" style="margin-top:.3rem"><select data-linkto="${i}" aria-label="Link to room"><option value="">Link to another room…</option>${rs.filter((x) => x.name !== r.name).map((x) => `<option>${esc(x.name)}</option>`).join('')}</select></div>`}
    </div>`).join('')}
    ${locked() ? '' : `<label class="cap-drop" id="cap-drop">
      <input type="file" id="cap-files" accept="image/jpeg" multiple hidden>
      <b>Add 360° photos</b><span class="small muted">JPEG from a 360° camera, one per room. They are shrunk to 5760 × 2880 before upload.</span>
    </label><div id="cap-uploads" class="vstack" style="gap:.4rem;margin-top:.5rem"></div>`}
  </div>`;
}

function publishCard() {
  const c = cur.capture;
  if (c.source === 'builtin' || !ctx.canEdit()) return '';
  if (c.status === 'published') {
    return `<div class="card"><h3 style="margin-top:0">Published</h3>
      <p class="small muted">Checked by ${esc(c.checks.by || c.publishedBy)}: no faces or number plates; the occupants agreed or it was empty.</p>
      <button class="btn btn-ghost btn-sm" id="cap-unpub">Take back to review</button></div>`;
  }
  return `<div class="card"><h3 style="margin-top:0">Check and publish</h3>
    <label class="row small"><input type="checkbox" id="chk-faces" style="width:auto"> I looked at every photo: no faces or number plates can be seen</label>
    <label class="row small" style="margin-top:.3rem"><input type="checkbox" id="chk-occ" style="width:auto"> Anyone living there agreed to these photos, or the home is empty</label>
    <div class="row" style="margin-top:.7rem"><button class="btn btn-sm" id="cap-pub" ${rooms().length ? '' : 'disabled'}>Publish</button>
      <button class="btn btn-ghost btn-sm" id="cap-archive">Archive</button></div></div>`;
}

function unitsCard() {
  const c = cur.capture;
  if (c.status !== 'published' || !cur.units.length) return '';
  const used = new Set(c.usedBy.map((u) => u.id));
  const types = [...new Set(cur.units.map((u) => u.unit_type).filter(Boolean))];
  return `<div class="card"><div class="spread"><h3 style="margin:0">Show it on listings</h3><span class="small muted" id="cap-ucount">${used.size} chosen</span></div>
    ${types.length && ctx.canEdit() ? `<div class="row" style="margin:.5rem 0;flex-wrap:wrap">${types.map((t) => `<button class="btn btn-ghost btn-sm" data-type="${esc(t)}">All ${esc(t)}</button>`).join('')}</div>` : ''}
    <div class="cap-units">${cur.units.map((u) => `<label class="cap-unit"><input type="checkbox" value="${esc(u.id)}" ${used.has(u.id) ? 'checked' : ''} ${ctx.canEdit() ? '' : 'disabled'} style="width:auto">
      <span>${esc(u.number)}</span><span class="xs muted">${esc(u.unit_type || '')}${u.tour && u.tour !== c.id ? ' · has another' : ''}</span></label>`).join('')}</div>
    ${ctx.canEdit() ? '<button class="btn btn-sm" id="cap-assign" style="margin-top:.6rem">Save listings</button>' : ''}</div>`;
}

function wireEditor() {
  const c = cur.capture;
  $('cap-back').onclick = () => renderCaptures(ctx);
  const save = async (body) => {
    try {
      cur = await call(`/api/admin/captures/${c.id}`, { method: 'PATCH', body });
      return true;
    } catch (e) { toast(e.message, 'error'); return false; }
  };
  const saveRooms = async (rs, { reload = false } = {}) => {
    const hadNone = !rooms().length;
    if (!(await save({ rooms: rs }))) return drawEditor();
    drawEditor(reload || hadNone);
    if (!reload && !hadNone) frame({ type: 'tour-update', rooms: rooms() });
  };
  if (!locked()) {
    $('cap-title').onchange = async (e) => (await save({ title: e.target.value })) && toast('Saved');
    $('cap-by').onchange = async (e) => (await save({ capturedBy: e.target.value })) && toast('Saved');
    $('cap-on').onchange = async (e) => (await save({ capturedOn: e.target.value })) && toast('Saved');
  }
  ctx.body.querySelectorAll('.cap-rname').forEach((inp) => (inp.onchange = () => {
    const rs = structuredClone(rooms());
    const old = rs[Number(inp.dataset.i)].name;
    const name = inp.value.trim();
    rs[Number(inp.dataset.i)].name = name;
    rs.forEach((r) => r.hotspots.forEach((h) => { if (h.to === old) { h.to = name; if (h.label === old) h.label = name; } }));
    if (frameRoom === old) frameRoom = name;
    saveRooms(rs);
  }));
  ctx.body.querySelectorAll('[data-show]').forEach((b) => (b.onclick = () => frame({ type: 'tour-show', room: rooms()[Number(b.dataset.show)].name })));
  ctx.body.querySelectorAll('[data-del]').forEach((b) => (b.onclick = () => {
    const gone = rooms()[Number(b.dataset.del)].name;
    if (!confirm(`Remove "${gone}" and the links to it?`)) return;
    const rs = structuredClone(rooms()).filter((r) => r.name !== gone);
    rs.forEach((r) => (r.hotspots = r.hotspots.filter((h) => h.to !== gone)));
    saveRooms(rs);
  }));
  ctx.body.querySelectorAll('[data-start]').forEach((b) => (b.onclick = () => {
    const i = Number(b.dataset.start);
    if (frameRoom !== rooms()[i].name) return toast(`Show "${rooms()[i].name}" in the preview first, then turn to where it should start`, 'error');
    pick = { kind: 'start', i };
    frame({ type: 'tour-ask-view' });
  }));
  ctx.body.querySelectorAll('[data-unlink]').forEach((b) => (b.onclick = () => {
    const [i, j] = b.dataset.unlink.split(':').map(Number);
    const rs = structuredClone(rooms());
    rs[i].hotspots.splice(j, 1);
    saveRooms(rs);
  }));
  ctx.body.querySelectorAll('[data-linkto]').forEach((sel) => (sel.onchange = () => {
    const i = Number(sel.dataset.linkto);
    if (!sel.value) return;
    pick = { kind: 'link', i, to: sel.value };
    if (frameRoom !== rooms()[i].name) frame({ type: 'tour-show', room: rooms()[i].name });
    setHint();
  }));
  if ($('cap-files')) {
    $('cap-files').onchange = (e) => uploadAll([...e.target.files]);
    const drop = $('cap-drop');
    drop.ondragover = (e) => (e.preventDefault(), drop.classList.add('over'));
    drop.ondragleave = () => drop.classList.remove('over');
    drop.ondrop = (e) => (e.preventDefault(), drop.classList.remove('over'), uploadAll([...e.dataTransfer.files]));
  }
  if ($('cap-pub')) $('cap-pub').onclick = async () => {
    try {
      cur = await call(`/api/admin/captures/${c.id}/publish`, { method: 'POST', body: { noFacesOrPlates: $('chk-faces').checked, occupantsAgreed: $('chk-occ').checked } });
      toast('Published: now choose the listings that show it');
      drawEditor();
    } catch (e) { toast(e.message, 'error'); }
  };
  if ($('cap-unpub')) $('cap-unpub').onclick = async () => {
    try {
      cur = await call(`/api/admin/captures/${c.id}/unpublish`, { method: 'POST' });
      drawEditor();
    } catch (e) { toast(e.message, 'error'); }
  };
  if ($('cap-archive')) $('cap-archive').onclick = async () => {
    if (!confirm('Archive this walk-through? It disappears from this list.')) return;
    try {
      await call(`/api/admin/captures/${c.id}/archive`, { method: 'POST' });
      renderCaptures(ctx);
    } catch (e) { toast(e.message, 'error'); }
  };
  ctx.body.querySelectorAll('[data-type]').forEach((b) => (b.onclick = () => {
    ctx.body.querySelectorAll('.cap-unit input').forEach((x) => {
      if (cur.units.find((u) => u.id === x.value)?.unit_type === b.dataset.type) x.checked = true;
    });
    countUnits();
  }));
  ctx.body.querySelectorAll('.cap-unit input').forEach((x) => (x.onchange = countUnits));
  if ($('cap-assign')) $('cap-assign').onclick = async () => {
    const ids = [...ctx.body.querySelectorAll('.cap-unit input:checked')].map((x) => x.value);
    try {
      cur = await call(`/api/admin/captures/${c.id}/units`, { method: 'PUT', body: { plotIds: ids } });
      toast(`Shown on ${ids.length} listing${ids.length === 1 ? '' : 's'}`);
      drawEditor();
    } catch (e) { toast(e.message, 'error'); }
  };
}

function countUnits() {
  if ($('cap-ucount')) $('cap-ucount').textContent = `${ctx.body.querySelectorAll('.cap-unit input:checked').length} chosen`;
}

// ---------------- the preview frame ----------------
function frame(msg) {
  $('cap-frame')?.contentWindow?.postMessage(msg, location.origin);
}

async function onFrame(e) {
  if (e.origin !== location.origin || e.source !== $('cap-frame')?.contentWindow || !cur) return;
  const m = e.data || {};
  if (m.type === 'tour-room') {
    frameRoom = m.room;
    ctx.body.querySelectorAll('.cap-room').forEach((el) => el.classList.toggle('on', rooms()[Number(el.dataset.room)]?.name === m.room));
  } else if (m.type === 'tour-view' && pick?.kind === 'start') {
    const rs = structuredClone(rooms());
    rs[pick.i].startYaw = m.yaw;
    pick = null;
    if (await saveQuiet(rs)) { toast(`${m.room} now starts facing ${m.yaw}°`); drawEditor(); frame({ type: 'tour-update', rooms: rooms() }); }
  } else if (m.type === 'tour-pick' && pick?.kind === 'link') {
    const rs = structuredClone(rooms());
    const r = rs.find((x) => x.name === m.room);
    if (!r) return;
    r.hotspots.push({ to: pick.to, label: pick.to, yaw: m.yaw, pitch: m.pitch });
    pick = null;
    if (await saveQuiet(rs)) { toast(`Linked ${r.name} → ${r.hotspots.at(-1).to}`); drawEditor(); frame({ type: 'tour-update', rooms: rooms() }); }
  }
}

async function saveQuiet(rs) {
  try {
    cur = await call(`/api/admin/captures/${cur.capture.id}`, { method: 'PATCH', body: { rooms: rs } });
    return true;
  } catch (e) { toast(e.message, 'error'); drawEditor(); return false; }
}

// ---------------- uploading ----------------
const roomName = (file) => file.name.replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^./, (x) => x.toUpperCase()).slice(0, 60) || 'Room';

/** Shrink a 360° photo in the browser (keeps uploads small) after checking it is 2:1. */
async function shrink(file) {
  const bmp = await createImageBitmap(file);
  if (Math.abs(bmp.width / bmp.height - 2) > 0.03) throw new Error("isn't a 360° photo: it should be twice as wide as it is tall");
  if (bmp.width < 2000) throw new Error('is too small: use one at least 2000 pixels wide');
  const w = Math.min(bmp.width, MAX_WIDTH), h = Math.round(w / 2);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close();
  return new Promise((ok, no) => canvas.toBlob((b) => (b ? ok(b) : no(new Error('could not be read'))), 'image/jpeg', 0.86));
}

/** Send a blob in parts; after a failure, ask the server how much arrived and carry on from there. */
async function sendInParts(captureId, blob, onProgress) {
  const id = crypto.randomUUID().replace(/-/g, '');
  const url = `/api/admin/captures/${captureId}/uploads/${id}`;
  let at = 0, tries = 0;
  while (true) {
    const end = Math.min(at + PART, blob.size) - 1;
    try {
      const res = await fetch(url, { method: 'PUT', body: blob.slice(at, end + 1), headers: {
        'Content-Type': 'image/jpeg', 'Content-Range': `bytes ${at}-${end}/${blob.size}`, Authorization: `Bearer ${ctx.token()}` } });
      const out = await res.json().catch(() => ({}));
      if (res.status === 409) throw Object.assign(new Error(out.error), { resync: true });
      if (!res.ok) throw Object.assign(new Error(out.error || `Upload failed (${res.status})`), { fatal: res.status < 500 });
      tries = 0;
      if (out.done) return out;
      at = out.received;
      onProgress(at / blob.size);
    } catch (e) {
      if (e.fatal) throw e;
      if (++tries > 5) throw new Error('The connection keeps dropping: try again later');
      await new Promise((r) => setTimeout(r, 800 * tries));
      at = (await call(url)).received;
    }
  }
}

async function uploadAll(files) {
  const list = $('cap-uploads');
  const jobs = files.map((f) => {
    const el = document.createElement('div');
    el.className = 'cap-up';
    el.innerHTML = `<div class="spread small"><span>${esc(f.name)}</span><span class="muted" data-s>Waiting</span></div><div class="progress"><div style="width:0%"></div></div>`;
    list.append(el);
    return { f, el };
  });
  const added = [];
  for (const { f, el } of jobs) {
    const s = el.querySelector('[data-s]'), bar = el.querySelector('.progress > div');
    try {
      if (f.type && f.type !== 'image/jpeg') throw new Error('is not a JPEG photo');
      s.textContent = 'Preparing';
      const blob = await shrink(f);
      s.textContent = `Uploading ${(blob.size / 1048576).toFixed(1)} MB`;
      const out = await sendInParts(cur.capture.id, blob, (p) => (bar.style.width = `${Math.round(p * 100)}%`));
      bar.style.width = '100%';
      s.textContent = 'Done';
      added.push({ name: roomName(f), file: out.url, startYaw: 0, hotspots: [] });
    } catch (e) {
      s.textContent = `${f.name} ${e.message}`;
      s.classList.add('cap-err');
      el.querySelector('.progress').remove();
    }
  }
  if (!added.length) return;
  const rs = structuredClone(rooms());
  for (const a of added) {
    let n = a.name, k = 2;
    while (rs.some((r) => r.name.toLowerCase() === n.toLowerCase())) n = `${a.name} ${k++}`;
    rs.push({ ...a, name: n });
  }
  const hadNone = !rooms().length;
  if (await saveQuiet(rs)) {
    toast(`${added.length} photo${added.length === 1 ? '' : 's'} added`);
    drawEditor(hadNone);
    if (!hadNone) frame({ type: 'tour-update', rooms: rooms() });
  }
}
