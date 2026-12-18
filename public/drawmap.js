// The wizard's drawing tool: trace plot outlines, roads and the site boundary on satellite imagery.
// Corners snap to nearby corners and edges, so neighbouring plots share their boundary exactly.
// "Select and adjust" reshapes a plot: drag its corners or the whole plot, pull a side's midpoint to
// add a corner, right-click a corner to remove it, or type an exact area, side length or turn.
// "Move and turn all" drags the site pin (everything moves with it) or swings everything about it.
// The server measures and checks every outline again (shapes.js); this only draws.
import { esc } from './common.js';
import { confirmDialog } from './ui.js';
import { projector, area, centroid, open as openRing, bufferLine, selfIntersects, findOverlaps, reserveClashes, nearestOnRing,
  rotateAbout, translate, scaleToArea, sideLength, setSideLength, insertCorner, removeCorner } from './shapes.js';
import { loadCesium, newViewer, placeSearch, sitePin, dragOnMap } from './sitemap.js';

const SNAP_PX = 10;

/** The line made longer by d at both ends. */
function extendEnds(xy, d) {
  if (xy.length < 2) return xy;
  const out = xy.map((p) => [...p]);
  const push = (a, b, i) => {
    const L = Math.hypot(a[0] - b[0], a[1] - b[1]);
    if (L > 0) out[i] = [a[0] + ((a[0] - b[0]) / L) * d, a[1] + ((a[1] - b[1]) / L) * d];
  };
  push(xy[0], xy[1], 0);
  push(xy[xy.length - 1], xy[xy.length - 2], xy.length - 1);
  return out;
}

/** rect road polygon (from the layout tool) → { line, width } along its long side. */
export function roadFromRect(poly, pr) {
  const [a, b, c, d] = poly.map(pr.toXY);
  const mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  const ab = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const ad = Math.hypot(d[0] - a[0], d[1] - a[1]);
  const line = ab >= ad ? [mid(a, d), mid(b, c)] : [mid(a, b), mid(d, c)];
  // Laid-out roads run exactly to their ends (to the boundary, say): keep them that long.
  return { line: line.map(pr.toLL), width: +Math.min(ab, ad).toFixed(1) };
}

/**
 * Mount the tool. value = { plots: [{ number, polygon, price, … }], roads: [{ line, width, name, reserve, buildingLine }],
 * boundary: [], entrance: [lon, lat] | null } is edited in place; onChange() is called after every change.
 * site = { lon, lat } is the site pin, moved by the place search and "Move and turn all"; onSite(site, { picked })
 * reports it. roadsOnly: plots are shown but fixed (an estate already on sale): only roads, the boundary and the
 * entrance change.
 */
