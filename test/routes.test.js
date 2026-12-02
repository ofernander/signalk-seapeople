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
