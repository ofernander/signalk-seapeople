/**
 * Routes tests — access levels, validation and responses, using a fake
 * router/request/response and a fake Sync. A real Settings store in a temp dir
 * is used so validation and persistence are the real thing.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { registerRoutes, readJson } = require('../plugin/lib/routes');
const Settings = require('../plugin/lib/settings');

/** Fake router recording each route's method, path and access level. */
function fakeRouter({ withAccess = true } = {}) {
  const routes = {};
  const scoped = (level) => {
    const add = (method) => (p, h) => { routes[`${method} ${p}`] = { level, handler: h }; };
    return { get: add('GET'), post: add('POST'), put: add('PUT'), delete: add('DELETE') };
  };
  const router = scoped('admin');
  if (withAccess) router.access = (level) => scoped(level);
  return { router, routes };
}

function fakeRes() {
  return {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; }
  };
}

function fakeSync(over = {}) {
  const calls = [];
  return {
    calls,
    getState: () => ({ phase: 'idle' }),
    startTrip: async () => { calls.push(['start']); return { ok: true, phase: 'in_trip' }; },
    stopTrip: async (args) => { calls.push(['stop', args]); return { ok: true, phase: 'idle' }; },
    saveHeld: async (args) => { calls.push(['saveHeld', args]); return { ok: true, phase: 'idle' }; },
    discardHeld: async () => { calls.push(['discardHeld']); return { ok: true, phase: 'idle' }; },
    importTrip: async (args) => { calls.push(['import', args]); return { ok: true, phase: 'idle', queued: false, tripId: 7, points: args.points.length }; },
    ...over
  };
}

function setup({ running = true, sync = fakeSync(), withAccess = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seapeople-routes-'));
  const settings = new Settings({ debug: () => {}, error: () => {}, getDataDirPath: () => dir });
  settings.load();
  const { router, routes } = fakeRouter({ withAccess });
  registerRoutes(router, () => (running ? { sync, settings } : null));
  const call = async (key, body) => {
    const res = fakeRes();
    await routes[key].handler({ body }, res);
    return res;
  };
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  return { routes, call, sync, settings, cleanup };
}

// --- Access levels -------------------------------------------------------------

test('access levels: state readonly, trip and auto readwrite, settings admin', () => {
  const { routes, cleanup } = setup();
  assert.equal(routes['GET /api/state'].level, 'readonly');
  assert.equal(routes['POST /api/trip/start'].level, 'readwrite');
  assert.equal(routes['POST /api/trip/stop'].level, 'readwrite');
  assert.equal(routes['POST /api/trip/import'].level, 'readwrite');
  assert.equal(routes['PUT /api/auto'].level, 'readwrite');
  assert.equal(routes['POST /api/review/save'].level, 'readwrite');
  assert.equal(routes['POST /api/review/discard'].level, 'readwrite');
  assert.equal(routes['PUT /api/settings'].level, 'admin');
  cleanup();
});

test('servers without router.access get every route admin-only', () => {
  const { routes, cleanup } = setup({ withAccess: false });
  for (const r of Object.values(routes)) assert.equal(r.level, 'admin');
  cleanup();
});

// --- Not running ---------------------------------------------------------------

test('every route answers 503 while the plugin is not running', async () => {
  const { routes, call, cleanup } = setup({ running: false });
  for (const key of Object.keys(routes)) {
    const res = await call(key, {});
    assert.equal(res.statusCode, 503, key);
    assert.equal(res.body.error, 'not_running');
  }
  cleanup();
});

// --- State ---------------------------------------------------------------------

test('GET /api/state returns the sync state plus settings', async () => {
  const { call, cleanup } = setup();
  const res = await call('GET /api/state');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.phase, 'idle');
  assert.equal(res.body.settings.auto, false);
  cleanup();
});

// --- Trip start / stop -----------------------------------------------------------

test('POST /api/trip/start starts a trip', async () => {
  const { call, sync, cleanup } = setup();
  const res = await call('POST /api/trip/start');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.phase, 'in_trip');
  assert.deepEqual(sync.calls, [['start']]);
  cleanup();
});

