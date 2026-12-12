// Place search and reverse lookup for the onboarding wizard's site map, through OpenStreetMap's Nominatim
// (or GEOCODER_URL, a compatible server of your own). Nominatim's usage policy asks for an identifying
// User-Agent, at most one request a second and caching, so requests are queued, spaced and cached here.
// Only place names and coordinates are sent: never anything about the company or its buyers.
import { SalesError } from './sales.js';

const BASE = String(process.env.GEOCODER_URL || 'https://nominatim.openstreetmap.org').replace(/\/+$/, '');
const AGENT = 'Kweli/1.0 (real-estate site builder; geocoding for the onboarding wizard)';
const SPACING_MS = Number(process.env.GEOCODER_SPACING_MS ?? 1100);
const CACHE_MAX = 500;
const cache = new Map();
let queue = Promise.resolve();
let last = 0;

const round = (n, d = 5) => Math.round(Number(n) * 10 ** d) / 10 ** d;

async function fetchJson(path) {
  if (cache.has(path)) return cache.get(path);
  // One at a time, a little over a second apart.
  const run = queue.then(async () => {
    const wait = last + SPACING_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
    const down = () => new SalesError('The place search is not answering. Try again, or type the coordinates.', 502);
    const res = await fetch(BASE + path, { headers: { 'User-Agent': AGENT, Accept: 'application/json', 'Accept-Language': 'en' }, signal: AbortSignal.timeout(8000) })
      .catch(() => { throw down(); });
    if (!res.ok) throw down();
    return res.json().catch(() => { throw down(); });
  });
  queue = run.catch(() => {});
  const data = await run;
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(path, data);
  return data;
}

/** Nominatim address → the wizard's "Where (area, road)" and "County". */
export function describe(address = {}) {
  const area = address.suburb || address.neighbourhood || address.village || address.hamlet || address.town || address.city_district || address.city || '';
  const location = [address.road, area].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ');
  // In Kenya the county is Nominatim's "state" ("Kajiado County"); its "county" is the sub-county
  // ("Kajiado East"). Elsewhere, county or else state.
  const kenya = String(address.country_code || '').toLowerCase() === 'ke';
  const county = String((kenya ? address.state || address.county : address.county || address.state) || '').replace(/\s+County$/i, '');
  return { location, county, country: address.country_code ? String(address.country_code).toUpperCase() : '' };
}

/** "Isinya", "-1.67, 36.84" or a Google Maps link → up to 6 places. */
export async function search(q) {
  q = String(q || '').trim().slice(0, 200);
  if (q.length < 3) return [];
  const coords = parseCoords(q);
  if (coords) return [{ name: `${coords[1]}, ${coords[0]}`, lon: coords[0], lat: coords[1], ...(await reverse(coords[0], coords[1]).catch(() => ({}))) }];
  const rows = await fetchJson(`/search?format=jsonv2&addressdetails=1&limit=6&q=${encodeURIComponent(q)}`);
  return (Array.isArray(rows) ? rows : []).map((r) => ({ name: String(r.display_name || ''), lon: round(r.lon, 6), lat: round(r.lat, 6), ...describe(r.address) }));
}

/** Coordinates → the place's name, area and county. */
export async function reverse(lon, lat) {
  lon = Number(lon);
  lat = Number(lat);
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new SalesError('Those coordinates are not on the map', 400);
  const r = await fetchJson(`/reverse?format=jsonv2&addressdetails=1&zoom=17&lat=${round(lat)}&lon=${round(lon)}`);
  return { name: String(r?.display_name || ''), ...describe(r?.address) };
}

/** "-1.67, 36.84", "-1.67 36.84" or a maps link with @lat,lon → [lon, lat], else null. */
export function parseCoords(s) {
  const m = /@(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/.exec(s) || /^\s*(-?\d{1,2}(?:\.\d+)?)\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(s)
    || /[?&](?:q|ll|query)=(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/.exec(s);
  if (!m) return null;
  const [lat, lon] = [Number(m[1]), Number(m[2])];
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? [lon, lat] : null;
}
