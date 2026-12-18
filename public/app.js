import { api, esc, kes, abroad, date, planLabel, statusLabel, loadBrand, toast, paymentPrompt } from './common.js';
import { remember, cameFrom } from './campaign.js';
import { projector, facingRoad, open as openRing } from './shapes.js';

remember();

// Share: the listing's own page (made for WhatsApp and social previews), with the phone's share sheet when there is one.
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-share]');
  if (!b) return;
  const url = location.origin + b.dataset.share;
  if (navigator.share) return navigator.share({ title: b.dataset.title, url }).catch(() => {});
  try {
    await navigator.clipboard.writeText(url);
    toast('Link copied: paste it into WhatsApp or a post', 'ok');
  } catch {
    prompt('Copy this link', url);
  }
});

const Cesium = window.Cesium;
// Availability colours on the map come from tokens.css (--map-*), the same ones the legend shows.
const token = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const STATUS_COLOR = Object.fromEntries([['available', '--map-available'], ['reserved', '--map-reserved'], ['sold', '--map-sold'], ['let', '--map-let'], ['not_for_sale', '--map-off']]
  .map(([k, v]) => [k, Cesium.Color.fromCssColorString(token(v) || '#9aa5a0')]));
const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const EMBED = params.get('embed') === '1';
if (EMBED) document.body.classList.add('embed');
const state = { brand: null, projects: [], project: null, plot: null, months: null, entities: [], quote: null, floorCut: null };
// A single apartment listed on its own has no stacking plan: it stands as one block, like a house.
const isApt = (p = state.project) => p?.kind === 'apartments' && !p?.single;
// Ground level under the current project. 0 on the plain globe; with Google's 3D city tiles the
// ground is at its real height above the ellipsoid (about 1,700 m in Nairobi), sampled on open.
const H = (h) => h + (state.ground || 0);
// Draped shapes follow the real ground (the 3D city mesh, or the globe) instead of sitting at one flat height.
const DRAPE = Cesium.ClassificationType.BOTH;
// Houses and commercial units stand as simple blocks on their lots (one row along a road).
const isRow = (p = state.project) => p?.kind === 'houses' || p?.kind === 'commercial' || (p?.single && p.kind !== 'land');
const UNIT_NOUN = { house: 'House', shop: 'Shop', office: 'Office', warehouse: 'Warehouse', apartment: 'Apartment' };
const noun = (p = state.project, plot = state.plot) =>
  UNIT_NOUN[plot?.property_type] || (isApt(p) ? 'Apartment' : p?.kind === 'houses' ? 'House' : p?.kind === 'commercial' ? 'Unit' : 'Plot');
const visitWord = (p = state.project) => (p?.kind && p.kind !== 'land' ? 'viewing' : 'site visit');
// Which Clik button a listing gets: Commit (buy land or a property), Rent (long let) or Book (by the night).
const CLIK_BUTTON = {
  commit: ['Commit with Clik', 'Make it a deal on Clik: the price, deposit and installments, the official search and every step to the title, in one place.'],
  rent: ['Rent with Clik', 'Make it a lease on Clik: the rent, the deposit and how you get it back, and the notice terms, in one place.'],
  book: ['Book with Clik', 'Book your nights on Clik and pay there; the house is ready when you arrive.'],
};
const demo = () => (state.brand.mpesaDemo ? ' (demo)' : '');

/** Reserve, from the walk-through or a link: Clik where it has a link, else M-Pesa where allowed, else contact. */
function reserve(plot) {
  const link = state.brand.clik?.[plot.id];
  // Point at the Clik button (opening it here may be blocked: a page load is not a click).
  if (link?.url) {
    $('clikbtn')?.scrollIntoView({ block: 'center' });
    $('clikbtn')?.focus();
    return;
  }
  if (state.brand.mpesaPay) return openReserveForm();
  document.querySelector('#drawer .row a[href^="tel:"], #drawer .row a[href*="wa.me"]')?.focus();
}

/** No Clik link and no M-Pesa: the buyer reserves by calling or messaging the company. */
function contactToReserve() {
  const b = state.brand;
  const tel = String(b.phone || '').replace(/[^\d+]/g, ''), wa = String(b.whatsapp || '').replace(/\D/g, '');
  if (!tel && !wa) return '<p class="small muted" style="margin-top:.8rem">To reserve, book a visit below and the team will call you.</p>';
  return `<div class="row" style="gap:.4rem;margin-top:.8rem">
    ${tel ? `<a class="btn" style="flex:1" href="tel:${esc(tel)}">Call us to reserve</a>` : ''}
    ${wa ? `<a class="btn btn-ghost" style="flex:1" href="https://wa.me/${esc(wa)}" target="_blank" rel="noopener">WhatsApp us</a>` : ''}</div>`;
}

function clikButton(plot) {
  const link = state.brand.clik?.[plot.id];
  if (!link?.url) return '';
  const [label, blurb] = CLIK_BUTTON[link.action] || CLIK_BUTTON.commit;
  return `<div class="clik-commit">
        <a class="btn btn-block btn-clik" id="clikbtn" href="${esc(link.url)}" target="_blank" rel="noopener">${esc(label)}</a>
        <p class="small muted">${esc(blurb)}</p>
        ${state.brand.signInWithClik ? '<p class="xs muted">Then follow every step in <a href="./account.html">My account</a> with Sign in with Clik.</p>' : ''}</div>`;
}

// ---------- map ----------
const viewer = new Cesium.Viewer('map', {
  baseLayer: Cesium.ImageryLayer.fromProviderAsync(
    Cesium.ArcGisMapServerImageryProvider.fromUrl('https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer'),
  ),
  baseLayerPicker: false, geocoder: false, homeButton: false, sceneModePicker: false, navigationHelpButton: false,
  animation: false, timeline: false, fullscreenButton: false, infoBox: false, selectionIndicator: false,
});
viewer.scene.globe.depthTestAgainstTerrain = false;
viewer.scene.screenSpaceCameraController.minimumZoomDistance = 40;
const HOME = Cesium.Cartesian3.fromDegrees(37.0, -0.85, 330000);
viewer.camera.setView({ destination: HOME });

const flat = (poly) => poly.flat();
const centroid = (poly) => [poly.reduce((s, p) => s + p[0], 0) / poly.length, poly.reduce((s, p) => s + p[1], 0) / poly.length];

function clearEstate() {
  state.entities.forEach((e) => viewer.entities.remove(e));
  state.entities = [];
  state.massing = [];
  if (state.siteModel) viewer.scene.primitives.remove(state.siteModel);
  state.siteModel = null;
  state.modelLoad = null; // a load still in flight is dropped when it lands
  state.modelFor = null;
  state.city3d?.clippingPolygons?.removeAll();
}

/** Cut the real 3D city away inside a site, so a building that replaces what stands there today is not mixed with it. */
function clearSite(boundary) {
  const tiles = state.city3d;
  if (!tiles) return;
  if (!tiles.clippingPolygons) tiles.clippingPolygons = new Cesium.ClippingPolygonCollection();
  tiles.clippingPolygons.removeAll();
  tiles.clippingPolygons.add(new Cesium.ClippingPolygon({ positions: Cesium.Cartesian3.fromDegreesArray(flat(boundary)) }));
}

/** Frame every project, so their names don't pile up on one spot. */
function homeView(duration = 2) {
  const pts = state.projects.map((p) => Cesium.Cartesian3.fromDegrees(p.center_lon, p.center_lat));
  if (!pts.length) return viewer.camera.flyTo({ destination: HOME, duration });
  const bs = Cesium.BoundingSphere.fromPoints(pts);
  bs.radius = Math.max(bs.radius, 2500);
  viewer.camera.flyToBoundingSphere(bs, { offset: new Cesium.HeadingPitchRange(0, Cesium.Math.toRadians(-62), bs.radius * 9), duration });
}

