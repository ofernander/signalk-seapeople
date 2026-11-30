/**
 * Shortest difference between two bearings in degrees, always 0–180.
 * Handles the 359°/1° wrap (that pair is 2° apart, not 358°). Used by the turn
 * detector to decide whether course has swung enough to record a point.
 *
 * Copied from signalk-web-tracker. Its haversineMeters is not needed here:
 * SeaPeople filters slow fixes server side, so there is no minimum-distance gate.
 */
function angularDiffDegrees(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

module.exports = { angularDiffDegrees };
