/**
 * GPX import — checks the track points the webapp read from a GPX file and
 * turns them into the points of a finished trip. Pure functions, no I/O.
 *
 * The webapp parses the GPX (DOMParser) and sends every <trkpt> as
 * { t, lat, lon, sog?, cog? }. Here:
 *   - every point needs a time and a valid position, or the whole file is
 *     refused: a track with gaps in its times can't be dated or uploaded.
 *   - points are sorted by time and repeated timestamps dropped (the API keeps
 *     one fix per timestamp anyway). `t` is rewritten with toISOString(), which
 *     Storage relies on: it sorts the queue by the `t` text.
 *   - a time more than 2 minutes ahead is refused (the API rejects those).
 *   - speed and course come from the file when present and in range; when
 *     missing they are derived from the neighbouring point. SeaPeople stores an
 *     omitted cog as 0 (north), its own sog estimate is unreliable, and it keeps
 *     fixes under 0.5 kn off the line, so sending real values matters.
 *
 * GPX times are UTC (GPX 1.1 schema), so a time with no zone is read as UTC.
 */
const { validLatLon, toSog } = require('./collector');
const { haversineMeters, bearingDegrees } = require('./distance');

/**
 * Most points one import may have. The API takes 1000 positions per request,
 * 1200 per minute and 100000 per day per key: 10000 points upload in about
 * 9 minutes of rate budget and use a tenth of the daily budget, leaving the
 * rest for live tracking.
 */
const MAX_POINTS = 10000;
const FUTURE_LIMIT_MS = 2 * 60 * 1000; // API: a timestamp more than 2 min ahead is rejected

// xsd:dateTime as GPX uses it: seconds required, optional fraction and zone.
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/i;

/** GPX time text -> ms, or NaN. No zone means UTC. */
function parseTime(t) {
  if (typeof t !== 'string') return NaN;
  const text = t.trim();
  if (!ISO_TIME.test(text)) return NaN;
  const zoned = /(Z|[+-]\d{2}:\d{2})$/i.test(text) ? text : `${text}Z`;
  return Date.parse(zoned);
}

/** API cog: degrees true 0–360, or null. */
function validCog(deg) {
  return typeof deg === 'number' && Number.isFinite(deg) && deg >= 0 && deg <= 360 ? deg : null;
}

/**
 * Check and shape imported track points.
 * @param {Array} raw   [{ t, lat, lon, sog?, cog? }] in file order
 * @param {number} now  ms, for the future-timestamp check
 * @returns {{ ok: true, points: Array, distanceM: number, firstMs: number, lastMs: number }
 *         | { ok: false, error: string, message: string }}
 */
function prepareImport(raw, now) {
  const fail = (message) => ({ ok: false, error: 'invalid_gpx', message });
  if (!Array.isArray(raw) || raw.length === 0) return fail('The file has no track points.');

  const parsed = [];
  for (let i = 0; i < raw.length; i++) {
    const p = raw[i];
    const label = `Track point ${i + 1} of ${raw.length}`;
    if (!p || typeof p !== 'object') return fail(`${label} is not valid.`);
    const ms = parseTime(p.t);
    if (!Number.isFinite(ms)) {
      return fail(`${label} has no valid time. Only tracks with a time on every point can be imported.`);
    }
    if (!validLatLon(p.lat, p.lon)) return fail(`${label} has no valid position.`);
    if (ms > now + FUTURE_LIMIT_MS) {
      return fail(`${label} is dated in the future (${new Date(ms).toISOString()}). Check the file, or the SignalK server's clock.`);
    }
    parsed.push({ ms, lat: p.lat, lon: p.lon, sog: p.sog, cog: p.cog });
  }

  // Array.prototype.sort is stable: the first of equal timestamps stays first.
  parsed.sort((a, b) => a.ms - b.ms);
  const unique = parsed.filter((p, i) => i === 0 || p.ms !== parsed[i - 1].ms);

  if (unique.length < 2) return fail('The track needs at least two points with different times.');
  if (unique.length > MAX_POINTS) {
    return fail(`The track has ${unique.length} points; at most ${MAX_POINTS} can be imported. Thin it out (for example one point every 10 seconds) and try again.`);
  }

  const points = [];
  let distanceM = 0;
  for (let i = 0; i < unique.length; i++) {
    // Derived values use the segment leading to this point; the first point
    // uses the segment leaving it.
    const a = unique[i === 0 ? 0 : i - 1];
    const b = unique[i === 0 ? 1 : i];
    const d = haversineMeters(a.lat, a.lon, b.lat, b.lon);
    if (i > 0) distanceM += d;

    const p = unique[i];
    const sog = toSog(p.sog) ?? toSog(d / ((b.ms - a.ms) / 1000));
    // No movement, no course: leave it out rather than claim north.
    const cog = validCog(p.cog) ?? (d > 0 ? bearingDegrees(a.lat, a.lon, b.lat, b.lon) : null);

    const out = { t: new Date(p.ms).toISOString(), lat: p.lat, lon: p.lon };
    if (sog !== null) out.sog = sog;
    if (cog !== null) out.cog = cog;
    points.push(out);
  }

  return { ok: true, points, distanceM, firstMs: unique[0].ms, lastMs: unique[unique.length - 1].ms };
}

module.exports = { prepareImport, parseTime, MAX_POINTS, FUTURE_LIMIT_MS };
