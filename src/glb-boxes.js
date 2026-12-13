// A tiny binary glTF (.glb) writer for boxes: each box is a named part with its own colour. Used to make the
// demo development's model (scripts/make-demo-model.js) and models in tests; real models come from architects.
//
//   buildGlb([{ name: 'Unit A1', min: [x, y, z], max: [x, y, z], color: [r, g, b, a] }, ...]) -> Buffer
// Metres, y up (glTF's convention).

const FACES = [
  // normal, then the 4 corners as [x,y,z] picks from min (0) / max (1)
  [[1, 0, 0], [[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1]]],
  [[-1, 0, 0], [[0, 0, 1], [0, 1, 1], [0, 1, 0], [0, 0, 0]]],
  [[0, 1, 0], [[0, 1, 1], [1, 1, 1], [1, 1, 0], [0, 1, 0]]],
  [[0, -1, 0], [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]]],
  [[0, 0, 1], [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]]],
  [[0, 0, -1], [[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]]],
];

export function buildGlb(boxes, { extensionsUsed, extraJson } = {}) {
  const chunks = [];
  let offset = 0;
  const views = [];
  const accessors = [];
  const add = (typed, target) => {
    const buf = Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength);
    const pad = (4 - (buf.length % 4)) % 4;
    views.push({ buffer: 0, byteOffset: offset, byteLength: buf.length, target });
    chunks.push(buf, Buffer.alloc(pad));
    offset += buf.length + pad;
    return views.length - 1;
  };
  const meshes = [];
  const materials = [];
  const nodes = [];
  boxes.forEach((b, i) => {
    const pos = [];
    const nor = [];
    const idx = [];
    for (const [n, corners] of FACES) {
      const base = pos.length / 3;
      for (const c of corners) {
        pos.push(c[0] ? b.max[0] : b.min[0], c[1] ? b.max[1] : b.min[1], c[2] ? b.max[2] : b.min[2]);
        nor.push(...n);
      }
      idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    const p = new Float32Array(pos);
    const pv = add(p, 34962);
    accessors.push({ bufferView: pv, componentType: 5126, count: pos.length / 3, type: 'VEC3', min: [...b.min], max: [...b.max] });
    const pa = accessors.length - 1;
    accessors.push({ bufferView: add(new Float32Array(nor), 34962), componentType: 5126, count: nor.length / 3, type: 'VEC3' });
    const na = accessors.length - 1;
    accessors.push({ bufferView: add(new Uint16Array(idx), 34963), componentType: 5123, count: idx.length, type: 'SCALAR' });
    const ia = accessors.length - 1;
    materials.push({ name: `${b.name} finish`, pbrMetallicRoughness: { baseColorFactor: b.color || [0.85, 0.83, 0.78, 1], metallicFactor: 0, roughnessFactor: 0.9 } });
    meshes.push({ name: b.name, primitives: [{ attributes: { POSITION: pa, NORMAL: na }, indices: ia, material: i }] });
    nodes.push({ name: b.name, mesh: i });
  });
  const bin = Buffer.concat(chunks);
  const json = {
    asset: { version: '2.0', generator: 'Kweli glb-boxes' },
    scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes, meshes, materials, accessors, bufferViews: views,
    buffers: [{ byteLength: bin.length }],
    ...(extensionsUsed && { extensionsUsed }),
    ...extraJson,
  };
  let js = Buffer.from(JSON.stringify(json));
  js = Buffer.concat([js, Buffer.alloc((4 - (js.length % 4)) % 4, 0x20)]);
  const total = 12 + 8 + js.length + 8 + bin.length;
  const head = Buffer.alloc(12);
  head.write('glTF', 0, 'latin1');
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(total, 8);
  const jh = Buffer.alloc(8);
  jh.writeUInt32LE(js.length, 0);
  jh.writeUInt32LE(0x4e4f534a, 4);
  const bh = Buffer.alloc(8);
  bh.writeUInt32LE(bin.length, 0);
  bh.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([head, jh, js, bh, bin]);
}
