const test = require('node:test');
const assert = require('node:assert/strict');
const { prepareImport, parseTime, MAX_POINTS, FUTURE_LIMIT_MS } = require('../plugin/lib/gpximport');
const { haversineMeters } = require('../plugin/lib/distance');

const NOW = Date.parse('2026-12-07T12:00:00.000Z');
const T0 = Date.parse('2026-06-01T10:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const ARCMIN = 1 / 60;

/** Three points: east along the equator for 10 min, then north for 10 min. */
function track() {
  return [
    { t: iso(T0), lat: 0, lon: 0 },
    { t: iso(T0 + 600_000), lat: 0, lon: ARCMIN },
    { t: iso(T0 + 1_200_000), lat: ARCMIN, lon: ARCMIN }
  ];
}

test('a valid track becomes trip points with times, distance and bounds', () => {
  const r = prepareImport(track(), NOW);
  assert.equal(r.ok, true);
  assert.equal(r.points.length, 3);
  assert.deepEqual(r.points.map((p) => p.t), [iso(T0), iso(T0 + 600_000), iso(T0 + 1_200_000)]);
  assert.equal(r.firstMs, T0);
  assert.equal(r.lastMs, T0 + 1_200_000);
});

test('times are rewritten in toISOString form; a time with no zone is UTC', () => {
  const r = prepareImport([
    { t: '2026-06-01T12:00:00+02:00', lat: 0, lon: 0 },
    { t: '2026-06-01T10:01:00', lat: 0, lon: ARCMIN }
  ], NOW);
  assert.equal(r.ok, true);
  assert.deepEqual(r.points.map((p) => p.t), ['2026-06-01T10:00:00.000Z', '2026-06-01T10:01:00.000Z']);
});

test('parseTime accepts xsd:dateTime only', () => {
  assert.equal(parseTime('2026-06-01T10:00:00.5Z'), Date.parse('2026-06-01T10:00:00.500Z'));
  assert.ok(Number.isNaN(parseTime('June 1 2026 10:00')));
  assert.ok(Number.isNaN(parseTime('2026-06-01')));
  assert.ok(Number.isNaN(parseTime(null)));
  assert.ok(Number.isNaN(parseTime(1717236000000)));
});

test('a point with no time rejects the whole file', () => {
  const pts = track();
  delete pts[1].t;
  const r = prepareImport(pts, NOW);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'invalid_gpx');
  assert.match(r.message, /Track point 2 of 3 has no valid time/);
});

test('an invalid position rejects the whole file', () => {
  const pts = track();
  pts[2].lat = 91;
  assert.match(prepareImport(pts, NOW).message, /Track point 3 of 3 has no valid position/);
  pts[2].lat = null;
  assert.match(prepareImport(pts, NOW).message, /no valid position/);
});

test('unsorted input is sorted; repeated timestamps keep the first point', () => {
  const [a, b, c] = track();
  const dup = { ...b, lat: 5 };
  const r = prepareImport([c, b, dup, a], NOW);
  assert.equal(r.ok, true);
  assert.deepEqual(r.points.map((p) => p.t), [a.t, b.t, c.t]);
  assert.equal(r.points[1].lat, 0, 'the first of the repeated timestamp is kept');
});

test('a time more than 2 minutes ahead is refused; up to 2 minutes is fine', () => {
  const ahead = (ms) => [{ t: iso(T0), lat: 0, lon: 0 }, { t: iso(NOW + ms), lat: 0, lon: ARCMIN }];
  assert.equal(prepareImport(ahead(FUTURE_LIMIT_MS), NOW).ok, true);
  const r = prepareImport(ahead(FUTURE_LIMIT_MS + 1000), NOW);
  assert.equal(r.ok, false);
  assert.match(r.message, /in the future/);
});

test('fewer than two distinct times is refused', () => {
  assert.match(prepareImport([], NOW).message, /no track points/);
  assert.match(prepareImport('nope', NOW).message, /no track points/);
  assert.match(prepareImport([track()[0]], NOW).message, /at least two points/);
  const p = track()[0];
  assert.match(prepareImport([p, { ...p, lat: 1 }], NOW).message, /at least two points/);
});

