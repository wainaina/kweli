// Small geometry helpers: local metres on a site → [lon, lat].
export const FT = 0.3048;

/** Convert local metres (x east, y north), rotated by `rot` degrees, to [lon, lat]. */
export function toLonLat(origin, rot, x, y) {
  const r = (rot * Math.PI) / 180;
  const ex = x * Math.cos(r) - y * Math.sin(r);
  const ny = x * Math.sin(r) + y * Math.cos(r);
  const lat = origin.lat + ny / 111320;
  const lon = origin.lon + ex / (111320 * Math.cos((origin.lat * Math.PI) / 180));
  return [+lon.toFixed(7), +lat.toFixed(7)];
}
export const rect = (o, rot, x, y, w, h) => [
  toLonLat(o, rot, x, y),
  toLonLat(o, rot, x + w, y),
  toLonLat(o, rot, x + w, y + h),
  toLonLat(o, rot, x, y + h),
];
