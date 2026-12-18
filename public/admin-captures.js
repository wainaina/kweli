// Staff portal: Walk-throughs (captures). List them; make a 360° photo tour: upload photos in parts
// (resumable), name rooms, set where each room starts, link rooms by clicking in the preview,
// publish after the checks only a person can make, and show it on listings.
// 3D scans: upload a phone video the same way; a processing computer turns it into a scan (the page
// follows its progress), then staff name the spots buyers jump between, check and publish.
// 3D models: upload the architect's .glb; place it on the site, map its parts to units, set spots, publish
// (it then shows on the project's map instead of the drawn blocks).
import { api, esc, toast } from './common.js';
import { confirmDialog } from './ui.js';
import { filterBar, matchesText } from './filters.js';

const LABEL = { pano: '360° photos', splat: '3D scan', model: '3D model', drone_site: 'Drone site' };
const STATUS = { uploading: ['Add photos', 'b-muted'], queued: ['Waiting', 'b-info'], processing: ['Processing', 'b-info'], failed: ['Failed', 'b-warn'], ready_for_review: ['In review', 'b-warn'], published: ['Published', 'b-ok'], archived: ['Archived', 'b-muted'] };
const PART = 2 * 1024 * 1024;
const MAX_WIDTH = 5760; // 5760 × 2880 stays under the iPhone canvas limit and is plenty for a phone or laptop screen

let ctx = null;          // { token, canEdit, body }
let cur = null;          // the capture open in the editor: { capture, manifest, units }
let pick = null;         // waiting for a click in the preview: { kind: 'link' }
let frameRoom = '';      // the room the preview shows
let projects = null;
let poll = null;         // refreshes a scan while it is processed
const STAGES = [['frames', 'Pulling frames from the video', 0.03], ['cameras', 'Working out where the camera was', 0.15],
  ['train', 'Building the 3D scan', 0.74], ['compress', 'Compressing it for phones', 0.04], ['upload', 'Saving it', 0.04]];
const VIDEO_TYPES = ['video/mp4', 'video/quicktime'];

const $ = (id) => document.getElementById(id);
const call = (path, opts = {}) => api(path, { ...opts, token: ctx.token() });
const statusBadge = (s) => `<span class="badge ${STATUS[s]?.[1] || 'b-muted'}">${esc(STATUS[s]?.[0] || s)}</span>`;

export async function renderCaptures(c, openId = '') {
  ctx = c;
  clearTimeout(poll);
  window.removeEventListener('message', onFrame);
  window.addEventListener('message', onFrame);
  if (openId) return openEditor(openId);
  ctx.body.innerHTML = '<div class="skeleton sk-block"></div>';
  const list = await call('/api/admin/captures');
  ctx.note('Walk-throughs buyers open from a listing: 360° photos of each room, or a 3D scan made from a phone video.');
  ctx.body.innerHTML = `
    ${ctx.canEdit() ? `<div class="row" style="margin-bottom:1rem;flex-wrap:wrap"><button class="btn btn-sm" id="cap-new">New 360° photo tour</button>
      <button class="btn btn-sm" id="cap-new-scan">New 3D scan from a video</button>
      <button class="btn btn-sm" id="cap-new-model">New 3D model (.glb)</button></div>` : ''}
    ${list.length ? '<div id="fbar"></div><div id="fres"></div>' : ''}
    ${!list.length ? '<div class="card"><h3 style="margin-top:0">Show buyers inside your homes</h3><p class="muted">Take 360° photos of each room with a 360° camera, upload them here, and link the rooms. Buyers then walk through from the listing.</p></div>' : ''}`;
  if (list.length) {
    const bar = filterBar($('fbar'), 'captures', [
      { key: 'q', type: 'search', label: 'Search', placeholder: 'Search name or unit number' },
      { key: 'kind', type: 'select', label: 'Kind', all: 'Every kind', options: Object.entries(LABEL).filter(([k]) => list.some((x) => x.kind === k)) },
      { key: 'status', type: 'select', label: 'Status', all: 'Any status', options: Object.entries(STATUS).filter(([k]) => list.some((x) => x.status === k)).map(([k, [l]]) => [k, l]) },
      { key: 'used', type: 'select', label: 'On listings', all: 'On listings or not', options: [['yes', 'On a listing'], ['no', 'Not on any listing']] },
    ], draw);
    function draw(f) {
      const rows = list.filter((x) => matchesText(f.q, x.title, ...x.usedBy.map((u) => u.number)) && (!f.kind || x.kind === f.kind) && (!f.status || x.status === f.status)
        && (!f.used || (f.used === 'yes' ? x.usedBy.length > 0 : !x.usedBy.length)));
      bar.count(rows.length, list.length, 'walk-throughs');
      $('fres').innerHTML = rows.length ? `<div class="cap-grid">${rows.map((x) => `
      <button class="cap-card" data-cap="${esc(x.id)}">
        <span class="cap-thumb"${x.preview ? ` style="background-image:url('${esc(x.preview)}')"` : ''}>${x.preview ? '' : `<span class="xs muted">${x.kind === 'pano' ? 'No photos yet' : esc(LABEL[x.kind] || '')}</span>`}</span>
        <span class="cap-body">
          <span class="spread"><b>${esc(x.title)}</b>${statusBadge(x.status)}</span>
          <span class="small muted">${esc(LABEL[x.kind] || x.kind)} · ${x.kind === 'model' ? 'architect\'s model' : x.kind === 'splat' ? (x.stations ? `${x.stations} spots` : 'from a phone video') : `${x.rooms} room${x.rooms === 1 ? '' : 's'}`}${x.source === 'builtin' ? ' · Kweli demo' : ''}</span>
          <span class="small">${x.usedBy.length ? `On ${x.usedBy.length} listing${x.usedBy.length === 1 ? '' : 's'}: ${esc(x.usedBy.slice(0, 6).map((u) => u.number).join(', '))}${x.usedBy.length > 6 ? '…' : ''}` : '<span class="muted">Not on any listing</span>'}</span>
        </span>
      </button>`).join('')}</div>` : '<div class="card muted">No walk-throughs match these filters.</div>';
      $('fres').querySelectorAll('[data-cap]').forEach((b) => (b.onclick = () => openEditor(b.dataset.cap)));
    }
    draw(bar.filters);
  }
  if ($('cap-new')) $('cap-new').onclick = () => newCapture('pano');
  if ($('cap-new-scan')) $('cap-new-scan').onclick = () => newCapture('splat');
  if ($('cap-new-model')) $('cap-new-model').onclick = () => newCapture('model');
}

