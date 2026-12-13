// 3D models of a development (an architect's glTF/GLB, or an IFC converted by the worker): the checks on the
// file, where it sits on the map, which of its parts are which units, and the spots a buyer walks to.
import { SalesError } from './sales.js';

export const GLB_MAX_BYTES = 150 * 1024 * 1024;        // what staff may upload
export const IFC_MAX_BYTES = 300 * 1024 * 1024;
export const PUBLISHED_MAX_BYTES = 40 * 1024 * 1024;   // what buyers download; bigger uploads are optimized by the worker
export const MAX_NODES = 2000;
const MAX_STATIONS = 12;

// Extensions three.js and Cesium both read; anything else might show wrong, so it is refused with its name.
const ALLOWED = [/^KHR_draco_mesh_compression$/, /^EXT_meshopt_compression$/, /^KHR_texture_basisu$/, /^KHR_materials_\w+$/,
  /^KHR_mesh_quantization$/, /^KHR_texture_transform$/, /^KHR_lights_punctual$/, /^EXT_texture_webp$/];

const text = (v, max) => String(v ?? '').trim().slice(0, max);

/** Is this the start of a binary glTF? */
export const isGlb = (buf) => Buffer.isBuffer(buf) && buf.length >= 20 && buf.toString('latin1', 0, 4) === 'glTF';
/** Is this the start of an IFC (STEP) file? */
export const isIfc = (buf) => Buffer.isBuffer(buf) && /^(?:\xEF\xBB\xBF)?\s*ISO-10303-21;/.test(buf.toString('latin1', 0, 64)); // a UTF-8 BOM may come first

/**
 * Check a GLB and read what staff need from it. Returns { json, nodes } where nodes are the names of its
 * parts (for mapping to units). Throws a SalesError that says what to change in the export.
 */
export function checkGlb(buf) {
  if (!isGlb(buf)) throw new SalesError('That isn\'t a .glb file. Export the model as binary glTF (.glb)');
  const version = buf.readUInt32LE(4);
  if (version !== 2) throw new SalesError(`That is glTF version ${version}: export as glTF 2.0`);
  if (buf.readUInt32LE(8) !== buf.length) throw new SalesError('The .glb file is cut short: export it again');
  const jsonLen = buf.readUInt32LE(12);
  if (buf.readUInt32LE(16) !== 0x4e4f534a || 20 + jsonLen > buf.length) throw new SalesError('The .glb file has no model description: export it again');
  let json;
  try {
    json = JSON.parse(buf.toString('utf8', 20, 20 + jsonLen));
  } catch {
    throw new SalesError('The .glb file\'s model description can\'t be read: export it again');
  }
  if (!json || typeof json !== 'object' || String(json.asset?.version || '') !== '2.0') throw new SalesError('Export as glTF 2.0');
  for (const k of ['extensionsUsed', 'extensionsRequired', 'buffers', 'images', 'meshes', 'nodes']) {
    if (json[k] !== undefined && !Array.isArray(json[k])) throw new SalesError('The .glb file\'s model description is damaged: export it again');
  }
  const used = [...new Set([...(json.extensionsUsed || []), ...(json.extensionsRequired || [])].map(String))];
  const odd = used.filter((e) => !ALLOWED.some((r) => r.test(e)));
  if (odd.length) throw new SalesError(`The model uses ${odd.join(', ')}, which buyers' browsers can't show: export without ${odd.length > 1 ? 'them' : 'it'}`);
  // Everything inside the one file: a link to another file would be missing (or fetch from somewhere else).
  for (const x of [...(json.buffers || []), ...(json.images || [])]) {
    if (x && x.uri !== undefined && !String(x.uri).startsWith('data:')) throw new SalesError('The model points to other files: export as a single .glb with textures inside');
  }
  if (!(json.meshes || []).length) throw new SalesError('The model has no shapes in it');
  const names = [];
  const seen = new Set();
  const all = json.nodes || [];
  for (const n of all) {
    const name = text(n?.name, 200);
    if (!name || RESERVED_NAMES.has(name) || seen.has(name) || (n.mesh === undefined && !(Array.isArray(n.children) && n.children.length))) continue;
    seen.add(name);
    names.push(name);
    if (names.length >= MAX_NODES) break;
  }
  return { json, nodes: names, tree: tree(all, seen) };
}

// Part names a browser would confuse with an object's own workings.
const RESERVED_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_TREE = 50000;