test('POST /api/trip/start answers 409 when another device is tracking', async () => {
  const sync = fakeSync({ startTrip: async () => ({ ok: false, phase: 'other_device', error: 'tracking_on_other_device' }) });
  const { call, cleanup } = setup({ sync });
  const res = await call('POST /api/trip/start');
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.error, 'tracking_on_other_device');
  assert.match(res.body.message, /Another device/);
  cleanup();
});

test('POST /api/trip/stop passes save and visibility through', async () => {
  const { call, sync, cleanup } = setup();
  const res = await call('POST /api/trip/stop', { save: true, visibility: 'everyone' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(sync.calls, [['stop', { save: true, visibility: 'everyone' }]]);
  cleanup();
});

test('POST /api/trip/stop without visibility uses the default from settings', async () => {
  const { call, sync, settings, cleanup } = setup();
  settings.update({ tripVisibility: 'following' });
  await call('POST /api/trip/stop', { save: true });
  assert.deepEqual(sync.calls[0][1], { save: true, visibility: 'following' });
  cleanup();
});

test('POST /api/trip/stop answers 409 with the notice when the trip is too short to save', async () => {
  const notice = { code: 'not_enough_points', message: 'SeaPeople has fewer than two points on this trip…' };
  const sync = fakeSync({
    stopTrip: async () => ({ ok: false, phase: 'in_trip', error: 'not_enough_points' }),
    getState: () => ({ phase: 'in_trip', notice })
  });
  const { call, cleanup } = setup({ sync });
  const res = await call('POST /api/trip/stop', { save: true });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.error, 'not_enough_points');
  assert.equal(res.body.message, notice.message);
  assert.equal(res.body.phase, 'in_trip');
  cleanup();
});

test('POST /api/trip/stop rejects a missing save or a bad visibility', async () => {
  const { call, sync, cleanup } = setup();
  assert.equal((await call('POST /api/trip/stop', {})).statusCode, 400);
  assert.equal((await call('POST /api/trip/stop', { save: 'yes' })).statusCode, 400);
  assert.equal((await call('POST /api/trip/stop', { save: true, visibility: 'public' })).statusCode, 400);
  assert.equal(sync.calls.length, 0);
  cleanup();
});

// --- Auto ----------------------------------------------------------------------

test('PUT /api/auto turns Auto on and persists it', async () => {
  const { call, settings, cleanup } = setup();
  const res = await call('PUT /api/auto', { auto: true });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.state.settings.auto, true);
  assert.equal(settings.get().auto, true);
  cleanup();
});

test('PUT /api/auto rejects a non-boolean', async () => {
  const { call, settings, cleanup } = setup();
  assert.equal((await call('PUT /api/auto', { auto: 'on' })).statusCode, 400);
  assert.equal(settings.get().auto, false);
  cleanup();
});

// --- Settings ------------------------------------------------------------------

test('PUT /api/settings applies a valid partial update', async () => {
  const { call, settings, cleanup } = setup();
  const res = await call('PUT /api/settings', { interval: 30, tripEndDelay: 45 });
  assert.equal(res.statusCode, 200);
  assert.equal(settings.get().interval, 30);
  assert.equal(settings.get().tripEndDelay, 45);
  cleanup();
});

test('PUT /api/settings rejects invalid values and changes nothing', async () => {
  const { call, settings, cleanup } = setup();
  const res = await call('PUT /api/settings', { interval: 30, minSpeed: 99 });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, 'invalid_settings');
  assert.match(res.body.errors[0], /minSpeed/);
  assert.equal(settings.get().interval, 60);
  cleanup();
});

// --- Errors / body parsing -------------------------------------------------------

test('a thrown error becomes a 500 with a message', async () => {
  const sync = fakeSync({ startTrip: async () => { throw new Error('boom'); } });
  const { call, cleanup } = setup({ sync });
  const res = await call('POST /api/trip/start');
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: 'internal_error', message: 'boom' });
  cleanup();
});

