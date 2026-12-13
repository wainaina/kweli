// Roads of an estate, kept as what was drawn: a centre line, a width, a name, the road reserve plots must keep
// out of, and the building line (how far back from the reserve a house must stand). The road surfaces shown on
// the maps are made from them. Staff can change roads and the site entrance after setup; plots already drawn
// are checked against the reserves, and each plot's frontage says which road it faces.
import { db } from './db.js';
import { SalesError } from './sales.js';
import { getProject } from './sales.js';
import { projector, bufferLine, reserveClashes, facingRoad, nearestOnRing, selfIntersects, open as openRing } from '../public/shapes.js';

export const MAX_ROADS = 100;
export const MAX_ROAD_POINTS = 2000;   // all roads together: keeps the checks quick
const NEAR_SITE = 20000;               // metres: roads, the boundary and the gate stay within this of the site
const ROAD_WIDTH = 9;

const str = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max);
const metres = (v, { min, max, label, fallback }) => {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new SalesError(`The ${label} should be ${min} to ${max} m`);
  return Math.round(n * 10) / 10;
};
const point = (p, at) => {
  if (!Array.isArray(p) || p.length < 2) throw new SalesError(`Check the points of ${at}`);
  const lon = Number(p[0]), lat = Number(p[1]);
  if (!(lon >= 33.5 && lon <= 42 && lat >= -5 && lat <= 5.5)) throw new SalesError(`The points of ${at} should be in Kenya`);
  return [+lon.toFixed(7), +lat.toFixed(7)];
};

/** A road as drawn, checked: { line, width, name, reserve, buildingLine }. */
export function cleanRoad(r, i) {
  const at = r?.name ? `the road "${str(r.name, 60)}"` : `road ${i + 1}`;
  if (!Array.isArray(r?.line) || r.line.length < 2 || r.line.length > 200) throw new SalesError(`Draw ${at} with 2 to 200 points`);
  const line = r.line.map((p) => point(p, at));
  const width = metres(r.width, { min: 2, max: 60, label: `width of ${at}`, fallback: ROAD_WIDTH });
  const reserve = metres(r.reserve, { min: width, max: 100, label: `road reserve of ${at} (at least its width)`, fallback: width });
  const buildingLine = metres(r.buildingLine, { min: 0, max: 30, label: `building line of ${at}`, fallback: 0 });
  return { line, width, name: str(r.name, 60), reserve, buildingLine };
}

/** pr (optional): the site's projector; with it, every point must be within 20 km of the site. */
export function cleanRoads(list, pr) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new SalesError('roads must be a list');
  if (list.length > MAX_ROADS) throw new SalesError(`Up to ${MAX_ROADS} roads`);
  if (list.reduce((n, r) => n + (Array.isArray(r?.line) ? r.line.length : 0), 0) > MAX_ROAD_POINTS) throw new SalesError(`Up to ${MAX_ROAD_POINTS} road points in all: draw long roads with fewer points`);
  const roads = list.map(cleanRoad);
  if (pr) roads.forEach((r, i) => nearSite(r.line, pr, r.name ? `the road "${r.name}"` : `road ${i + 1}`));
  return roads;
}

/** Refuse points far from the site (a slip of the map, or a bad request). */
export function nearSite(points, pr, at) {
  for (const q of points) {
    const [x, y] = pr.toXY(q);
    if (Math.hypot(x, y) > NEAR_SITE) throw new SalesError(`${at[0].toUpperCase()}${at.slice(1)} is more than 20 km from the site`);
  }
}

/** A boundary as drawn, checked: 3 to 200 corners near the site, not crossing itself. */
export function cleanBoundary(list, pr) {
  if (!Array.isArray(list) || list.length < 3 || list.length > 200) throw new SalesError('Draw the boundary with 3 to 200 corners');
  const ring = openRing(list.map((q) => point(q, 'the boundary')));
  if (ring.length < 3) throw new SalesError('Draw the boundary with 3 to 200 corners');
  nearSite(ring, pr, 'the boundary');
  if (selfIntersects(ring.map(pr.toXY))) throw new SalesError('The boundary crosses itself');
  return ring;
}

/** The road surfaces for the maps, made from the centre lines. */
export function surfaces(roads, pr) {
  return roads.flatMap((r) => bufferLine(r.line.map(pr.toXY), r.width).map((piece) => piece.map(pr.toLL)));
}

// Plot sides × road segments measured at most per request. The reserve check and the frontage each go over
// them once: together under 0.2 s at the cap. Big estates with simple roads fit easily (500 plots and roads
// of 400 segments in all); a request built to stall the server does not.
const MAX_WORK = 1_000_000;
function checkWork(plots, roads) {
  const sides = plots.reduce((n, p) => n + p.polygon.length, 0);
  const segments = roads.reduce((n, r) => n + r.line.length - 1, 0);
  if (sides * segments > MAX_WORK) throw new SalesError('Too many plot corners and road points to check at once: draw roads with fewer points, or add the estate in phases');
}

