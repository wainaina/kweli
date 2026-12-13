// IFC (the open BIM format Revit, ArchiCAD and others export) to glTF for the capture worker, with web-ifc
// (MPL-2.0, runs locally: no paid converter, nothing leaves this computer). Each building element becomes a
// named part; rooms and flats (IfcSpace) become see-through parts named after the room, so staff can map
// them to units. Needs the packages in worker/package.json; without them the worker skips IFC jobs.
import fs from 'node:fs';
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
const typeName = (W, api, code) => {
  try { return (api.GetNameFromTypeCode(code) || 'Part').replace(/^Ifc/i, ''); } catch { return 'Part'; }
};
const text = (v) => (typeof v?.value === 'string' ? v.value.trim() : '');
/** IFC strings escape non-ASCII as \X2\…\X0\ (UTF-16 hex); show them as the letters they are. */
export function ifcText(s) {
  return s.replace(/\\X2\\([0-9A-F]+)\\X0\\/gi, (_, hex) => String.fromCharCode(...(hex.match(/.{4}/g) || []).map((h) => parseInt(h, 16))))
    .replace(/\\X\\([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120);
}

/**
 * Convert input.ifc to a GLB at `output` (Y up, metres, -z = project north). Returns { parts, spaces, triangles }.
 * stage(name, fraction) reports progress.
 */
export async function convertIfc({ input, output, stage = () => {} }) {
  const W = await ifcLibs();
  const l = await modelLibs();
  if (!W || !l) throw new ScanError('This computer can\'t convert IFC files yet', { detail: 'cd worker && npm install', retry: true });
  stage('convert', 0.02);
  const api = new W.IfcAPI();
  await api.Init();
  let id;
  try {
    id = api.OpenModel(new Uint8Array(await fs.promises.readFile(input)), { COORDINATE_TO_ORIGIN: true, MEMORY_LIMIT: IFC_LIMITS.memory });
  } catch (e) {
    throw new ScanError('The IFC file could not be read: export it again (IFC2x3 or IFC4)', { detail: e.stack || e.message });
  }
  if (id < 0) throw new ScanError('The IFC file could not be read: export it again (IFC2x3 or IFC4)');
  try {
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
    let parts = 0, spaces = 0, triangles = 0;
    const add = (mesh, space) => {
      if (parts >= IFC_LIMITS.maxParts) throw new ScanError(`The model has more than ${IFC_LIMITS.maxParts} parts: export only the buildings buyers need to see`);
      const line = api.GetLine(id, mesh.expressID);
      const kind = typeName(W, api, line?.type);
      const name = ifcText(space ? (text(line?.LongName) && text(line?.Name) ? `${text(line.Name)} ${text(line.LongName)}` : text(line?.Name) || text(line?.LongName)) : text(line?.Name))
        || `${kind} ${mesh.expressID}`;
      const gm = doc.createMesh(name);
      for (let i = 0; i < mesh.geometries.size(); i++) {
        const pg = mesh.geometries.get(i);
        const geo = api.GetGeometry(id, pg.geometryExpressID);
        const v = api.GetVertexArray(geo.GetVertexData(), geo.GetVertexDataSize());
        const ix = api.GetIndexArray(geo.GetIndexData(), geo.GetIndexDataSize());
        if (v.length && ix.length) {
          triangles += ix.length / 3;
          if (triangles > IFC_LIMITS.maxTriangles) throw new ScanError('The model is too detailed for phones: export a simpler version (no furniture or fittings)');
          // Bake the placement into the vertices: each part is then one node at the origin, which keeps names simple.
          const t = pg.flatTransformation;
          const n = v.length / 6, pos = new Float32Array(n * 3), nor = new Float32Array(n * 3);
          for (let k = 0; k < n; k++) {
            const x = v[k * 6], y = v[k * 6 + 1], z = v[k * 6 + 2], nx = v[k * 6 + 3], ny = v[k * 6 + 4], nz = v[k * 6 + 5];
            for (let r = 0; r < 3; r++) {
              pos[k * 3 + r] = t[r] * x + t[4 + r] * y + t[8 + r] * z + t[12 + r];
              nor[k * 3 + r] = t[r] * nx + t[4 + r] * ny + t[8 + r] * nz;
            }
            const len = Math.hypot(nor[k * 3], nor[k * 3 + 1], nor[k * 3 + 2]) || 1;
            nor[k * 3] /= len; nor[k * 3 + 1] /= len; nor[k * 3 + 2] /= len;
          }
          const prim = doc.createPrimitive()
            .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(pos).setBuffer(buffer))
            .setAttribute('NORMAL', doc.createAccessor().setType('VEC3').setArray(nor).setBuffer(buffer))
            .setIndices(doc.createAccessor().setType('SCALAR').setArray(new Uint32Array(ix)).setBuffer(buffer))
            .setMaterial(material(pg.color, space));
          gm.addPrimitive(prim);
        }
        geo.delete?.();
      }
      if (!gm.listPrimitives().length) return gm.dispose();
      scene.addChild(doc.createNode(name).setMesh(gm));
      parts++;
      if (space) spaces++;
    };
    stage('convert', 0.1);
    api.StreamAllMeshes(id, (m, i, total) => {
      add(m, false);
      if (i % 200 === 0) stage('convert', 0.1 + 0.6 * (i / Math.max(1, total)));
    }, true);
    api.StreamAllMeshesWithTypes(id, [W.IFCSPACE], (m) => add(m, true), true);
    if (!parts) throw new ScanError('The IFC file has no 3D shapes: export it with the 3D view (body geometry) included');
    stage('convert', 0.8);
    await new l.core.NodeIO().write(output, doc);
    stage('convert', 1);
    return { parts, spaces, triangles };
  } finally {
    try { api.CloseModel(id); } catch {}
  }
}
