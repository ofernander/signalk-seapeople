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

  /**
   * Current navigation.state (e.g. from signalk-autostate), or null when the
   * path has no value. `timestamp` is the SignalK update time in ms, or null
   * when getSelfPath returned a bare value without one (its exact return shape
   * is unverified — see collector tests header).
   *
   * @returns {{ value: string, timestamp: number|null } | null}
   */
  readNavState() {
    let leaf;
    try {
      leaf = this.app.getSelfPath('navigation.state');
    } catch (error) {
      this.app.debug(`[Collector] error reading navigation.state: ${error.message}`);
      return null;
    }
    return toNavState(leaf);
  }
}

/**
 * Normalise a getSelfPath('navigation.state') result — a leaf object
 * { value, timestamp } or a bare string — into { value, timestamp }.
 */
function toNavState(leaf) {
  const wrapped = leaf && typeof leaf === 'object';
  const value = wrapped ? leaf.value : leaf;
  if (typeof value !== 'string' || value === '') return null;
  const ts = wrapped && leaf.timestamp ? Date.parse(leaf.timestamp) : NaN;
  return { value, timestamp: Number.isFinite(ts) ? ts : null };
}

// navigation.state values from the SignalK specification
// (schemas/groups/navigation.json), sorted by what they mean for a trip.
const UNDERWAY_STATES = new Set([
  'sailing', 'motoring',
  'towing < 200m', 'towing > 200m', 'towing astern',
  'pushing', 'pushing ahead or towing alongside',
  'fishing', 'fishing-hampered', 'trawling', 'trawling-shooting', 'trawling-hauling',
  'pilotage', 'constrained by draft', 'mine clearance',
  'restricted manouverability', 'restricted manouverability towing < 200m',
  'restricted manouverability towing > 200m', 'restricted manouverability underwater operations',
  'hazardous material high speed', 'hazardous material wing in ground'
]);
const STOPPED_STATES = new Set(['anchored', 'moored', 'not-under-way', 'aground']);

/**
 * What a navigation.state value means for trip detection:
 *   'underway' — counts toward starting a trip
 *   'stopped'  — counts toward ending one
 *   'neutral'  — changes nothing (e.g. "not under command", which may be
 *                drifting or hove-to; ais-sart; reserved; unknown values)
 */
function classifyNavState(value) {
  if (UNDERWAY_STATES.has(value)) return 'underway';
  if (STOPPED_STATES.has(value)) return 'stopped';
  return 'neutral';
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
module.exports.toNavState = toNavState;
module.exports.classifyNavState = classifyNavState;