test(`more than ${MAX_POINTS} points is refused; exactly ${MAX_POINTS} is fine`, () => {
  const many = (n) => Array.from({ length: n }, (_, i) => ({ t: iso(T0 + i * 1000), lat: 0, lon: i * 1e-5 }));
  assert.equal(prepareImport(many(MAX_POINTS), NOW).ok, true);
  const r = prepareImport(many(MAX_POINTS + 1), NOW);
  assert.equal(r.ok, false);
  assert.match(r.message, new RegExp(`${MAX_POINTS + 1} points; at most ${MAX_POINTS}`));
});

test('missing sog/cog are derived from the segment leading to each point', () => {
  const r = prepareImport(track(), NOW);
  const east = haversineMeters(0, 0, 0, ARCMIN);
  const north = haversineMeters(0, ARCMIN, ARCMIN, ARCMIN);
  // One arc minute is ~1853 m; over 600 s that is ~3.09 m/s (6 kn).
  assert.ok(Math.abs(east - 1853.2) < 1, `east ${east}`);
  const [p0, p1, p2] = r.points;
  assert.equal(p0.sog, east / 600, 'first point uses the segment leaving it');
  assert.ok(Math.abs(p0.cog - 90) < 1e-9);
  assert.equal(p1.sog, east / 600);
  assert.ok(Math.abs(p1.cog - 90) < 1e-9);
  assert.equal(p2.sog, north / 600);
  assert.ok(Math.abs(p2.cog - 0) < 1e-9);
});

test('a stationary segment gives sog 0 and no course', () => {
  const r = prepareImport([
    { t: iso(T0), lat: 10, lon: 20 },
    { t: iso(T0 + 60_000), lat: 10, lon: 20 }
  ], NOW);
  for (const p of r.points) {
    assert.equal(p.sog, 0);
    assert.equal('cog' in p, false);
  }
});

test("the file's own sog/cog are kept when valid, derived when out of range", () => {
  const pts = track();
  pts[1].sog = 2.5;
  pts[1].cog = 45;
  pts[2].sog = 150;   // > 100 m/s: invalid
  pts[2].cog = 400;   // > 360: invalid
  const r = prepareImport(pts, NOW);
  assert.equal(r.points[1].sog, 2.5);
  assert.equal(r.points[1].cog, 45);
  const north = haversineMeters(0, ARCMIN, ARCMIN, ARCMIN);
  assert.equal(r.points[2].sog, north / 600);
  assert.ok(Math.abs(r.points[2].cog) < 1e-9);
});

// --- GPS jumps -----------------------------------------------------------------------

const { MAX_DERIVED_SOG_MS } = require('../plugin/lib/gpximport');

/** n points 10 s apart heading east at `speed` m/s along the equator, as raw input. */
function eastAt(speeds, start = T0) {
  const DEG_PER_M = 1 / haversineMeters(0, 0, 0, 1);
  let lon = 0;
  const pts = [{ t: iso(start), lat: 0, lon }];
  speeds.forEach((v, i) => {
    lon += v * 10 * DEG_PER_M;
    pts.push({ t: iso(start + (i + 1) * 10_000), lat: 0, lon });
  });
  return pts;
}

test(`MAX_DERIVED_SOG_MS is ${MAX_DERIVED_SOG_MS} m/s (~49 kn)`, () => {
  assert.equal(MAX_DERIVED_SOG_MS, 25);
});

test('a GPS jump: that point gets no derived sog or cog; its neighbours keep theirs', () => {
  // 3 m/s, then a 704 m jump in 12 s (~59 m/s), then 3 m/s from the new position.
  const pts = eastAt([3, 3]);
  const last = pts.at(-1);
  pts.push({ t: iso(Date.parse(last.t) + 12_000), lat: 0, lon: last.lon + 704 / haversineMeters(0, 0, 0, 1) });
  const jumped = pts.at(-1);
  pts.push({ t: iso(Date.parse(jumped.t) + 10_000), lat: 0, lon: jumped.lon + 30 / haversineMeters(0, 0, 0, 1) });
  const r = prepareImport(pts, NOW);
  assert.equal(r.ok, true);
  const p = r.points;
  assert.equal('sog' in p[3], false, 'jump point: no sog');
  assert.equal('cog' in p[3], false, 'jump point: no cog');
  for (const i of [0, 1, 2, 4]) {
    assert.ok(Math.abs(p[i].sog - 3) < 1e-6, `point ${i} sog ${p[i].sog}`);
    assert.ok(Math.abs(p[i].cog - 90) < 1e-6, `point ${i} cog ${p[i].cog}`);
  }
});