function streamReq(text) {
  const req = Readable.from([Buffer.from(text)]);
  req.body = undefined;
  return req;
}

test('readJson uses a body the server already parsed', async () => {
  assert.deepEqual(await readJson({ body: { save: true } }), { save: true });
});

test('readJson parses an unparsed request stream', async () => {
  assert.deepEqual(await readJson(streamReq('{"auto":true}')), { auto: true });
});

test('readJson treats an empty body as {}', async () => {
  assert.deepEqual(await readJson(streamReq('')), {});
});

test('readJson rejects invalid JSON and non-objects', async () => {
  await assert.rejects(readJson(streamReq('{nope')), /not valid JSON/);
  await assert.rejects(readJson({ body: [1, 2] }), /JSON object/);
  await assert.rejects(readJson({ body: 'true' }), /JSON object/);
});

// --- Review ---------------------------------------------------------------------

test('POST /api/review/save uses the default visibility unless one is given', async () => {
  const { call, sync, cleanup } = setup();
  await call('POST /api/review/save', {});
  await call('POST /api/review/save', { visibility: 'private' });
  assert.deepEqual(sync.calls, [['saveHeld', { visibility: 'everyone' }], ['saveHeld', { visibility: 'private' }]]);
  cleanup();
});

test('POST /api/review/save rejects a bad visibility', async () => {
  const { call, sync, cleanup } = setup();
  assert.equal((await call('POST /api/review/save', { visibility: 'public' })).statusCode, 400);
  assert.equal(sync.calls.length, 0);
  cleanup();
});

test('POST /api/review/save explains a refusal', async () => {
  const sync = fakeSync({ saveHeld: async () => ({ ok: false, phase: 'in_trip', error: 'trip_active' }) });
  const { call, cleanup } = setup({ sync });
  const res = await call('POST /api/review/save', {});
  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /Stop the current trip/);
  cleanup();
});

test('POST /api/review/discard discards', async () => {
  const { call, sync, cleanup } = setup();
  const res = await call('POST /api/review/discard', {});
  assert.equal(res.statusCode, 200);
  assert.deepEqual(sync.calls, [['discardHeld']]);
  cleanup();
});

test('POST /api/trip/stop passes on queued when the trip waits on board', async () => {
  const sync = fakeSync({ stopTrip: async () => ({ ok: true, phase: 'idle', queued: true }) });
  const { call, cleanup } = setup({ sync });
  const res = await call('POST /api/trip/stop', { save: true });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.queued, true);
  cleanup();
});

// --- Import -----------------------------------------------------------------------

const { MAX_POINTS } = require('../plugin/lib/gpximport');
const iso = (ms) => new Date(ms).toISOString();
const T0 = Date.parse('2026-06-01T10:00:00.000Z');
const TRACK = [
  { t: iso(T0), lat: 0, lon: 0 },
  { t: iso(T0 + 600_000), lat: 0, lon: 1 / 60 }
];

test('POST /api/trip/import passes the checked track to sync, Private by default', async () => {
  const { call, sync, cleanup } = setup();
  const res = await call('POST /api/trip/import', { points: TRACK });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.queued, false);
  assert.equal(res.body.tripId, 7);
  assert.equal(res.body.points, 2);
  assert.deepEqual(res.body.state, { phase: 'idle', settings: res.body.state.settings });
  const [[name, args]] = sync.calls;
  assert.equal(name, 'import');
  assert.equal(args.visibility, 'private', 'Private, not the settings default (everyone)');
  assert.equal(args.firstMs, T0);
  assert.equal(args.lastMs, T0 + 600_000);
  assert.ok(args.distanceM > 1800);
  assert.equal(args.points.length, 2);
  assert.ok(args.points.every((p) => typeof p.sog === 'number' && typeof p.cog === 'number'), 'sog/cog derived');
  cleanup();
});