function drawOverview() {
  clearEstate();
  // West of the middle: label to the left; east: to the right. Neighbours then point away from each other.
  const mid = state.projects.reduce((s, p) => s + p.center_lon, 0) / (state.projects.length || 1);
  const byLat = [...state.projects].sort((a, b) => b.center_lat - a.center_lat).map((p) => p.id);
  for (const p of state.projects) {
    const left = p.center_lon < mid;
    // Close neighbours: alternate the label above and below the pin.
    const near = state.projects.some((o) => o !== p && Math.hypot(o.center_lon - p.center_lon, o.center_lat - p.center_lat) < 0.012);
    const dy = near ? (byLat.indexOf(p.id) % 2 ? 11 : -11) : 0;
    state.entities.push(
      viewer.entities.add({
        position: Cesium.Cartesian3.fromDegrees(p.center_lon, p.center_lat),
        point: { pixelSize: 14, color: Cesium.Color.fromCssColorString(state.brand.primaryColor), outlineColor: Cesium.Color.WHITE, outlineWidth: 3 },
        label: {
          text: p.name, font: '600 13px system-ui', fillColor: Cesium.Color.WHITE,
          showBackground: true, backgroundColor: Cesium.Color.fromCssColorString('#17201bcc'), pixelOffset: new Cesium.Cartesian2(left ? -14 : 14, dy), horizontalOrigin: left ? Cesium.HorizontalOrigin.RIGHT : Cesium.HorizontalOrigin.LEFT,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
        properties: { projectId: p.id },
      }),
    );
  }
}

function plotStyle(plot) {
  const selected = state.plot?.id === plot.id;
  // Over the architect's model the units are a light wash of their status colour, so the model shows through.
  if (state.siteModel) {
    return {
      material: STATUS_COLOR[plot.status].withAlpha(selected ? 0.55 : 0.22),
      outlineColor: selected ? Cesium.Color.WHITE : Cesium.Color.BLACK.withAlpha(0.2),
      outlineWidth: selected ? 4 : 1,
      show: plot.floor == null || state.floorCut == null || plot.floor <= state.floorCut,
    };
  }
  if (plot.floor != null) {
    return {
      material: STATUS_COLOR[plot.status].withAlpha(selected ? 0.95 : 0.6),
      outlineColor: selected ? Cesium.Color.WHITE : Cesium.Color.BLACK.withAlpha(0.35),
      show: state.floorCut == null || plot.floor <= state.floorCut,
    };
  }
  return {
    material: STATUS_COLOR[plot.status].withAlpha(selected ? 0.8 : 0.5),
    outlineColor: selected ? Cesium.Color.WHITE : Cesium.Color.BLACK.withAlpha(0.55),
    outlineWidth: selected ? 4 : 1.5,
  };
}

// ---------- apartment block ----------
const unitBase = (b, u) => b.podiumHeight + (u.floor - 1) * b.floorHeight;
const unitLetter = (u) => u.number.replace(/^\d+/, '');

function drawBuilding(project, fly = true) {
  const b = project.building;
  const add = (e) => (state.entities.push(viewer.entities.add(e)), state.entities.at(-1));
  // The building replaces whatever stands on the site today: cut that out of the 3D city and lay a level site.
  clearSite(project.boundary);
  const rise = Math.max(0, (state.groundTop ?? state.ground) - state.ground); // ground rise across the site
  add({ polygon: { hierarchy: Cesium.Cartesian3.fromDegreesArray(flat(project.boundary)), material: Cesium.Color.fromCssColorString('#6f9a5e'), height: H(0) } });
  for (const road of project.roads)
    add({ polygon: { hierarchy: Cesium.Cartesian3.fromDegreesArray(flat(road)), material: Cesium.Color.fromCssColorString('#4a4e4c'), height: H(0.05) } });
  add({
    wall: {
      positions: Cesium.Cartesian3.fromDegreesArray(flat([...project.boundary, project.boundary[0]])),
      minimumHeights: Array(project.boundary.length + 1).fill(H(-1)), maximumHeights: Array(project.boundary.length + 1).fill(H(rise + 2.2)),
      material: Cesium.Color.fromCssColorString('#e8e4dc'),
    },
  });
  const top = b.podiumHeight + b.floors * b.floorHeight;
  state.massing = [];
  state.massing.push(add({ polygon: { hierarchy: Cesium.Cartesian3.fromDegreesArray(flat(b.footprint)), height: H(0), extrudedHeight: H(b.podiumHeight - 0.2),
    material: Cesium.Color.fromCssColorString('#6d7a82').withAlpha(0.9), outline: true, outlineColor: Cesium.Color.WHITE.withAlpha(0.5) } }));
  state.massing.push(add({ polygon: { hierarchy: Cesium.Cartesian3.fromDegreesArray(flat(b.core)), height: H(b.podiumHeight), extrudedHeight: H(top + 3),
    material: Cesium.Color.fromCssColorString('#d8d4cc').withAlpha(0.95), outline: true, outlineColor: Cesium.Color.BLACK.withAlpha(0.3) } }));
  state.roof = add({ polygon: { hierarchy: Cesium.Cartesian3.fromDegreesArray(flat(b.footprint)), height: H(top), extrudedHeight: H(top + 0.5),
    material: Cesium.Color.fromCssColorString('#cfcac0').withAlpha(0.95) } });
  for (const u of project.plots) {
    const base = unitBase(b, u);
    const s = plotStyle(u);
    u.entity = add({
      polygon: { hierarchy: Cesium.Cartesian3.fromDegreesArray(flat(u.polygon)), height: H(base), extrudedHeight: H(base + b.floorHeight - 0.35),
        material: s.material, outline: true, outlineColor: s.outlineColor },
      show: s.show, properties: { plotId: u.id },
    });
  }
  state.unitLabel = add({
    position: Cesium.Cartesian3.fromDegrees(project.center_lon, project.center_lat, 0),
    label: { text: '', font: '700 14px system-ui', fillColor: Cesium.Color.WHITE, showBackground: true, backgroundColor: Cesium.Color.fromCssColorString('#17201bdd'),
      pixelOffset: new Cesium.Cartesian2(0, -18), disableDepthTestDistance: Number.POSITIVE_INFINITY },
    show: false,
  });
  if (fly) flyToBuilding(project);
}

function flyToBuilding(project, ms = 2.2, besidePanel = false) {
  const b = project.building;
  const top = b.podiumHeight + b.floors * b.floorHeight;
  const heading = Cesium.Math.toRadians(200 - b.heading);
  // With the unit panel open on the right, aim to the right of the building so it sits left of the panel.
  const shift = besidePanel ? 32 : 0;
  const lat = project.center_lat + (shift * Math.sin(-heading)) / 111320;
  const lon = project.center_lon + (shift * Math.cos(heading)) / (111320 * Math.cos(Cesium.Math.toRadians(project.center_lat)));
  const bs = new Cesium.BoundingSphere(Cesium.Cartesian3.fromDegrees(lon, lat, H(top / 2)), 40);
  viewer.camera.flyToBoundingSphere(bs, { offset: new Cesium.HeadingPitchRange(heading, Cesium.Math.toRadians(-22), 150), duration: ms });
}

/** Put the camera on the unit's balcony, looking out: the view the buyer would get from that floor. */
function viewFromUnit(u) {
  const b = state.project.building;
  const [lon, lat] = centroid(u.polygon);
  const side = b.faces[unitLetter(u)] || 1;
  const r = Cesium.Math.toRadians(b.heading);
  const east = -side * Math.sin(r), north = side * Math.cos(r); // outward normal of that facade
  const out = b.depth / 2 + 1.2;
  const pos = Cesium.Cartesian3.fromDegrees(lon + (east * out) / (111320 * Math.cos(Cesium.Math.toRadians(lat))), lat + (north * out) / 111320, H(unitBase(b, u) + 1.6));
  viewer.camera.flyTo({ destination: pos, orientation: { heading: Math.atan2(east, north), pitch: Cesium.Math.toRadians(-12), roll: 0 }, duration: 2 });
  $('maphint').innerHTML = `View from ${esc(u.number)}'s balcony, floor ${u.floor}. Drag to look around. ${state.city3d ? '' : 'Flat satellite map: nearby buildings are not shown.'}
    <button class="btn btn-sm" id="backbuilding" style="margin-left:.4rem">Back to the building</button>`;
  $('maphint').hidden = false;
  $('drawer').hidden = true; // full-width view; comes back with the building
  $('backbuilding').onclick = () => {
    $('maphint').hidden = true;
    $('drawer').hidden = false;
    flyToBuilding(state.project, 1.5, true);
  };
}

// ---------- roads and the gate ----------
/** How to get there: the written directions, and a map link to the gate (else the site). */
function directionsHtml(p) {
  const [lon, lat] = p.entrance || [p.center_lon, p.center_lat];
  const link = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${lat},${lon}`)}`;
  return `<p class="small muted" style="margin-top:.6rem">${p.directions ? `<b>Directions:</b> ${esc(p.directions)} ` : ''}
    <a href="${esc(link)}" target="_blank" rel="noopener">${p.entrance ? 'Directions to the gate' : 'Directions to the site'} ↗</a></p>`;
}

/** The building line of the road a plot faces: how far back from the road reserve a house must stand. */
function buildingLineHtml(p, plot) {
  if (plot.floor != null || !p.roadLines?.length) return '';
  const pr = projector(p.center_lat, p.center_lon);
  const f = facingRoad(openRing(plot.polygon).map(pr.toXY), p.roadLines.map((r) => ({ line: r.line.map(pr.toXY), reserve: r.reserve || r.width })));
  const r = f && p.roadLines[f.index];
  if (!r?.buildingLine) return '';
  return `<p class="small muted">Building line: build at least ${esc(r.buildingLine)} m back from the road reserve of ${r.name ? esc(r.name) : 'the road it faces'}.</p>`;
}

/** Road names along the roads, and the gate, on the buyer map. */
function drawRoadsAndGate(project, add) {
  const pr = projector(project.center_lat, project.center_lon);
  for (const r of project.roadLines || []) {
    if (!r.name || r.line.length < 2) continue;
    const xy = r.line.map(pr.toXY);
    const m = Math.floor((xy.length - 1) / 2);
    const [lon, lat] = pr.toLL([(xy[m][0] + xy[m + 1][0]) / 2, (xy[m][1] + xy[m + 1][1]) / 2]);
    add({ position: Cesium.Cartesian3.fromDegrees(lon, lat), label: { text: r.name, font: 'italic 600 13px system-ui', fillColor: Cesium.Color.fromCssColorString('#3b3326'),
      outlineColor: Cesium.Color.WHITE, outlineWidth: 3, style: Cesium.LabelStyle.FILL_AND_OUTLINE, heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
      disableDepthTestDistance: Number.POSITIVE_INFINITY, distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 1500) } });
  }
  if (project.entrance) {
    const [lon, lat] = project.entrance;
    add({ position: Cesium.Cartesian3.fromDegrees(lon, lat), point: { pixelSize: 12, color: Cesium.Color.fromCssColorString('#e8a33d'), outlineColor: Cesium.Color.BLACK, outlineWidth: 2,
      heightReference: Cesium.HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY },
      // The label sits clear of a road name at the gate.
      label: { text: 'Entrance', font: '700 12px system-ui', pixelOffset: new Cesium.Cartesian2(0, -30), fillColor: Cesium.Color.WHITE, outlineColor: Cesium.Color.BLACK, outlineWidth: 3,
        style: Cesium.LabelStyle.FILL_AND_OUTLINE, heightReference: Cesium.HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY } });
  }
}