/** Refuse plots that cut into a road reserve, naming them (as overlapping plots are). plots: [{ number, polygon }]. */
export function checkReserves(plots, roads, pr) {
  if (!roads.length || !plots.length) return;
  checkWork(plots, roads);
  const clash = reserveClashes(plots.map((p) => openRing(p.polygon).map(pr.toXY)), roads.map((r) => ({ line: r.line.map(pr.toXY), reserve: r.reserve })));
  if (!clash.length) return;
  const name = (j) => roads[j].name || `road ${j + 1}`;
  const list = clash.slice(0, 5).map(([i, j]) => `${plots[i].number} (${name(j)})`).join(', ');
  throw new SalesError(`These plots reach into a road reserve: ${list}${clash.length > 5 ? ` and ${clash.length - 5} more` : ''}. Move their front corners back, or make the reserve narrower.`);
}

/** "Fronts Acacia Close" for a plot next to a named road, else ''. */
export function frontageOf(polygon, roads, pr) {
  const f = facingRoad(openRing(polygon).map(pr.toXY), roads.map((r) => ({ line: r.line.map(pr.toXY), reserve: r.reserve })));
  const r = f && roads[f.index];
  return r?.name ? `Fronts ${r.name}` : '';
}
/** Frontage Kweli wrote itself: "Fronts " and the name of one of the project's roads (before or now). */
const autoFrontage = (f, roads) => roads.some((r) => r.name && f === `Fronts ${r.name}`);

/** The site entrance: a point on the boundary (snapped onto it), or null. */
export function cleanEntrance(p, boundary, pr) {
  if (p == null || p === '' || (Array.isArray(p) && !p.length)) return null;
  const pt = point(p, 'the entrance');
  if (!boundary?.length) throw new SalesError('Draw the site boundary before placing the entrance');
  const near = nearestOnRing(pr.toXY(pt), openRing(boundary).map(pr.toXY));
  if (near.distance > 30) throw new SalesError('Put the entrance on the site boundary');
  return pr.toLL(near.point);
}

/** A project's roads for the maps and the editor. Old projects have only surfaces: their lines are []. */
export const linesOf = (p) => { try { return JSON.parse(p.road_lines || '[]'); } catch { return []; } };
export const entranceOf = (p) => { try { return JSON.parse(p.entrance || 'null'); } catch { return null; } };

/**
 * Change a project's roads, boundary and entrance after setup. Plots stay where they are: a road that would
 * cut into one is refused. Frontage is filled from the nearest named road where it was empty or filled so before.
 * Returns what changed, for the audit.
 */
export async function updateRoads(tenantId, projectId, body = {}) {
  const p = await getProject(db, tenantId, projectId);
  if (p.single) throw new SalesError('A single listing has no estate roads');
  const pr = projector(p.center_lat, p.center_lon);
  const before = linesOf(p);
  const roads = body.roads !== undefined ? cleanRoads(body.roads, pr) : before;
  const boundary = body.boundary !== undefined ? cleanBoundary(body.boundary, pr) : p.boundary;
  let entrance;
  if (body.entrance !== undefined) entrance = cleanEntrance(body.entrance, boundary, pr);
  else {
    // Kept, moved onto a changed boundary, or dropped when the boundary moved away from it.
    try { entrance = cleanEntrance(entranceOf(p), boundary, pr); } catch { entrance = null; }
  }
  const plots = (await db.all('SELECT id, number, polygon, frontage, floor FROM plots WHERE tenant_id = ? AND project_id = ?', [tenantId, p.id]))
    .map((x) => ({ ...x, polygon: JSON.parse(x.polygon) }));
  // Flats share the building's footprint: only plots and houses on the ground meet the roads.
  const onGround = plots.filter((x) => x.floor == null);
  checkReserves(onGround, roads, pr);
  const surface = body.roads !== undefined ? surfaces(roads, pr) : p.roads;
  const frontages = await db.tx(async (q) => {
    await q.run('UPDATE projects SET road_lines = ?, roads = ?, boundary = ?, entrance = ?, geometry_edited = true WHERE tenant_id = ? AND id = ?',
      [JSON.stringify(roads), JSON.stringify(surface), JSON.stringify(boundary), entrance ? JSON.stringify(entrance) : '', tenantId, p.id]);
    let n = 0;
    for (const x of onGround) {
      if (x.frontage && !autoFrontage(x.frontage, before)) continue; // staff wrote their own
      const f = frontageOf(x.polygon, roads, pr);
      if (f !== (x.frontage || '')) {
        await q.run('UPDATE plots SET frontage = ? WHERE tenant_id = ? AND id = ?', [f, tenantId, x.id]);
        n++;
      }
    }
    return n;
  });
  return { roads: roads.length, named: roads.filter((r) => r.name).length, entrance: Boolean(entrance), boundary: body.boundary !== undefined, frontages };
}
