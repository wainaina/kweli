// Make a simple 3D model (.glb) of an apartment project from its drawn building, for trying the 3D model
// feature without an architect's file: one box per flat, named "Flat <number>", plus the podium and the core.
//
//   node scripts/demo-model.js <project.json> <out.glb>
// project.json is what GET /api/projects/<id> returns. Upload the file as a new 3D model of that project,
// place it at the latitude and longitude it prints (facing as printed), and "Match by name" maps the flats.
import fs from 'node:fs';
import { buildGlb } from '../src/glb-boxes.js';

/** Boxes in the building's own frame (x along the building, z across it, y up), metres from its centre. */
export function boxesFor(project) {
  const b = project.building;
  const lat0 = project.center_lat, lon0 = project.center_lon;
  const k = Math.cos((lat0 * Math.PI) / 180);
  const r = ((b.heading || 0) * Math.PI) / 180;
  // East/north metres, then turned so the building's long side runs along x.
  const local = ([lon, lat]) => {
    const e = (lon - lon0) * 111320 * k, n = (lat - lat0) * 111320;
    return [e * Math.cos(r) + n * Math.sin(r), -(-e * Math.sin(r) + n * Math.cos(r))]; // glTF: -z is north
  };
  const bbox = (poly) => {
    const pts = poly.map(local);
    const xs = pts.map((p) => p[0]), zs = pts.map((p) => p[1]);
    return { x0: Math.min(...xs), x1: Math.max(...xs), z0: Math.min(...zs), z1: Math.max(...zs) };
  };
  const boxes = [];
  const fp = bbox(b.footprint);
  boxes.push({ name: 'Podium', min: [fp.x0, 0, fp.z0], max: [fp.x1, b.podiumHeight - 0.2, fp.z1], color: [0.43, 0.48, 0.51, 1] });
  const top = b.podiumHeight + b.floors * b.floorHeight;
  const core = bbox(b.core);
  boxes.push({ name: 'Core', min: [core.x0, b.podiumHeight, core.z0], max: [core.x1, top + 3, core.z1], color: [0.85, 0.83, 0.8, 1] });
  boxes.push({ name: 'Roof', min: [fp.x0, top, fp.z0], max: [fp.x1, top + 0.5, fp.z1], color: [0.81, 0.79, 0.75, 1] });
  for (const u of project.plots) {
    if (u.floor == null) continue;
    const q = bbox(u.polygon);
    const base = b.podiumHeight + (u.floor - 1) * b.floorHeight;
    boxes.push({ name: `Flat ${u.number}`, min: [q.x0 + 0.15, base, q.z0 + 0.15], max: [q.x1 - 0.15, base + b.floorHeight - 0.35, q.z1 - 0.15], color: [0.95, 0.93, 0.88, 1] });
  }
  return boxes;
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const [src, out] = process.argv.slice(2);
  if (!src || !out) {
    console.error('node scripts/demo-model.js <project.json> <out.glb>');
    process.exit(2);
  }
  const project = JSON.parse(fs.readFileSync(src, 'utf8'));
  if (!project.building?.footprint) throw new Error('That project has no drawn building (apartments only)');
  const glb = buildGlb(boxesFor(project));
  fs.writeFileSync(out, glb);
  console.log(`${out}: ${(glb.length / 1024).toFixed(0)} KB. Place it at ${project.center_lat}, ${project.center_lon}, facing ${-(project.building.heading || 0)}°, height = the site's ground.`);
}