// ---------- the architect's model ----------
const MODEL_UNITS = { m: 1, cm: 0.01, mm: 0.001, in: 0.0254, ft: 0.3048 };
/** The project's published 3D model, placed where staff put it; it stands in for the drawn blocks. */
async function drawSiteModel(project) {
  const m = project.siteModel;
  if (!m?.file || !m.placement) return;
  const p = m.placement;
  // Heights are above sea level; the map draws on the ground it measured, which can differ (or be a flat 0 with no
  // 3D city), so the model keeps its height above the project's ground, like the drawn blocks.
  const z = H(p.height - (project.elevation || 0));
  const frame = Cesium.Transforms.headingPitchRollToFixedFrame(Cesium.Cartesian3.fromDegrees(p.lon, p.lat, z),
    new Cesium.HeadingPitchRoll(Cesium.Math.toRadians(p.heading), 0, 0));
  Cesium.Matrix4.multiplyByUniformScale(frame, (MODEL_UNITS[p.units] || 1) * (p.scale || 1), frame);
  const load = (state.modelLoad = {});
  let model;
  try {
    // glTF as architects export it: +x east, +y up, -z north. Cesium's default would also turn +z to face east.
    model = await Cesium.Model.fromGltfAsync({ url: m.file, modelMatrix: frame, upAxis: Cesium.Axis.Y, forwardAxis: Cesium.Axis.X });
  } catch (e) {
    console.warn('The 3D model could not be loaded; showing the drawn blocks', e);
    return;
  }
  // The buyer moved on, or the estate was redrawn (the ground was measured) while it loaded.
  if (state.modelLoad !== load || state.project?.id !== project.id) return model.destroy();
  viewer.scene.primitives.add(model);
  state.siteModel = model;
  state.modelFor = project.id;
  for (const e of state.massing || []) e.show = false;
  if (state.roof) state.roof.show = false;
  for (const plot of project.plots) if (plot.block) plot.block.show = false;
  restyle();
}

/** The unit a clicked shape of the model belongs to: the shape's own part, or the nearest part above it. */
function modelPartUnit(m, node) {
  if (!m?.parts || !node) return null;
  const mapped = (name) => (name && Object.hasOwn(m.parts, name) ? m.parts[name] : null);
  if (mapped(node.name)) return mapped(node.name);
  const t = m.tree;
  let i = node.index;
  for (let hops = 0; t && Number.isInteger(i) && i >= 0 && i < t.parent.length && hops < 64; hops++, i = t.parent[i]) {
    const id = mapped(t.name[i]);
    if (id) return id;
  }
  return null;
}

function drawEstate(project, fly = true) {
  clearEstate();
  if (isApt(project)) {
    drawBuilding(project, fly);
    drawRoadsAndGate(project, (e) => state.entities.push(viewer.entities.add(e)));
    drawSiteModel(project);
    return;
  }
  const add = (e) => state.entities.push(viewer.entities.add(e));
  const ring = (poly) => Cesium.Cartesian3.fromDegreesArray(flat([...poly, poly[0]]));
  // Roads, boundary and plots are draped onto the real ground, so every plot shows at its true height on a slope.
  for (const road of project.roads)
    add({ polygon: { hierarchy: Cesium.Cartesian3.fromDegreesArray(flat(road)), material: Cesium.Color.fromCssColorString('#d9c9a6').withAlpha(0.9), classificationType: DRAPE } });
  add({ polyline: { positions: ring(project.boundary), width: 3, clampToGround: true, classificationType: DRAPE, material: Cesium.Color.WHITE.withAlpha(0.9) } });
  for (const plot of project.plots) {
    const s = plotStyle(plot);
    plot.entity = viewer.entities.add({
      polygon: { hierarchy: Cesium.Cartesian3.fromDegreesArray(flat(plot.polygon)), material: s.material, classificationType: DRAPE },
      properties: { plotId: plot.id },
    });
    plot.outline = viewer.entities.add({
      polyline: { positions: ring(plot.polygon), width: s.outlineWidth, clampToGround: true, classificationType: DRAPE, material: s.outlineColor },
      properties: { plotId: plot.id },
    });
    state.entities.push(plot.outline);
    const [lon, lat] = centroid(plot.polygon);
    plot.label = viewer.entities.add({
      position: Cesium.Cartesian3.fromDegrees(lon, lat),
      label: {
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND, eyeOffset: new Cesium.Cartesian3(0, 0, -4),
        text: plot.number.replace(/^[A-Z]+0*/, ''), font: '700 13px system-ui', fillColor: Cesium.Color.WHITE, outlineColor: Cesium.Color.BLACK, outlineWidth: 3,
        style: Cesium.LabelStyle.FILL_AND_OUTLINE, disableDepthTestDistance: Number.POSITIVE_INFINITY,
        distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 1200),
      },
      properties: { plotId: plot.id },
    });
    state.entities.push(plot.entity, plot.label);
    if (isRow(project)) {
      // A plain block on the lot, set back from the edges: houses and shop units read as buildings, not open plots.
      const c = centroid(plot.polygon);
      const inset = plot.polygon.map(([lon, lat]) => [c[0] + (lon - c[0]) * 0.72, c[1] + (lat - c[1]) * 0.72]);
      plot.block = viewer.entities.add({
        polygon: { hierarchy: Cesium.Cartesian3.fromDegreesArray(flat(inset)), height: H(0), extrudedHeight: H(project.building?.height || 6),
          material: Cesium.Color.fromCssColorString('#f3efe6').withAlpha(0.95), outline: true, outlineColor: Cesium.Color.BLACK.withAlpha(0.3) },
        properties: { plotId: plot.id },
      });
      state.entities.push(plot.block);
    }
  }
  drawRoadsAndGate(project, add);
  drawSiteModel(project);
  const pts = project.boundary.map(([lon, lat]) => Cesium.Cartesian3.fromDegrees(lon, lat, H(0)));
  const bs = Cesium.BoundingSphere.fromPoints(pts);
  if (fly) viewer.camera.flyToBoundingSphere(bs, { offset: new Cesium.HeadingPitchRange(Cesium.Math.toRadians(20), Cesium.Math.toRadians(-48), bs.radius * 3.0), duration: 2.2 });
}

