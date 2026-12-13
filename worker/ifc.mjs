// IFC (the open BIM format Revit, ArchiCAD and others export) to glTF for the capture worker, with web-ifc
// (MPL-2.0, runs locally: no paid converter, nothing leaves this computer). Each building element becomes a
// named part; rooms and flats (IfcSpace) become see-through parts named after the room, listed first, so staff
// can map them to units. Needs the packages in worker/package.json; without them the worker skips IFC jobs.
//
// web-ifc works synchronously for minutes on a big file, so the conversion runs in a child process: the
// worker's main loop keeps reporting progress and holding its lease on the job meanwhile.
import fs from 'node:fs';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ScanError } from './pipeline.mjs';
import { modelLibs } from './models.mjs';

let ifcLib = null;
/** web-ifc, or null when it isn't installed. */
export async function ifcLibs() {
  if (ifcLib !== null) return ifcLib || null;
  try {
    ifcLib = await import('web-ifc');
  } catch {
    ifcLib = false;
  }
  return ifcLib || null;
}

export const IFC_LIMITS = { maxParts: 60000, maxTriangles: 8_000_000, memory: 3 * 1024 ** 3 };

const SPACE_ALPHA = 0.18;
const typeName = (api, code) => {
  try { return (api.GetNameFromTypeCode(code) || 'Part').replace(/^Ifc/i, ''); } catch { return 'Part'; }
};
const text = (v) => (typeof v?.value === 'string' ? v.value.trim() : '');
/** IFC strings escape non-ASCII as \X2\…\X0\ (UTF-16 hex); show them as the letters they are. */
export function ifcText(s) {
  return String(s).slice(0, 2000)
    .replace(/\\X2\\([0-9A-F]+)\\X0\\/gi, (_, hex) => String.fromCharCode(...(hex.slice(0, 480).match(/.{4}/g) || []).map((h) => parseInt(h, 16))))
    .replace(/\\X\\([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120);
}

/**
 * Convert input.ifc to a GLB at `output` (Y up, metres, -z = project north; centred across, lowest point at 0).
 * Runs in a child process; stage(name, fraction) reports its progress. Returns { parts, spaces, triangles }.
 */
export async function convertIfc({ input, output, stage = () => {} }) {
  if (!(await ifcLibs()) || !(await modelLibs())) throw new ScanError('This computer can\'t convert IFC files yet', { detail: 'cd worker && npm install', retry: true });
  return new Promise((resolve, reject) => {
    const child = fork(fileURLToPath(import.meta.url), ['--convert', input, output], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let err = '', done = null;
    child.stderr.on('data', (d) => (err = (err + d).slice(-4000)));
    child.on('message', (m) => {
      if (m?.stage) stage(m.stage, m.fraction);
      else if (m?.result || m?.error) done = m;
    });
    child.on('exit', (code) => {
      if (done?.result) return resolve(done.result);
      if (done?.error) return reject(new ScanError(done.error, { detail: done.detail || '' }));
      reject(new ScanError('The IFC file could not be converted (it may be too big for this computer\'s memory)', { detail: `exit ${code}\n${err}` }));
    });
  });
}

/** The conversion itself, in the child process. */
async function convertHere(input, output, stage) {
  const W = await ifcLibs();
  const l = await modelLibs();
  stage('convert', 0.02);
  const api = new W.IfcAPI();
  await api.Init();
  let id;
  try {
    // Coordinates stay as they are (float64 here); the model is centred below, the same way every time.
    id = api.OpenModel(new Uint8Array(await fs.promises.readFile(input)), { COORDINATE_TO_ORIGIN: false, MEMORY_LIMIT: IFC_LIMITS.memory });
  } catch (e) {
    throw new ScanError('The IFC file could not be read: export it again (IFC2x3 or IFC4)', { detail: e.stack || e.message });
  }
  if (id < 0) throw new ScanError('The IFC file could not be read: export it again (IFC2x3 or IFC4)');
  try {
    const pieces = [];   // { name, space, prims: [{ pos: Float64Array, nor: Float32Array, ix: Uint32Array, color }] }
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    let triangles = 0;
    const used = new Map();
    const unique = (name) => {
      const n = (used.get(name) || 0) + 1;
      used.set(name, n);
      return n === 1 ? name : `${name} ${n}`;
    };
    const take = (mesh, space) => {
      if (pieces.length >= IFC_LIMITS.maxParts) throw new ScanError(`The model has more than ${IFC_LIMITS.maxParts} parts: export only the buildings buyers need to see`);
      const line = api.GetLine(id, mesh.expressID);
      const nm = text(line?.Name), long = text(line?.LongName);
      let name = ifcText(space ? (nm && long && nm !== long ? `${nm} ${long}` : nm || long) : nm) || `${typeName(api, line?.type)} ${mesh.expressID}`;
      // Rooms keep a name of their own each ("Living" in every flat becomes "Living 2", …), so each can be mapped.
      if (space) name = unique(name);
      const prims = [];
      for (let i = 0; i < mesh.geometries.size(); i++) {
        const pg = mesh.geometries.get(i);
        const geo = api.GetGeometry(id, pg.geometryExpressID);
        const v = api.GetVertexArray(geo.GetVertexData(), geo.GetVertexDataSize());
        const src = api.GetIndexArray(geo.GetIndexData(), geo.GetIndexDataSize());
        if (v.length && src.length) {
          triangles += src.length / 3;
          if (triangles > IFC_LIMITS.maxTriangles) throw new ScanError('The model is too detailed for phones: export a simpler version (no furniture or fittings)');
          // Bake the placement into the vertices: each part is one node at the origin, which keeps names simple.
          const t = pg.flatTransformation;
          const n = v.length / 6, pos = new Float64Array(n * 3), nor = new Float32Array(n * 3);
          for (let k = 0; k < n; k++) {
            const x = v[k * 6], y = v[k * 6 + 1], z = v[k * 6 + 2], nx = v[k * 6 + 3], ny = v[k * 6 + 4], nz = v[k * 6 + 5];
            for (let r = 0; r < 3; r++) {
              const p = t[r] * x + t[4 + r] * y + t[8 + r] * z + t[12 + r];
              pos[k * 3 + r] = p;
              if (p < min[r]) min[r] = p;
              if (p > max[r]) max[r] = p;
              nor[k * 3 + r] = t[r] * nx + t[4 + r] * ny + t[8 + r] * nz;
            }
            const len = Math.hypot(nor[k * 3], nor[k * 3 + 1], nor[k * 3 + 2]) || 1;
            nor[k * 3] /= len; nor[k * 3 + 1] /= len; nor[k * 3 + 2] /= len;
          }
          // A mirrored placement (a mirrored door or window family) turns faces inside out: turn them back.
          const det = t[0] * (t[5] * t[10] - t[9] * t[6]) - t[4] * (t[1] * t[10] - t[9] * t[2]) + t[8] * (t[1] * t[6] - t[5] * t[2]);
          const ix = new Uint32Array(src);
          if (det < 0) for (let k = 0; k + 2 < ix.length; k += 3) [ix[k + 1], ix[k + 2]] = [ix[k + 2], ix[k + 1]];
          prims.push({ pos, nor, ix, color: { x: pg.color.x, y: pg.color.y, z: pg.color.z, w: pg.color.w } });
        }
        geo.delete?.();
      }
      if (prims.length) pieces.push({ name, space, prims });
    };
    stage('convert', 0.05);
    // Rooms first: a model lists at most a couple of thousand parts to map, and rooms are what map to units.
    api.StreamAllMeshesWithTypes(id, [W.IFCSPACE], (m) => take(m, true), true);
    api.StreamAllMeshes(id, (m, i, total) => {
      take(m, false);
      if (i % 200 === 0) stage('convert', 0.1 + 0.6 * (i / Math.max(1, total)));
    }, true);
    if (!pieces.length) throw new ScanError('The IFC file has no 3D shapes: export it with the 3D view (body geometry) included');
    stage('convert', 0.75);
    // Centre it across (x, z) and stand it on y = 0, in float64, so big site coordinates keep their precision.
    const shift = [(min[0] + max[0]) / 2, min[1], (min[2] + max[2]) / 2];
    const doc = new l.core.Document();
    const buffer = doc.createBuffer();
    const scene = doc.createScene('Model');
    const materials = new Map();
    const material = (c, space) => {
      const a = space ? SPACE_ALPHA : Math.max(0.05, Math.min(1, c.w));
      const key = `${c.x.toFixed(3)},${c.y.toFixed(3)},${c.z.toFixed(3)},${a.toFixed(2)}`;
      if (!materials.has(key)) {
        const m = doc.createMaterial(space ? 'Space' : `Colour ${materials.size + 1}`)
          .setBaseColorFactor([c.x, c.y, c.z, a]).setMetallicFactor(0).setRoughnessFactor(0.9);
        if (a < 1) m.setAlphaMode('BLEND').setDoubleSided(true);
        materials.set(key, m);
      }
      return materials.get(key);
    };
    let spaces = 0;
    for (const p of pieces) {
      const gm = doc.createMesh(p.name);
      for (const q of p.prims) {
        const pos = new Float32Array(q.pos.length);
        for (let k = 0; k < pos.length; k++) pos[k] = q.pos[k] - shift[k % 3];
        gm.addPrimitive(doc.createPrimitive()
          .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(pos).setBuffer(buffer))
          .setAttribute('NORMAL', doc.createAccessor().setType('VEC3').setArray(q.nor).setBuffer(buffer))
          .setIndices(doc.createAccessor().setType('SCALAR').setArray(q.ix).setBuffer(buffer))
          .setMaterial(material(q.color, p.space)));
      }
      scene.addChild(doc.createNode(p.name).setMesh(gm));
      if (p.space) spaces++;
    }
    stage('convert', 0.85);
    await new l.core.NodeIO().write(output, doc);
    stage('convert', 1);
    return { parts: pieces.length, spaces, triangles };
  } finally {
    try { api.CloseModel(id); } catch {}
  }
}

// The child process: node ifc.mjs --convert <input> <output>
if (process.argv[2] === '--convert' && process.send && fileURLToPath(import.meta.url) === process.argv[1]) {
  const send = (m) => new Promise((r) => process.send(m, r));
  let last = 0;
  const stage = (s, fraction) => {
    if (Date.now() - last < 2000 && fraction < 1) return;
    last = Date.now();
    process.send({ stage: s, fraction });
  };
  try {
    const result = await convertHere(process.argv[3], process.argv[4], stage);
    await send({ result });
  } catch (e) {
    await send({ error: e instanceof ScanError ? e.message : 'The IFC file could not be converted', detail: String(e.detail || e.stack || e.message).slice(-4000) });
  }
  process.exit(0);
}
