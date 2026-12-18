// Walk-through of a captured home. Two kinds of capture:
//  - "splat": a 3D gaussian-splat scan; the buyer walks freely (drag to look, WASD / arrows / double-click to move).
//  - "pano":  360° photos of each room, joined by hotspots (cheaper to capture with a 360 camera).
//  - "model": the architect's 3D model (glTF); walked like a scan, at eye height, before it is built.
import * as THREE from 'three';
import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { api, esc, kes, loadBrand, statusLabel } from './common.js';

/** What to call a unit: an apartment, a house, a unit (shops and offices) or a plot. */
const unitNoun = (u) => ({ apartments: 'Apartment', houses: 'House', commercial: 'Unit' })[u.project.kind] || 'Plot';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const DEBUG = params.get('debug') === '1';
const tourId = params.get('tour') || '';
const unitId = params.get('unit') || '';
const inFrame = window.parent !== window;
// Staff preview (from the Walk-throughs section): an unpublished capture, read with the staff session.
// edit=1 also lets the editor pick spots in the photo and follow the room shown.
const PREVIEW = params.get('preview') === '1';
const EDIT = PREVIEW && params.get('edit') === '1';
const deg = THREE.MathUtils.degToRad;

const renderer = new THREE.WebGLRenderer({ canvas: $('view'), antialias: false, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(72, 1, 0.03, 500);
camera.rotation.order = 'YXZ';

// ---------- view state ----------
const view = { yaw: 0, pitch: 0, pos: new THREE.Vector3(), fov: 72 };
let tour = null;
let glide = null;          // active smooth move between stations
const keys = new Set();
let padMove = 0;

function applyView() {
  camera.position.copy(view.pos);
  camera.rotation.set(view.pitch, view.yaw, 0);
  if (camera.fov !== view.fov) { camera.fov = view.fov; camera.updateProjectionMatrix(); }
}

function lookAtYawPitch(from, to) {
  const d = new THREE.Vector3().subVectors(to, from);
  return { yaw: Math.atan2(-d.x, -d.z), pitch: Math.atan2(d.y, Math.hypot(d.x, d.z)) };
}

function clampToBounds(p) {
  const b = tour?.bounds;
  if (!b) return p;
  p.x = THREE.MathUtils.clamp(p.x, b.min[0], b.max[0]);
  p.z = THREE.MathUtils.clamp(p.z, b.min[2], b.max[2]);
  return p;
}

function goTo(station, ms = 1300) {
  if (station?.name) seen.add(station.name);
  const to = new THREE.Vector3(...station.pos);
  const ang = lookAtYawPitch(to, new THREE.Vector3(...station.look));
  // Turn the short way round.
  let dy = ang.yaw - view.yaw;
  dy = Math.atan2(Math.sin(dy), Math.cos(dy));
  glide = { t0: performance.now(), ms, from: view.pos.clone(), to, yaw0: view.yaw, yaw1: view.yaw + dy, p0: view.pitch, p1: ang.pitch };
  markStation(station.name);
  if (EDIT) parent.postMessage({ type: 'tour-room', room: station.name }, location.origin);
}

function markStation(name) {
  document.querySelectorAll('[data-station]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.station === name)));
}

// ---------- input ----------
const canvas = renderer.domElement;
let drag = null;
canvas.addEventListener('pointerdown', (e) => {
  drag = { x: e.clientX, y: e.clientY, yaw: view.yaw, pitch: view.pitch };
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const k = deg(view.fov) / canvas.clientHeight; // drag the scene under the pointer
  view.yaw = drag.yaw + (e.clientX - drag.x) * k;
  view.pitch = THREE.MathUtils.clamp(drag.pitch + (e.clientY - drag.y) * k, -1.35, 1.35);
  glide = null;
});
canvas.addEventListener('pointerup', () => (drag = null));
canvas.addEventListener('pointercancel', () => (drag = null));
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (tour?.kind === 'pano') view.fov = THREE.MathUtils.clamp(view.fov + e.deltaY * 0.04, 35, 90);
  else step(-Math.sign(e.deltaY) * 0.35);
}, { passive: false });
addEventListener('keydown', (e) => {
  if (e.target.closest('input, textarea, select')) return;
  keys.add(e.key.toLowerCase());
  if (e.key === 'Escape') close();
});
addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));
addEventListener('blur', () => keys.clear());
document.querySelectorAll('[data-move]').forEach((b) => {
  b.addEventListener('pointerdown', () => (padMove = Number(b.dataset.move)));
  b.addEventListener('pointerup', () => (padMove = 0));
  b.addEventListener('pointerleave', () => (padMove = 0));
});