export async function mountDrawMap({ mapEl, toolsEl, listEl, searchEl, editEl, site, value, color = '#1f7a4d', newPlot, showRents = () => false, onChange, onSite = () => {}, roadsOnly = false }) {
  const Cesium = await loadCesium();
  const viewer = newViewer(Cesium, mapEl);
  const scene = viewer.scene;
  const goTo = ([lon, lat], h = 600) => viewer.camera.setView({ destination: Cesium.Cartesian3.fromDegrees(lon, lat, h) });
  goTo([site.lon, site.lat]);

  const st = { mode: roadsOnly ? 'road' : 'plot', pts: [], mouse: null, selected: null, roadWidth: 9 };
  const reserveOf = (r) => Math.max(r.width, Number(r.reserve) || r.width);
  const pr = () => projector(site.lat, site.lon);
  const C = (ll) => Cesium.Cartesian3.fromDegrees(ll[0], ll[1]);
  const fill = Cesium.Color.fromCssColorString(color);
  let shapes = [];

  // ---------- reshaping helpers, in local metres ----------
  const ringOf = (sel) => (sel?.kind === 'plot' ? value.plots[sel.i]?.polygon : sel?.kind === 'boundary' ? value.boundary : null);
  const setRing = (sel, ring) => (sel.kind === 'plot' ? (value.plots[sel.i].polygon = ring) : (value.boundary = ring));
  /** Apply fn (to local metres) to every plot, road and the boundary. */
  function transformAll(fn) {
    const p = pr();
    const t = (pts) => fn(pts.map(p.toXY)).map(p.toLL);
    value.plots.forEach((pl) => (pl.polygon = t(pl.polygon)));
    value.roads.forEach((r) => (r.line = t(r.line)));
    if (value.boundary?.length) value.boundary = t(value.boundary);
    if (value.entrance) value.entrance = t([value.entrance])[0];
  }
  /** Apply fn (to local metres) to one ring. */
  const reshape = (sel, fn) => {
    const p = pr();
    setRing(sel, fn(ringOf(sel).map(p.toXY)).map(p.toLL));
  };

  // ---------- drawing what exists ----------
  function redraw() {
    for (const e of shapes) viewer.entities.remove(e);
    shapes = [];
    const add = (e) => shapes.push(viewer.entities.add(e));
    const p = pr();
    const xy = value.plots.map((pl) => pl.polygon.map(p.toXY));
    const bad = new Set(findOverlaps(xy).flat());
    xy.forEach((ring, i) => (selfIntersects(ring) ? bad.add(i) : null));
    // Plots reaching into a road reserve show red too (the server refuses them).
    const roadsXY = value.roads.map((r) => ({ line: r.line.map(p.toXY), reserve: reserveOf(r) }));
    const onGround = xy.map((ring, i) => [ring, i]).filter(([, i]) => value.plots[i].floor == null);
    for (const [k] of reserveClashes(onGround.map(([ring]) => ring), roadsXY)) bad.add(onGround[k][1]);
    const selRing = st.mode === 'select' ? ringOf(st.selected) : null;
    if (value.boundary?.length) {
      add({ polyline: { positions: [...value.boundary, value.boundary[0]].map(C), width: 2,
        material: new Cesium.PolylineDashMaterialProperty({ color: st.selected?.kind === 'boundary' ? Cesium.Color.YELLOW : Cesium.Color.WHITE }) },
        properties: { kind: 'boundary', i: 0 } });
    }
    value.roads.forEach((r, i) => {
      const rxy = r.line.map(p.toXY);
      if (reserveOf(r) > r.width) {
        // The road reserve: a faint band plots must keep out of.
        // Drawn reaching half the reserve past each end, as the check measures it (round there; square here).
        for (const piece of bufferLine(extendEnds(rxy, reserveOf(r) / 2), reserveOf(r))) {
          add({ polygon: { hierarchy: piece.map(p.toLL).map(C), height: 0, material: Cesium.Color.fromCssColorString('#d9c9a6').withAlpha(0.25) }, properties: { kind: 'road', i } });
        }
      }
      for (const piece of bufferLine(rxy, r.width)) {
        add({ polygon: { hierarchy: piece.map(p.toLL).map(C), height: 0, material: Cesium.Color.fromCssColorString('#d9c9a6').withAlpha(st.selected?.kind === 'road' && st.selected.i === i ? 0.95 : 0.75) },
          properties: { kind: 'road', i } });
      }
      if (r.name) {
        const mid = Math.floor((r.line.length - 1) / 2);
        const at = p.toLL([(rxy[mid][0] + rxy[mid + 1][0]) / 2, (rxy[mid][1] + rxy[mid + 1][1]) / 2]);
        add({ position: C(at), label: { text: r.name, font: 'italic 600 12px system-ui', fillColor: Cesium.Color.fromCssColorString('#3b3326'), outlineColor: Cesium.Color.WHITE, outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE, distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 2500) }, properties: { kind: 'road', i } });
      }
    });
    if (value.entrance) {
      add({ position: C(value.entrance), point: { pixelSize: 12, color: Cesium.Color.fromCssColorString('#e8a33d'), outlineColor: Cesium.Color.BLACK, outlineWidth: 2, disableDepthTestDistance: Number.POSITIVE_INFINITY },
        label: { text: 'Entrance', font: '700 12px system-ui', pixelOffset: new Cesium.Cartesian2(0, -16), fillColor: Cesium.Color.WHITE, outlineColor: Cesium.Color.BLACK, outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE, disableDepthTestDistance: Number.POSITIVE_INFINITY }, properties: { kind: 'entrance', i: 0 } });
    }
    value.plots.forEach((pl, i) => {
      const sel = st.selected?.kind === 'plot' && st.selected.i === i;
      const col = bad.has(i) ? Cesium.Color.RED : roadsOnly ? Cesium.Color.GRAY : fill;
      add({ polygon: { hierarchy: pl.polygon.map(C), height: 0.2, material: col.withAlpha(sel ? 0.6 : 0.4) }, properties: { kind: 'plot', i } });
      add({ polyline: { positions: [...pl.polygon, pl.polygon[0]].map(C), width: sel ? 3 : 1.5, material: sel ? Cesium.Color.YELLOW : Cesium.Color.WHITE }, properties: { kind: 'plot', i } });
      const c = p.toLL(centroid(xy[i]));
      add({ position: C(c), label: { text: pl.number, font: '600 12px system-ui', fillColor: Cesium.Color.WHITE, outlineColor: Cesium.Color.BLACK, outlineWidth: 3,
        style: Cesium.LabelStyle.FILL_AND_OUTLINE, distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 2500) }, properties: { kind: 'plot', i } });
    });
    // The selected shape's handles: yellow corners, white side midpoints (pull one to add a corner), side lengths.
    if (selRing) {
      const rxy = selRing.map(p.toXY);
      selRing.forEach((q, j) => {
        add({ position: C(q), point: { pixelSize: 10, color: Cesium.Color.YELLOW, outlineColor: Cesium.Color.BLACK, outlineWidth: 1, disableDepthTestDistance: Number.POSITIVE_INFINITY },
          properties: { kind: 'corner', i: j } });
        const k = (j + 1) % selRing.length;
        const mid = p.toLL([(rxy[j][0] + rxy[k][0]) / 2, (rxy[j][1] + rxy[k][1]) / 2]);
        add({ position: C(mid), point: { pixelSize: 8, color: Cesium.Color.WHITE.withAlpha(0.9), outlineColor: Cesium.Color.BLACK, outlineWidth: 1, disableDepthTestDistance: Number.POSITIVE_INFINITY },
          label: { text: `${sideLength(rxy, j).toFixed(1)} m`, font: '600 11px system-ui', pixelOffset: new Cesium.Cartesian2(0, -14), fillColor: Cesium.Color.WHITE,
            outlineColor: Cesium.Color.BLACK, outlineWidth: 3, style: Cesium.LabelStyle.FILL_AND_OUTLINE, distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 1500) },
          properties: { kind: 'mid', i: j } });
      });
    }
    renderList(bad);
    renderEdit();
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

  // ---------- the site pin: "Move and turn all" drags it (everything follows) or swings everything about it ----------
  const pinState = { lon: site.lon, lat: site.lat, rot: 0 };
  let liveFrom = null;
  const pin = sitePin(Cesium, viewer, {
    state: pinState, color, turn: false,
    // Only "Move and turn all" moves the pin, so it never gets in the way of drawing corners near it.
    canGrab: () => st.mode === 'move',
    onLive: () => {
      if (st.mode !== 'move') return;
      // Apply only the change since the last frame.
      const from = liveFrom || { lon: site.lon, lat: site.lat, rot: 0 };
      const d = projector(from.lat, from.lon).toXY([pinState.lon, pinState.lat]);
      transformAll((pts) => rotateAbout(translate(pts, d), d, pinState.rot - from.rot));
      site.lon = pinState.lon;
      site.lat = pinState.lat;
      liveFrom = { ...pinState };
      redraw();
    },
    onMove: () => {
      site.lon = pinState.lon;
      site.lat = pinState.lat;
      liveFrom = null;
      onSite(site, { picked: false });
      changed();
    },
    onTurn: () => {
      liveFrom = null;
      pinState.rot = 0;
      changed();
    },
  });
  const syncPin = () => Object.assign(pinState, { lon: site.lon, lat: site.lat, rot: 0 });

  if (searchEl) {
    placeSearch(searchEl, {
      onPick: async (r) => {
        const has = value.plots.length || value.roads.length || value.boundary?.length;
        if (has && (await confirmDialog({ title: 'Move your drawing here too?', message: 'The plots, roads and boundary you have drawn move with the map to this place.', confirmLabel: 'Move them', cancelLabel: 'Leave them' }))) {
          const d = projector(site.lat, site.lon).toXY([r.lon, r.lat]);
          transformAll((pts) => translate(pts, d));
        }
        site.lon = r.lon;
        site.lat = r.lat;
        syncPin();
        goTo([r.lon, r.lat]);
        onSite(site, { picked: r });
        changed();
      },
    });
  }

  // ---------- picking with snapping ----------
  const screen = (ll) => Cesium.SceneTransforms.worldToWindowCoordinates(scene, C(ll));
  const ground = (pos) => {
    const cart = viewer.camera.pickEllipsoid(pos, scene.globe.ellipsoid);
    if (!cart) return null;
    const g = Cesium.Cartographic.fromCartesian(cart);
    return [+Cesium.Math.toDegrees(g.longitude).toFixed(7), +Cesium.Math.toDegrees(g.latitude).toFixed(7)];
  };
  /** The point under the mouse, snapped to a nearby corner or side (never to the ring being dragged). */
  function pick(pos, skip = null) {
    let best = ground(pos);
    if (!best) return null;
    let bestD = SNAP_PX;
    const rings = [...value.plots.map((p) => p.polygon), ...(value.boundary?.length ? [value.boundary] : []), st.pts].filter((r) => r !== skip);
    // Corners first.
    for (const ring of rings) for (const q of ring) {
      const s = screen(q);
      if (!s) continue;
      const d = Math.hypot(s.x - pos.x, s.y - pos.y);
      if (d < bestD) (bestD = d), (best = q);
    }
    if (bestD < SNAP_PX) return best;
    // Then edges: the nearest point on a neighbour's side.
    for (const ring of rings.filter((r) => r !== st.pts)) {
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
    return [...best];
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
    // The entrance follows a reshaped boundary (snapped back onto it), and goes when the boundary moves away.
    if (value.entrance && value.boundary?.length >= 3) {
      const p = pr();
      const near = nearestOnRing(p.toXY(value.entrance), value.boundary.map(p.toXY));
      value.entrance = near.distance <= 30 ? p.toLL(near.point) : null;
    }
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
  const picked = (pos) => scene.pick(pos)?.id?.properties;
  const HANDLES = new Set(['corner', 'mid', 'pin', 'knob']);
  mapEl.addEventListener('pointerdown', () => mapEl.focus({ preventScroll: true }));
  h.setInputAction((e) => {
    if (st.mode === 'move') return;
    if (st.mode === 'select') {
      const k = picked(e.position);
      const kind = k?.kind?.getValue();
      if (HANDLES.has(kind)) return; // pressed and dragged, handled below
      st.selected = kind ? { kind, i: k.i.getValue() } : null;
      redraw();
      return status(st.selected ? `Selected ${describe(st.selected)}. Drag a yellow corner, or the shape itself; pull a white midpoint to add a corner; right-click a corner to remove it.` : '');
    }
    if (pin.handleAt(e.position)) return;
    if (st.mode === 'entrance') {
      // The gate: put it on the boundary (the nearest point on it).
      const q = ground(e.position);
      if (!q) return;
      if (!value.boundary?.length) return status('Draw the site boundary first: the entrance sits on it.');
      const p = pr();
      const near = nearestOnRing(p.toXY(q), value.boundary.map(p.toXY));
      if (near.distance > 30) return status('Click on the site boundary, where the gate is.');
      value.entrance = p.toLL(near.point);
      return changed();
    }
    if (st.mode !== 'road' && st.mode !== 'rect' && nearFirst(e.position)) return finish();
    const q = pick(e.position);
    if (!q) return;
    st.pts.push(q);
    if (st.mode === 'rect' && st.pts.length === 3) finish();
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  h.setInputAction(() => st.mode !== 'select' && st.mode !== 'move' && finish(), Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
  h.setInputAction((e) => {
    st.mouse = st.mode === 'select' || st.mode === 'move' || !st.pts.length ? null : pick(e.endPosition);
  }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);
  // In "Select and adjust", press on a corner (drag it), a side's midpoint (add a corner there and drag it)
  // or the selected shape (move it). These drags are handled before Cesium sees them, so the map stays put.
  const drags = dragOnMap(Cesium, viewer, (pos) => {
    if (st.mode !== 'select' || !st.selected || st.selected.kind === 'road' || st.selected.kind === 'entrance' || (roadsOnly && st.selected.kind === 'plot')) return null;
    const k = picked(pos);
    const kind = k?.kind?.getValue();
    if (kind === 'mid' || kind === 'corner') {
      let j = k.i.getValue();
      if (kind === 'mid') reshape(st.selected, (xy) => insertCorner(xy, j++));
      const ring = ringOf(st.selected);
      return {
        move(at) {
          const q = pick(at, ring);
          if (q) (ring[j] = q), redraw();
        },
        end: changed,
      };
    }
    if (kind === st.selected.kind && (kind === 'boundary' || k.i.getValue() === st.selected.i)) {
      let from = ground(pos);
      if (!from) return null;
      return {
        move(at) {
          const now = ground(at);
          if (!now) return;
          const p = pr();
          const [a, b] = [p.toXY(from), p.toXY(now)];
          reshape(st.selected, (xy) => translate(xy, [b[0] - a[0], b[1] - a[1]]));
          from = now;
          redraw();
        },
        end: changed,
      };
    }
    return null;
  });
  // Right-click a corner of the selected shape to remove it.
  h.setInputAction((e) => {
    if (st.mode !== 'select' || !ringOf(st.selected)) return;
    const k = picked(e.position);
    if (k?.kind?.getValue() !== 'corner') return;
    if (ringOf(st.selected).length <= 3) return status('A shape needs at least 3 corners.');
    reshape(st.selected, (xy) => removeCorner(xy, k.i.getValue()));
    changed();
  }, Cesium.ScreenSpaceEventType.RIGHT_CLICK);
  mapEl.addEventListener('contextmenu', (e) => e.preventDefault());

  // ---------- keyboard and tools ----------
  const HELP = {
    plot: 'Click each corner of a plot. Click the first corner again, double-click or press Enter to finish.',
    rect: 'Rectangle: click two corners along the road, then click how deep the plot goes.',
    road: 'Click along the middle of the road. Double-click or press Enter to finish. Select it afterwards to name it.',
    entrance: 'Click on the site boundary where the gate is.',
    boundary: 'Click each corner of the site boundary (optional). Finish on the first corner.',
    select: roadsOnly ? 'Click a road to name it or set its reserve, or the boundary to reshape it. Plots stay as they are.'
      : 'Click a plot, road or the boundary to select it, then reshape it on the map or below.',
    move: 'Drag the site pin to move everything drawn, or drag the yellow handle to turn it all about the pin.',
  };
  const describe = (sel) => (sel.kind === 'plot' ? `plot ${value.plots[sel.i].number}` : `the ${sel.kind}`);
  function status(msg) {
    toolsEl.querySelector('[data-status]').textContent = msg || HELP[st.mode];
  }
  toolsEl.innerHTML = `<div class="seg drawtools" role="radiogroup" aria-label="Drawing tool">
      ${Object.entries(roadsOnly ? { road: 'Road', boundary: 'Boundary', entrance: 'Entrance', select: 'Select and adjust' }
        : { plot: 'Plot', rect: 'Rectangle plot', road: 'Road', boundary: 'Boundary', entrance: 'Entrance', select: 'Select and adjust', move: 'Move and turn all' }).map(([k, l]) =>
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
  const setMode = (m) => {
    st.mode = m;
    st.pts = [];
    st.mouse = null;
    if (m !== 'select') st.selected = null;
    toolsEl.querySelector(`[value=${m}]`).checked = true;
    pin.showTurn(m === 'move');
    redraw();
    status();
  };
  toolsEl.querySelectorAll('[name=drawmode]').forEach((r) => (r.onchange = () => setMode(r.value)));
  toolsEl.querySelector('[data-width]').oninput = (e) => (st.roadWidth = Math.min(60, Math.max(2, Number(e.target.value) || 9)));
  const del = () => {
    if (!st.selected) return;
    if (st.selected.kind === 'plot') {
      if (roadsOnly) return status('Plots on sale can\'t be deleted here.');
      value.plots.splice(st.selected.i, 1);
    } else if (st.selected.kind === 'road') value.roads.splice(st.selected.i, 1);
    else if (st.selected.kind === 'entrance') value.entrance = null;
    else value.boundary = [];
    st.selected = null;
    changed();
  };
  const ACT = { undo: () => st.pts.pop(), finish, delete: del, center: () => goTo([site.lon, site.lat]) };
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

  // ---------- the selected shape's exact sizes ----------
  function renderEdit() {
    if (!editEl) return;
    const sel = st.mode === 'select' ? st.selected : null;
    if (sel?.kind === 'entrance') return void (editEl.innerHTML = '<div class="shapeedit"><b>Entrance</b> <span class="hint">Delete it, or pick "Entrance" and click elsewhere on the boundary to move it.</span></div>');
    if (!sel || (sel.kind !== 'road' && !ringOf(sel)?.length)) return void (editEl.innerHTML = '');
    if (sel.kind === 'road') {
      const r = value.roads[sel.i];
      editEl.innerHTML = `<div class="shapeedit"><div class="row" style="gap:1rem;flex-wrap:wrap;align-items:end"><b>Road</b>
        <label>Name <input value="${esc(r.name || '')}" maxlength="60" data-rn placeholder="Acacia Close" style="width:12rem" /></label>
        <label>Width (m) <input type="number" min="2" max="60" step="0.5" value="${r.width}" data-rw style="width:5rem" /></label>
        <label>Road reserve (m) <input type="number" min="2" max="100" step="0.5" value="${reserveOf(r)}" data-rr style="width:5rem" /></label>
        <label>Building line (m) <input type="number" min="0" max="30" step="0.5" value="${r.buildingLine || 0}" data-rb style="width:5rem" /></label></div>
        <p class="hint">The road reserve is the full width kept for the road (at least the road itself); plots must stay out of it. The building line is how far back from the reserve a house must stand: buyers see it on the plot.</p></div>`;
      editEl.querySelector('[data-rn]').onchange = (e) => ((r.name = e.target.value.trim().slice(0, 60)), changed());
      editEl.querySelector('[data-rw]').onchange = (e) => ((r.width = Math.min(60, Math.max(2, Number(e.target.value) || r.width))), (r.reserve = Math.max(r.width, Number(r.reserve) || 0) || undefined), changed());
      editEl.querySelector('[data-rr]').onchange = (e) => ((r.reserve = Math.min(100, Math.max(r.width, Number(e.target.value) || r.width))), changed());
      editEl.querySelector('[data-rb]').onchange = (e) => ((r.buildingLine = Math.min(30, Math.max(0, Number(e.target.value) || 0))), changed());
      return;
    }
    if (roadsOnly && sel.kind === 'plot') return void (editEl.innerHTML = `<div class="shapeedit"><b>${esc(describe(sel))}</b> <span class="hint">Plots on sale stay as they are here: change them from Stock.</span></div>`);
    const xy = ringOf(sel).map(pr().toXY);
    const name = describe(sel);
    editEl.innerHTML = `<div class="shapeedit">
        <div class="row" style="gap:1rem;flex-wrap:wrap;align-items:end">
          <b>${esc(name[0].toUpperCase() + name.slice(1))}</b>
          <label>Area (m²) <input type="number" min="1" step="1" value="${Math.round(area(xy))}" data-area style="width:7rem" /></label>
          <span class="turnby">Turn it
            <button type="button" class="btn btn-ghost btn-sm" data-turn="15" aria-label="Turn 15 degrees anticlockwise">↺ 15°</button>
            <button type="button" class="btn btn-ghost btn-sm" data-turn="1" aria-label="Turn 1 degree anticlockwise">↺ 1°</button>
            <button type="button" class="btn btn-ghost btn-sm" data-turn="-1" aria-label="Turn 1 degree clockwise">↻ 1°</button>
            <button type="button" class="btn btn-ghost btn-sm" data-turn="-15" aria-label="Turn 15 degrees clockwise">↻ 15°</button></span>
        </div>
        <div class="sides">${xy.map((_, j) => `<label>Side ${j + 1} (m) <input type="number" min="0.5" step="0.1" value="${sideLength(xy, j).toFixed(1)}" data-side="${j}" /></label>`).join('')}</div>
        <p class="hint">A new area keeps the shape and grows or shrinks it about its middle. A side's length moves its far corner${xy.length === 4 ? ', and keeps a four-cornered plot\'s opposite sides parallel' : ''}.</p>
      </div>`;
    editEl.querySelector('[data-area]').onchange = (e) => {
      const t = Number(e.target.value);
      if (t > 0) (reshape(sel, (r) => scaleToArea(r, t)), changed());
    };
    editEl.querySelectorAll('[data-turn]').forEach((b) => (b.onclick = () => (reshape(sel, (r) => rotateAbout(r, centroid(r), Number(b.dataset.turn))), changed())));
    editEl.querySelectorAll('[data-side]').forEach((el) => (el.onchange = () => {
      const m = Number(el.value);
      if (m > 0) (reshape(sel, (r) => setSideLength(r, Number(el.dataset.side), m)), changed());
    }));
  }

  // ---------- the list of plots ----------
  function renderList(bad) {
    const p = pr();
    if (roadsOnly) {
      listEl.innerHTML = bad.size ? `<p class="hint" style="color:var(--negative)">Red plots reach into a road reserve: narrow the reserve or move the road.</p>` : '';
      return;
    }
    listEl.innerHTML = value.plots.length ? `<table class="small"><thead><tr><th>Plot</th><th class="num">Area (m²)</th><th>Price (KES)</th>
      ${showRents() ? '<th>Rent / month</th><th>Per night</th>' : ''}<th></th></tr></thead><tbody>
      ${value.plots.map((pl, i) => `<tr ${bad.has(i) ? 'class="bad"' : ''}>
        <td><input data-i="${i}" data-k="number" value="${esc(pl.number)}" style="width:6rem" aria-label="Plot number" /></td>
        <td class="num"><input data-i="${i}" data-k="area" type="number" min="1" value="${Math.round(area(pl.polygon.map(p.toXY)))}" style="width:6rem" aria-label="Area in square metres" /></td>
        <td><input data-i="${i}" data-k="price" type="number" value="${pl.price}" style="width:8rem" aria-label="Price" /></td>
        ${showRents() ? `<td><input data-i="${i}" data-k="rent_monthly" type="number" value="${pl.rent_monthly || ''}" style="width:6.5rem" aria-label="Rent a month" /></td>
        <td><input data-i="${i}" data-k="nightly_rate" type="number" value="${pl.nightly_rate || ''}" style="width:5.5rem" aria-label="Rate a night" /></td>` : ''}
        <td><button type="button" class="btn btn-ghost btn-sm" data-sel="${i}">Adjust</button></td></tr>`).join('')}</tbody></table>`
      : '<p class="hint">No plots yet. Pick "Plot" or "Rectangle plot" and click on the map.</p>';
    listEl.querySelectorAll('input[data-i]').forEach((el) => (el.onchange = () => {
      const i = Number(el.dataset.i);
      const pl = value.plots[i];
      if (el.dataset.k === 'area') {
        const t = Number(el.value);
        if (t > 0) reshape({ kind: 'plot', i }, (r) => scaleToArea(r, t));
      } else pl[el.dataset.k] = el.type === 'number' ? (el.value === '' ? null : Number(el.value)) : el.value.trim();
      changed();
    }));
    listEl.querySelectorAll('[data-sel]').forEach((b) => (b.onclick = () => {
      const i = Number(b.dataset.sel);
      setMode('select');
      st.selected = { kind: 'plot', i };
      goTo(pr().toLL(centroid(value.plots[i].polygon.map(pr().toXY))), 250);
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
  return {
    destroy: () => (drags.destroy(), h.destroy(), pin.destroy(), viewer.destroy()),
    goTo,
    /** The site moved (typed coordinates): move the pin, not the shapes. */
    setSite: ([lon, lat]) => ((site.lon = lon), (site.lat = lat), syncPin(), goTo([lon, lat]), redraw()),
  };
}