function restyle() {
  for (const plot of state.project?.plots || []) {
    const s = plotStyle(plot);
    plot.entity.polygon.material = s.material;
    if (plot.outline) { plot.outline.polyline.material = s.outlineColor; plot.outline.polyline.width = s.outlineWidth; }
    else plot.entity.polygon.outlineColor = s.outlineColor;
    if (s.show != null) plot.entity.show = s.show;
  }
  if (isApt() && state.roof) {
    state.roof.show = state.floorCut == null && !state.siteModel;
    const u = state.plot;
    state.unitLabel.show = !!u;
    if (u) {
      const [lon, lat] = centroid(u.polygon);
      state.unitLabel.position = Cesium.Cartesian3.fromDegrees(lon, lat, H(unitBase(state.project.building, u) + state.project.building.floorHeight));
      state.unitLabel.label.text = `${u.number} · ${u.unit_type}`;
    }
  }
}

viewer.screenSpaceEventHandler.setInputAction((click) => {
  const picked = viewer.scene.pick(click.position);
  // A part of the architect's model that staff mapped to a unit opens that unit.
  if (state.siteModel && picked?.primitive === state.siteModel) {
    const plotId = modelPartUnit(state.project?.siteModel, picked.detail?.node?.node);
    if (plotId) selectPlot(plotId);
    return;
  }
  const props = picked?.id?.properties;
  if (!props) return;
  if (props.projectId) openProject(props.projectId.getValue());
  else if (props.plotId) selectPlot(props.plotId.getValue());
}, Cesium.ScreenSpaceEventType.LEFT_CLICK);

// ---------- sidebar ----------
// Search, filters and "what can I afford": all in the browser, over the projects already loaded.
const finder = { q: '', kind: '', max: '', deposit: '', monthly: '' };
const KIND_WORD = { land: 'Land', apartments: 'Apartments', houses: 'Houses', commercial: 'Commercial' };
/** Most a buyer can pay in cash price for this project, from what they can put down now and each month. */
function affordable(p) {
  const d = Number(finder.deposit) || 0;
  const m = Number(finder.monthly) || 0;
  if (!d && !m) return null;
  const dep = (p.deposit_pct || 0) / 100;
  const markup = 1 + (p.instalment_markup_pct || 0) / 100;
  const months = Math.max(0, ...p.plans);
  const byDeposit = dep > 0 ? d / (markup * dep) : Infinity;
  const byMonthly = months > 0 && dep < 1 ? (m * months) / (markup * (1 - dep)) : d; // cash only: the deposit is the price
  return { max: Math.floor(Math.min(byDeposit, byMonthly) / 1000) * 1000, months };
}
function shownProjects() {
  const q = finder.q.trim().toLowerCase();
  return state.projects.filter((p) => (!q || `${p.name} ${p.location} ${p.county}`.toLowerCase().includes(q))
    && (!finder.kind || (p.kind || 'land') === finder.kind)
    && (!finder.max || (p.from_price && p.from_price <= Number(finder.max)))
    && (() => { const a = affordable(p); return !a || (p.from_price && p.from_price <= a.max); })());
}
function renderProjects() {
  const kinds = [...new Set(state.projects.map((p) => p.kind || 'land'))];
  $('side').innerHTML = `
    <h2>Homes and land for sale</h2>
    <p class="muted small">Explore every project in 3D, walk through real captured apartments, see exactly what is still free, and reserve online.</p>
    <form id="finder" class="finder" role="search" aria-label="Find a property">
      <label class="sr-only" for="f-q">Search by name or place</label><input id="f-q" name="q" type="search" placeholder="Search by name or place" value="${esc(finder.q)}">
      <div class="row" style="gap:.4rem;flex-wrap:wrap">
        ${kinds.length > 1 ? `<label class="sr-only" for="f-kind">Type</label><select id="f-kind" name="kind" style="width:auto"><option value="">All types</option>${kinds.map((k) => `<option value="${esc(k)}" ${finder.kind === k ? 'selected' : ''}>${esc(KIND_WORD[k] || k)}</option>`).join('')}</select>` : ''}
        <label class="sr-only" for="f-max">Highest price</label><select id="f-max" name="max" style="width:auto"><option value="">Any price</option>${[1e6, 2e6, 3e6, 5e6, 8e6, 12e6, 20e6].map((v) => `<option value="${v}" ${String(finder.max) === String(v) ? 'selected' : ''}>Up to ${esc(kes(v))}</option>`).join('')}</select>
      </div>
      <details ${finder.deposit || finder.monthly ? 'open' : ''}><summary class="small"><b>What can I afford?</b></summary>
        <div class="row" style="gap:.4rem;margin-top:.4rem">
          <label class="small" style="flex:1">I can pay now (KES)<input name="deposit" type="number" min="0" step="10000" inputmode="numeric" value="${esc(finder.deposit)}"></label>
          <label class="small" style="flex:1">Each month (KES)<input name="monthly" type="number" min="0" step="1000" inputmode="numeric" value="${esc(finder.monthly)}"></label>
        </div>
        <p class="xs muted">A guide from each project's deposit and longest plan, not an offer. Title fees are extra.</p>
      </details>
    </form>
    <div id="results" aria-live="polite"></div>`;
  const f = $('finder');
  let timer;
  const update = () => { Object.assign(finder, Object.fromEntries(new FormData(f))); clearTimeout(timer); timer = setTimeout(renderResults, 150); };
  f.oninput = update;
  f.onsubmit = (e) => e.preventDefault();
  renderResults();
}
function renderResults() {
  const list = shownProjects();
  $('results').innerHTML = `${list.length === state.projects.length ? '' : `<p class="small muted" style="margin:.4rem 0">${list.length} of ${state.projects.length} projects match.</p>`}
    ${list.length ? '' : '<div class="card muted small">Nothing matches. Try a higher price, a smaller deposit or another place.</div>'}
    ${list.map((p) => `
      <article class="card project" tabindex="0" data-project="${esc(p.id)}">
        <div class="spread"><h3>${esc(p.name)}</h3><span class="badge b-${esc(p.status)}">${p.status === 'for_sale' ? 'For sale' : 'Sold out'}</span></div>
        <div class="muted small">${esc(p.location)} · ${esc(p.county)} County</div>
        <div class="chips">${p.kind === 'apartments' || p.kind === 'houses' || p.kind === 'commercial'
          ? `${p.kind === 'apartments' ? '<span class="chip chip-3d">Walk-through</span>' : ''}${p.unit_types.map((t) => `<span class="chip">${esc(t)}</span>`).join('')}`
          : p.sizes.map((s) => `<span class="chip">${esc(s.split(' (')[0])}</span>`).join('')}</div>
        ${p.single ? `<div class="spread"><span class="price">${esc([p.from_price ? kes(p.from_price) : '', p.from_rent ? `${kes(p.from_rent)} a month` : '', p.from_night ? `${kes(p.from_night)} a night` : ''].filter(Boolean).join(' · ') || 'Taken')}</span>
          <span class="small">${p.available ? 'Available' : 'Not available'}</span></div>`
        : `<div class="spread"><span>From <span class="price">${esc(kes(p.from_price))}</span></span>
          <span class="small"><b>${p.available}</b> of ${p.total} available</span></div>`}
        ${p.from_price && abroad(p.from_price, state.brand.fx) ? `<div class="xs muted">${esc(abroad(p.from_price, state.brand.fx))}</div>` : ''}
        ${p.completion ? `<div class="small"><b>${esc(p.completion)}</b></div>` : ''}
        ${p.single && (!p.from_price || Math.max(...p.plans) === 0) ? '' : `<div class="small muted">${p.deposit_pct}% deposit · up to ${Math.max(...p.plans)} months${p.instalment_markup_pct ? ` (+${p.instalment_markup_pct}% on installments)` : ', no interest'}</div>`}
        ${(() => { const a = affordable(p); return a ? `<div class="small" style="color:var(--positive)">You could afford up to <b>${esc(kes(a.max))}</b> here${a.months ? ` over ${a.months} months` : ''}</div>` : ''; })()}
      </article>`).join('')}`;
  document.querySelectorAll('#results [data-project]').forEach((el) => {
    el.addEventListener('click', () => openProject(el.dataset.project));
    el.addEventListener('keydown', (e) => e.key === 'Enter' && openProject(el.dataset.project));
  });
}

