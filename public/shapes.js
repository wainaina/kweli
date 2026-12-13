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
// Outlines are stored to 7 decimal places of a degree (about 1 cm), so a corner snapped onto a
// neighbour's side can sit a centimetre off it. Anything closer than TOL counts as touching.
export const TOL = 0.02; // metres
const dist = (p, a, b) => {
  const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
  return L < EPS ? Math.hypot(p[0] - a[0], p[1] - a[1]) : cross(a, b, p) / L; // signed
};
const onSegment = (p, a, b) => {
  const L2 = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2;
  const t = L2 < EPS ? 0 : ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / L2;
  return t >= -EPS && t <= 1 + EPS && Math.abs(dist(p, a, b)) < TOL;
};

/** Do segments ab and cd cross, each passing more than TOL through the other (touching doesn't count)? */
export function segmentsCross(a, b, c, d) {
  const d1 = dist(a, c, d);
  const d2 = dist(b, c, d);
  const d3 = dist(c, a, b);
  const d4 = dist(d, a, b);
  return ((d1 > TOL && d2 < -TOL) || (d1 < -TOL && d2 > TOL)) && ((d3 > TOL && d4 < -TOL) || (d3 < -TOL && d4 > TOL));
}

/** Crossing sides, or a corner resting on a side that isn't its own ("pinched"). */
export function selfIntersects(xy) {
  const n = xy.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (j === i + 1 || (i === 0 && j === n - 1)) continue; // neighbouring edges share a corner
      if (segmentsCross(xy[i], xy[(i + 1) % n], xy[j], xy[(j + 1) % n])) return true;
    }
    for (let j = 0; j < n; j++) {
      if (j === i || (j + 1) % n === i) continue;
      if (onSegment(xy[i], xy[j], xy[(j + 1) % n])) return true;
    }
  }
  return false;
}

/** Strictly inside: more than TOL from every side. */
export function inside(p, xy) {
  let hit = false;
  for (let i = 0, j = xy.length - 1; i < xy.length; j = i++) {
    if (onSegment(p, xy[j], xy[i])) return false;
    const [xi, yi] = xy[i];
    const [xj, yj] = xy[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) hit = !hit;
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

/** Points just inside each side (a few cm in from its middle and its thirds): where overlaps show first. */
function probes(xy) {
  const signed = xy.reduce((s, p, i) => s + p[0] * xy[(i + 1) % xy.length][1] - xy[(i + 1) % xy.length][0] * p[1], 0);
  const turn = signed > 0 ? 1 : -1; // inward is to the left of each side for a counter-clockwise ring
  const out = [interiorPoint(xy)];
  const IN = 5 * TOL;
  for (let i = 0; i < xy.length; i++) {
    const [a, b] = [xy[i], xy[(i + 1) % xy.length]];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (L < 4 * IN) continue;
    const [nx, ny] = [(-(b[1] - a[1]) / L) * turn * IN, ((b[0] - a[0]) / L) * turn * IN];
    for (const t of [1 / 3, 1 / 2, 2 / 3]) out.push([a[0] + t * (b[0] - a[0]) + nx, a[1] + t * (b[1] - a[1]) + ny]);
  }
  return out.filter((p) => inside(p, xy));
}

const box = (xy) => [Math.min(...xy.map((p) => p[0])), Math.min(...xy.map((p) => p[1])), Math.max(...xy.map((p) => p[0])), Math.max(...xy.map((p) => p[1]))];

/** Do two shapes overlap (sharing a side or a corner is fine)? */
export function overlaps(a, b) {
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) if (segmentsCross(a[i], a[(i + 1) % a.length], b[j], b[(j + 1) % b.length])) return true;
  }
  return probes(a).some((p) => inside(p, b)) || probes(b).some((p) => inside(p, a));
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
      if (boxes[j][0] >= boxes[i][2] - TOL) break;
      if (boxes[j][1] >= boxes[i][3] - TOL || boxes[i][1] >= boxes[j][3] - TOL) continue;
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
    // Stretch each piece by half the width where it meets the next, so bends have no gaps; a road's own ends stay
    // square at its end points (inside its reserve, which is measured from the centre line).
    const s0 = i > 0 ? h : 0, s1 = i < xy.length - 2 ? h : 0;
    const [ax, ay, bx, by] = [x1 - ux * s0, y1 - uy * s0, x2 + ux * s1, y2 + uy * s1];
    out.push([[ax + nx, ay + ny], [bx + nx, by + ny], [bx - nx, by - ny], [ax - nx, ay - ny]]);
  }
  return out;
}

// ---------- reshaping (the wizard's "Select and adjust" tools); all in local metres ----------
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const len = (v) => Math.hypot(v[0], v[1]);

/** Turn points by deg (anticlockwise, as on a map seen from above) about pivot. */
export function rotateAbout(xy, pivot, deg) {
  const t = (deg * Math.PI) / 180;
  const [c, s] = [Math.cos(t), Math.sin(t)];
  return xy.map(([x, y]) => {
    const [dx, dy] = [x - pivot[0], y - pivot[1]];
    return [pivot[0] + dx * c - dy * s, pivot[1] + dx * s + dy * c];
  });
}