test('a derived speed just under the limit is kept', () => {
  const r = prepareImport(eastAt([24.9]), NOW);
  assert.ok(Math.abs(r.points[1].sog - 24.9) < 1e-6);
  assert.ok(Math.abs(r.points[1].cog - 90) < 1e-6);
});

test("the file's own sog over the derived limit is kept; its cog too", () => {
  const pts = eastAt([60]);           // the segment itself is a jump
  pts[1].sog = 40;
  pts[1].cog = 91;
  const r = prepareImport(pts, NOW);
  assert.equal(r.points[1].sog, 40);
  assert.equal(r.points[1].cog, 91);
  assert.equal('sog' in r.points[0], false, 'the first point shares the jump segment and has no file values');
  assert.equal('cog' in r.points[0], false);
});

test('a derived speed over 100 m/s (far past the jump limit) is left out with its course', () => {
  const r = prepareImport([
    { t: iso(T0), lat: 0, lon: 0 },
    { t: iso(T0 + 1000), lat: 0, lon: 1 }    // ~111 km in 1 s
  ], NOW);
  assert.equal('sog' in r.points[1], false);
  assert.equal('cog' in r.points[1], false);
});

test('trip distance is the sum of the segments', () => {
  const r = prepareImport(track(), NOW);
  const expected = haversineMeters(0, 0, 0, ARCMIN) + haversineMeters(0, ARCMIN, ARCMIN, ARCMIN);
  assert.ok(Math.abs(r.distanceM - expected) < 1e-9);
});

// --- Signal K tracks import ------------------------------------------------------------

const { thinPoints, checkWindow, MAX_WINDOW_MS } = require('../plugin/lib/gpximport');

/** Points at the given ms offsets from T0, each tagged with its index. */
const timed = (offsets) => offsets.map((ms, i) => ({ i, t: iso(T0 + ms) }));
const every = (n, stepMs, fromMs = 0) => Array.from({ length: n }, (_, k) => fromMs + k * stepMs);

test('thinPoints: at or under max returns the same array', () => {
  const pts = timed([0, 1000, 2000]);
  assert.equal(thinPoints(pts, 3), pts);
  assert.equal(thinPoints(pts, 10), pts);
});

