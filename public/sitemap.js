// The wizard's site map: find the site by name (or pasted coordinates / a maps link), drag the site pin,
// and turn the layout about that pin. Place names come from /api/platform/geocode (OpenStreetMap).
import { api, esc } from './common.js';
import { projector, rotateAbout } from './shapes.js';

/** Load Cesium once, only when a map is opened. */
export function loadCesium() {
  if (window.Cesium) return Promise.resolve(window.Cesium);
  if (loadCesium.p) return loadCesium.p;
  window.CESIUM_BASE_URL = '/cesium/';
  const css = document.createElement('link');
  css.rel = 'stylesheet';
  css.href = '/cesium/Widgets/widgets.css';
  document.head.append(css);
  loadCesium.p = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/cesium/Cesium.js';
    s.onload = () => resolve(window.Cesium);
    s.onerror = () => ((loadCesium.p = null), reject(new Error('Could not load the map')));
    document.head.append(s);
  });
  return loadCesium.p;
}

/** A satellite map in 2D, as both wizard maps use. */
export function newViewer(Cesium, mapEl) {
  const viewer = new Cesium.Viewer(mapEl, {
    baseLayer: Cesium.ImageryLayer.fromProviderAsync(Cesium.ArcGisMapServerImageryProvider.fromUrl('https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer')),
    sceneMode: Cesium.SceneMode.SCENE2D, mapProjection: new Cesium.WebMercatorProjection(),
    baseLayerPicker: false, geocoder: false, homeButton: false, sceneModePicker: false, navigationHelpButton: false,
    animation: false, timeline: false, fullscreenButton: false, infoBox: false, selectionIndicator: false,
  });
  viewer.cesiumWidget.screenSpaceEventHandler.removeInputAction(Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
  return viewer;
}

/**
 * Drags of things drawn on the map (the pin, a corner, a plot), handled before Cesium sees them, so the
 * map itself never pans (Cesium would otherwise pan, and keep drifting afterwards). startAt(pos) returns
 * { move(pos), end() } to take the press, or nothing to leave it to the map.
 */
export function dragOnMap(Cesium, viewer, startAt) {
  const canvas = viewer.scene.canvas;
  const posOf = (e) => {
    const r = canvas.getBoundingClientRect();
    return new Cesium.Cartesian2(e.clientX - r.left, e.clientY - r.top);
  };
  let active = null;
  const down = (e) => {
    if (e.button !== 0 || active) return;
    const d = startAt(posOf(e), e);
    if (!d) return;
    active = d;
    e.stopPropagation();
    e.preventDefault();
  };
  const move = (e) => {
    if (!active) return;
    e.stopPropagation();
    active.move(posOf(e));
  };
  const up = (e) => {
    if (!active) return;
    e.stopPropagation();
    const a = active;
    active = null;
    a.end();
  };
  viewer.container.addEventListener('pointerdown', down, true);
  window.addEventListener('pointermove', move, true);
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', up, true);
  return {
    posOf,
    active: () => Boolean(active),
    destroy() {
      viewer.container.removeEventListener('pointerdown', down, true);
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
    },
  };
}

export const reverseLookup = (lon, lat) => api(`/api/platform/reverse?lon=${encodeURIComponent(lon)}&lat=${encodeURIComponent(lat)}`);

/**
 * A search box: type a place, paste "-1.67, 36.84" or a Google Maps link, or drop one onto it.
 * onPick({ name, lon, lat, location, county }) when a result is chosen.
 */
export function placeSearch(el, { onPick }) {
  const id = `ps${Math.random().toString(36).slice(2, 8)}`;
  el.innerHTML = `<div class="placesearch">
      <label for="${id}">Find the site</label>
      <input id="${id}" type="search" autocomplete="off" role="combobox" aria-expanded="false" aria-controls="${id}-list" aria-autocomplete="list"
        placeholder="A place, road or estate, or paste coordinates or a Google Maps link" />
      <ul id="${id}-list" role="listbox" hidden></ul>
      <p class="hint" data-msg>Or drag the pin on the map. Dropping a maps link on the box works too.</p>
    </div>`;
  const input = el.querySelector('input');
  const list = el.querySelector('ul');
  const msg = el.querySelector('[data-msg]');
  let results = [];
  let active = -1;
  let timer;
  let seq = 0;
  const close = () => ((list.hidden = true), input.setAttribute('aria-expanded', 'false'), (active = -1));
  const show = () => {
    list.innerHTML = results.map((r, i) => `<li role="option" id="${id}-o${i}" data-i="${i}" aria-selected="${i === active}">
        <b>${esc(r.location || r.name.split(',')[0])}</b><span class="small muted">${esc(r.name)}</span></li>`).join('');
    list.hidden = !results.length;
    input.setAttribute('aria-expanded', String(!list.hidden));
    if (active >= 0) input.setAttribute('aria-activedescendant', `${id}-o${active}`);
    else input.removeAttribute('aria-activedescendant');
  };
  const pick = (r) => {
    if (!r) return;
    close();
    input.value = r.location || r.name;
    msg.textContent = r.name;
    onPick(r);
  };
  const find = async (now) => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 3) return ((results = []), close());
    timer = setTimeout(async () => {
      const mine = ++seq;
      msg.textContent = 'Looking…';
      try {
        const r = await api(`/api/platform/geocode?q=${encodeURIComponent(q)}`);
        if (mine !== seq) return;
        results = r;
        active = r.length ? 0 : -1;
        msg.textContent = r.length ? '' : 'Nothing found. Try a nearby town or road, or paste the coordinates.';
        // Coordinates or a link: there is only one answer, so take it.
        if (r.length === 1 && /\d\.\d+\s*[, ]\s*-?\d/.test(q)) return pick(r[0]);
        show();
      } catch (e) {
        if (mine === seq) msg.textContent = e.message;
      }
    }, now ? 0 : 450);
  };
  input.addEventListener('input', () => find(false));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!results.length) return;
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
      show();
    } else if (e.key === 'Enter') {
      if (!list.hidden && results[active]) pick(results[active]);
      else find(true);
    } else if (e.key === 'Escape') close();
    else return;
    e.preventDefault();
  });
  list.addEventListener('mousedown', (e) => {
    const li = e.target.closest('[data-i]');
    if (li) (e.preventDefault(), pick(results[li.dataset.i]));
  });
  input.addEventListener('blur', () => setTimeout(close, 150));
  input.addEventListener('drop', (e) => {
    const text = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain');
    if (!text) return;
    e.preventDefault();
    input.value = text.trim();
    find(true);
  });
  return { input, setText: (t) => (input.value = t) };
}