// Scans and models are walked; 360° photos are looked around from where they were taken.
const walks = () => tour?.kind === 'splat' || tour?.kind === 'model';
function step(dist, strafe = 0) {
  if (!walks()) return;
  const fwd = new THREE.Vector3(-Math.sin(view.yaw), 0, -Math.cos(view.yaw));
  const right = new THREE.Vector3(Math.cos(view.yaw), 0, -Math.sin(view.yaw));
  view.pos.addScaledVector(fwd, dist).addScaledVector(right, strafe);
  if (tour.kind === 'splat') view.pos.y = tour.eyeHeight; // a model keeps the floor you are on
  clampToBounds(view.pos);
  glide = null;
}

// Double-click (or double-tap) a spot to walk there.
const raycaster = new THREE.Raycaster();
canvas.addEventListener('dblclick', (e) => {
  const target = tour?.kind === 'splat' ? splat : tour?.kind === 'model' ? model : null;
  if (!target) return;
  const r = canvas.getBoundingClientRect();
  raycaster.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
  const hit = raycaster.intersectObject(target, tour.kind === 'model')[0];
  if (!hit) return;
  const to = hit.point.clone();
  const back = new THREE.Vector3().subVectors(view.pos, to).setY(0);
  if (back.length() > 0.7) to.add(back.setLength(0.7)); // stop short of walls
  to.y = tour.kind === 'splat' ? tour.eyeHeight : view.pos.y;
  clampToBounds(to);
  glide = { t0: performance.now(), ms: 900, from: view.pos.clone(), to, yaw0: view.yaw, yaw1: view.yaw, p0: view.pitch, p1: view.pitch };
});

// ---------- splat tours ----------
let splat = null;
async function loadSplat(t) {
  scene.add(new SparkRenderer({ renderer }));
  splat = new SplatMesh({
    url: t.file,
    fileName: 'scan.sog', // signed links end in a query, not the file's name
    raycastable: true,
    onProgress: (e) => e.total && ($('progress').textContent = e.loaded < e.total
      ? `Loading the 3D capture… ${Math.round((e.loaded / e.total) * 100)}%` : 'Preparing the 3D scene…'),
  });
  const [rx, ry, rz] = (t.rotation || [0, 0, 0]).map(deg);
  splat.rotation.set(rx, ry, rz);
  scene.add(splat);
  await splat.initialized;
  const s = t.stations[0];
  view.pos.set(...s.pos);
  Object.assign(view, lookAtYawPitch(view.pos, new THREE.Vector3(...s.look)));
  markStation(s.name);
  if (EDIT) parent.postMessage({ type: 'tour-room', room: s.name }, location.origin);
  $('help').textContent = 'Drag to look around · W A S D or arrow keys to walk · double-click a spot to walk there';
}