async function newCapture(kind) {
  projects ||= await api('/api/projects');
  const scan = kind === 'splat';
  const mdl = kind === 'model';
  ctx.body.innerHTML = `<div class="card" style="max-width:560px">
    <h3 style="margin-top:0">${mdl ? 'New 3D model of a development' : scan ? 'New 3D scan from a video' : 'New 360° photo tour'}</h3>
    ${mdl ? '<p class="small muted">Export the model from SketchUp, Revit, ArchiCAD, Rhino or Blender as a single binary glTF (.glb) file, in metres if you can. Up to 150 MB; big models are made smaller for phones automatically.</p>' : ''}
    <form id="cap-form" class="vstack" style="gap:.8rem">
      <label>Name <input name="title" required maxlength="120" placeholder="3-bedroom show flat"></label>
      <label>Project <select name="projectId">${projects.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select></label>
      ${mdl ? '' : `<fieldset class="vstack" style="gap:.3rem;border:0;padding:0;margin:0"><legend class="small" style="margin-bottom:.3rem">What was ${scan ? 'filmed' : 'photographed'}</legend>
        <label class="row"><input type="radio" name="scope" value="show" checked style="width:auto"> A show unit; buyers see it on every unit of the same type</label>
        <label class="row"><input type="radio" name="scope" value="unit" style="width:auto"> One exact unit; buyers see exactly what they would buy</label></fieldset>`}
      <label>${mdl ? 'Designed by' : scan ? 'Filmed by' : 'Photos taken by'} <input name="capturedBy" maxlength="120" placeholder="Name of the ${mdl ? 'architect' : scan ? 'person' : 'photographer'} or company"></label>
      <div class="row"><button class="btn">${mdl ? 'Create and add the model' : scan ? 'Create and add the video' : 'Create and add photos'}</button><button type="button" class="btn btn-ghost" id="cap-cancel">Cancel</button></div>
    </form></div>`;
  $('cap-cancel').onclick = () => renderCaptures(ctx);
  $('cap-form').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    try {
      const r = await call('/api/admin/captures', { method: 'POST', body: { kind, ...f } });
      openEditor(r.capture.id);
    } catch (err) { toast(err.message, 'error'); }
  };
}

