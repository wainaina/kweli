// Roads of an estate, kept as what was drawn: a centre line, a width, a name, the road reserve plots must keep
// out of, and the building line (how far back from the reserve a house must stand). The road surfaces shown on
// the maps are made from them. Staff can change roads and the site entrance after setup; plots already drawn
// are checked against the reserves, and each plot's frontage says which road it faces.
import { db } from './db.js';
import { SalesError } from './sales.js';
import { getProject } from './sales.js';
import { projector, bufferLine, reserveClashes, facingRoad, nearestOnRing, open as openRing } from '../public/shapes.js';

export const MAX_ROADS = 100;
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

export function cleanRoads(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new SalesError('roads must be a list');
  if (list.length > MAX_ROADS) throw new SalesError(`Up to ${MAX_ROADS} roads`);
  return list.map(cleanRoad);
}

/** The road surfaces for the maps, made from the centre lines. */
export function surfaces(roads, pr) {
  return roads.flatMap((r) => bufferLine(r.line.map(pr.toXY), r.width).map((piece) => piece.map(pr.toLL)));
}

/** Refuse plots that cut into a road reserve, naming them (as overlapping plots are). plots: [{ number, polygon }]. */
export function checkReserves(plots, roads, pr) {
  if (!roads.length || !plots.length) return;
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
const AUTO_FRONTAGE = /^Fronts .{1,60}$/;

/** The site entrance: a point on the boundary (snapped onto it), or null. */
export function cleanEntrance(p, boundary, pr) {
  if (p == null || p === '' || (Array.isArray(p) && !p.length)) return null;
  const pt = point(p, 'the entrance');
  if (!boundary?.length) return pt;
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
  const roads = body.roads !== undefined ? cleanRoads(body.roads) : linesOf(p);
  let boundary = p.boundary;
  if (body.boundary !== undefined) {
    if (!Array.isArray(body.boundary) || body.boundary.length < 3 || body.boundary.length > 200) throw new SalesError('Draw the boundary with 3 to 200 corners');
    boundary = openRing(body.boundary.map((q) => point(q, 'the boundary')));
  }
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
  await db.run('UPDATE projects SET road_lines = ?, roads = ?, boundary = ?, entrance = ? WHERE tenant_id = ? AND id = ?',
    [JSON.stringify(roads), JSON.stringify(surface), JSON.stringify(boundary), entrance ? JSON.stringify(entrance) : '', tenantId, p.id]);
  let frontages = 0;
  for (const x of onGround) {
    if (x.frontage && !AUTO_FRONTAGE.test(x.frontage)) continue; // staff wrote their own
    const f = frontageOf(x.polygon, roads, pr);
    if (f !== (x.frontage || '')) {
      await db.run('UPDATE plots SET frontage = ? WHERE tenant_id = ? AND id = ?', [f, tenantId, x.id]);
      frontages++;
    }
  }
  return { roads: roads.length, named: roads.filter((r) => r.name).length, entrance: Boolean(entrance), boundary: body.boundary !== undefined, frontages };
}