/** Move points by [dx, dy]. */
export const translate = (xy, [dx, dy]) => xy.map(([x, y]) => [x + dx, y + dy]);

/** Grow or shrink a shape about its centroid until it covers `target` m², keeping its proportions. */
export function scaleToArea(xy, target) {
  const a = area(xy);
  if (!(a > 0) || !(target > 0)) return xy;
  const k = Math.sqrt(target / a);
  const c = centroid(xy);
  return xy.map(([x, y]) => [c[0] + (x - c[0]) * k, c[1] + (y - c[1]) * k]);
}

/** Side i (corner i → corner i+1) in metres. */
export const sideLength = (xy, i) => len(sub(xy[(i + 1) % xy.length], xy[i]));

/**
 * Make side i exactly `metres` long by moving its far corner (i+1) along the side's direction.
 * In a rectangle-like plot, the next corner moves with it, so the opposite side stays parallel.
 */
export function setSideLength(xy, i, metres) {
  const n = xy.length;
  const j = (i + 1) % n;
  const dir = sub(xy[j], xy[i]);
  const L = len(dir);
  if (!(L > 0) || !(metres > 0)) return xy;
  const shift = [(dir[0] / L) * (metres - L), (dir[1] / L) * (metres - L)];
  const out = xy.map((p) => [...p]);
  out[j] = [out[j][0] + shift[0], out[j][1] + shift[1]];
  // A four-cornered plot keeps its shape: the corner after j moves too (unless that's corner i itself).
  const k = (j + 1) % n;
  if (n === 4 && k !== i) out[k] = [out[k][0] + shift[0], out[k][1] + shift[1]];
  return out;
}

/** A new corner halfway along side i. */
export const insertCorner = (xy, i) => {
  const j = (i + 1) % xy.length;
  return [...xy.slice(0, i + 1), [(xy[i][0] + xy[j][0]) / 2, (xy[i][1] + xy[j][1]) / 2], ...xy.slice(i + 1)];
};

/** Remove corner i (a shape keeps at least 3). */
export const removeCorner = (xy, i) => (xy.length > 3 ? xy.filter((_, k) => k !== i) : xy);

// ---------- roads: reserves and frontage (local metres) ----------
/** Distance from p to the segment a–b, unsigned. */
export function segmentDistance(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const L2 = dx * dx + dy * dy;
  const t = L2 < EPS ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** How far a plot (closed ring) is from a road's centre line (open polyline): 0 if the line enters it. */
export function ringLineDistance(xy, line) {
  let d = Infinity;
  for (let i = 0; i < line.length - 1; i++) {
    for (let j = 0; j < xy.length; j++) {
      const a = xy[j], b = xy[(j + 1) % xy.length];
      if (segmentsCross(line[i], line[i + 1], a, b)) return 0;
      d = Math.min(d, segmentDistance(a, line[i], line[i + 1]), segmentDistance(line[i], a, b), segmentDistance(line[i + 1], a, b));
    }
  }
  if (line.some((p) => inside(p, xy))) return 0;
  return d;
}

/** The nearest point on a closed ring to p, and how far it is: { point, distance, side }. */
export function nearestOnRing(p, xy) {
  let best = { point: xy[0], distance: Infinity, side: 0 };
  for (let i = 0; i < xy.length; i++) {
    const a = xy[i], b = xy[(i + 1) % xy.length];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const L2 = dx * dx + dy * dy;
    const t = L2 < EPS ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2));
    const q = [a[0] + t * dx, a[1] + t * dy];
    const d = Math.hypot(p[0] - q[0], p[1] - q[1]);
    if (d < best.distance) best = { point: q, distance: d, side: i };
  }
  return best;
}

/**
 * Roads a plot cuts into: its outline comes nearer a road's centre line than half the road reserve.
 * plots and roads in local metres: plots [[x, y]…], roads [{ line, reserve }]. Returns [[plotIndex, roadIndex]].
 */
const bbox = (pts, pad = 0) => {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  return [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
};
const apart = (a, b) => a[2] < b[0] || b[2] < a[0] || a[3] < b[1] || b[3] < a[1];

export function reserveClashes(plots, roads) {
  const out = [];
  // Only pairs whose boxes (the road's widened by half its reserve) touch are measured: big estates stay quick.
  const rb = roads.map((r) => bbox(r.line, r.reserve / 2));
  plots.forEach((xy, i) => {
    const pb = bbox(xy);
    roads.forEach((r, j) => {
      if (!apart(pb, rb[j]) && ringLineDistance(xy, r.line) < r.reserve / 2 - TOL) out.push([i, j]);
    });
  });
  return out;
}

/** The road a plot faces: the nearest within `near` metres of its reserve edge, or null. { index, distance } */
export function facingRoad(xy, roads, near = 3) {
  let best = null;
  const pb = bbox(xy);
  roads.forEach((r, j) => {
    if (apart(pb, bbox(r.line, r.reserve / 2 + near))) return;
    const d = ringLineDistance(xy, r.line) - r.reserve / 2;
    if (d <= near && (!best || d < best.distance)) best = { index: j, distance: d };
  });
  return best;
}
