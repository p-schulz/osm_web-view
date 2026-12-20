// Location search via Nominatim (OSM geocoder).
// Usage policy: max 1 request/s, no search-as-you-type. Requests are only sent on submit.

const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
let lastRequest = 0;

// Accepts "48.137, 11.575", "48.137 11.575" or "48.137;11.575".
export function parseLatLon(s) {
  const m = s.trim().match(/^(-?\d{1,2}(?:\.\d+)?)\s*[,; ]\s*(-?\d{1,3}(?:\.\d+)?)$/);
  if (!m) return null;
  const lat = +m[1], lon = +m[2];
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

export async function geocode(query, { signal, lang } = {}) {
  const wait = lastRequest + 1100 - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastRequest = Date.now();
  const url = new URL(NOMINATIM);
  url.search = new URLSearchParams({ q: query, format: 'jsonv2', limit: '6', addressdetails: '1' });
  const res = await fetch(url, { signal, headers: lang ? { 'Accept-Language': lang } : {} });
  if (!res.ok) throw new Error(`Nominatim: HTTP ${res.status}`);
  const list = await res.json();
  return list.map(r => ({
    lat: +r.lat,
    lon: +r.lon,
    name: r.display_name,
    type: [r.category, r.type].filter(Boolean).join('/'),
    countryCode: r.address?.country_code ?? null,
  }));
}
