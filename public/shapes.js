// Plane geometry for plot outlines, shared by the wizard's drawing tool (browser) and the server's checks.
// Shapes are [lon, lat] rings; checks run in local metres around the site, which is exact enough at
// estate scale (a few km).

/** A local flat projection around (lat0, lon0): [lon, lat] ⇄ [x east, y north] in metres. */
export function projector(lat0, lon0) {
  const k = 111320 * Math.cos((lat0 * Math.PI) / 180);
  return {
    toXY: ([lon, lat]) => [(lon - lon0) * k, (lat - lat0) * 111320],
    toLL: ([x, y]) => [+(lon0 + x / k).toFixed(7), +(lat0 + y / 111320).toFixed(7)],
  };
}

/** Drop a repeated closing point. */
export const open = (ring) => (ring.length > 1 && ring[0][0] === ring.at(-1)[0] && ring[0][1] === ring.at(-1)[1] ? ring.slice(0, -1) : ring);

export function area(xy) {
  let s = 0;
  for (let i = 0; i < xy.length; i++) {
    const [x1, y1] = xy[i];
    const [x2, y2] = xy[(i + 1) % xy.length];
    s += x1 * y2 - x2 * y1;
  }
  return Math.abs(s) / 2;
}

export const centroid = (xy) => [xy.reduce((s, p) => s + p[0], 0) / xy.length, xy.reduce((s, p) => s + p[1], 0) / xy.length];

const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
const EPS = 1e-6;

/** Do segments ab and cd cross at a point inside both (touching ends or running along each other don't count)? */
export function segmentsCross(a, b, c, d) {
  const d1 = cross(c, d, a);
  const d2 = cross(c, d, b);
  const d3 = cross(a, b, c);
  const d4 = cross(a, b, d);
  return ((d1 > EPS && d2 < -EPS) || (d1 < -EPS && d2 > EPS)) && ((d3 > EPS && d4 < -EPS) || (d3 < -EPS && d4 > EPS));
}

export function selfIntersects(xy) {
  const n = xy.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (j === i + 1 || (i === 0 && j === n - 1)) continue; // neighbouring edges share a corner
      if (segmentsCross(xy[i], xy[(i + 1) % n], xy[j], xy[(j + 1) % n])) return true;
    }
  }
  return false;
}

/** Strictly inside (points on the edge are not inside). */
export function inside([x, y], xy) {
  let hit = false;
  for (let i = 0, j = xy.length - 1; i < xy.length; j = i++) {
    const [xi, yi] = xy[i];
    const [xj, yj] = xy[j];
    const onEdge = Math.abs(cross(xy[j], xy[i], [x, y])) < 1e-4 * (1 + Math.hypot(xi - xj, yi - yj))
      && x >= Math.min(xi, xj) - EPS && x <= Math.max(xi, xj) + EPS && y >= Math.min(yi, yj) - EPS && y <= Math.max(yi, yj) + EPS;
    if (onEdge) return false;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

/** A point inside the shape (the centroid, unless the shape is concave around it). */
export function interiorPoint(xy) {
  const c = centroid(xy);
  if (inside(c, xy)) return c;
  for (let i = 1; i < xy.length - 1; i++) {
    const t = centroid([xy[0], xy[i], xy[i + 1]]);
    if (inside(t, xy)) return t;
  }
  return c;
}

const box = (xy) => [Math.min(...xy.map((p) => p[0])), Math.min(...xy.map((p) => p[1])), Math.max(...xy.map((p) => p[0])), Math.max(...xy.map((p) => p[1]))];

/** Do two shapes overlap (sharing an edge or a corner is fine)? */
export function overlaps(a, b) {
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) if (segmentsCross(a[i], a[(i + 1) % a.length], b[j], b[(j + 1) % b.length])) return true;
  }
  return inside(interiorPoint(a), b) || inside(interiorPoint(b), a);
}

/** Every overlapping pair [i, j] among shapes (local metres). Boxes first, so large estates stay quick. */
export function findOverlaps(shapes) {
  const boxes = shapes.map(box);
  const out = [];
  const order = shapes.map((_, i) => i).sort((i, j) => boxes[i][0] - boxes[j][0]);
  for (let a = 0; a < order.length; a++) {
    const i = order[a];
    for (let b = a + 1; b < order.length; b++) {
      const j = order[b];
      if (boxes[j][0] >= boxes[i][2] - EPS) break;
      if (boxes[j][1] >= boxes[i][3] - EPS || boxes[i][1] >= boxes[j][3] - EPS) continue;
      if (overlaps(shapes[i], shapes[j])) out.push(i < j ? [i, j] : [j, i]);
    }
  }
  return out;
}

/** A road drawn as a centre line, as polygons of the given width (one per stretch, overlapping at bends). */
export function bufferLine(xy, width) {
  const h = width / 2;
  const out = [];
  for (let i = 0; i < xy.length - 1; i++) {
    const [x1, y1] = xy[i];
    const [x2, y2] = xy[i + 1];
    const len = Math.hypot(x2 - x1, y2 - y1);
    if (len < EPS) continue;
    const [ux, uy] = [(x2 - x1) / len, (y2 - y1) / len];
    const [nx, ny] = [-uy * h, ux * h];
    // Stretch each piece by half the width at both ends so bends have no gaps.
    const [ax, ay, bx, by] = [x1 - ux * h, y1 - uy * h, x2 + ux * h, y2 + uy * h];
    out.push([[ax + nx, ay + ny], [bx + nx, by + ny], [bx - nx, by - ny], [ax - nx, ay - ny]]);
  }
  return out;
}