/**
 * The site pin (and a turn handle) on a Cesium viewer. The pin is the layout's first corner; turning
 * swings the layout about it. state = { lon, lat, rot }; onMove/onTurn fire when a drag ends,
 * onLive while dragging (to redraw a preview).
 */
export function sitePin(Cesium, viewer, { state, color = '#1f7a4d', turn = true, canGrab = () => true, onMove, onTurn, onLive = () => {} }) {
  const scene = viewer.scene;
  const C = (ll) => Cesium.Cartesian3.fromDegrees(ll[0], ll[1]);
  // The handle sits a fixed distance on screen from the pin, whatever the zoom.
  const reach = () => Math.max(8, Math.min(400, viewer.camera.positionCartographic.height * 0.08));
  const handleLL = () => {
    const p = projector(state.lat, state.lon);
    const [x, y] = rotateAbout([[reach(), 0]], [0, 0], state.rot)[0];
    return p.toLL([x, y]);
  };
  const shown = { turn };
  const pin = viewer.entities.add({
    position: new Cesium.CallbackProperty(() => C([state.lon, state.lat]), false),
    point: { pixelSize: 16, color: Cesium.Color.fromCssColorString(color), outlineColor: Cesium.Color.WHITE, outlineWidth: 3, disableDepthTestDistance: Number.POSITIVE_INFINITY },
    label: { text: 'Site pin', font: '600 12px system-ui', pixelOffset: new Cesium.Cartesian2(0, -22), fillColor: Cesium.Color.WHITE, outlineColor: Cesium.Color.BLACK,
      outlineWidth: 3, style: Cesium.LabelStyle.FILL_AND_OUTLINE },
    properties: { kind: 'pin', i: 0 },
  });
  // (An entity's own show can't follow a callback; its point, line and label can.)
  const showTurn = new Cesium.CallbackProperty(() => shown.turn, false);
  const arm = viewer.entities.add({
    polyline: { show: showTurn, positions: new Cesium.CallbackProperty(() => [C([state.lon, state.lat]), C(handleLL())], false), width: 2,
      material: new Cesium.PolylineDashMaterialProperty({ color: Cesium.Color.YELLOW }) },
  });
  const knob = viewer.entities.add({
    position: new Cesium.CallbackProperty(() => C(handleLL()), false),
    point: { show: showTurn, pixelSize: 13, color: Cesium.Color.YELLOW, outlineColor: Cesium.Color.BLACK, outlineWidth: 1, disableDepthTestDistance: Number.POSITIVE_INFINITY },
    label: { show: showTurn, text: new Cesium.CallbackProperty(() => `Turn ${Math.round(state.rot)}°`, false), font: '600 11px system-ui', pixelOffset: new Cesium.Cartesian2(0, -18),
      fillColor: Cesium.Color.YELLOW, outlineColor: Cesium.Color.BLACK, outlineWidth: 3, style: Cesium.LabelStyle.FILL_AND_OUTLINE },
    properties: { kind: 'knob', i: 0 },
  });
  const toLL = (pos) => {
    const cart = viewer.camera.pickEllipsoid(pos, scene.globe.ellipsoid);
    if (!cart) return null;
    const g = Cesium.Cartographic.fromCartesian(cart);
    return [+Cesium.Math.toDegrees(g.longitude).toFixed(6), +Cesium.Math.toDegrees(g.latitude).toFixed(6)];
  };
  // Grab by distance on screen (shapes drawn over the pin would win a pick).
  const near = (ll, pos, px) => {
    const s = Cesium.SceneTransforms.worldToWindowCoordinates(scene, C(ll));
    return s && Math.hypot(s.x - pos.x, s.y - pos.y) <= px;
  };
  /** 'pin' or 'knob' if the mouse is on one. */
  const handleAt = (pos) => (!canGrab() ? null : shown.turn && near(handleLL(), pos, 12) ? 'knob' : near([state.lon, state.lat], pos, 14) ? 'pin' : null);
  let drag = null;
  const drags = dragOnMap(Cesium, viewer, (pos) => {
    const k = handleAt(pos);
    if (!k) return null;
    drag = k;
    return {
      move(at) {
        const ll = toLL(at);
        if (!ll) return;
        if (drag === 'pin') [state.lon, state.lat] = ll;
        else {
          const [x, y] = projector(state.lat, state.lon).toXY(ll);
          state.rot = Math.round((Math.atan2(y, x) * 180) / Math.PI);
        }
        onLive(drag);
      },
      end() {
        const was = drag;
        drag = null;
        if (was === 'pin') onMove?.([state.lon, state.lat]);
        else onTurn?.(state.rot);
      },
    };
  });
  return {
    dragging: () => Boolean(drag),
    handleAt,
    showTurn: (on) => (shown.turn = on),
    destroy: () => (drags.destroy(), [pin, arm, knob].forEach((e) => viewer.entities.remove(e))),
  };
}