// ---------- the architect's model ----------
const UNITS = { m: 1, cm: 0.01, mm: 0.001, in: 0.0254, ft: 0.3048 };
let model = null;
async function loadModel(t) {
  scene.background = new THREE.Color(0xdfe8ee);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8d8a80, 2.2));
  const sun = new THREE.DirectionalLight(0xffffff, 2);
  sun.position.set(30, 60, 20);
  scene.add(sun);
  // Models come compressed in any of the ways the server accepts: meshopt, Draco, or KTX2 textures.
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder)
    .setDRACOLoader(new DRACOLoader().setDecoderPath('/vendor/three-addons/libs/draco/'))
    .setKTX2Loader(new KTX2Loader().setTranscoderPath('/vendor/three-addons/libs/basis/').detectSupport(renderer));
  const gltf = await loader.loadAsync(t.file, (e) => e.total && ($('progress').textContent = e.loaded < e.total
    ? `Loading the 3D model… ${Math.round((e.loaded / e.total) * 100)}%` : 'Preparing the 3D scene…'));
  model = gltf.scene;
  model.scale.setScalar((UNITS[t.placement?.units] || 1) * (t.placement?.scale || 1));
  scene.add(model);
  model.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(model);
  const size = box.getSize(new THREE.Vector3());
  const mid = box.getCenter(new THREE.Vector3());
  // Walk around the building and through it; the ground under it.
  t.bounds = { min: [box.min.x - 30, box.min.y, box.min.z - 30], max: [box.max.x + 30, box.max.y, box.max.z + 30] };
  t.eyeHeight = box.min.y + 1.6;
  const ground = new THREE.Mesh(new THREE.CircleGeometry(Math.max(200, size.length() * 3), 48), new THREE.MeshLambertMaterial({ color: 0xb9c4a5 }));
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = box.min.y - 0.02;
  scene.add(ground);
  // No spots set yet: start outside, looking at the building.
  if (!t.stations?.length) t.stations = [{ name: 'Outside', pos: [mid.x, box.min.y + 1.6, box.max.z + Math.max(size.x, size.z) * 0.8 + 5], look: [mid.x, mid.y, mid.z] }];
  const s = t.stations[0];
  view.pos.set(...s.pos);
  Object.assign(view, lookAtYawPitch(view.pos, new THREE.Vector3(...s.look)));
  renderChrome(lastBrand);
  markStation(s.name);
  if (EDIT) parent.postMessage({ type: 'tour-room', room: s.name }, location.origin);
  $('help').textContent = 'Drag to look around · W A S D or arrow keys to walk · double-click a spot to walk there';
}

// ---------- 360° photo tours ----------
let sphere = null;
let room = null;
const texLoader = new THREE.TextureLoader();
async function loadPano(t) {
  sphere = new THREE.Mesh(new THREE.SphereGeometry(50, 96, 48), new THREE.MeshBasicMaterial());
  sphere.geometry.scale(-1, 1, 1);
  scene.add(sphere);
  view.pos.set(0, 0, 0);
  await showRoom(t.rooms[0].name, true);
  $('help').textContent = 'Drag to look around · scroll to zoom · click the circles to move between rooms';
}

// A room photo's link can expire on a long visit: ask for the tour again (fresh links) and try once more.
async function loadRoom(r) {
  try {
    return await texLoader.loadAsync(r.file);
  } catch (e) {
    if (PREVIEW || !tour.id) throw e;
    const fresh = await api(`/api/tours/${tour.id}`);
    const again = fresh.rooms?.find((x) => x.name === r.name);
    if (!again) throw e;
    for (const x of fresh.rooms) { const mine = tour.rooms.find((y) => y.name === x.name); if (mine) mine.file = x.file; }
    return texLoader.loadAsync(again.file);
  }
}

async function showRoom(name, first = false) {
  const r = tour.rooms.find((x) => x.name === name);
  if (!r) return;
  seen.add(r.name);
  if (!first) $('fade').classList.add('on');
  const [tex] = await Promise.all([loadRoom(r), new Promise((ok) => setTimeout(ok, first ? 0 : 350))]).catch((e) => {
    $('fade').classList.remove('on');
    throw e;
  });
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  sphere.material.map?.dispose();
  sphere.material.map = tex;
  sphere.material.needsUpdate = true;
  room = r;
  view.yaw = deg(r.startYaw || 0);
  view.pitch = 0;
  view.fov = 72;
  markStation(r.name);
  buildHotspots();
  $('fade').classList.remove('on');
  if (EDIT) parent.postMessage({ type: 'tour-room', room: r.name }, location.origin);
}