// ---------------- the editor ----------------
async function openEditor(id) {
  clearTimeout(poll);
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
const spots = () => cur.manifest.stations || [];
const isScan = () => cur.capture.kind === 'splat';
const isModel = () => cur.capture.kind === 'model';
const hasView = () => (isScan() || isModel() ? Boolean(cur.manifest.file) : rooms().length > 0);
const locked = () => cur.capture.source === 'builtin' || !ctx.canEdit();

function drawEditor(reloadFrame = false) {
  const c = cur.capture;
  const kindOk = c.kind === 'pano' || c.kind === 'splat' || c.kind === 'model';
  ctx.note(c.source === 'builtin' ? 'A demo walk-through that comes with Kweli: you can show it on listings but not change it.' : '');
  // The preview frame survives redraws (reloading it would lose the room shown); only the panels around it change.
  if (reloadFrame || !$('cap-prev') || (kindOk && !hasView() === Boolean($('cap-frame')))) {
    ctx.body.innerHTML = `<div id="cap-head" class="row" style="margin-bottom:.8rem"></div>
      <div class="cap-editor"><div id="cap-left" class="vstack" style="gap:.8rem;min-width:0"></div>
        <div class="vstack" style="gap:.8rem;min-width:0"><div class="card cap-preview" id="cap-prev"></div><div id="cap-side" class="vstack" style="gap:.8rem"></div></div></div>`;
    frameRoom = '';
    $('cap-prev').innerHTML = `<div class="spread" style="margin-bottom:.5rem"><b>Preview</b><span class="small muted" id="cap-pickhint"></span></div>
      ${hasView() || !kindOk ? `<iframe id="cap-frame" title="Walk-through preview" src="./tour.html?tour=${encodeURIComponent(c.id)}&preview=1&edit=1"></iframe>` : `<div class="cap-empty muted">${isModel() ? 'The model shows here when it is ready' : isScan() ? 'The scan shows here when it is ready' : 'Upload a 360° photo to see it here'}</div>`}`;
  }
  $('cap-head').innerHTML = `<button class="btn btn-ghost btn-sm" id="cap-back">← All walk-throughs</button>${statusBadge(c.status)}
    <span class="small muted">${esc(LABEL[c.kind] || c.kind)}${c.publishedAt ? ` · published ${esc(new Date(c.publishedAt).toLocaleDateString())}` : ''}</span>`;
  $('cap-left').innerHTML = `<div class="card">
      <label>Name <input id="cap-title" value="${esc(c.title)}" maxlength="120" ${locked() ? 'disabled' : ''}></label>
      <div class="grid2" style="margin-top:.6rem">
        <label>${isModel() ? 'Designed by' : isScan() ? 'Filmed by' : 'Photos taken by'} <input id="cap-by" value="${esc(c.capturedBy)}" maxlength="120" ${locked() ? 'disabled' : ''}></label>
        <label>On <input id="cap-on" type="date" value="${esc(c.capturedOn)}" ${locked() ? 'disabled' : ''}></label>
      </div></div>
    ${isModel() ? modelCard() : isScan() ? scanCard() : kindOk ? roomsCard() : '<div class="card small muted">This kind of walk-through is set up by Kweli for now.</div>'}`;
  $('cap-side').innerHTML = publishCard() + unitsCard();
  setHint();
  wireEditor();
  if (isScan()) wireScan();
  if (isModel()) wireModel();
}

function setHint() {
  const h = $('cap-pickhint');
  if (!h) return;
  h.textContent = pick?.kind === 'link' ? `Click the doorway to ${pick.to} in the photo`
    : isScan() ? 'Drag to look · W A S D to walk · double-click to go somewhere' : 'Drag to look around';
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
    ${isModel() ? `<label class="row small"><input type="checkbox" id="chk-faces" style="width:auto"> I looked all through the model: it shows the development as it is being sold, with no real people's faces or number plates in it</label>
    <label class="row small" style="margin-top:.3rem"><input type="checkbox" id="chk-occ" style="width:auto"> The architect agreed to buyers seeing this model</label>
    ${cur.manifest.placement ? '' : '<p class="small muted">Place the model on the map before publishing.</p>'}`
    : `<label class="row small"><input type="checkbox" id="chk-faces" style="width:auto"> I looked ${isScan() ? 'all through the scan' : 'at every photo'}: no faces or number plates can be seen</label>
    <label class="row small" style="margin-top:.3rem"><input type="checkbox" id="chk-occ" style="width:auto"> Anyone living there agreed to ${isScan() ? 'the filming' : 'these photos'}, or the home is empty</label>`}
    <div class="row" style="margin-top:.7rem"><button class="btn btn-sm" id="cap-pub" ${hasView() && ['ready_for_review', 'uploading'].includes(c.status) ? '' : 'disabled'}>Publish</button>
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
  ctx.body.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => {
    const gone = rooms()[Number(b.dataset.del)].name;
    if (!(await confirmDialog({ title: `Remove "${gone}"?`, message: 'The links to it from other rooms go too.', confirmLabel: 'Remove', destructive: true }))) return;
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
    if (!(await confirmDialog({ title: 'Archive this walk-through?', message: 'It disappears from this list.', confirmLabel: 'Archive', destructive: true }))) return;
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
    ctx.body.querySelectorAll('.cap-spot').forEach((el) => el.classList.toggle('on', spots()[Number(el.dataset.spot)]?.name === m.room));
    ctx.body.querySelectorAll('.cap-room').forEach((el) => el.classList.toggle('on', rooms()[Number(el.dataset.room)]?.name === m.room));
  } else if (m.type === 'tour-view' && pick?.kind === 'spot') {
    const ss = structuredClone(spots());
    let n = ss.length + 1;
    while (ss.some((x) => x.name === `Spot ${n}`)) n++;
    ss.push({ name: `Spot ${n}`, pos: m.pos, look: m.look });
    pick = null;
    if (await saveSpots(ss)) toast(`Added "Spot ${n}": give it a name like "Kitchen"`);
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
async function sendInParts(captureId, blob, onProgress, type = 'image/jpeg') {
  const id = crypto.randomUUID().replace(/-/g, '');
  const url = `/api/admin/captures/${captureId}/uploads/${id}`;
  let at = 0, tries = 0;
  while (true) {
    const end = Math.min(at + PART, blob.size) - 1;
    try {
      const res = await fetch(url, { method: 'PUT', body: blob.slice(at, end + 1), headers: {
        'Content-Type': type, 'Content-Range': `bytes ${at}-${end}/${blob.size}`, Authorization: `Bearer ${ctx.token()}` } });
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

// ---------------- 3D scans ----------------
const ago = (t) => {
  const m = Math.round((Date.now() - new Date(t).getTime()) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60} min ago`;
};

function scanCard() {
  const c = cur.capture, j = cur.job;
  const tips = `<ul class="small muted cap-tips">
      <li>Film in landscape, at chest height, walking slowly through every room: 1 to 4 minutes.</li>
      <li>Turn on the lights, open the curtains and inside doors. Nobody in shot.</li>
      <li>Turn gently; point at furniture and corners rather than blank walls.</li></ul>`;
  const drop = locked() ? '' : `<label class="cap-drop" id="cap-vdrop">
      <input type="file" id="cap-video" accept="video/mp4,video/quicktime" hidden>
      <b>${c.status === 'uploading' ? 'Add the video' : 'Upload a new video instead'}</b><span class="small muted">MP4 or MOV straight from the phone, up to 3 GB</span>
    </label><div id="cap-vup" style="margin-top:.5rem"></div>`;
  if (c.status === 'uploading') return `<div class="card"><h3 style="margin-top:0">The video</h3>${tips}${drop}</div>`;
  if (c.status === 'queued' || c.status === 'processing') {
    const at = STAGES.findIndex(([k]) => k === j?.stage);
    const done = STAGES.slice(0, Math.max(0, at)).reduce((a, s) => a + s[2], 0) + (at >= 0 ? STAGES[at][2] * (j.progress || 0) : 0);
    const waiting = c.status === 'queued';
    return `<div class="card"><div class="spread"><h3 style="margin:0">${waiting ? 'Waiting for the processing computer' : 'Making the 3D scan'}</h3>
        <span class="small muted">${j?.startedAt && !waiting ? `started ${ago(j.startedAt)}` : j ? `sent ${ago(j.createdAt)}` : ''}</span></div>
      ${waiting && j?.ahead ? `<p class="small muted">${j.ahead} scan${j.ahead === 1 ? '' : 's'} ahead of this one.</p>` : ''}
      ${waiting && j && !j.workersOnline ? '<div class="alert alert-info small" style="margin-top:.6rem">No processing computer is on right now. It starts as soon as one is; you can leave this page.</div>' : ''}
      <div class="progress" style="margin:.8rem 0"><div style="width:${Math.round(done * 100)}%"></div></div>
      <ol class="cap-stages">${STAGES.map(([k, label], i) => `<li class="${i < at ? 'done' : i === at ? 'now' : ''}">${esc(label)}${i === at && k === 'train' ? ` · ${Math.round((j.progress || 0) * 100)}%` : ''}</li>`).join('')}</ol>
      <p class="small muted" style="margin-bottom:0">This usually takes 20 to 60 minutes. You can leave this page; the scan waits here for review when it is ready.</p>
      ${locked() ? '' : '<button class="linkbtn small" id="cap-cancel-scan" style="margin-top:.5rem">Stop and archive</button>'}</div>`;
  }
  if (c.status === 'failed') {
    return `<div class="card"><h3 style="margin-top:0">The scan didn't work</h3>
      <div class="alert alert-warn small">${esc(j?.error || 'Processing failed')}</div>
      ${locked() ? '' : '<button class="btn btn-sm" id="cap-retry" style="margin:.7rem 0">Try the same video again</button>'}${tips}${drop}</div>`;
  }
  const ss = spots();
  return `<div class="card">
    <div class="spread"><h3 style="margin:0">Spots</h3><span class="small muted">${ss.length} of 12</span></div>
    <p class="small muted" style="margin:.3rem 0 .4rem">Buyers jump between these. The first is where the walk-through starts.</p>
    ${ss.map((p, i) => `<div class="cap-room cap-spot${p.name === frameRoom ? ' on' : ''}" data-spot="${i}">
      <div class="row" style="gap:.5rem;align-items:center">
        <input class="cap-sname" data-i="${i}" value="${esc(p.name)}" maxlength="60" aria-label="Spot name" ${locked() ? 'disabled' : ''}>
        <button class="btn btn-ghost btn-sm" data-goto="${i}">Show</button>
        ${locked() ? '' : `${i ? `<button class="btn btn-ghost btn-sm" data-first="${i}" title="Start here">Start here</button>` : '<span class="xs muted">start</span>'}
        ${ss.length > 1 ? `<button class="btn btn-ghost btn-sm" data-sdel="${i}" aria-label="Remove ${esc(p.name)}">Remove</button>` : ''}`}
      </div></div>`).join('')}
    ${locked() || ss.length >= 12 ? '' : '<button class="btn btn-sm" id="cap-addspot" style="margin-top:.7rem">Add a spot where the preview is</button>'}
    ${c.status === 'published' || locked() ? '' : `<details style="margin-top:.8rem"><summary class="small">Film it again</summary>${drop}</details>`}
  </div>`;
}

async function saveSpots(ss) {
  try {
    cur = await call(`/api/admin/captures/${cur.capture.id}`, { method: 'PATCH', body: isModel() ? { modelStations: ss } : { stations: ss } });
    drawEditor();
    frame({ type: 'tour-update', stations: spots() });
    return true;
  } catch (e) { toast(e.message, 'error'); drawEditor(); return false; }
}

function wireScan() {
  const c = cur.capture;
  clearTimeout(poll);
  if (c.status === 'queued' || c.status === 'processing') {
    poll = setTimeout(async () => {
      if (!document.body.contains($('cap-head')) || cur?.capture.id !== c.id) return;
      try {
        const was = cur.capture.status;
        cur = await call(`/api/admin/captures/${c.id}`);
        if (cur.capture.status !== was && cur.capture.status === 'ready_for_review') toast('The 3D scan is ready: walk through it, name the spots, then publish');
        drawEditor(cur.capture.status === 'ready_for_review');
      } catch { wireScan(); }
    }, 5000);
  }
  if ($('cap-video')) {
    $('cap-video').onchange = (e) => e.target.files[0] && uploadVideo(e.target.files[0]);
    const drop = $('cap-vdrop');
    drop.ondragover = (e) => (e.preventDefault(), drop.classList.add('over'));
    drop.ondragleave = () => drop.classList.remove('over');
    drop.ondrop = (e) => (e.preventDefault(), drop.classList.remove('over'), e.dataTransfer.files[0] && uploadVideo(e.dataTransfer.files[0]));
  }
  if ($('cap-retry')) $('cap-retry').onclick = async () => {
    try { cur = await call(`/api/admin/captures/${c.id}/retry`, { method: 'POST' }); drawEditor(); } catch (e) { toast(e.message, 'error'); }
  };
  if ($('cap-cancel-scan')) $('cap-cancel-scan').onclick = async () => {
    if (!(await confirmDialog({ title: 'Stop processing and archive this scan?', confirmLabel: 'Stop and archive', cancelLabel: 'Keep processing', destructive: true }))) return;
    try { await call(`/api/admin/captures/${c.id}/archive`, { method: 'POST' }); renderCaptures(ctx); } catch (e) { toast(e.message, 'error'); }
  };
  ctx.body.querySelectorAll('.cap-sname').forEach((inp) => (inp.onchange = () => {
    const ss = structuredClone(spots());
    ss[Number(inp.dataset.i)].name = inp.value.trim();
    saveSpots(ss);
  }));
  ctx.body.querySelectorAll('[data-goto]').forEach((b) => (b.onclick = () => frame({ type: 'tour-show', room: spots()[Number(b.dataset.goto)].name })));
  ctx.body.querySelectorAll('[data-first]').forEach((b) => (b.onclick = () => {
    const ss = structuredClone(spots());
    ss.unshift(...ss.splice(Number(b.dataset.first), 1));
    saveSpots(ss);
  }));
  ctx.body.querySelectorAll('[data-sdel]').forEach((b) => (b.onclick = () => {
    const ss = structuredClone(spots());
    ss.splice(Number(b.dataset.sdel), 1);
    saveSpots(ss);
  }));
  if ($('cap-addspot')) $('cap-addspot').onclick = () => {
    pick = { kind: 'spot' };
    frame({ type: 'tour-ask-view' });
  };
}

/** Check the video in the browser (type, size, length), then send it in parts. */
async function uploadVideo(file) {
  const box = $('cap-vup');
  box.innerHTML = `<div class="spread small"><span>${esc(file.name)}</span><span class="muted" data-s>Checking</span></div><div class="progress"><div style="width:0%"></div></div>`;
  const s = box.querySelector('[data-s]'), bar = box.querySelector('.progress > div');
  try {
    if (file.type && !VIDEO_TYPES.includes(file.type)) throw new Error('is not an MP4 or MOV video');
    if (file.size > 3 * 1073741824) throw new Error('is over 3 GB: film 1 to 4 minutes');
    const seconds = await new Promise((ok) => {
      const v = document.createElement('video');
      v.preload = 'metadata';
      v.onloadedmetadata = () => { ok(v.duration); URL.revokeObjectURL(v.src); };
      v.onerror = () => ok(NaN);   // some browsers can't read MOV: the server checks again
      v.src = URL.createObjectURL(file);
    });
    if (seconds < 15) throw new Error(`is only ${Math.round(seconds)} seconds: film for at least 30 seconds`);
    if (seconds > 600) throw new Error('is over 10 minutes: film one home at a time');
    s.textContent = `Uploading ${(file.size / 1048576).toFixed(0)} MB`;
    await sendInParts(cur.capture.id, file, (p) => (bar.style.width = `${Math.round(p * 100)}%`), file.type || 'video/mp4');
    toast('Video uploaded: the 3D scan is being made');
    cur = await call(`/api/admin/captures/${cur.capture.id}`);
    drawEditor(true);
  } catch (e) {
    s.textContent = `${file.name} ${e.message}`;
    s.classList.add('cap-err');
    box.querySelector('.progress')?.remove();
  }
}

// ---------------- 3D models ----------------
let projectPlots = null;   // { projectId, plots } for mapping parts to units
const UNIT_WORDS = { m: 'metres', cm: 'centimetres', mm: 'millimetres', in: 'inches', ft: 'feet' };

function modelCard() {
  const c = cur.capture, m = cur.manifest, j = cur.job;
  const drop = locked() ? '' : `<label class="cap-drop" id="cap-mdrop">
      <input type="file" id="cap-model" accept=".glb,.ifc,model/gltf-binary" hidden>
      <b>${m.file ? 'Upload a new version of the model' : 'Add the model'}</b><span class="small muted">A single .glb file up to 150 MB, or an IFC file up to 300 MB</span>
    </label><div id="cap-mup" style="margin-top:.5rem"></div>
    <p class="xs muted" style="margin:.4rem 0 0">An IFC file is kept privately while it is turned into a model, and deleted when the model is published. Rooms (IfcSpace) come out named as in the file, ready to map to units.</p>`;
  if (c.status === 'uploading') return `<div class="card"><h3 style="margin-top:0">The model</h3>${drop}</div>`;
  if (c.status === 'queued' || c.status === 'processing') {
    const ifc = m.upload?.format === 'ifc';
    return `<div class="card"><h3 style="margin-top:0">${c.status === 'queued' ? 'Waiting for the processing computer' : ifc ? (j?.stage === 'convert' ? 'Turning the IFC file into a 3D model' : 'Making the model smaller for phones') : 'Making the model smaller for phones'}</h3>
      ${j && !j.workersOnline && c.status === 'queued' ? '<div class="alert alert-info small">No processing computer is on right now. It starts as soon as one is; you can leave this page.</div>' : ''}
      <div class="progress" style="margin:.8rem 0"><div style="width:${Math.round((j?.progress || 0) * 100)}%"></div></div>
      <p class="small muted" style="margin-bottom:0">Usually a few minutes${ifc ? '; a big IFC file can take half an hour' : ''}.</p></div>`;
  }
  if (c.status === 'failed') {
    return `<div class="card"><h3 style="margin-top:0">The model didn't work</h3>
      <div class="alert alert-warn small">${esc(j?.error || 'Processing failed')}</div>
      ${locked() ? '' : '<button class="btn btn-sm" id="cap-retry" style="margin:.7rem 0">Try again</button>'}${drop}</div>`;
  }
  const p = m.placement || {};
  const proj = (projects || []).find((x) => x.id === c.projectId);
  const dis = locked() || c.status === 'published' ? 'disabled' : '';
  const nodes = m.nodes || [];
  const parts = m.parts || {};
  const plots = projectPlots?.projectId === c.projectId ? projectPlots.plots : null;
  const ss = spots();
  return `<div class="card">
    <h3 style="margin-top:0">Where it sits</h3>
    <p class="small muted" style="margin-top:0">The point of the model's origin on the map, its height above sea level, and which way it faces. ${proj ? `${esc(proj.name)} is at ${proj.center_lat.toFixed(5)}, ${proj.center_lon.toFixed(5)}.` : ''}</p>
    <form id="cap-place" class="grid2" style="gap:.5rem">
      <label>Latitude <input name="lat" type="number" step="any" value="${esc(p.lat ?? proj?.center_lat ?? '')}" required ${dis}></label>
      <label>Longitude <input name="lon" type="number" step="any" value="${esc(p.lon ?? proj?.center_lon ?? '')}" required ${dis}></label>
      <label>Height above sea level (m) <input name="height" type="number" step="0.1" value="${esc(p.height ?? '')}" placeholder="the site's ground" ${dis}></label>
      <label>Facing (degrees from north) <input name="heading" type="number" step="0.5" min="0" max="360" value="${esc(p.heading ?? 0)}" ${dis}></label>
      <label>The model is in <select name="units" ${dis}>${Object.entries(UNIT_WORDS).map(([k, w]) => `<option value="${k}" ${(p.units || 'm') === k ? 'selected' : ''}>${w}</option>`).join('')}</select></label>
      <label>Scale <input name="scale" type="number" step="any" min="0.0001" max="1000" value="${esc(p.scale ?? 1)}" ${dis}></label>
      ${dis ? '' : '<div><button class="btn btn-sm">Save the position</button></div>'}
    </form></div>
  <div class="card">
    <div class="spread"><h3 style="margin:0">Parts and units</h3><span class="small muted">${Object.keys(parts).length} mapped</span></div>
    <p class="small muted" style="margin:.3rem 0 .5rem">Optional. A part mapped to a unit is coloured by its status on the map, and clicking it opens the unit.</p>
    ${!nodes.length ? '<p class="small muted">The model has no named parts. Name each flat or house in the architect\'s software to map them.</p>'
      : !plots ? '<p class="small muted">Loading the units…</p>'
      : `<div class="cap-parts">${nodes.slice(0, 400).map((n) => `<label class="row small" style="gap:.5rem;align-items:center"><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis" title="${esc(n)}">${esc(n)}</span>
          <select data-part="${esc(n)}" ${dis} style="width:auto">${['<option value="">Not a unit</option>', ...plots.map((u) => `<option value="${esc(u.id)}" ${parts[n] === u.id ? 'selected' : ''}>${esc(u.number)}</option>`)].join('')}</select></label>`).join('')}</div>
        ${nodes.length > 400 ? `<p class="xs muted">The first 400 of ${nodes.length} parts.</p>` : ''}
        ${dis ? '' : `<div class="row" style="margin-top:.6rem"><button class="btn btn-ghost btn-sm" id="cap-guess">Match by name</button><button class="btn btn-sm" id="cap-parts">Save the units</button></div>`}`}
  </div>
  <div class="card">
    <div class="spread"><h3 style="margin:0">Spots</h3><span class="small muted">${ss.length} of 12</span></div>
    <p class="small muted" style="margin:.3rem 0 .4rem">Places buyers jump to. Walk there in the preview, then add a spot. The first is where it starts.</p>
    ${ss.map((x, i) => `<div class="cap-room cap-spot" data-spot="${i}"><div class="row" style="gap:.5rem;align-items:center">
      <input class="cap-sname" data-i="${i}" value="${esc(x.name)}" maxlength="60" aria-label="Spot name" ${locked() ? 'disabled' : ''}>
      <button class="btn btn-ghost btn-sm" data-goto="${i}">Show</button>
      ${locked() ? '' : `<button class="btn btn-ghost btn-sm" data-sdel="${i}" aria-label="Remove ${esc(x.name)}">Remove</button>`}</div></div>`).join('')}
    ${locked() || ss.length >= 12 ? '' : '<button class="btn btn-sm" id="cap-addspot" style="margin-top:.7rem">Add a spot where the preview is</button>'}
    ${c.status === 'published' || locked() ? '' : `<details style="margin-top:.8rem"><summary class="small">Replace the model</summary>${drop}</details>`}
  </div>`;
}

function wireModel() {
  const c = cur.capture;
  clearTimeout(poll);
  if (c.status === 'queued' || c.status === 'processing') {
    poll = setTimeout(async () => {
      if (!document.body.contains($('cap-head')) || cur?.capture.id !== c.id) return;
      try { cur = await call(`/api/admin/captures/${c.id}`); drawEditor(cur.capture.status === 'ready_for_review'); } catch { wireModel(); }
    }, 5000);
  }
  if (!projects) api('/api/projects').then((ps) => { projects = ps; if (cur?.capture.id === c.id) drawEditor(); }).catch(() => {});
  if (c.projectId && projectPlots?.projectId !== c.projectId && (cur.manifest.nodes || []).length) {
    api(`/api/projects/${encodeURIComponent(c.projectId)}`).then((p) => { projectPlots = { projectId: c.projectId, plots: p.plots }; if (cur?.capture.id === c.id) drawEditor(); }).catch(() => {});
  }
  if ($('cap-model')) {
    $('cap-model').onchange = (e) => e.target.files[0] && uploadModel(e.target.files[0]);
    const drop = $('cap-mdrop');
    drop.ondragover = (e) => (e.preventDefault(), drop.classList.add('over'));
    drop.ondragleave = () => drop.classList.remove('over');
    drop.ondrop = (e) => (e.preventDefault(), drop.classList.remove('over'), e.dataTransfer.files[0] && uploadModel(e.dataTransfer.files[0]));
  }
  if ($('cap-retry')) $('cap-retry').onclick = async () => {
    try { cur = await call(`/api/admin/captures/${c.id}/retry`, { method: 'POST' }); drawEditor(); } catch (e) { toast(e.message, 'error'); }
  };
  if ($('cap-place')) $('cap-place').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    try {
      cur = await call(`/api/admin/captures/${c.id}`, { method: 'PATCH', body: { placement: { ...f, height: f.height === '' ? undefined : f.height } } });
      toast('Position saved');
      drawEditor(true);
    } catch (err) { toast(err.message, 'error'); }
  };
  const chosen = () => Object.fromEntries([...ctx.body.querySelectorAll('[data-part]')].filter((s) => s.value).map((s) => [s.dataset.part, s.value]));
  if ($('cap-guess')) $('cap-guess').onclick = () => {
    // A part named like a unit number ("Flat A3", "A3", "Unit A-3") is offered as that unit.
    const norm = (x) => String(x).toLowerCase().replace(/[^a-z0-9]/g, '');
    let n = 0;
    ctx.body.querySelectorAll('[data-part]').forEach((sel) => {
      if (sel.value) return;
      const name = norm(sel.dataset.part);
      const u = projectPlots.plots.find((x) => { const k = norm(x.number); return k && (name === k || name.endsWith(k)); });
      if (u) { sel.value = u.id; n++; }
    });
    toast(n ? `${n} matched: check them, then save` : 'No part names look like unit numbers');
  };
  if ($('cap-parts')) $('cap-parts').onclick = async () => {
    try { cur = await call(`/api/admin/captures/${c.id}`, { method: 'PATCH', body: { parts: chosen() } }); toast('Units saved'); drawEditor(); } catch (e) { toast(e.message, 'error'); }
  };
  ctx.body.querySelectorAll('.cap-sname').forEach((inp) => (inp.onchange = () => {
    const ss = structuredClone(spots());
    ss[Number(inp.dataset.i)].name = inp.value.trim();
    saveSpots(ss);
  }));
  ctx.body.querySelectorAll('[data-goto]').forEach((b) => (b.onclick = () => frame({ type: 'tour-show', room: spots()[Number(b.dataset.goto)].name })));
  ctx.body.querySelectorAll('[data-sdel]').forEach((b) => (b.onclick = () => {
    const ss = structuredClone(spots());
    ss.splice(Number(b.dataset.sdel), 1);
    saveSpots(ss);
  }));
  if ($('cap-addspot')) $('cap-addspot').onclick = () => {
    pick = { kind: 'spot' };
    frame({ type: 'tour-ask-view' });
  };
}

async function uploadModel(file) {
  const box = $('cap-mup');
  box.innerHTML = `<div class="spread small"><span>${esc(file.name)}</span><span class="muted" data-s>Checking</span></div><div class="progress"><div style="width:0%"></div></div>`;
  const s = box.querySelector('[data-s]'), bar = box.querySelector('.progress > div');
  try {
    if (/\.gltf$/i.test(file.name)) throw new Error('is a .gltf with separate files: export as a single .glb');
    const head = new TextDecoder('latin1').decode(await file.slice(0, 64).arrayBuffer());
    const ifc = /^(?:\xEF\xBB\xBF)?\s*ISO-10303-21;/.test(head); // a UTF-8 BOM may come first
    if (!ifc && !head.startsWith('glTF')) throw new Error('isn\'t a .glb or IFC file');
    if (!ifc && file.size > 150 * 1048576) throw new Error('is over 150 MB: export with fewer details');
    if (ifc && file.size > 300 * 1048576) throw new Error('is over 300 MB: export only the buildings buyers need to see');
    s.textContent = `Uploading ${(file.size / 1048576).toFixed(1)} MB`;
    const out = await sendInParts(cur.capture.id, file, (p) => (bar.style.width = `${Math.round(p * 100)}%`), ifc ? 'application/x-step' : 'model/gltf-binary');
    toast(out.format === 'ifc' ? 'IFC file uploaded: it is being turned into a 3D model' : out.queued ? 'Model uploaded: it is being made smaller for phones' : `Model uploaded: ${out.nodes} named part${out.nodes === 1 ? '' : 's'}`);
    cur = await call(`/api/admin/captures/${cur.capture.id}`);
    drawEditor(true);
  } catch (e) {
    s.textContent = `${file.name} ${e.message}`;
    s.classList.add('cap-err');
    box.querySelector('.progress')?.remove();
  }
}
