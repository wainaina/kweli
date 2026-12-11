// The wizard's drawing tool: trace plot outlines, roads and the site boundary on satellite imagery.
// Corners snap to nearby corners and edges, so neighbouring plots share their boundary exactly.
// The server measures and checks every outline again (shapes.js); this only draws.
import { projector, area, open as openRing, bufferLine, selfIntersects, findOverlaps } from './shapes.js';

const SNAP_PX = 10;

/** Load Cesium (only when someone opens the drawing tool). */
function loadCesium() {
  if (window.Cesium) return Promise.resolve(window.Cesium);
  window.CESIUM_BASE_URL = '/cesium/';
  const css = document.createElement('link');
  css.rel = 'stylesheet';
  css.href = '/cesium/Widgets/widgets.css';
  document.head.append(css);
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/cesium/Cesium.js';
    s.onload = () => resolve(window.Cesium);
    s.onerror = () => reject(new Error('Could not load the map'));
    document.head.append(s);
  });
}

/** rect road polygon (from the layout tool) → { line, width } along its long side. */
export function roadFromRect(poly, pr) {
  const [a, b, c, d] = poly.map(pr.toXY);
  const mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  const ab = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const ad = Math.hypot(d[0] - a[0], d[1] - a[1]);
  const line = ab >= ad ? [mid(a, d), mid(b, c)] : [mid(a, b), mid(d, c)];
  return { line: line.map(pr.toLL), width: +Math.min(ab, ad).toFixed(1) };
}

/**
 * Mount the tool. value = { plots: [{ number, polygon, price, … }], roads: [{ line, width }], boundary: [] }
 * is edited in place; onChange() is called after every change.
 */
