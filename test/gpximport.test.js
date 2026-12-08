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

test('a derived speed over 100 m/s (GPS jump) is left out', () => {
  const r = prepareImport([
    { t: iso(T0), lat: 0, lon: 0 },
    { t: iso(T0 + 1000), lat: 0, lon: 1 }    // ~111 km in 1 s
  ], NOW);
  assert.equal('sog' in r.points[1], false);
  assert.ok(Math.abs(r.points[1].cog - 90) < 1e-9);
});

test('trip distance is the sum of the segments', () => {
  const r = prepareImport(track(), NOW);
  const expected = haversineMeters(0, 0, 0, ARCMIN) + haversineMeters(0, ARCMIN, ARCMIN, ARCMIN);
  assert.ok(Math.abs(r.distanceM - expected) < 1e-9);
});
