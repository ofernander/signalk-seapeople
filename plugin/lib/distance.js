/**
 * Distance helpers. Pure functions, copied from signalk-web-tracker.
 */

const METERS_PER_NM = 1852;

/**
 * Great-circle distance between two lat/lon points, in meters. Used for the
 * trip distance stat shown in the webapp.
 */
function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000; // earth radius, meters
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Shortest difference between two bearings in degrees, always 0–180.
 * Handles the 359°/1° wrap (that pair is 2° apart, not 358°). Used by the turn
 * detector to decide whether course has swung enough to record a point.
 */
function angularDiffDegrees(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

module.exports = { haversineMeters, angularDiffDegrees, METERS_PER_NM };