test('POST /api/trip/import uses the chosen visibility and passes on queued', async () => {
  const sync = fakeSync({ importTrip: async (args) => { sync.calls.push(['import', args]); return { ok: true, phase: 'other_device', queued: true, tripId: 3, points: 2 }; } });
  const { call, cleanup } = setup({ sync });
  const res = await call('POST /api/trip/import', { points: TRACK, visibility: 'private' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.queued, true);
  assert.equal(res.body.phase, 'other_device');
  assert.equal(sync.calls[0][1].visibility, 'private');
  cleanup();
});

test('POST /api/trip/import rejects a bad body, a bad visibility and a bad track', async () => {
  const { call, sync, cleanup } = setup();
  const noPoints = await call('POST /api/trip/import', {});
  assert.equal(noPoints.statusCode, 400);
  assert.equal(noPoints.body.error, 'invalid_body');
  assert.equal((await call('POST /api/trip/import', { points: 'x' })).statusCode, 400);
  const badVis = await call('POST /api/trip/import', { points: TRACK, visibility: 'public' });
  assert.equal(badVis.statusCode, 400);
  assert.match(badVis.body.message, /visibility must be one of/);
  const untimed = await call('POST /api/trip/import', { points: [TRACK[0], { lat: 0, lon: 1 }] });
  assert.equal(untimed.statusCode, 400);
  assert.equal(untimed.body.error, 'invalid_gpx');
  assert.match(untimed.body.message, /no valid time/);
  assert.equal(sync.calls.length, 0);
  cleanup();
});

test('POST /api/trip/import refuses too many points even in a body the server parsed', async () => {
  const { call, sync, cleanup } = setup();
  const points = Array.from({ length: MAX_POINTS + 1 }, (_, i) => ({ t: iso(T0 + i * 1000), lat: 0, lon: i * 1e-5 }));
  const res = await call('POST /api/trip/import', { points });
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /at most/);
  assert.equal(sync.calls.length, 0);
  cleanup();
});

/** Call a route with an unparsed body stream, as when nothing parsed it upstream. */
async function callRaw(routes, key, text) {
  const res = fakeRes();
  await routes[key].handler(streamReq(text), res);
  return res;
}

test('the larger body limit applies to the import route only', async () => {
  const { routes, sync, cleanup } = setup();
  // ~100 KB: over the 16 KB default, well under the import limit.
  const pad = 'x'.repeat(100 * 1024);
  const importRes = await callRaw(routes, 'POST /api/trip/import', JSON.stringify({ points: TRACK, pad }));
  assert.equal(importRes.statusCode, 200);
  assert.equal(sync.calls.length, 1);
  const stopRes = await callRaw(routes, 'POST /api/trip/stop', JSON.stringify({ save: true, pad }));
  assert.equal(stopRes.statusCode, 400);
  assert.match(stopRes.body.message, /too large/);
  cleanup();
});

test('an import body over its limit is refused', async () => {
  const { routes, sync, cleanup } = setup();
  const big = JSON.stringify({ points: TRACK, pad: 'x'.repeat(MAX_POINTS * 200) });
  const res = await callRaw(routes, 'POST /api/trip/import', big);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /too large/);
  assert.equal(sync.calls.length, 0);
  cleanup();
});

// --- Signal K tracks import -----------------------------------------------------------

const TrackFill = require('../plugin/lib/trackfill');
const { MAX_WINDOW_MS } = require('../plugin/lib/gpximport');

/** A Track API response with one own-vessel segment of n points, one minute apart, heading east. */
function trackResponse(startMs, n) {
  const coords = Array.from({ length: n }, (_, i) => [i / 600, 0]);
  const times = Array.from({ length: n }, (_, i) => iso(startMs + i * 60_000));
  return { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'MultiLineString', coordinates: [coords] }, properties: { isSelf: true, coordTimes: [times] } }] };
}

/**
 * A fake Sync whose readTracks is the real one: TrackFill over a fake
 * app.getTrackApi (undefined = a server without the Track API).
 */
function tracksSetup(getTrackApi) {
  const fill = new TrackFill({ debug: () => {}, getTrackApi });
  const sync = fakeSync({ readTracks: (f, t) => fill.fetch(f, t, { inclusive: true }) });
  return setup({ sync });
}

