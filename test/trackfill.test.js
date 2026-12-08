/**
 * TrackFill tests — reading gap positions from a fake Signal K Track API in
 * the response shape of signalk-server's server-api tracks.ts.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const TrackFill = require('../plugin/lib/trackfill');
const { toPoints, instant } = TrackFill;

const T = (s) => Date.parse(`2026-12-02T10:00:${String(s).padStart(2, '0')}.000Z`);
const iso = (s) => new Date(T(s)).toISOString();

/** One own-vessel feature with two segments. */
function response(extra = {}) {
  return {
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      geometry: { type: 'MultiLineString', coordinates: [[[20, 10], [20.001, 10.001]], [[20.002, 10.002]]] },
      properties: { isSelf: true, coordTimes: [[iso(10), iso(20)], [iso(30)]], ...extra }
    }]
  };
}

// --- toPoints --------------------------------------------------------------------

test('flattens segments into time-ordered points with [lon, lat] swapped', () => {
  const pts = toPoints(response(), T(0), T(59));
  assert.deepEqual(pts.map((p) => p.t), [iso(10), iso(20), iso(30)]);
  assert.deepEqual(pts[0], { t: iso(10), lat: 10, lon: 20, sog: null, cog: null });
});

test('keeps only points strictly inside the window', () => {
  const pts = toPoints(response(), T(10), T(30));
  assert.deepEqual(pts.map((p) => p.t), [iso(20)]);
});

test('skips imported tracks and other vessels', () => {
  const r = response();
  r.features.push({ ...response({ imported: 'gpx-1' }).features[0] });
  r.features.push({ ...response({ isSelf: false }).features[0] });
  assert.equal(toPoints(r, T(0), T(59)).length, 3);
});

test('skips invalid coordinates and missing times', () => {
  const r = response();
  r.features[0].geometry.coordinates[0][1] = [200, 10];
  r.features[0].properties.coordTimes[1] = [];
  assert.deepEqual(toPoints(r, T(0), T(59)).map((p) => p.t), [iso(10)]);
});

test('uses speed and course only when the provider says it applied them', () => {
  const values = {
    'navigation.speedOverGround': [[2.5, 3], [3.5]],
    'navigation.courseOverGroundTrue': [[Math.PI, Math.PI], [Math.PI]]
  };
  const without = toPoints(response({ values }), T(0), T(59));
  assert.equal(without[0].sog, null);

  const applied = ['navigation.speedOverGround', 'navigation.courseOverGroundTrue'];
  const withVals = toPoints(response({ values, appliedProperties: applied }), T(0), T(59));
  assert.equal(withVals[0].sog, 2.5);
  assert.ok(Math.abs(withVals[0].cog - 180) < 1e-9);
});

test('an empty or malformed response gives no points', () => {
  assert.deepEqual(toPoints(null, 0, 1), []);
  assert.deepEqual(toPoints({ features: [{ geometry: null, properties: {} }] }, 0, 1), []);
});

// --- fetch -----------------------------------------------------------------------

const appWith = (getTrackApi) => ({ debug: () => {}, getTrackApi });

test('no Track API on the server', async () => {
  const r = await new TrackFill({ debug: () => {} }).fetch(T(0), T(59));
  assert.deepEqual(r, { ok: false, reason: 'no_track_api' });
});

test('Track API with no provider installed', async () => {
  const r = await new TrackFill(appWith(() => Promise.reject(new Error('none')))).fetch(T(0), T(59));
  assert.deepEqual(r, { ok: false, reason: 'no_track_provider' });
});

test('a provider read that fails', async () => {
  const api = { getTracks: async () => { throw new Error('db locked'); } };
  const r = await new TrackFill(appWith(async () => api)).fetch(T(0), T(59));
  assert.deepEqual(r, { ok: false, reason: 'read_failed' });
});

test('queries the window with Instant-shaped from/to and times', async () => {
  let query;
  const api = { getTracks: async (q) => { query = q; return response(); } };
  const r = await new TrackFill(appWith(async () => api)).fetch(T(0), T(59));
  assert.equal(r.ok, true);
  assert.equal(r.points.length, 3);
  assert.equal(query.from.epochMilliseconds, T(0));
  assert.equal(query.to.epochMilliseconds, T(59));
  assert.equal(String(query.from), iso(0));
  assert.equal(query.times, true);
});

test('an empty window does not touch the Track API', async () => {
  const r = await new TrackFill(appWith(() => { throw new Error('should not be called'); })).fetch(T(5), T(5));
  assert.deepEqual(r, { ok: true, points: [] });
});

test('instant() exposes the Temporal.Instant fields providers read', () => {
  const i = instant(T(1));
  assert.equal(i.epochMilliseconds, T(1));
  assert.equal(i.epochNanoseconds, BigInt(T(1)) * 1000000n);
  assert.equal(JSON.stringify({ i }), `{"i":"${iso(1)}"}`);
});

// --- Inclusive windows (import) ------------------------------------------------------

test('toPoints: gap fill excludes both ends, an import window includes them', () => {
  assert.deepEqual(toPoints(response(), T(10), T(30)).map((p) => p.t), [iso(20)]);
  assert.deepEqual(toPoints(response(), T(10), T(30), true).map((p) => p.t), [iso(10), iso(20), iso(30)]);
  assert.deepEqual(toPoints(response(), T(11), T(29), true).map((p) => p.t), [iso(20)], 'still a window');
});

test('fetch: gap fill asks for to as given; an inclusive read asks 1 ms past it', async () => {
  const queries = [];
  const api = { getTracks: async (q) => { queries.push(q); return response(); } };
  const fill = new TrackFill(appWith(async () => api));
  const gap = await fill.fetch(T(10), T(30));
  const inc = await fill.fetch(T(10), T(30), { inclusive: true });
  assert.deepEqual(gap.points.map((p) => p.t), [iso(20)]);
  assert.deepEqual(inc.points.map((p) => p.t), [iso(10), iso(20), iso(30)]);
  assert.equal(queries[0].from.epochMilliseconds, T(10));
  assert.equal(queries[0].to.epochMilliseconds, T(30));
  assert.equal(queries[1].from.epochMilliseconds, T(10));
  assert.equal(queries[1].to.epochMilliseconds, T(30) + 1, 'tracks-plugin reads [from, to)');
});

// --- available() ------------------------------------------------------------------------

test('available(): a provider that resolves; no positions are read', async () => {
  let reads = 0;
  const api = { getTracks: async () => { reads++; return response(); } };
  assert.equal(await new TrackFill(appWith(async () => api)).available(), true);
  assert.equal(reads, 0);
});

test('available(): no Track API on the server', async () => {
  assert.equal(await new TrackFill({ debug: () => {} }).available(), false);
});

test('available(): no provider installed (getTrackApi rejects)', async () => {
  assert.equal(await new TrackFill(appWith(() => Promise.reject(new Error('none')))).available(), false);
});

test('available(): a lookup that never answers times out (20 s) as false', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = new TrackFill(appWith(() => new Promise(() => {}))).available();
  t.mock.timers.tick(20_000);
  assert.equal(await result, false);
});