function backToAll() {
  state.project = state.plot = null;
  state.floorCut = null;
  $('drawer').hidden = true;
  $('legend').hidden = true;
  $('maphint').textContent = 'Pick a project to explore it in 3D';
  $('maphint').hidden = false;
  renderProjects();
  drawOverview();
  homeView();
}

/** Stacking plan: one row per floor, one cell per unit, coloured by availability. */
function renderApartmentSide(p) {
  const avail = p.plots.filter((x) => x.status === 'available');
  const floors = [...new Set(p.plots.map((u) => u.floor))].sort((a, b) => b - a);
  const letters = [...new Set(p.plots.map(unitLetter))].sort();
  const types = [...new Map(p.plots.map((u) => [u.unit_type, u])).values()];
  $('side').innerHTML = `
    <div class="spread"><button class="btn btn-ghost btn-sm" id="back">← All projects</button><button class="btn btn-ghost btn-sm" data-share="/p/${encodeURIComponent(p.id)}" data-title="${esc(p.name)}">Share</button></div>
    <h2 style="margin-top:.8rem">${esc(p.name)}</h2>
    <div class="muted small">${esc(p.location)} · ${esc(p.county)} County · <b>${esc(p.completion)}</b></div>
    <p style="margin-top:.6rem">${esc(p.description)}</p>
    <h3>Walk through the show apartments</h3>
    <div class="tourcards">${types.map((u) => `
      <button class="tourcard" data-tourtype="${esc(u.unit_type)}">
        <span class="tc-play">▶</span><span><b>${esc(u.unit_type)}</b><br><span class="small muted">${esc(u.size_label.split('·')[1] || '')} · ${u.tour_kind === 'model' ? 'architect\'s 3D model' : u.tour_kind === 'splat' ? 'real 3D scan' : 'real 360° photos'}</span></span>
      </button>`).join('')}</div>
    <div class="spread" style="margin-top:1rem"><h3 style="margin:0">${avail.length} apartments available</h3>
      <label class="small check" style="margin:0"><input type="checkbox" id="cutaway" ${state.floorCut != null ? 'checked' : ''}/> Cut away floors above</label></div>
    <table class="stack" aria-label="Apartments by floor">
      <thead><tr><th>Floor</th>${letters.map((l) => `<th>${esc(l)}</th>`).join('')}</tr></thead>
      <tbody>${floors.map((f) => `<tr><th>${f}</th>${letters.map((l) => {
        const u = p.plots.find((x) => x.floor === f && unitLetter(x) === l);
        return u ? `<td><button class="cell s-${esc(u.status)}${state.plot?.id === u.id ? ' sel' : ''}" data-plot="${esc(u.id)}" title="${esc(u.number)} · ${esc(u.unit_type)} · ${esc(u.status.replace(/_/g, ' '))}">${esc(u.number)}</button></td>` : '<td></td>';
      }).join('')}</tr>`).join('')}</tbody>
    </table>
    <ul class="amenities small">${p.amenities.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>
    <div class="card small"><b>Payment terms</b>
      <p class="muted" style="margin:.3rem 0 0">Booking fee ${esc(kes(p.booking_fee))} holds an apartment for ${p.reservation_days} days. ${p.deposit_pct}% deposit, then cash or ${p.plans.filter(Boolean).join(' or ')} monthly installments. Legal and sectional-title fees ${esc(kes(p.title_fee))}.</p></div>
    ${directionsHtml(p)}
    <button class="btn btn-accent btn-block" id="visitbtn" style="margin-top:.6rem">Book an in-person viewing</button>`;
  $('back').onclick = backToAll;
  $('visitbtn').onclick = () => openVisitForm();
  $('cutaway').onchange = (e) => {
    state.floorCut = e.target.checked ? (state.plot?.floor ?? Math.max(...floors)) : null;
    restyle();
  };
  document.querySelectorAll('[data-plot]').forEach((b) => (b.onclick = () => selectPlot(b.dataset.plot, true)));
  document.querySelectorAll('[data-tourtype]').forEach((b) => (b.onclick = () => {
    const u = avail.find((x) => x.unit_type === b.dataset.tourtype) || p.plots.find((x) => x.unit_type === b.dataset.tourtype);
    openTour(u);
  }));
}

/** Facts a buyer can check, shown plainly: title numbers on record, where to pay, free visits. */
function trustFacts(p) {
  const titled = p.plots.filter((x) => x.has_title).length;
  const facts = [
    titled ? `Title or parcel numbers on record for ${titled} of ${p.plots.length} ${p.plots.length === 1 ? 'unit' : 'units'}: ask to see the search before you pay the deposit.` : '',
    state.brand.paybill ? `Pay only to Paybill <b>${esc(state.brand.paybill)}</b> with your booking reference as the account. We never ask you to pay into a personal number.` : '',
    'Every price is shown here before you visit. Site visits are free.',
  ].filter(Boolean);
  return `<ul class="trust small">${facts.map((f) => `<li>${f}</li>`).join('')}</ul>`;
}