// ---------- editing (staff preview) ----------
// A click (not a drag) on the photo tells the editor which direction it was: yaw and pitch in degrees, as hotspots use.
if (EDIT) {
  let down = null;
  canvas.addEventListener('pointerdown', (e) => (down = { x: e.clientX, y: e.clientY }));
  canvas.addEventListener('pointerup', (e) => {
    if (!down || tour?.kind !== 'pano' || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return;
    const r = canvas.getBoundingClientRect();
    raycaster.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
    const d = raycaster.ray.direction;
    const yaw = THREE.MathUtils.radToDeg(Math.atan2(-d.x, -d.z));
    const pitch = THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(d.y, -1, 1)));
    parent.postMessage({ type: 'tour-pick', room: room?.name, yaw: Math.round(yaw), pitch: Math.round(pitch) }, location.origin);
  });
  addEventListener('message', async (e) => {
    if (e.origin !== location.origin || e.source !== parent || !tour) return;
    const m = e.data || {};
    if (tour.kind === 'splat' || tour.kind === 'model') {
      // 3D scan or model: the editor names spots; "add a spot here" asks where the camera is and where it looks.
      if (m.type === 'tour-update' && Array.isArray(m.stations)) {
        tour.stations = m.stations;
        renderChrome(lastBrand);
      } else if (m.type === 'tour-show') {
        const st = tour.stations.find((x) => x.name === m.room);
        if (st) goTo(st);
      } else if (m.type === 'tour-ask-view') {
        const r2 = (v) => Math.round(v * 100) / 100;
        const dir = new THREE.Vector3(-Math.sin(view.yaw) * Math.cos(view.pitch), Math.sin(view.pitch), -Math.cos(view.yaw) * Math.cos(view.pitch));
        const pos = view.pos.toArray().map(r2);
        parent.postMessage({ type: 'tour-view', pos, look: view.pos.clone().addScaledVector(dir, 2).toArray().map(r2) }, location.origin);
      }
      return;
    }
    if (m.type === 'tour-update' && Array.isArray(m.rooms)) {
      const was = room;
      tour.rooms = m.rooms;
      renderChrome(lastBrand);
      const now = tour.rooms.find((x) => x.name === was?.name);
      if (!now || now.file !== was.file) await showRoom((now || tour.rooms[0]).name, !sphere.material.map);
      else { room = now; buildHotspots(); markStation(now.name); }
    } else if (m.type === 'tour-show') {
      await showRoom(m.room);
    } else if (m.type === 'tour-ask-view') {
      const y = THREE.MathUtils.radToDeg(Math.atan2(Math.sin(view.yaw), Math.cos(view.yaw)));
      parent.postMessage({ type: 'tour-view', room: room?.name, yaw: Math.round(y) }, location.origin);
    }
  });
}

function buildHotspots() {
  $('hotspots').innerHTML = (room?.hotspots || []).map((h, i) =>
    `<button class="t-hot" data-hot="${i}"><i>➜</i><span>${esc(h.label || h.to)}</span></button>`).join('');
  $('hotspots').querySelectorAll('[data-hot]').forEach((b) => (b.onclick = () => showRoom(room.hotspots[Number(b.dataset.hot)].to)));
}

const tmp = new THREE.Vector3();
function placeHotspots() {
  if (!room) return;
  const els = $('hotspots').children;
  room.hotspots.forEach((h, i) => {
    const y = deg(h.yaw), p = deg(h.pitch ?? -10);
    tmp.set(-Math.sin(y) * Math.cos(p), Math.sin(p), -Math.cos(y) * Math.cos(p)).multiplyScalar(10).project(camera);
    const el = els[i];
    const visible = tmp.z < 1 && Math.abs(tmp.x) < 1.1 && Math.abs(tmp.y) < 1.1;
    el.style.display = visible ? '' : 'none';
    if (visible) {
      el.style.left = `${((tmp.x + 1) / 2) * innerWidth}px`;
      el.style.top = `${((1 - tmp.y) / 2) * innerHeight}px`;
    }
  });
}

// ---------- page chrome ----------
function close() {
  if (inFrame) parent.postMessage({ type: 'tour-close' }, location.origin);
  else location.href = unit?.project ? `/?project=${encodeURIComponent(unit.project.id)}` : '/';
}
$('close').onclick = close;
if (PREVIEW) $('close').hidden = true; // the staff preview sits inside the editor
$('fullscreen').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {});
if (!document.fullscreenEnabled) $('fullscreen').hidden = true;

