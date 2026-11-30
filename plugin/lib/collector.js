/**
 * Collector — reads position, speed and course from SignalK on demand (pull
 * model) and shapes them into a SeaPeople Position.
 *
 * Units: SignalK publishes SOG in m/s, which is exactly what the SeaPeople API
 * wants, so it passes through. COG is radians in SignalK and degrees true in
 * the API, so it is converted and wrapped into 0–360.
 *
 * Values outside the API's documented ranges are omitted (sog, cog) or reject
 * the reading (lat, lon) rather than being sent: a single out-of-range point
 * could fail a whole buffered batch with 400 invalid_body.
 */

const MS_TO_KNOTS = 1.94384;
const RAD_TO_DEG = 180 / Math.PI;
const SOG_MAX_MS = 100; // API: sog 0..100 m/s

class Collector {
  constructor(app, options) {
    this.app = app;
    this.options = options;
  }

  /**
   * Read the current self value at a SignalK path. Returns the raw value or
   * null if unavailable.
   */
  getValue(path) {
    try {
      const value = this.app.getSelfPath(path);
      // getSelfPath may return the value directly or wrapped as { value: ... }
      if (value && typeof value === 'object' && 'value' in value) {
        return value.value;
      }
      return value ?? null;
    } catch (error) {
      this.app.debug(`[Collector] error reading ${path}: ${error.message}`);
      return null;
    }
  }

  /**
   * Current reading, or null when there is no valid position.
   * Timestamp is the system clock (see WORK_LOG decision 3).
   *
   * @returns {{ t: string, lat: number, lon: number, sog: number|null,
   *             cog: number|null, sogKnots: number|null } | null}
   */
  collect() {
    const position = this.getValue(this.options.positionPath || 'navigation.position');
    if (!position || !validLatLon(position.latitude, position.longitude)) {
      this.app.debug('[Collector] no valid position available');
      return null;
    }

    const sog = toSog(this.getValue('navigation.speedOverGround'));
    const cog = toCogDegrees(this.getValue('navigation.courseOverGroundTrue'));

    return {
      t: new Date().toISOString(),
      lat: position.latitude,
      lon: position.longitude,
      sog,
      cog,
      sogKnots: sog === null ? null : sog * MS_TO_KNOTS
    };
  }
}

function isNum(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

/** True when lat/lon are numbers inside the API's accepted ranges. */
function validLatLon(lat, lon) {
  return isNum(lat) && isNum(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

/** SignalK SOG (m/s) -> API sog (m/s), or null when missing/out of range. */
function toSog(ms) {
  if (!isNum(ms) || ms < 0 || ms > SOG_MAX_MS) return null;
  return ms;
}

/** SignalK COG (radians) -> API cog (degrees true, 0–360), or null. */
function toCogDegrees(rad) {
  if (!isNum(rad)) return null;
  const deg = rad * RAD_TO_DEG;
  return ((deg % 360) + 360) % 360;
}

module.exports = Collector;
module.exports.validLatLon = validLatLon;
module.exports.toSog = toSog;
module.exports.toCogDegrees = toCogDegrees;
module.exports.MS_TO_KNOTS = MS_TO_KNOTS;