const HOUR = 3_600_000;
const windowBody = (fromMs, toMs, extra = {}) => ({ from: iso(fromMs), to: iso(toMs), ...extra });

test('tracks routes: preview readonly, import readwrite', () => {
  const { routes, cleanup } = setup();
  assert.equal(routes['POST /api/tracks/preview'].level, 'readonly');
  assert.equal(routes['POST /api/trip/import-tracks'].level, 'readwrite');
  cleanup();
});

test('POST /api/tracks/preview reports what the window holds and stores nothing', async () => {
  const start = Date.now() - 2 * HOUR;
  const { call, sync, cleanup } = tracksSetup(async () => ({ getTracks: async () => trackResponse(start, 61) }));
  const res = await call('POST /api/tracks/preview', windowBody(start, start + HOUR));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.available, true);
  assert.equal(res.body.points, 61, 'both ends of the window included');
  assert.equal(res.body.originalPoints, 61);
  assert.equal(res.body.first, iso(start));
  assert.equal(res.body.last, iso(start + HOUR));
  assert.equal(res.body.distanceNm, 6, '60 segments of 0.1 arc minute ≈ 6 nm');
  assert.equal(sync.calls.length, 0, 'nothing imported');
  cleanup();
});

test('POST /api/trip/import-tracks imports the window, Private by default', async () => {
  const start = Date.now() - 2 * HOUR;
  const { call, sync, cleanup } = tracksSetup(async () => ({ getTracks: async () => trackResponse(start, 61) }));
  const res = await call('POST /api/trip/import-tracks', windowBody(start, start + HOUR));
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.points, 61);
  assert.equal(res.body.originalPoints, 61);
  assert.ok(res.body.state);
  const [[name, args]] = sync.calls;
  assert.equal(name, 'import');
  assert.equal(args.visibility, 'private');
  assert.equal(args.firstMs, start);
  assert.equal(args.lastMs, start + HOUR);
  assert.ok(args.points.every((p) => p.sog > 0 && Math.abs(p.cog - 90) < 1e-6), 'sog/cog derived from null');

  await call('POST /api/trip/import-tracks', windowBody(start, start + HOUR, { visibility: 'following' }));
  assert.equal(sync.calls[1][1].visibility, 'following');
  assert.equal((await call('POST /api/trip/import-tracks', windowBody(start, start + HOUR, { visibility: 'public' }))).statusCode, 400);
  cleanup();
});

test('a long window is thinned to the cap, and both routes say so', async () => {
  const start = Date.now() - 5 * 24 * HOUR;
  const n = MAX_POINTS * 2 + 1;
  const big = trackResponse(start, n);
  // 20 s apart: ~4.6 days, inside a 5-day window.
  big.features[0].properties.coordTimes = [Array.from({ length: n }, (_, i) => iso(start + i * 20_000))];
  const { call, sync, cleanup } = tracksSetup(async () => ({ getTracks: async () => big }));
  const body = windowBody(start, start + 5 * 24 * HOUR);
  const preview = await call('POST /api/tracks/preview', body);
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.body.points, MAX_POINTS);
  assert.equal(preview.body.originalPoints, n);
  assert.equal(preview.body.first, iso(start), 'first kept');
  assert.equal(preview.body.last, iso(start + (n - 1) * 20_000), 'last kept');
  const imp = await call('POST /api/trip/import-tracks', body);
  assert.equal(imp.body.originalPoints, n);
  assert.equal(sync.calls[0][1].points.length, MAX_POINTS);
  cleanup();
});

test('no Track API or no provider: 409 tracks_unavailable naming the tracks plugin', async () => {
  const start = Date.now() - 2 * HOUR;
  for (const getTrackApi of [undefined, () => Promise.reject(new Error('no provider'))]) {
    const { call, sync, cleanup } = tracksSetup(getTrackApi);
    for (const key of ['POST /api/tracks/preview', 'POST /api/trip/import-tracks']) {
      const res = await call(key, windowBody(start, start + HOUR));
      assert.equal(res.statusCode, 409);
      assert.equal(res.body.error, 'tracks_unavailable');
      assert.equal(res.body.available, false);
      assert.match(res.body.message, /tracks plugin/);
    }
    assert.equal(sync.calls.length, 0);
    cleanup();
  }
});