function renderProjectSide(p) {
  if (isApt(p)) return renderApartmentSide(p);
  const avail = p.plots.filter((x) => x.status === 'available');
  const word = { houses: 'house', commercial: 'unit' }[p.kind] || 'plot';
  const toLet = avail.filter((x) => x.rent_monthly || x.nightly_rate).length;
  $('side').innerHTML = `
    <div class="spread"><button class="btn btn-ghost btn-sm" id="back">← All estates</button><button class="btn btn-ghost btn-sm" data-share="/p/${encodeURIComponent(p.id)}" data-title="${esc(p.name)}">Share</button></div>
    <h2 style="margin-top:.8rem">${esc(p.name)}</h2>
    <div class="muted small">${esc(p.location)} · ${esc(p.county)} County</div>
    <p style="margin-top:.6rem">${esc(p.description)}</p>
    <ul class="amenities small">${p.amenities.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>
    <div class="card small">
      <b>Payment terms</b>
      <p class="muted" style="margin:.3rem 0 0">Booking fee ${esc(kes(p.booking_fee))} holds a ${word} for ${p.reservation_days} days.
      ${p.deposit_pct}% deposit, then the balance over ${p.plans.filter(Boolean).join(', ')} months${p.instalment_markup_pct ? ` (installment price +${p.instalment_markup_pct}%)` : ', no interest'}.
      Title processing fee ${esc(kes(p.title_fee))}; title processed within ${esc(p.title_days)} of full payment.
      ${toLet ? `<br>Some are to let instead: the rent and terms show when you pick one.` : ''}</p>
    </div>
    ${trustFacts(p)}
    <h3 style="margin-top:1rem">${avail.length} ${word}${avail.length === 1 ? '' : 's'} available${toLet ? ` (${toLet} to let)` : ''}</h3>
    <div class="chips">${p.plots.map((x) => `<button class="chip" style="border:0;cursor:pointer;opacity:${x.status === 'available' ? 1 : 0.45}" data-plot="${esc(x.id)}">${esc(x.number)}</button>`).join('')}</div>
    ${directionsHtml(p)}
    <button class="btn btn-accent btn-block" id="visitbtn" style="margin-top:.6rem">Book a free ${visitWord(p)}</button>`;
  $('back').onclick = backToAll;
  $('visitbtn').onclick = () => openVisitForm();
  document.querySelectorAll('[data-plot]').forEach((b) => (b.onclick = () => selectPlot(b.dataset.plot, true)));
}

async function openProject(id) {
  try {
    state.project = await api(`/api/projects/${encodeURIComponent(id)}`);
  } catch (e) {
    return toast(e.message, 'error');
  }
  state.plot = null;
  state.floorCut = null;
  $('drawer').hidden = true;
  $('legend').hidden = false;
  $('maphint').textContent = isApt() ? 'Click an apartment, or pick one from the floor grid' : isRow() ? `Click a ${state.project.kind === 'houses' ? 'house' : 'unit'} to see its price or rent` : 'Click a plot to see its price and payment plan';
  $('maphint').hidden = false;
  renderProjectSide(state.project);
  // Last measured [lowest, highest] ground around the site in this browser, else the stored site level.
  const cached = (() => { try { const v = JSON.parse(localStorage.getItem(`kweli-ground-${id}`)); return Array.isArray(v) ? v : [v, v]; } catch { return [null, null]; } })();
  state.ground = state.city3d ? Number(cached[0]) || state.project.elevation || 0 : 0;
  state.groundTop = state.city3d ? Number(cached[1]) || state.ground : state.ground;
  drawEstate(state.project);
  if (state.city3d) refineGround(state.project);
  if (!EMBED) history.replaceState(null, '', `#${id}`);
  // A single listing is its one unit: open it straight away.
  if (state.project.single && state.project.plots[0]) await selectPlot(state.project.plots[0].id, true);
}

/** Re-read plot statuses without moving the camera (after a reservation or payment). */
async function refreshPlots() {
  if (!state.project) return;
  const fresh = await api(`/api/projects/${encodeURIComponent(state.project.id)}`);
  const byId = new Map(fresh.plots.map((p) => [p.id, p.status]));
  for (const plot of state.project.plots) plot.status = byId.get(plot.id) ?? plot.status;
  restyle();
  renderProjectSide(state.project);
  if (state.plot && !$('drawer').hidden) renderDrawer();
}

// ---------- plot drawer ----------
async function selectPlot(id, fly = false) {
  const plot = state.project?.plots.find((p) => p.id === id);
  if (!plot) return;
  state.plot = plot;
  if (!state.project.plans.includes(state.months)) state.months = state.project.plans.includes(6) ? 6 : state.project.plans.includes(12) ? 12 : state.project.plans[0];
  if (isApt() && state.floorCut != null) state.floorCut = plot.floor;
  restyle();
  $('maphint').hidden = true;
  if (isApt()) renderApartmentSide(state.project);
  if (fly && isApt()) flyToBuilding(state.project, 1.2, true);
  else if (fly) {
    const [lon, lat] = centroid(plot.polygon);
    viewer.camera.flyToBoundingSphere(new Cesium.BoundingSphere(Cesium.Cartesian3.fromDegrees(lon, lat, H(0)), 20), {
      offset: new Cesium.HeadingPitchRange(Cesium.Math.toRadians(20), Cesium.Math.toRadians(-45), 140), duration: 1.4,
    });
  }
  await renderDrawer();
}

