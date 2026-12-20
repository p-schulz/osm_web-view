// Solar geometry and clock helpers (no three.js, usable in Node tests).

export const RAD = Math.PI / 180;

// Day of year (1..366) of a 'YYYY-MM-DD' string or Date.
export function dayOfYear(date) {
  const d = typeof date === 'string' ? new Date(date + 'T12:00:00Z') : date;
  if (!(d instanceof Date) || isNaN(d)) return 172;
  return Math.floor((d - Date.UTC(d.getUTCFullYear(), 0, 0)) / 86400000);
}
const declination = doy => 23.44 * RAD * Math.sin((2 * Math.PI * (284 + doy)) / 365);

// Sun position for local solar time (12:00 = sun due south / north). Azimuth from north,
// clockwise, elevation above the horizon, both in degrees.
export function sunPosition(lat, hour, doy) {
  const phi = lat * RAD, dec = declination(doy), H = (hour - 12) * 15 * RAD;
  const sinEl = Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H);
  const el = Math.asin(Math.max(-1, Math.min(1, sinEl)));
  const az = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(phi) - Math.tan(dec) * Math.cos(phi)) + Math.PI;
  return { azimuth: az / RAD, elevation: el / RAD };
}
// Sunrise and sunset in solar hours (standard refraction); null in polar day or night.
export function sunTimes(lat, doy) {
  const phi = lat * RAD, dec = declination(doy);
  const c = (Math.sin(-0.833 * RAD) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec));
  if (c <= -1 || c >= 1) return null;
  const h0 = Math.acos(c) / RAD / 15;
  return { rise: 12 - h0, set: 12 + h0 };
}
// Preset clock times for the date and place: dawn and dusk 25 minutes after sunrise and
// before sunset, day at 13:00, night at 23:30.
export const PRESET_ORDER = ['dawn', 'day', 'dusk', 'night'];
export const PRESET_LABEL = { dawn: 'Dawn', day: 'Day', dusk: 'Dusk', night: 'Night' };
export function presetHour(name, lat, doy) {
  const t = sunTimes(lat, doy) ?? { rise: 6, set: 18 };
  return { dawn: t.rise + 0.42, day: 13, dusk: t.set - 0.42, night: 23.5 }[name] ?? 13;
}
export const formatClock = h => {
  const m = Math.round((((h % 24) + 24) % 24) * 60) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