/**
 * Which part a clicked shape belongs to: each node's parent and its name if it can be mapped (else ''), by its
 * index in the file. The map walks up from the shape clicked to the nearest part mapped to a unit.
 */
function tree(all, named) {
  if (!all.length || all.length > MAX_TREE) return null;
  const parent = new Array(all.length).fill(-1);
  all.forEach((n, i) => {
    for (const c of Array.isArray(n?.children) ? n.children : []) if (Number.isInteger(c) && c >= 0 && c < all.length && c !== i) parent[c] = i;
  });
  const name = all.map((n) => { const s = text(n?.name, 200); return named.has(s) ? s : ''; });
  return { parent, name };
}

/** Metres between two points (haversine). */
export function metres(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(a)));
}

export const UNITS = { m: 1, cm: 0.01, mm: 0.001, in: 0.0254, ft: 0.3048 };
const n = (v, lo, hi, what) => {
  const x = Number(v);
  if (v === '' || v == null || !Number.isFinite(x) || x < lo || x > hi) throw new SalesError(`${what} must be between ${lo} and ${hi}`);
  return x;
};

/** Where the model sits: near its project, at a sane height, turned and scaled. */
export function checkPlacement(p, project) {
  if (!p || typeof p !== 'object') throw new SalesError('Say where the model sits');
  const lon = n(p.lon, -180, 180, 'Longitude');
  const lat = n(p.lat, -90, 90, 'Latitude');
  if (project && metres(lat, lon, project.center_lat, project.center_lon) > 2000) throw new SalesError('The model is more than 2 km from the project: move it onto the site');
  const units = UNITS[p.units] ? p.units : 'm';
  const r6 = (v) => Math.round(v * 1e7) / 1e7;
  return {
    lon: r6(lon), lat: r6(lat),
    height: Math.round(n(p.height ?? project?.elevation ?? 0, -500, 9000, 'The height') * 100) / 100,
    heading: Math.round((((n(p.heading ?? 0, -360, 720, 'The direction') % 360) + 360) % 360) * 10) / 10,
    scale: n(p.scale ?? 1, 0.0001, 1000, 'The scale'),
    units,
  };
}

/** Which part is which unit: each part named in the model, each unit in the project, each unit once. */
export function checkParts(parts, nodes, plotIds) {
  if (parts == null) return {};
  if (typeof parts !== 'object' || Array.isArray(parts)) throw new SalesError('parts must map model parts to units');
  const entries = Object.entries(parts).filter(([, v]) => v);
  if (entries.length > MAX_NODES) throw new SalesError(`Up to ${MAX_NODES} parts`);
  const known = new Set(nodes || []);
  const inProject = new Set(plotIds);
  const used = new Map();
  const out = Object.create(null);
  for (const [node, plot] of entries) {
    if (!known.has(node)) throw new SalesError(`The model has no part called "${text(node, 60)}"`);
    const id = String(plot);
    if (!inProject.has(id)) throw new SalesError(`"${text(node, 60)}" is mapped to a unit that isn't in this project`);
    if (used.has(id)) throw new SalesError(`One unit is mapped to two parts: "${used.get(id)}" and "${text(node, 60)}"`);
    used.set(id, node);
    out[node] = id;
  }
  return out;
}

/** Spots a buyer walks to inside the model: names, positions and where they look, in the model's metres. */
export function checkStations(stations) {
  if (stations == null) return [];
  if (!Array.isArray(stations)) throw new SalesError('stations must be a list');
  if (stations.length > MAX_STATIONS) throw new SalesError(`Up to ${MAX_STATIONS} spots`);
  const names = new Set();
  return stations.map((s, i) => {
    const name = text(s?.name, 60);
    if (!name) throw new SalesError(`Spot ${i + 1} needs a name`);
    if (names.has(name.toLowerCase())) throw new SalesError(`Two spots are called "${name}"`);
    names.add(name.toLowerCase());
    const v3 = (v) => Array.isArray(v) && v.length === 3 && v.every((x) => Number.isFinite(Number(x)) && Math.abs(Number(x)) <= 5000);
    if (!v3(s.pos) || !v3(s.look)) throw new SalesError(`Spot "${name}" has no position`);
    const r = (v) => Math.round(Number(v) * 100) / 100;
    return { name, pos: s.pos.map(r), look: s.look.map(r) };
  });
}