/**
 * The map under the wizard's location fields: satellite imagery, the site pin with its turn handle,
 * and the layout's outline (redrawn live while the pin is dragged or turned).
 */
export async function mountSiteMap({ mapEl, state, color, footprint, onMove, onTurn }) {
  const Cesium = await loadCesium();
  const viewer = newViewer(Cesium, mapEl);
  const C = (ll) => Cesium.Cartesian3.fromDegrees(ll[0], ll[1]);
  const goTo = ([lon, lat], h = 700) => viewer.camera.setView({ destination: Cesium.Cartesian3.fromDegrees(lon, lat, h) });
  goTo([state.lon, state.lat]);
  const fill = Cesium.Color.fromCssColorString(color);
  let drawn = [];
  // The last preview was made at fp.at = { lon, lat, rot }: move and turn it to where the pin is now.
  function draw() {
    for (const e of drawn) viewer.entities.remove(e);
    drawn = [];
    const fp = footprint();
    if (!fp) return;
    const from = projector(fp.at.lat, fp.at.lon);
    const to = projector(state.lat, state.lon);
    const move = (ring) => rotateAbout(ring.map(from.toXY), [0, 0], state.rot - fp.at.rot).map(to.toLL);
    for (const [ring, kind] of fp.rings) {
      if (ring.length < 3) continue;
      const pts = move(ring).map(C);
      const add = (e) => drawn.push(viewer.entities.add(e));
      const ents = kind === 'road'
        ? { polygon: { hierarchy: pts, height: 0, material: Cesium.Color.fromCssColorString('#d9c9a6').withAlpha(0.75) } }
        : kind === 'boundary'
          ? { polyline: { positions: [...pts, pts[0]], width: 2, material: new Cesium.PolylineDashMaterialProperty({ color: Cesium.Color.WHITE }) } }
          : [{ polygon: { hierarchy: pts, height: 0.2, material: fill.withAlpha(0.4) } },
            { polyline: { positions: [...pts, pts[0]], width: 1.5, material: Cesium.Color.WHITE } }];
      [ents].flat().forEach(add);
    }
  }
  const pin = sitePin(Cesium, viewer, { state, color, onMove, onTurn, onLive: draw });
  draw();
  return {
    refresh: draw,
    goTo,
    destroy: () => (pin.destroy(), viewer.destroy()),
  };
}