let unit = null;
let lastBrand = {};
function renderChrome(brand) {
  const t = tour;
  $('title').textContent = unit ? `${unitNoun(unit)} ${unit.number}` : t.title;
  $('sub').textContent = unit ? `${unit.project.name} · ${unit.project.location}` : brand.companyName;
  $('real').hidden = false;
  $('real').textContent = `● ${t.kind === 'splat' ? 'Real 3D capture' : t.kind === 'model' ? 'Architect\'s 3D model' : 'Real 360° photos'}`;
  $('real').title = t.capture;
  $('credit').textContent = t.credit || '';
  if (t.creditUrl) $('credit').href = t.creditUrl;
  else $('credit').removeAttribute('href');
  $('note').innerHTML = t.note ? esc(t.note) : '';
  const list = (t.kind === 'pano' ? t.rooms : t.stations) || [];
  // Rooms of a gated tour: named, locked, and a click asks for the sign-in.
  $('stations').innerHTML = list.map((s) => `<button class="t-btn" data-station="${esc(s.name)}">${esc(s.name)}</button>`).join('')
    + (t.locked || []).map((n) => `<button class="t-btn t-locked" data-locked aria-label="${esc(n)}: sign in to see it">🔒 ${esc(n)}</button>`).join('');
  $('stations').querySelectorAll('[data-station]').forEach((b) => (b.onclick = () =>
    t.kind === 'pano' ? showRoom(b.dataset.station) : goTo(t.stations.find((s) => s.name === b.dataset.station))));
  $('stations').querySelectorAll('[data-locked]').forEach((b) => (b.onclick = () => gateDialog()));
  if (!unit) return;
  const open = unit.status === 'available';
  $('cta').hidden = false;
  $('cta').innerHTML = `
    <div class="muted small">${esc(unit.size_label)}${unit.floor ? ` · floor ${unit.floor}` : ''}</div>
    <h2>${esc(unitNoun(unit))} ${esc(unit.number)}</h2>
    <div class="price">${esc(kes(unit.price))}</div>
    <div class="small muted">${unit.project.deposit_pct}% deposit · ${esc(unit.project.completion || '')}</div>
    ${tour.signedIn && tour.full ? `<button class="btn btn-ghost btn-sm" id="t-save">♡ Save this home</button>` : ''}
    ${open ? `<button class="btn btn-block" id="t-reserve">Reserve · ${esc(kes(unit.project.booking_fee))} booking fee</button>
      <button class="btn btn-ghost btn-block" id="t-visit">Book an in-person viewing</button>`
      : `<p class="small"><span class="badge b-${esc(unit.status)}">${esc(statusLabel(unit.status))}</span> This one is taken. Close the tour to pick another.</p>`}
    <div class="wysiwyg">${esc(t.kind === 'model'
      ? 'The architect’s 3D model: how the development is designed, before it is built. Finishes, colours and surroundings may differ.'
      : t.scope === 'unit'
      ? 'What you see is what you get: this is a scan of this exact apartment, not an artist’s impression. Finishes, fittings and views are as captured.'
      : `Scan of the ${t.title.toLowerCase()}, not an artist’s impression. ${unit.number} has the same layout and finishes; the floor and the view differ.`)}</div>`;
  const send = (action) => (inFrame ? parent.postMessage({ type: 'tour-action', action, unit: unit.id }, location.origin)
    : (location.href = `./?project=${encodeURIComponent(unit.project.id)}&unit=${encodeURIComponent(unit.id)}&action=${action}`));
  if ($('t-save')) $('t-save').onclick = async () => {
    try {
      await api('/api/me/saved', { method: 'POST', body: { unit: unit.id } });
      $('t-save').textContent = '♥ Saved to your account';
      $('t-save').disabled = true;
    } catch (e) { $('t-save').textContent = e.message; }
  };
  if (open) {
    $('t-reserve').onclick = () => send('reserve');
    $('t-visit').onclick = () => send('visit');
  }
}

// ---------- loop ----------
const timer = new THREE.Timer();
function resize() {
  renderer.setSize(innerWidth, innerHeight, false);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize);
resize();

