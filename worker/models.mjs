// 3D models for the capture worker: make an architect's model small enough for buyers' phones, and a light
// copy for the free preview of a gated tour. CPU only. Needs the packages in worker/package.json
// (cd worker && npm install); without them the worker simply doesn't take model jobs.
import fs from 'node:fs';
import path from 'node:path';
import { ScanError } from './pipeline.mjs';

let libs = null;
/** The glTF packages, or null when they aren't installed. */
export async function modelLibs() {
  if (libs !== null) return libs || null;
  try {
    const [core, ext, fn, mo] = await Promise.all([
      import('@gltf-transform/core'), import('@gltf-transform/extensions'), import('@gltf-transform/functions'), import('meshoptimizer'),
    ]);
    await Promise.all([mo.MeshoptEncoder.ready, mo.MeshoptDecoder.ready, mo.MeshoptSimplifier.ready]);
    libs = { core, ext, fn, mo };
  } catch {
    libs = false;
  }
  return libs || null;
}

async function io(l) {
  return new l.core.NodeIO()
    .registerExtensions(l.ext.ALL_EXTENSIONS)
    .registerDependencies({ 'meshopt.encoder': l.mo.MeshoptEncoder, 'meshopt.decoder': l.mo.MeshoptDecoder });
}

/** Parts keep their names (staff map them to units), so nothing that merges or renames nodes is used. */
async function shrink(l, doc, { ratio = 1 } = {}) {
  const f = l.fn;
  const steps = [f.dedup(), f.prune(), f.weld()];
  if (ratio < 1) steps.push(f.simplify({ simplifier: l.mo.MeshoptSimplifier, ratio, error: 0.01 }));
  steps.push(f.resample(), f.prune(), f.meshopt({ encoder: l.mo.MeshoptEncoder, level: 'medium' }));
  await doc.transform(...steps);
  return doc;
}

/**
 * Optimize a GLB: model.glb (welded, deduplicated, meshopt-compressed) and lod.glb (about a tenth of the
 * triangles) in `work`. stage(name, fraction) reports progress.
 */
export async function optimizeModel({ input, work, stage = () => {} }) {
  const l = await modelLibs();
  if (!l) throw new ScanError('This computer can\'t optimize models yet', { detail: 'cd worker && npm install', retry: true });
  const reader = await io(l);
  stage('optimize', 0.1);
  let doc;
  try {
    doc = await reader.read(input);
  } catch (e) {
    throw new ScanError('The model file could not be read: export it again as .glb', { detail: e.stack || e.message });
  }
  await shrink(l, doc);
  const out = path.join(work, 'model.glb');
  await reader.write(out, doc);
  stage('optimize', 0.6);
  const light = await reader.read(input);
  await shrink(l, light, { ratio: 0.1 });
  const lod = path.join(work, 'lod.glb');
  await reader.write(lod, light);
  stage('optimize', 1);
  return { model: out, lod: fs.statSync(lod).size < fs.statSync(out).size ? lod : null, stats: { inputBytes: fs.statSync(input).size, modelBytes: fs.statSync(out).size } };
}