test('thinPoints: evenly recorded points thin to max, first and last kept, evenly spaced', () => {
  assert.deepEqual(thinPoints(timed(every(101, 1000)), 11).map((p) => p.i), [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  const kept = thinPoints(timed(every(25_003, 1000)), MAX_POINTS).map((p) => p.i);
  assert.equal(kept.length, MAX_POINTS);
  assert.equal(kept[0], 0);
  assert.equal(kept.at(-1), 25_002);
  const gaps = kept.slice(1).map((v, i) => v - kept[i]);
  assert.ok(gaps.every((g) => g === 2 || g === 3), 'spacing within one point of 25002/9999');
  assert.equal(new Set(kept).size, MAX_POINTS, 'no point kept twice');
});

test('thinPoints: 6 days at 10 s then 1 day at 1 s — kept evenly over time, not by count', () => {
  const DAY = 86_400_000;
  const underway = every(6 * 8640, 10_000);                 // 51,840 points
  const anchored = every(86_400, 1000, 6 * DAY);            // 86,400 points
  const pts = timed([...underway, ...anchored]);
  assert.equal(pts.length, 138_240);
  const kept = thinPoints(pts, MAX_POINTS);
  assert.ok(kept.length <= MAX_POINTS);
  assert.ok(kept.length >= MAX_POINTS - 1, `no bucket is empty here, got ${kept.length}`);
  assert.equal(kept[0], pts[0]);
  assert.equal(kept.at(-1), pts.at(-1));
  assert.equal(new Set(kept).size, kept.length, 'no point kept twice');

  const ms = kept.map((p) => Date.parse(p.t) - T0);
  const inDenseDay = ms.filter((t) => t >= 6 * DAY).length / kept.length;
  assert.ok(inDenseDay <= 0.2, `dense day holds ${(inDenseDay * 100).toFixed(1)}% of kept points, ~1/7 of the time`);
  assert.ok(inDenseDay >= 0.1, `dense day holds ${(inDenseDay * 100).toFixed(1)}%`);

  // Under way: one bucket is 7 days / 9999 ≈ 60.5 s and points are 10 s apart.
  const gapsS = ms.slice(1).map((t, i) => (t - ms[i]) / 1000);
  const underwayGaps = gapsS.filter((_, i) => ms[i + 1] < 6 * DAY);
  assert.ok(underwayGaps.every((g) => g >= 50 && g <= 70), `under-way gaps ${Math.min(...underwayGaps)}–${Math.max(...underwayGaps)} s`);
  const denseGaps = gapsS.filter((_, i) => ms[i] >= 6 * DAY);
  assert.ok(denseGaps.every((g) => g >= 59 && g <= 62), `anchored gaps ${Math.min(...denseGaps)}–${Math.max(...denseGaps)} s`);
});

test('thinPoints: a time gap keeps nothing for the gap, so fewer than max can come back', () => {
  const DAY = 86_400_000;
  // 1 day at 1 s, 5 days with nothing, 1 day at 1 s.
  const pts = timed([...every(86_400, 1000), ...every(86_400, 1000, 6 * DAY)]);
  const kept = thinPoints(pts, MAX_POINTS);
  assert.ok(kept.length < MAX_POINTS * 0.3, `got ${kept.length}`);
  assert.equal(kept[0], pts[0]);
  assert.equal(kept.at(-1), pts.at(-1));
  const ms = kept.map((p) => Date.parse(p.t) - T0);
  const gapsS = ms.slice(1).map((t, i) => (t - ms[i]) / 1000);
  const gapAt = gapsS.findIndex((g) => g > DAY / 1000);
  assert.ok(gapAt > 0, 'the 5-day gap is there');
  // Recording resumes part-way through a bucket, so the one step after the
  // gap can be shorter; everywhere else the spacing is one bucket, ~60 s.
  assert.ok(gapsS[gapAt + 1] <= 62);
  const rest = gapsS.filter((_, i) => i !== gapAt && i !== gapAt + 1);
  assert.ok(rest.every((g) => g >= 59 && g <= 62), `recorded time keeps ~60 s spacing (${Math.min(...rest)}–${Math.max(...rest)} s)`);
});

test('thinPoints: all at one time keeps just the first and last', () => {
  const pts = timed(every(20, 0));
  assert.deepEqual(thinPoints(pts, 5).map((p) => p.i), [0, 19]);
});

test('checkWindow: valid, reversed, empty, future, too long, unparseable', () => {
  const now = NOW;
  const from = iso(now - 3_600_000);
  assert.deepEqual(checkWindow(from, iso(now), now), { ok: true, fromMs: now - 3_600_000, toMs: now });
  assert.match(checkWindow(iso(now), from, now).message, /start must be before the end/);
  assert.match(checkWindow(from, from, now).message, /start must be before the end/);
  assert.equal(checkWindow(from, iso(now + FUTURE_LIMIT_MS), now).ok, true);
  assert.match(checkWindow(from, iso(now + FUTURE_LIMIT_MS + 1000), now).message, /in the future/);
  assert.equal(checkWindow(iso(now - MAX_WINDOW_MS), iso(now), now).ok, true);
  const long = checkWindow(iso(now - MAX_WINDOW_MS - 1000), iso(now), now);
  assert.equal(long.error, 'invalid_window');
  assert.match(long.message, /at most 7 days/);
  assert.match(checkWindow(undefined, iso(now), now).message, /Pick a start and an end/);
  assert.match(checkWindow('yesterday', iso(now), now).message, /Pick a start and an end/);
});

test('Track API points (sog/cog null) get both derived', () => {
  const r = prepareImport(track().map((p) => ({ ...p, sog: null, cog: null })), NOW);
  assert.equal(r.ok, true);
  const east = haversineMeters(0, 0, 0, ARCMIN);
  assert.equal(r.points[1].sog, east / 600);
  assert.ok(Math.abs(r.points[1].cog - 90) < 1e-9);
  assert.ok(Math.abs(r.points[2].cog) < 1e-9);
});