renderer.setAnimationLoop(() => {
  timer.update();
  const dt = Math.min(timer.getDelta(), 0.1);
  if (walks()) {
    const speed = 1.4 * dt;
    let f = padMove, s = 0;
    if (keys.has('w') || keys.has('arrowup')) f += 1;
    if (keys.has('s') || keys.has('arrowdown')) f -= 1;
    if (keys.has('a')) s -= 1;
    if (keys.has('d')) s += 1;
    if (keys.has('arrowleft')) view.yaw += 1.6 * dt;
    if (keys.has('arrowright')) view.yaw -= 1.6 * dt;
    if (f || s) step(f * speed, s * speed);
    if (DEBUG && keys.has('q')) view.pos.y -= speed;
    if (DEBUG && keys.has('e')) view.pos.y += speed;
  } else if (tour?.kind === 'pano') {
    if (keys.has('arrowleft')) view.yaw += 1.2 * dt;
    if (keys.has('arrowright')) view.yaw -= 1.2 * dt;
  }
  if (glide) {
    const k = Math.min(1, (performance.now() - glide.t0) / glide.ms);
    const e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
    view.pos.lerpVectors(glide.from, glide.to, e);
    view.yaw = glide.yaw0 + (glide.yaw1 - glide.yaw0) * e;
    view.pitch = glide.p0 + (glide.p1 - glide.p0) * e;
    if (k === 1) glide = null;
  }
  applyView();
  placeHotspots();
  renderer.render(scene, camera);
  if (DEBUG) $('debug').textContent = `pos ${view.pos.toArray().map((v) => v.toFixed(2)).join(', ')}\nyaw ${THREE.MathUtils.radToDeg(view.yaw).toFixed(0)}° pitch ${THREE.MathUtils.radToDeg(view.pitch).toFixed(0)}°`;
});

// ---------- start ----------
(async () => {
  if (DEBUG) $('debug').hidden = false;
  const brand = await loadBrand();
  lastBrand = brand;
  if (unitId) unit = await api(`/api/units/${encodeURIComponent(unitId)}`);
  const id = tourId || unit?.tour;
  if (!/^[a-z0-9_-]+$/.test(id || '')) throw new Error('No walk-through for this listing yet');
  tour = PREVIEW
    ? { ...(await api(`/api/admin/captures/${id}`, { token: sessionStorage.getItem('kweli-staff') || '' })).manifest, full: true }
    : await api(`/api/tours/${id}`);
  // Back from Sign in with Clik with the box ticked before leaving: agree now, then load the full tour.
  if (!PREVIEW && !tour.full && tour.signedIn && sessionStorage.getItem(`kweli-tour-consent:${id}`) === '1') {
    sessionStorage.removeItem(`kweli-tour-consent:${id}`);
    await api(`/api/tours/${id}/unlock`, { method: 'POST', body: { consent: true } });
    tour = await api(`/api/tours/${id}`);
  }
  const posterOnly = !tour.full && ((tour.kind === 'pano' && !tour.rooms?.length) || (tour.kind !== 'pano' && !tour.file) || tour.gate === 'all');
  if (posterOnly) {
    document.title = `${tour.title} · walk-through`;
    renderChrome(brand);
    if (tour.preview) {
      const img = document.createElement('img');
      img.className = 't-poster';
      img.alt = tour.title;
      img.src = tour.preview;
      $('view').hidden = true;
      document.body.prepend(img);
    }
    $('loading').classList.add('done');
    gateDialog();
    return;
  }
  if (tour.kind === 'pano' && !tour.rooms?.length) throw new Error('Upload a 360° photo to see it here');
  if (tour.kind === 'splat' && !tour.file) throw new Error('The 3D scan is not ready yet');
  if (tour.kind === 'model' && !tour.file) throw new Error('The 3D model is not ready yet');
  document.title = `${tour.title} · walk-through`;
  renderChrome(brand);
  if (tour.kind === 'pano') $('progress').textContent = 'Loading the 360° photos…';
  await (tour.kind === 'splat' ? loadSplat(tour) : tour.kind === 'model' ? loadModel(tour) : loadPano(tour));
  $('loading').classList.add('done');
  window.__tourReady = true;
  if (!tour.full) gateBar();
  else if (tour.signedIn && !PREVIEW && tour.gate && tour.gate !== 'off') startBeats(id);
})().catch((e) => {
  $('progress').textContent = e.message;
  document.querySelector('.t-spinner')?.remove();
});

// ---------- the gate: a free preview, the full tour after a quick sign-in ----------
const seen = new Set();
function gateBar() {
  const bar = document.createElement('button');
  bar.className = 't-gatebar';
  bar.textContent = tour.locked?.length ? `See all ${tour.locked.length + 1} rooms: the full tour` : 'See the full tour';
  bar.onclick = gateDialog;
  document.body.append(bar);
}

