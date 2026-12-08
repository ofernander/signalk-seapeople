/**
 * Trip import — checks track points read from a GPX file (by the webapp) or
 * from the Signal K Track API (by trackfill.js) and turns them into the points
 * of a finished trip. Pure functions, no I/O.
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
 *
 * Track API imports: the user picks a window (checkWindow); its points are
 * thinned to MAX_POINTS (thinPoints) and then go through prepareImport like a
 * GPX file. A GPX file over MAX_POINTS is refused instead: what to keep from a
 * file is the user's call.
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

/**
 * Fastest speed worked out from two positions that is believed: 25 m/s is
 * ~49 kn, beyond any boat this plugin tracks. Faster means a GPS jump (a
 * 700 m jump in 12 s reads as ~115 kn), so that point gets no derived speed
 * and no derived course, whose bearing would point along the jump. Speed and
 * course from the file itself keep the API's limits (toSog, validCog).
 */
const MAX_DERIVED_SOG_MS = 25;

/**
 * Longest Track API window one import may read. tracks-plugin 3.10.0 records
 * the own vessel every 10 s by default, every 1 s while anchored until a day
 * old (src/index.ts DEFAULT_RESOLUTION, DEFAULT_STATE_RESOLUTIONS): a week is
 * ~60,500 positions, ~138,000 at worst, under the 250,000 it reads before
 * simplifying (src/trackProvider.ts MAX_TRACK_POINTS). Thinned to MAX_POINTS
 * a 10 s week keeps a point about every minute. The read has 20 s (trackfill
 * TIMEOUT_MS). A longer passage is imported in parts.
 */
const MAX_WINDOW_DAYS = 7;
const MAX_WINDOW_MS = MAX_WINDOW_DAYS * 24 * 60 * 60 * 1000;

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
    const derivedSog = d / ((b.ms - a.ms) / 1000);
    const jump = derivedSog > MAX_DERIVED_SOG_MS;
    const sog = toSog(p.sog) ?? (jump ? null : derivedSog);
    // No movement or a jump, no course: leave it out rather than claim north.
    const cog = validCog(p.cog) ?? (d > 0 && !jump ? bearingDegrees(a.lat, a.lon, b.lat, b.lon) : null);

    const out = { t: new Date(p.ms).toISOString(), lat: p.lat, lon: p.lon };
    if (sog !== null) out.sog = sog;
    if (cog !== null) out.cog = cog;
    points.push(out);
  }

  return { ok: true, points, distanceM, firstMs: unique[0].ms, lastMs: unique[unique.length - 1].ms };
}

/**
 * At most `max` points (max >= 2) spread evenly over TIME, always keeping the
 * first and last. Points must be sorted by `t` (ISO). `max` or fewer -> the
 * same array, untouched.
 *
 * Even in time, not by index: tracks-plugin records every 1 s at anchor and
 * every 10 s under way, so thinning by index would spend most of the budget
 * at anchor, where SeaPeople keeps fixes under 0.5 kn off the line anyway.
 *
 * The span from first to last point is cut into max - 1 equal time buckets;
 * each keeps its first point, then the last point is added. A bucket with no
 * points (the GPS or SignalK was off) keeps nothing, so the result can have
 * fewer than `max`: the spacing over recorded time is still span / (max - 1),
 * the same as with no gap, and the gap itself has nothing to keep.
 */
function thinPoints(points, max) {
  if (points.length <= max) return points;
  const n = points.length;
  const t0 = Date.parse(points[0].t);
  const span = Date.parse(points[n - 1].t) - t0;
  const buckets = max - 1;
  const kept = [];
  let lastBucket = -1;
  // The last point is added after the loop, so it is never kept twice.
  for (let i = 0; i < n - 1; i++) {
    const at = span > 0 ? (Date.parse(points[i].t) - t0) / span : 0;
    const bucket = Math.min(buckets - 1, Math.floor(at * buckets));
    if (bucket > lastBucket) {
      kept.push(points[i]);
      lastBucket = bucket;
    }
  }
  kept.push(points[n - 1]);
  return kept;
}

/**
 * Check a user-chosen import window. from/to are xsd:dateTime strings (the
 * webapp sends toISOString()).
 * @returns {{ ok: true, fromMs: number, toMs: number } | { ok: false, error: string, message: string }}
 */
function checkWindow(from, to, now) {
  const fail = (message) => ({ ok: false, error: 'invalid_window', message });
  const fromMs = parseTime(from);
  const toMs = parseTime(to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return fail('Pick a start and an end time.');
  if (fromMs >= toMs) return fail('The start must be before the end.');
  if (toMs > now + FUTURE_LIMIT_MS) return fail('The end is in the future.');
  if (toMs - fromMs > MAX_WINDOW_MS) {
    return fail(`The window can be at most ${MAX_WINDOW_DAYS} days. Import a longer passage in parts.`);
  }
  return { ok: true, fromMs, toMs };
}

module.exports = { prepareImport, parseTime, thinPoints, checkWindow, MAX_POINTS, FUTURE_LIMIT_MS, MAX_WINDOW_MS, MAX_DERIVED_SOG_MS };
