/**
 * TrackFill — reads positions the plugin did not record itself from the Signal
 * K Track API (e.g. @signalk/tracks-plugin), to fill gaps in a trip.
 *
 * Entirely optional: with no Track API (servers older than the API, or no
 * provider installed) every call resolves { ok: false } and the plugin works
 * as before.
 *
 * Contract (signalk-server packages/server-api/src/tracks.ts):
 *   app.getTrackApi?(providerId) -> Promise<TrackApi>, rejects if none.
 *   getTracks({ from, to, times: true }) -> FeatureCollection whose features
 *   have geometry MultiLineString [lon, lat] and properties.coordTimes nested
 *   the same way. Extra paths come back in properties.values[path] only when
 *   listed in properties.appliedProperties (tracks-plugin 3.9.1 does not).
 *
 * `from`/`to` are typed Temporal.Instant. Node 24 has no global Temporal and
 * the plugin has no dependencies, so a minimal Instant-shaped object is passed:
 * tracks-plugin reads only `.epochMilliseconds` (src/trackProvider.ts).
 */
const { validLatLon, toSog, toCogDegrees } = require('./collector');

const SOG_PATH = 'navigation.speedOverGround';
const COG_PATH = 'navigation.courseOverGroundTrue';
const TIMEOUT_MS = 20000;

/** The parts of a Temporal.Instant a Track API provider reads. */
function instant(ms) {
  const iso = new Date(ms).toISOString();
  return {
    epochMilliseconds: ms,
    epochNanoseconds: BigInt(ms) * 1000000n,
    toString: () => iso,
    toJSON: () => iso
  };
}

class TrackFill {
  constructor(app) {
    this.app = app;
  }

  /**
   * Own-vessel positions with fromMs < t < toMs, oldest first, in queue shape
   * { t, lat, lon, sog, cog }.
   * @returns {Promise<{ ok: true, points: object[] } | { ok: false, reason: string }>}
   */
  async fetch(fromMs, toMs) {
    if (!(toMs > fromMs)) return { ok: true, points: [] };
    if (typeof this.app.getTrackApi !== 'function') return { ok: false, reason: 'no_track_api' };

    let api;
    try {
      api = await withTimeout(this.app.getTrackApi(), 'Track API lookup');
    } catch {
      return { ok: false, reason: 'no_track_provider' };
    }

    let response;
    try {
      response = await withTimeout(api.getTracks({
        from: instant(fromMs),
        to: instant(toMs),
        times: true,
        properties: [SOG_PATH, COG_PATH]
      }), 'Track API read');
    } catch (error) {
      this.app.debug(`[TrackFill] getTracks failed: ${error.message}`);
      return { ok: false, reason: 'read_failed' };
    }
    return { ok: true, points: toPoints(response, fromMs, toMs) };
  }
}

/** Flatten a TracksResponse into queue points inside (fromMs, toMs), oldest first. */
function toPoints(response, fromMs, toMs) {
  const features = Array.isArray(response && response.features) ? response.features : [];
  const points = [];
  for (const feature of features) {
    const props = (feature && feature.properties) || {};
    // Own recording only: not imported GPX tracks, not other vessels.
    if (props.imported || props.isSelf === false) continue;
    const segments = feature.geometry && feature.geometry.coordinates;
    const times = props.coordTimes;
    if (!Array.isArray(segments) || !Array.isArray(times)) continue;
    const applied = Array.isArray(props.appliedProperties) ? props.appliedProperties : [];
    const values = props.values || {};
    const sogs = applied.includes(SOG_PATH) ? values[SOG_PATH] : null;
    const cogs = applied.includes(COG_PATH) ? values[COG_PATH] : null;

    segments.forEach((segment, i) => {
      if (!Array.isArray(segment)) return;
      segment.forEach((coord, j) => {
        const ms = Date.parse(times[i] && times[i][j]);
        if (!Number.isFinite(ms) || ms <= fromMs || ms >= toMs) return;
        const [lon, lat] = coord || [];
        if (!validLatLon(lat, lon)) return;
        points.push({
          t: new Date(ms).toISOString(),
          lat,
          lon,
          sog: sogs ? toSog(sogs[i] && sogs[i][j]) : null,
          cog: cogs ? toCogDegrees(cogs[i] && cogs[i][j]) : null
        });
      });
    });
  }
  points.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  return points;
}

function withTimeout(promise, label) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), TIMEOUT_MS); })
  ]).finally(() => clearTimeout(timer));
}

module.exports = TrackFill;
module.exports.toPoints = toPoints;
module.exports.instant = instant;
