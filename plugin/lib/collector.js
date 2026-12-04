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
 *
 * Time: a point is stamped with the GPS time (navigation.datetime) while that
 * keeps advancing, otherwise the system clock. A position whose SignalK
 * timestamp has stopped changing means the GPS feed has stopped: the reading
 * is treated as missing, so recording pauses and resumes with the next fresh
 * fix. getSelfPath returns the stored leaf { value, $source, timestamp }
 * (signalk-server packages/server-api/src/fullsignalk.ts).
 */

const MS_TO_KNOTS = 1.94384;
const RAD_TO_DEG = 180 / Math.PI;
const SOG_MAX_MS = 100; // API: sog 0..100 m/s
const STALE_MS = 30 * 1000; // a feed unchanged this long has stopped (elapsed time only)

/**
 * Remembers when a feed last changed. Measures elapsed time on the system
 * clock, which is reliable for durations even when its absolute time is off.
 */
class Freshness {
  constructor() {
    this.key = undefined;
    this.changedAt = null;
  }

  /** True when `key` changed now or within STALE_MS. */
  isFresh(key, now) {
    if (key !== this.key) {
      this.key = key;
      this.changedAt = now;
      return true;
    }
    return now - this.changedAt < STALE_MS;
  }
}

class Collector {
  /**
   * @param {object} app
   * @param {object} options
   * @param {{ now?: () => number }} [deps]  clock for elapsed-time checks (tests)
   */
  constructor(app, options, { now = Date.now } = {}) {
    this.app = app;
    this.options = options;
    this.now = now;
    this.positionFeed = new Freshness();
    this.timeFeed = new Freshness();
    this.timeSource = null; // 'gps' | 'system', for the debug log on change
  }

  /**
   * Read a self path as { value, timestamp }. A bare value (no leaf) has a
   * null timestamp. Unavailable -> { value: null, timestamp: null }.
   */
  getLeaf(path) {
    try {
      const leaf = this.app.getSelfPath(path);
      if (leaf && typeof leaf === 'object' && 'value' in leaf) {
        return { value: leaf.value ?? null, timestamp: leaf.timestamp ?? null };
      }
      return { value: leaf ?? null, timestamp: null };
    } catch (error) {
      this.app.debug(`[Collector] error reading ${path}: ${error.message}`);
      return { value: null, timestamp: null };
    }
  }

  /** Current self value at a SignalK path, or null if unavailable. */
  getValue(path) {
    return this.getLeaf(path).value;
  }

  /**
   * Current reading, or null when there is no valid, fresh position.
   *
   * @returns {{ t: string, lat: number, lon: number, sog: number|null,
   *             cog: number|null, sogKnots: number|null } | null}
   */
  collect() {
    const now = this.now();
    const leaf = this.getLeaf(this.options.positionPath || 'navigation.position');
    const position = leaf.value;
    if (!position || !validLatLon(position.latitude, position.longitude)) {
      this.app.debug('[Collector] no valid position available');
      return null;
    }
    // A leaf without a timestamp can't be judged; treat it as fresh.
    if (leaf.timestamp !== null && !this.positionFeed.isFresh(leaf.timestamp, now)) {
      this.app.debug(`[Collector] position not updated for ${STALE_MS / 1000}s — GPS feed stopped`);
      return null;
    }

    const sog = toSog(this.getValue('navigation.speedOverGround'));
    const cog = toCogDegrees(this.getValue('navigation.courseOverGroundTrue'));

    return {
      t: this.pointTime(now),
      lat: position.latitude,
      lon: position.longitude,
      sog,
      cog,
      sogKnots: sog === null ? null : sog * MS_TO_KNOTS
    };
  }

  /**
   * GPS time while navigation.datetime keeps advancing, otherwise the system
   * clock. Always toISOString() form: storage orders points by this text.
   */
  pointTime(now) {
    const { value } = this.getLeaf('navigation.datetime');
    const ms = typeof value === 'string' ? Date.parse(value) : NaN;
    const gps = Number.isFinite(ms) && this.timeFeed.isFresh(value, now);
    const source = gps ? 'gps' : 'system';
    if (source !== this.timeSource) {
      this.app.debug(`[Collector] point time from ${gps ? 'GPS (navigation.datetime)' : 'system clock'}`);
      this.timeSource = source;
    }
    return new Date(gps ? ms : now).toISOString();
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
module.exports.STALE_MS = STALE_MS;