function gateDialog() {
  const id = tour.id;
  const back = `${location.pathname}${location.search}`;
  const ways = tour.signIn || {};
  const consentText = `${tour.company || 'The company'} will see that you viewed this home and may call or text you about it. We don't share your number with anyone else. You can stop messages at any time from your account.`;
  document.querySelector('.t-gate')?.remove();
  const d = document.createElement('div');
  d.className = 't-gate';
  d.setAttribute('role', 'dialog');
  d.setAttribute('aria-modal', 'true');
  d.setAttribute('aria-labelledby', 'gate-h');
  d.innerHTML = `<div class="t-gate-box">
    <button class="t-gate-x" aria-label="Close">✕</button>
    <h2 id="gate-h">See the full tour</h2>
    ${tour.signedIn ? '<p>You are signed in. One more step:</p>' : '<p>Confirm your phone number to see every room.</p>'}
    <label class="t-consent"><input type="checkbox" id="g-ok"> <span>${esc(consentText)}</span></label>
    ${tour.signedIn ? '<button class="btn btn-block" id="g-unlock">Show me the full tour</button>' : `
      ${ways.clik ? '<button class="btn btn-block btn-clik" id="g-clik">Continue with Clik</button>' : ''}
      ${ways.code ? `<form id="g-phone" class="t-gate-form">
        ${ways.clik ? '<div class="t-or">or get a code by text</div>' : ''}
        <input name="name" placeholder="Your name" autocomplete="name" maxlength="120" required>
        <input name="phone" type="tel" inputmode="tel" placeholder="Phone, e.g. 0712 345 678" autocomplete="tel" required>
        <button class="btn btn-block">Text me a code</button></form>
        <form id="g-code" class="t-gate-form" hidden><input name="code" inputmode="numeric" autocomplete="one-time-code" placeholder="6-digit code" maxlength="6" required>
        <button class="btn btn-block">Sign in</button></form>` : ''}
      ${!ways.clik && !ways.code ? '<p class="small">Sign-in is not available on this site yet. Please call or WhatsApp the company.</p>' : ''}`}
    <p class="t-gate-msg" id="g-msg" role="status"></p></div>`;
  document.body.append(d);
  const msg = (t) => ($('g-msg').textContent = t);
  const ok = () => { if (!$('g-ok').checked) { msg('Please tick the box first.'); return false; } return true; };
  d.querySelector('.t-gate-x').onclick = () => d.remove();
  if ($('g-unlock')) $('g-unlock').onclick = async () => {
    if (!ok()) return;
    try { await api(`/api/tours/${id}/unlock`, { method: 'POST', body: { consent: true } }); location.reload(); } catch (e) { msg(e.message); }
  };
  if ($('g-clik')) $('g-clik').onclick = () => {
    if (!ok()) return;
    sessionStorage.setItem(`kweli-tour-consent:${id}`, '1');
    location.href = `./clik/auth/start?for=buyer&return=${encodeURIComponent(back)}`;
  };
  let who = null;
  if ($('g-phone')) $('g-phone').onsubmit = async (e) => {
    e.preventDefault();
    if (!ok()) return;
    who = Object.fromEntries(new FormData(e.target));
    try {
      const r = await api('/api/buyer/code', { method: 'POST', body: { phone: who.phone, consent: true } });
      $('g-phone').hidden = true;
      $('g-code').hidden = false;
      msg(r.demoCode ? `Demo: your code is ${r.demoCode}` : 'We sent you a code by text.');
      $('g-code').code.focus();
    } catch (err) { msg(err.message); }
  };
  if ($('g-code')) $('g-code').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/api/buyer/verify', { method: 'POST', body: { phone: who.phone, name: who.name, code: e.target.code.value, consent: true } });
      location.reload();
    } catch (err) { msg(err.message); }
  };
  $('g-ok').focus();
}

/** A signed-in buyer on the full tour: note the view on their lead, then how far they get every 30 s. */
async function startBeats(id) {
  let viewId;
  try { viewId = (await api(`/api/tours/${id}/view`, { method: 'POST', body: { unit: unitId || undefined } })).viewId; } catch { return; }
  if (!viewId) return;
  const t0 = Date.now();
  const beat = () => api(`/api/tours/${id}/progress`, { method: 'POST', body: { viewId, rooms: [...seen], seconds: Math.round((Date.now() - t0) / 1000) } }).catch(() => {});
  setInterval(() => document.visibilityState === 'visible' && beat(), 30000);
  addEventListener('pagehide', beat);
}

// For scripted demos and debugging.
window.tourApi = { goTo: (name) => goTo((tour.stations || []).find((s) => s.name === name)), showRoom, view };