export async function mountDrawMap({ mapEl, toolsEl, listEl, center, value, color = '#1f7a4d', newPlot, showRents = () => false, onChange }) {
  const Cesium = await loadCesium();
  const viewer = new Cesium.Viewer(mapEl, {
    baseLayer: Cesium.ImageryLayer.fromProviderAsync(Cesium.ArcGisMapServerImageryProvider.fromUrl('https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer')),
    sceneMode: Cesium.SceneMode.SCENE2D, mapProjection: new Cesium.WebMercatorProjection(),
    baseLayerPicker: false, geocoder: false, homeButton: false, sceneModePicker: false, navigationHelpButton: false,
    animation: false, timeline: false, fullscreenButton: false, infoBox: false, selectionIndicator: false,
  });
  viewer.cesiumWidget.screenSpaceEventHandler.removeInputAction(Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
  const scene = viewer.scene;
  const goTo = ([lon, lat], h = 600) => viewer.camera.setView({ destination: Cesium.Cartesian3.fromDegrees(lon, lat, h) });
  goTo(center);

  const st = { mode: 'plot', pts: [], mouse: null, selected: null, drag: null, roadWidth: 9 };
  const pr = () => projector(center[1], center[0]);
  const C = (ll) => Cesium.Cartesian3.fromDegrees(ll[0], ll[1]);
  const fill = Cesium.Color.fromCssColorString(color);
  let shapes = [];

  // ---------- drawing what exists ----------
  function redraw() {
    for (const e of shapes) viewer.entities.remove(e);
    shapes = [];
    const add = (e) => shapes.push(viewer.entities.add(e));
    const p = pr();
    const xy = value.plots.map((pl) => pl.polygon.map(p.toXY));
    const bad = new Set(findOverlaps(xy).flat());
    xy.forEach((ring, i) => (selfIntersects(ring) ? bad.add(i) : null));
    if (value.boundary?.length) {
      add({ polyline: { positions: [...value.boundary, value.boundary[0]].map(C), width: 2, material: new Cesium.PolylineDashMaterialProperty({ color: Cesium.Color.WHITE }) },
        properties: { kind: 'boundary', i: 0 } });
    }
    value.roads.forEach((r, i) => {
      for (const piece of bufferLine(r.line.map(p.toXY), r.width)) {
        add({ polygon: { hierarchy: piece.map(p.toLL).map(C), height: 0, material: Cesium.Color.fromCssColorString('#d9c9a6').withAlpha(st.selected?.kind === 'road' && st.selected.i === i ? 0.95 : 0.75) },
          properties: { kind: 'road', i } });
      }
    });
    value.plots.forEach((pl, i) => {
      const sel = st.selected?.kind === 'plot' && st.selected.i === i;
      const col = bad.has(i) ? Cesium.Color.RED : fill;
      add({ polygon: { hierarchy: pl.polygon.map(C), height: 0.2, material: col.withAlpha(sel ? 0.6 : 0.4) }, properties: { kind: 'plot', i } });
      add({ polyline: { positions: [...pl.polygon, pl.polygon[0]].map(C), width: sel ? 3 : 1.5, material: sel ? Cesium.Color.YELLOW : Cesium.Color.WHITE }, properties: { kind: 'plot', i } });
      const c = pl.polygon.reduce((s, q) => [s[0] + q[0] / pl.polygon.length, s[1] + q[1] / pl.polygon.length], [0, 0]);
      add({ position: C(c), label: { text: pl.number, font: '600 12px system-ui', fillColor: Cesium.Color.WHITE, outlineColor: Cesium.Color.BLACK, outlineWidth: 3,
        style: Cesium.LabelStyle.FILL_AND_OUTLINE, distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 2500) }, properties: { kind: 'plot', i } });
      if (sel) pl.polygon.forEach((q) => add({ position: C(q), point: { pixelSize: 9, color: Cesium.Color.YELLOW, outlineColor: Cesium.Color.BLACK, outlineWidth: 1 } }));
    });
    renderList(bad);
  }

  // The shape being drawn, following the mouse.
  viewer.entities.add({
    polyline: {
      positions: new Cesium.CallbackProperty(() => {
        const pts = [...st.pts, ...(st.mouse ? [st.mouse] : [])];
        return pts.length > 1 ? pts.map(C) : [];
      }, false),
      width: 2, material: Cesium.Color.YELLOW,
    },
  });

  // ---------- picking with snapping ----------
  const screen = (ll) => Cesium.SceneTransforms.worldToWindowCoordinates(scene, C(ll));
  function pick(pos) {
    const cart = viewer.camera.pickEllipsoid(pos, scene.globe.ellipsoid);
    if (!cart) return null;
    const g = Cesium.Cartographic.fromCartesian(cart);
    let best = [+Cesium.Math.toDegrees(g.longitude).toFixed(7), +Cesium.Math.toDegrees(g.latitude).toFixed(7)];
    let bestD = SNAP_PX;
    const rings = [...value.plots.map((p) => p.polygon), ...(value.boundary?.length ? [value.boundary] : []), st.pts];
    // Corners first.
    for (const ring of rings) for (const q of ring) {
      const s = screen(q);
      if (!s) continue;
      const d = Math.hypot(s.x - pos.x, s.y - pos.y);
      if (d < bestD) (bestD = d), (best = q);
    }
    if (bestD < SNAP_PX) return best;
    // Then edges: the nearest point on a neighbour's side.
    for (const ring of rings.slice(0, -1)) {
      for (let i = 0; i < ring.length; i++) {
        const a = screen(ring[i]);
        const b = screen(ring[(i + 1) % ring.length]);
        if (!a || !b) continue;
        const L = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
        if (!L) continue;
        const t = Math.max(0, Math.min(1, ((pos.x - a.x) * (b.x - a.x) + (pos.y - a.y) * (b.y - a.y)) / L));
        const d = Math.hypot(a.x + t * (b.x - a.x) - pos.x, a.y + t * (b.y - a.y) - pos.y);
        if (d < bestD) {
          bestD = d;
          const [p, q] = [ring[i], ring[(i + 1) % ring.length]];
          best = [+(p[0] + t * (q[0] - p[0])).toFixed(7), +(p[1] + t * (q[1] - p[1])).toFixed(7)];
        }
      }
    }
    return best;
  }

  // ---------- finishing a shape ----------
  const dedupe = (pts) => pts.filter((q, i) => i === 0 || q[0] !== pts[i - 1][0] || q[1] !== pts[i - 1][1]);
  function finish() {
    const pts = dedupe(st.pts);
    st.pts = [];
    if (st.mode === 'road') {
      if (pts.length >= 2) value.roads.push({ line: pts, width: st.roadWidth });
    } else if (st.mode === 'rect') {
      if (pts.length === 3) value.plots.push({ ...newPlot(value.plots), polygon: rectFrom(pts) });
    } else {
      const ring = openRing(pts);
      if (ring.length < 3) return pts.length > 1 ? status('A shape needs at least 3 corners.') : undefined;
      if (st.mode === 'boundary') value.boundary = ring;
      else value.plots.push({ ...newPlot(value.plots), polygon: ring });
    }
    changed();
  }
  // Rectangle from three clicks: two corners along the frontage, then how deep it goes.
  function rectFrom([a, b, c]) {
    const p = pr();
    const [A, B, Cc] = [a, b, c].map(p.toXY);
    const [ux, uy] = [B[0] - A[0], B[1] - A[1]];
    const len = Math.hypot(ux, uy) || 1;
    const [nx, ny] = [-uy / len, ux / len];
    const depth = (Cc[0] - B[0]) * nx + (Cc[1] - B[1]) * ny;
    return [A, B, [B[0] + nx * depth, B[1] + ny * depth], [A[0] + nx * depth, A[1] + ny * depth]].map(p.toLL);
  }
  function changed() {
    redraw();
    onChange();
  }

  // ---------- mouse ----------
  const h = new Cesium.ScreenSpaceEventHandler(scene.canvas);
  const nearFirst = (pos) => {
    if (st.pts.length < 3) return false;
    const s = screen(st.pts[0]);
    return s && Math.hypot(s.x - pos.x, s.y - pos.y) < SNAP_PX;
  };
  mapEl.addEventListener('pointerdown', () => mapEl.focus({ preventScroll: true }));
  h.setInputAction((e) => {
    if (st.mode === 'select') {
      const hit = scene.pick(e.position);
      const k = hit?.id?.properties;
      st.selected = k ? { kind: k.kind.getValue(), i: k.i.getValue() } : null;
      redraw();
      return status(st.selected ? `Selected ${st.selected.kind === 'plot' ? `plot ${value.plots[st.selected.i].number}` : `the ${st.selected.kind}`}. Drag a yellow corner to move it, or press Delete.` : '');
    }
    if (st.mode !== 'road' && st.mode !== 'rect' && nearFirst(e.position)) return finish();
    const q = pick(e.position);
    if (!q) return;
    st.pts.push(q);
    if (st.mode === 'rect' && st.pts.length === 3) finish();
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  h.setInputAction(() => st.mode !== 'select' && finish(), Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
  h.setInputAction((e) => {
    if (st.drag) {
      const q = pick(e.endPosition);
      if (q) st.drag.ring[st.drag.j] = q, redraw();
      return;
    }
    st.mouse = st.mode === 'select' || !st.pts.length ? null : pick(e.endPosition);
  }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);
  // Drag a corner of the selected plot (or the boundary).
  h.setInputAction((e) => {
    if (st.mode !== 'select' || !st.selected || st.selected.kind === 'road') return;
    const ring = st.selected.kind === 'plot' ? value.plots[st.selected.i].polygon : value.boundary;
    const j = ring.findIndex((q) => {
      const s = screen(q);
      return s && Math.hypot(s.x - e.position.x, s.y - e.position.y) < SNAP_PX;
    });
    if (j < 0) return;
    st.drag = { ring, j };
    scene.screenSpaceCameraController.enableInputs = false;
  }, Cesium.ScreenSpaceEventType.LEFT_DOWN);
  h.setInputAction(() => {
    if (!st.drag) return;
    st.drag = null;
    scene.screenSpaceCameraController.enableInputs = true;
    changed();
  }, Cesium.ScreenSpaceEventType.LEFT_UP);

  // ---------- keyboard and tools ----------
  const HELP = {
    plot: 'Click each corner of a plot. Click the first corner again, double-click or press Enter to finish.',
    rect: 'Rectangle: click two corners along the road, then click how deep the plot goes.',
    road: 'Click along the middle of the road. Double-click or press Enter to finish.',
    boundary: 'Click each corner of the site boundary (optional). Finish on the first corner.',
    select: 'Click a shape to select it. Drag its yellow corners to adjust; Delete removes it.',
  };
  function status(msg) {
    toolsEl.querySelector('[data-status]').textContent = msg || HELP[st.mode];
  }
  toolsEl.innerHTML = `<div class="seg drawtools" role="radiogroup" aria-label="Drawing tool">
      ${Object.entries({ plot: 'Plot', rect: 'Rectangle plot', road: 'Road', boundary: 'Boundary', select: 'Select and adjust' }).map(([k, l]) =>
        `<label><input type="radio" name="drawmode" value="${k}" ${k === st.mode ? 'checked' : ''} /> ${l}</label>`).join('')}
      <label>Road width (m) <input type="number" min="2" max="60" step="0.5" value="${st.roadWidth}" data-width style="width:4.5rem" /></label>
    </div>
    <div class="row" style="gap:.4rem;flex-wrap:wrap">
      <button type="button" class="btn btn-ghost btn-sm" data-act="undo">Undo corner</button>
      <button type="button" class="btn btn-ghost btn-sm" data-act="finish">Finish shape</button>
      <button type="button" class="btn btn-ghost btn-sm" data-act="delete">Delete selected</button>
      <button type="button" class="btn btn-ghost btn-sm" data-act="center">Back to the site</button>
    </div>
    <p class="hint" data-status></p>`;
  toolsEl.querySelectorAll('[name=drawmode]').forEach((r) => (r.onchange = () => {
    st.mode = r.value;
    st.pts = [];
    st.mouse = null;
    if (st.mode !== 'select') st.selected = null;
    redraw();
    status();
  }));
  toolsEl.querySelector('[data-width]').oninput = (e) => (st.roadWidth = Math.min(60, Math.max(2, Number(e.target.value) || 9)));
  const del = () => {
    if (!st.selected) return;
    if (st.selected.kind === 'plot') value.plots.splice(st.selected.i, 1);
    else if (st.selected.kind === 'road') value.roads.splice(st.selected.i, 1);
    else value.boundary = [];
    st.selected = null;
    changed();
  };
  const ACT = { undo: () => st.pts.pop(), finish, delete: del, center: () => goTo(center) };
  toolsEl.querySelectorAll('[data-act]').forEach((b) => (b.onclick = () => ACT[b.dataset.act]()));
  mapEl.tabIndex = 0;
  mapEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') finish();
    else if (e.key === 'Escape') (st.pts = []), (st.mouse = null);
    else if (e.key === 'Backspace' && st.pts.length) st.pts.pop();
    else if (e.key === 'Delete' || e.key === 'Backspace') del();
    else return;
    e.preventDefault();
  });

  // ---------- the list of plots ----------
  function renderList(bad) {
    const p = pr();
    listEl.innerHTML = value.plots.length ? `<table class="small"><thead><tr><th>Plot</th><th class="num">Area</th><th>Price (KES)</th>
      ${showRents() ? '<th>Rent / month</th><th>Per night</th>' : ''}<th></th></tr></thead><tbody>
      ${value.plots.map((pl, i) => `<tr ${bad.has(i) ? 'class="bad"' : ''}>
        <td><input data-i="${i}" data-k="number" value="${pl.number}" style="width:6rem" aria-label="Plot number" /></td>
        <td class="num">${Math.round(area(pl.polygon.map(p.toXY)))} m²</td>
        <td><input data-i="${i}" data-k="price" type="number" value="${pl.price}" style="width:8rem" aria-label="Price" /></td>
        ${showRents() ? `<td><input data-i="${i}" data-k="rent_monthly" type="number" value="${pl.rent_monthly || ''}" style="width:6.5rem" aria-label="Rent a month" /></td>
        <td><input data-i="${i}" data-k="nightly_rate" type="number" value="${pl.nightly_rate || ''}" style="width:5.5rem" aria-label="Rate a night" /></td>` : ''}
        <td><button type="button" class="btn btn-ghost btn-sm" data-sel="${i}">Show</button></td></tr>`).join('')}</tbody></table>`
      : '<p class="hint">No plots yet. Pick "Plot" or "Rectangle plot" and click on the map.</p>';
    listEl.querySelectorAll('input[data-i]').forEach((el) => (el.onchange = () => {
      const pl = value.plots[el.dataset.i];
      pl[el.dataset.k] = el.type === 'number' ? (el.value === '' ? null : Number(el.value)) : el.value.trim();
      changed();
    }));
    listEl.querySelectorAll('[data-sel]').forEach((b) => (b.onclick = () => {
      const pl = value.plots[b.dataset.sel];
      st.mode = 'select';
      toolsEl.querySelector('[value=select]').checked = true;
      st.selected = { kind: 'plot', i: Number(b.dataset.sel) };
      const c = pl.polygon.reduce((s, q) => [s[0] + q[0] / pl.polygon.length, s[1] + q[1] / pl.polygon.length], [0, 0]);
      goTo(c, 250);
      redraw();
      status();
    }));
  }

  redraw();
  status();
  if (value.plots.length) {
    const all = value.plots.flatMap((p) => p.polygon);
    viewer.camera.setView({ destination: Cesium.Rectangle.fromDegrees(Math.min(...all.map((q) => q[0])) - 0.0004, Math.min(...all.map((q) => q[1])) - 0.0004,
      Math.max(...all.map((q) => q[0])) + 0.0004, Math.max(...all.map((q) => q[1])) + 0.0004) });
  }
  return { destroy: () => (h.destroy(), viewer.destroy()), goTo };
}