test('a failed Track API read: 502 with a clear message', async () => {
  const start = Date.now() - 2 * HOUR;
  const { call, sync, cleanup } = tracksSetup(async () => ({ getTracks: async () => { throw new Error('db locked'); } }));
  const res = await call('POST /api/trip/import-tracks', windowBody(start, start + HOUR));
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.error, 'tracks_read_failed');
  assert.match(res.body.message, /could not be read/);
  assert.equal(sync.calls.length, 0);
  cleanup();
});

test('an empty window, or a single position: 400 nothing recorded', async () => {
  const start = Date.now() - 2 * HOUR;
  for (const n of [0, 1]) {
    const { call, sync, cleanup } = tracksSetup(async () => ({ getTracks: async () => trackResponse(start, n) }));
    for (const key of ['POST /api/tracks/preview', 'POST /api/trip/import-tracks']) {
      const res = await call(key, windowBody(start, start + HOUR));
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.error, 'nothing_recorded');
      assert.match(res.body.message, /nothing recorded/);
    }
    assert.equal(sync.calls.length, 0);
    cleanup();
  }
});

test('bad windows are refused before the Track API is read', async () => {
  const now = Date.now();
  const { call, sync, cleanup } = tracksSetup(() => { throw new Error('must not be read'); });
  const cases = [
    [windowBody(now - MAX_WINDOW_MS - 2 * HOUR, now - HOUR), /at most 7 days/],
    [windowBody(now - HOUR, now - 2 * HOUR), /start must be before the end/],
    [windowBody(now - HOUR, now - HOUR), /start must be before the end/],
    [windowBody(now - HOUR, now + 10 * 60_000), /in the future/],
    [{ from: 'yesterday', to: iso(now) }, /Pick a start and an end/],
    [{}, /Pick a start and an end/]
  ];
  for (const [body, message] of cases) {
    for (const key of ['POST /api/tracks/preview', 'POST /api/trip/import-tracks']) {
      const res = await call(key, body);
      assert.equal(res.statusCode, 400, `${key} ${JSON.stringify(body)}`);
      assert.equal(res.body.error, 'invalid_window');
      assert.match(res.body.message, message);
    }
  }
  assert.equal(sync.calls.length, 0);
  cleanup();
});

// --- Import refused while a trip is being recorded --------------------------------------

test('both import routes answer 409 trip_in_progress while a trip is being recorded', async () => {
  const start = Date.now() - 2 * HOUR;
  const refuse = async (args) => { refusing.calls.push(['import', args]); return { ok: false, phase: 'in_trip', error: 'trip_in_progress' }; };
  const fill = new TrackFill({ debug: () => {}, getTrackApi: async () => ({ getTracks: async () => trackResponse(start, 3) }) });
  const refusing = fakeSync({
    importTrip: refuse,
    readTracks: (f, t) => fill.fetch(f, t, { inclusive: true }),
    getState: () => ({ phase: 'in_trip' })
  });
  const { call, cleanup } = setup({ sync: refusing });
  for (const [key, body] of [['POST /api/trip/import', { points: TRACK }], ['POST /api/trip/import-tracks', windowBody(start, start + HOUR)]]) {
    const res = await call(key, body);
    assert.equal(res.statusCode, 409, key);
    assert.equal(res.body.error, 'trip_in_progress');
    assert.equal(res.body.message, 'A trip is being recorded. Stop it before importing.');
    assert.equal(res.body.phase, 'in_trip');
    assert.equal(res.body.state.phase, 'in_trip');
  }
  assert.equal(refusing.calls.length, 2, 'each route asked sync, which decides inside its lock');
  cleanup();
});