async function renderDrawer() {
  const { plot, project } = state;
  const d = $('drawer');
  const wasHidden = d.hidden;
  d.hidden = false;
  const open = plot.status === 'available';
  const nightly = open && plot.nightly_rate > 0;
  const toLet = open && !nightly && plot.rent_monthly > 0;
  const commercial = ['shop', 'office', 'warehouse'].includes(plot.property_type);
  if (open && !toLet && !nightly) {
    try {
      state.quote = await api(`/api/quote?plotId=${encodeURIComponent(plot.id)}&months=${state.months}`);
    } catch (e) {
      return toast(e.message, 'error');
    }
  }
  const q = state.quote;
  d.innerHTML = `
    <button class="btn btn-ghost btn-sm close" id="closedrawer" aria-label="Close">✕</button>
    <div class="muted small">${esc(project.name)}</div>
    <h2 id="drawertitle">${noun()} ${esc(plot.number)}</h2>
    <button class="btn btn-ghost btn-sm" data-share="/p/${encodeURIComponent(state.project.id)}/${encodeURIComponent(plot.number)}" data-title="${esc(`${noun()} ${plot.number}, ${state.project.name}`)}">Share this ${noun().toLowerCase()}</button>
    <div class="row" style="margin-bottom:.6rem"><span class="badge b-${esc(plot.status)}">${esc(statusLabel(plot.status))}</span>
      <span class="small muted">${esc(plot.size_label)}${isApt() || isRow() ? '' : ` · ${Math.round(plot.area_m2)} m²`}</span></div>
    ${plot.photos?.length ? `<div class="unit-photos">${plot.photos.map((x) => `<a href="${esc(x.url)}" target="_blank" rel="noopener"><img src="${esc(x.url)}" alt="${esc(x.caption || `${noun()} ${plot.number}`)}" loading="lazy"></a>`).join('')}</div>` : ''}
    <p class="small">${esc(plot.frontage)}</p>
    ${buildingLineHtml(project, plot)}
    ${isApt() || plot.tour ? `<div class="row" style="gap:.4rem;margin-bottom:.6rem">
      ${plot.tour ? `<button class="btn btn-sm" id="walkbtn">▶ Walk through it</button>` : ''}
      ${isApt() ? `<button class="btn btn-ghost btn-sm" id="viewbtn">See the view from floor ${plot.floor}</button>` : ''}</div>` : ''}
    ${nightly ? `
      <div class="figures">
        <div class="figure"><b>${esc(kes(plot.nightly_rate))}</b><span>A night</span></div>
        <div class="figure"><b>1 night</b><span>Shortest stay</span></div>
      </div>
      ${clikButton(plot) || `<p class="small muted">Call or WhatsApp us to book your dates.</p>`}
    ` : toLet ? `
      <div class="figures">
        <div class="figure"><b>${esc(kes(plot.rent_monthly))}</b><span>Rent a month</span></div>
        <div class="figure"><b>${esc(kes(plot.rent_monthly * 2))}</b><span>Deposit (two months)</span></div>
        <div class="figure"><b>${commercial ? '3 years' : '12 months'}</b><span>Shortest lease</span></div>
        ${commercial ? `<div class="figure"><b>90 days</b><span>Notice</span></div>` : ''}
      </div>
      <button class="btn btn-ghost btn-block" id="visitplot">Book a free ${visitWord()} first</button>
      ${clikButton(plot)}
    ` : open ? `
      <label>Payment plan</label>
      <div class="plans" role="group" aria-label="Payment plan">
        ${project.plans.map((m) => `<button data-months="${m}" aria-pressed="${m === state.months}">${esc(planLabel(m))}</button>`).join('')}
      </div>
      <div class="figures">
        <div class="figure"><b>${esc(kes(q.price))}</b><span>${q.months ? 'Installment price' : 'Cash price'}${abroad(q.price, state.brand.fx) ? `<br>${esc(abroad(q.price, state.brand.fx))}` : ''}</span></div>
        <div class="figure"><b>${esc(kes(q.months ? q.deposit : q.price))}</b><span>${q.months ? `${project.deposit_pct}% deposit` : `Pay within 30 days`}</span></div>
        ${q.months ? `<div class="figure"><b>${esc(kes(q.monthly))}</b><span>per month × ${q.months}</span></div>` : ''}
        <div class="figure"><b>${esc(kes(q.titleFee))}</b><span>${isApt() ? 'Legal and sectional-title fees' : isRow() ? 'Legal and title fees' : 'Title processing fee'}</span></div>
      </div>
      <details><summary>Full payment schedule</summary>
        <table><tbody>${q.schedule.map((r) => `<tr><td>${esc(r.label)}</td><td>${esc(date(r.due))}</td><td class="num">${esc(kes(r.amount))}</td></tr>`).join('')}
        <tr><th colspan="2">Total</th><th class="num">${esc(kes(q.total))}</th></tr></tbody></table>
      </details>
      ${abroad(q.price, state.brand.fx) ? `<p class="xs muted">Other currencies are a guide at ${esc(state.brand.companyName || 'the company')}'s rates of ${esc(state.brand.fx.asOf)}. You pay in KES.</p>` : ''}
      ${clikButton(plot)}
      ${state.brand.mpesaPay ? (clikButton(plot)
        ? `<button class="btn btn-ghost btn-block" id="reservebtn" style="margin-top:.6rem">Or hold it with M-Pesa${demo()} · ${esc(kes(q.bookingFee))} booking fee</button>`
        : `<button class="btn btn-block" id="reservebtn" style="margin-top:.8rem">Reserve now${demo()} · pay ${esc(kes(q.bookingFee))} booking fee</button>`)
        : clikButton(plot) ? '' : contactToReserve()}
      ${clikButton(plot) || state.brand.mpesaPay ? `<p class="small muted" style="margin-top:.4rem">The booking fee counts toward your deposit and holds this ${noun().toLowerCase()} for ${project.reservation_days} days.</p>` : ''}
      <button class="btn btn-ghost btn-block" id="visitplot">Book a free ${visitWord()} first</button>
    ` : `<p class="muted">This ${noun().toLowerCase()} is ${plot.status === 'let' ? 'let' : 'no longer available'}. Pick a green one ${isApt() ? 'from the floor grid' : 'on the map'}.</p>`}`;
  if (wasHidden) $('closedrawer').focus({ preventScroll: true });
  $('closedrawer').onclick = () => {
    d.hidden = true;
    state.plot = null;
    restyle();
    if (isApt()) renderApartmentSide(project);
  };
  if ($('walkbtn')) $('walkbtn').onclick = () => openTour(plot);
  if ($('viewbtn')) $('viewbtn').onclick = () => viewFromUnit(plot);
  d.querySelectorAll('[data-months]').forEach((b) => (b.onclick = () => ((state.months = Number(b.dataset.months)), renderDrawer())));
  if (open) {
    if ($('reservebtn')) $('reservebtn').onclick = () => openReserveForm();
    $('visitplot').onclick = () => openVisitForm(plot);
  }
}

// Escape closes the unit panel (when no dialog is open over it).
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || $('drawer').hidden || document.querySelector('.modal:not([hidden]), .tourlayer:not([hidden])')) return;
  $('closedrawer')?.click();
});

// ---------- modals ----------
function modal(html) {
  $('modalcard').innerHTML = `<button class="btn btn-ghost btn-sm close" style="position:absolute;top:.5rem;right:.5rem" id="mclose" aria-label="Close">✕</button>${html}`;
  $('modal').hidden = false;
  $('mclose').onclick = closeModal;
}
const closeModal = () => ($('modal').hidden = true);
$('modal').addEventListener('click', (e) => e.target === $('modal') && closeModal());
document.addEventListener('keydown', (e) => e.key === 'Escape' && !$('modal').hidden && closeModal());

function nextVisitDates() {
  const out = [];
  const d = new Date();
  while (out.length < 12) {
    d.setDate(d.getDate() + 1);
    if (state.brand.siteVisitDays.includes(d.getDay())) out.push(new Date(d));
  }
  return out;
}

function openVisitForm(plot) {
  const p = state.project;
  modal(`
    <h2>Book a free ${visitWord()}</h2>
    <p class="muted small">${esc(p.name)}${plot ? `, ${noun().toLowerCase()} ${esc(plot.number)}` : ''}. ${isApt() ? 'We show you the apartment and the building in person, Monday to Saturday. Free transport from our pickup points, or meet us there.' : 'Free transport from our pickup points, Monday to Saturday.'}</p>
    <form id="visitform">
      <label for="v-name">Full name</label><input id="v-name" name="name" required autocomplete="name" />
      <label for="v-phone">Phone number</label><input id="v-phone" name="phone" required inputmode="tel" autocomplete="tel" placeholder="0712 345 678 or +44…" />
      <label for="v-email">Email (optional)</label><input id="v-email" name="email" type="email" autocomplete="email" />
      <label for="v-date">Date</label>
      <select id="v-date" name="date">${nextVisitDates().map((d) => {
        const v = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        return `<option value="${v}">${d.toLocaleDateString('en-KE', { weekday: 'long', day: 'numeric', month: 'short' })}</option>`;
      }).join('')}</select>
      <label for="v-pickup">Pickup point</label>
      <select id="v-pickup" name="pickup">${state.brand.siteVisitPickupPoints.map((x) => `<option>${esc(x)}</option>`).join('')}</select>
      <div class="error" id="v-err" role="alert"></div>
      <label class="check"><input type="checkbox" name="consent" value="1" required /> <span class="small">I agree that ${esc(state.brand.companyName)} may contact me about this and keep my details as its <a href="./privacy" target="_blank" rel="noopener">privacy notice</a> explains.</span></label>
      <button class="btn btn-block" type="submit">Book my visit</button>
    </form>`);
  $('visitform').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const btn = e.target.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const r = await api('/api/site-visits', { method: 'POST', body: { ...f, projectId: p.id, plotId: plot?.id, campaign: cameFrom() } });
      modal(`<div class="success-icon">✓</div><h2 style="text-align:center">You're booked</h2>
        <p style="text-align:center">${esc(r.project)} on <b>${esc(date(r.date))}</b>, pickup at <b>${esc(r.pickup)}</b>. Our team will call to confirm the time.</p>
        <p style="text-align:center" class="small muted">Your reference: <b>${esc(r.ref)}</b></p>`);
    } catch (err) {
      $('v-err').textContent = err.message;
      btn.disabled = false;
    }
  };
}

function openReserveForm() {
  const { plot, project, quote: q } = state;
  modal(`
    <h2>Reserve ${noun().toLowerCase()} ${esc(plot.number)}</h2>
    <p class="muted small">${esc(project.name)} · ${esc(planLabel(q.months))} · total ${esc(kes(q.total))}</p>
    <form id="resform">
      <label for="r-name">Full name (as on your ID)</label><input id="r-name" name="name" required autocomplete="name" />
      <label for="r-phone">M-Pesa phone number</label><input id="r-phone" name="phone" required inputmode="tel" autocomplete="tel" placeholder="0712 345 678" />
      <label for="r-email">Email (for your receipt and sale agreement)</label><input id="r-email" name="email" type="email" autocomplete="email" />
      <label class="check"><input type="checkbox" required /> <span class="small">I understand the ${esc(kes(q.bookingFee))} booking fee holds this ${noun().toLowerCase()} for ${project.reservation_days} days and counts toward my deposit. If I don't pay the deposit in time it is released and the fee is refunded under the company's refund policy.</span></label>
      <div class="error" id="r-err" role="alert"></div>
      <label class="check"><input type="checkbox" name="consent" value="1" required /> <span class="small">I agree that ${esc(state.brand.companyName)} may contact me about this and keep my details as its <a href="./privacy" target="_blank" rel="noopener">privacy notice</a> explains.</span></label>
      <button class="btn btn-block" type="submit">Pay ${esc(kes(q.bookingFee))} with M-Pesa</button>
      <p class="small muted" style="margin-top:.5rem">Paying from abroad? Book a site visit or WhatsApp us and we'll send bank details.</p>
    </form>`);
  $('resform').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const btn = e.target.querySelector('button[type=submit]');
    btn.disabled = true;
    let r;
    try {
      r = await api('/api/reservations', { method: 'POST', body: { ...f, plotId: plot.id, months: q.months, campaign: cameFrom() } });
    } catch (err) {
      $('r-err').textContent = err.message;
      btn.disabled = false;
      if (err.status === 409) openProject(project.id);
      return;
    }
    plot.status = 'reserved';
    restyle();
    renderDrawer();
    sessionStorage.setItem('pv-account', JSON.stringify({ ref: r.ref, phone: f.phone }));
    const result = await paymentPrompt($('modalcard'), {
      checkoutId: r.payment.checkoutId, simulated: r.payment.simulated, amount: r.quote.bookingFee,
      ref: r.ref, company: state.brand.companyName, phone: f.phone,
    });
    refreshPlots().catch(() => {});
    if (result.status === 'success') {
      modal(`<div class="success-icon">✓</div><h2 style="text-align:center">${noun()} ${esc(plot.number)} is yours for ${project.reservation_days} days</h2>
        <p style="text-align:center">M-Pesa receipt <b>${esc(result.receipt)}</b>. Keep your booking reference:</p>
        <p style="text-align:center"><span class="refbox">${esc(r.ref)}</span></p>
        <p class="small">Next: pay the deposit balance by <b>${esc(date(r.quote.depositDue))}</b>. Pay from your account page, or on M-Pesa Paybill <b>${esc(state.brand.paybill)}</b> with account number <b>${esc(r.ref)}</b>. We'll send your offer letter and sale agreement.</p>
        <a class="btn btn-block" href="./account.html">Go to my account</a>`);
    } else {
      modal(`<h2>Payment not completed</h2><p>${esc(result.result_desc || 'The M-Pesa request timed out.')}</p>
        <p class="small muted">${noun()} ${esc(plot.number)} stays held for you for a few minutes. Try again in a moment, or WhatsApp us.</p>`);
    }
  };
}

// ---------- walk-through overlay ----------
function openTour(u) {
  if (!u?.tour) return toast('No walk-through for this one yet', 'error');
  const layer = $('tourlayer');
  layer.innerHTML = `<iframe title="3D walk-through of ${esc(u.number)}" src="./tour.html?unit=${encodeURIComponent(u.id)}" allow="fullscreen"></iframe>`;
  layer.hidden = false;
  document.body.classList.add('touring');
  state.tourUnit = u;
}
function closeTour() {
  $('tourlayer').hidden = true;
  $('tourlayer').innerHTML = '';
  document.body.classList.remove('touring');
}
addEventListener('message', async (e) => {
  const frame = $('tourlayer').querySelector('iframe');
  if (e.origin !== location.origin || !frame || e.source !== frame.contentWindow) return;
  if (e.data?.type === 'tour-close') closeTour();
  if (e.data?.type === 'tour-action') {
    closeTour();
    const u = state.project?.plots.find((x) => x.id === e.data.unit);
    if (!u) return;
    await selectPlot(u.id, true);
    if (e.data.action === 'reserve' && u.status === 'available') reserve(u);
    if (e.data.action === 'visit') openVisitForm(u);
  }
});

// ---------- optional photoreal 3D city (Google Photorealistic 3D Tiles) ----------
async function enableCity3d(key) {
  // Check the key first, so a refused key leaves the normal satellite map in place.
  const probe = await fetch(`https://tile.googleapis.com/v1/3dtiles/root.json?key=${encodeURIComponent(key)}`);
  if (!probe.ok) {
    const why = (await probe.json().catch(() => null))?.error?.message || `HTTP ${probe.status}`;
    console.warn('Google 3D tiles refused:', why);
    throw new Error(`Google refused the key (${why})`);
  }
  Cesium.GoogleMaps.defaultApiKey = key;
  // No geocoder is used on this page, so no non-Google geocoder is combined with these tiles.
  const tiles = await Cesium.createGooglePhotorealistic3DTileset({ onlyUsingWithGoogleGeocoder: true });
  viewer.scene.primitives.add(tiles);
  viewer.scene.globe.show = false; // the tiles carry their own terrain and imagery
  state.city3d = tiles;
}

/** Measure street level from the 3D city along the project boundary, then redraw there.
 *  Runs in the background after the camera arrives; remembered per project in this browser. */
async function refineGround(project) {
  try {
    // Sample 3 m outside each corner: inside an apartment site the 3D city is cut away.
    const [clon, clat] = centroid(project.boundary);
    const pts = project.boundary.map(([lon, lat]) => {
      const dx = (lon - clon) * 111320 * Math.cos(Cesium.Math.toRadians(clat)), dy = (lat - clat) * 111320, d = Math.hypot(dx, dy) || 1;
      return Cesium.Cartographic.fromDegrees(lon + (3 * dx) / d / (111320 * Math.cos(Cesium.Math.toRadians(clat))), lat + (3 * dy) / d / 111320);
    });
    const res = await viewer.scene.sampleHeightMostDetailed(pts);
    const hs = res.map((c) => c.height).filter(Number.isFinite);
    if (!hs.length || state.project?.id !== project.id) return;
    const g = Math.min(...hs), top = Math.max(...hs);
    localStorage.setItem(`kweli-ground-${project.id}`, JSON.stringify([g, top]));
    if (Math.abs(g - state.ground) < 0.5 && Math.abs(top - (state.groundTop ?? g)) < 0.5) return;
    state.ground = g;
    state.groundTop = top;
    drawEstate(state.project, false);
    restyle();
  } catch (e) {
    console.warn('Could not measure ground level', e);
  }
}

// For debugging and scripted demos.
window.__kweli = { viewer, state };

// ---------- start ----------
(async () => {
  state.brand = await loadBrand();
  if (state.brand.googleMapsKey) await enableCity3d(state.brand.googleMapsKey).catch((e) => console.warn('3D city tiles unavailable; showing the satellite map instead.', e.message));
  if (state.brand.demoBanner) document.documentElement.style.setProperty('--banner-h', '27px');
  state.projects = await api('/api/projects');
  renderProjects();
  drawOverview();
  homeView(0);
  const wanted = params.get('project') || location.hash.slice(1);
  if (wanted && state.projects.some((p) => p.id === wanted)) {
    await openProject(wanted);
    // Arriving from a stand-alone walk-through link: ?unit=…&action=reserve|visit
    const u = state.project?.plots.find((x) => x.id === params.get('unit'));
    if (u) {
      await selectPlot(u.id, true);
      if (params.get('action') === 'reserve' && u.status === 'available') reserve(u);
      if (params.get('action') === 'visit') openVisitForm(u);
    }
  }
  // Back from Clik ("Back to <company>" after Commit, Rent or Book): Clik adds clik_deal and clik_status.
  if (params.get('clik_status') === 'started' && /^deal_[0-9a-f]{24}$/.test(params.get('clik_deal') || '')) {
    toast('Your deal has started on Clik. Follow every step under My account.', 'ok');
    params.delete('clik_deal');
    params.delete('clik_status');
    history.replaceState(null, '', `${location.pathname}${params.size ? `?${params}` : ''}${location.hash}`);
  }
})().catch((e) => toast(e.message, 'error'));
