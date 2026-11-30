/**
 * Sync tests — sampling decisions, upload outcomes and Off mode.
 *
 * Collaborators are fakes: an in-memory queue with the Storage interface, a
 * scripted client that answers with Client-shaped results, and a collector that
 * returns whatever reading the test sets. The clock is injected, and tick() /
 * runOff() are called directly — timers are never started.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Sync = require('../plugin/lib/sync');
const { shouldRecord, isMoving } = Sync;

// --- Fakes -------------------------------------------------------------------

function fakeApp() {
  const app = { statuses: [], errors: [], logs: [] };
  app.debug = () => {};
  app.error = (m) => app.logs.push(m);
  app.setPluginStatus = (m) => app.statuses.push(m);
  app.setPluginError = (m) => app.errors.push(m);
  return app;
}

function fakeStorage() {
  let nextId = 1;
  const rows = [];
  return {
    rows,
    addPoint(p) { const id = nextId++; rows.push({ id, ...p }); return id; },
    getPending(limit) {
      return rows.slice(0, limit).map(({ id, t, lat, lon, sog, cog }) => {
        const p = { id, t, lat, lon };
        if (sog !== null && sog !== undefined) p.sog = sog;
        if (cog !== null && cog !== undefined) p.cog = cog;
        return p;
      });
    },
    deleteUpTo(lastId) { while (rows.length && rows[0].id <= lastId) rows.shift(); },
    countPending() { return rows.length; }
  };
}

const ok = (data) => ({ ok: true, status: 200, data });
const err = (status, error) => ({ ok: false, status, error, message: `HTTP ${status}` });

/**
 * Scripted client. `script[method]` is an array of results consumed in order;
 * when it runs out the last result repeats. Calls are recorded.
 */
function fakeClient(script = {}) {
  const calls = [];
  const defaults = {
    start: [ok({ status: 'tracking', trackingSince: null })],
    status: [ok({ status: 'tracking', heldByThisKey: true, visibility: 'live', pointCount: 0, trackingSince: null, lastPositionAt: null })],
    uploadPositions: [ok({ accepted: 1 })],
    stop: [ok({ status: 'idle' })]
  };
  const queues = { ...defaults, ...script };
  const answer = (method) => async (arg) => {
    calls.push({ method, arg });
    const q = queues[method];
    return q.length > 1 ? q.shift() : q[0];
  };
  return {
    calls,
    called: (m) => calls.filter(c => c.method === m),
    start: answer('start'),
    status: answer('status'),
    uploadPositions: answer('uploadPositions'),
    stop: answer('stop'),
    retryAfterSeconds: () => 0
  };
}

function reading(over = {}) {
  return { t: '2026-11-30T12:00:00.000Z', lat: 10, lon: 20, sog: 3, cog: 90, sogKnots: 3 * 1.94384, ...over };
}

function makeSync({ options = {}, script, read = reading() } = {}) {
  const app = fakeApp();
  const storage = fakeStorage();
  const client = fakeClient(script);
  const clock = { now: 1_000_000 };
  const collector = { current: read, collect() { return this.current; } };
  const sync = new Sync(app, { storage, client, collector, now: () => clock.now }, {
    interval: 60, minSpeed: 1, stationaryInterval: 60, turnBoost: true, turnThreshold: 20, batchLimit: 500,
    ...options
  });
  return { sync, app, storage, client, clock, collector };
}

const OPTS = { interval: 60, minSpeed: 1, stationaryInterval: 60, turnBoost: true, turnThreshold: 20 };

// --- isMoving / shouldRecord -------------------------------------------------

test('moving at or above minSpeed, stationary below', () => {
  assert.equal(isMoving(reading({ sogKnots: 1 }), OPTS), true);
  assert.equal(isMoving(reading({ sogKnots: 0.9 }), OPTS), false);
});

test('unknown SOG counts as moving', () => {
  assert.equal(isMoving(reading({ sog: null, sogKnots: null }), OPTS), true);
});

test('first reading is recorded (startup point)', () => {
  assert.equal(shouldRecord({ lastRecordAt: null, lastCourse: null }, reading(), OPTS, 0), true);
});

test('first reading while stationary with stationary reporting off is not recorded', () => {
  const opts = { ...OPTS, stationaryInterval: 0 };
  assert.equal(shouldRecord({ lastRecordAt: null, lastCourse: null }, reading({ sogKnots: 0 }), opts, 0), false);
});

test('moving: records once the interval has passed', () => {
  const state = { lastRecordAt: 0, lastCourse: 90 };
  assert.equal(shouldRecord(state, reading(), OPTS, 59_000), false);
  assert.equal(shouldRecord(state, reading(), OPTS, 60_000), true);
});

test('moving: a turn past the threshold records early', () => {
  const state = { lastRecordAt: 0, lastCourse: 90 };
  assert.equal(shouldRecord(state, reading({ cog: 105 }), OPTS, 5_000), false);
  assert.equal(shouldRecord(state, reading({ cog: 110 }), OPTS, 5_000), true);
});

test('turn detection is off when turnBoost is disabled', () => {
  const state = { lastRecordAt: 0, lastCourse: 90 };
  assert.equal(shouldRecord(state, reading({ cog: 270 }), { ...OPTS, turnBoost: false }, 5_000), false);
});

test('stationary: no turn points, records only after stationaryInterval', () => {
  const state = { lastRecordAt: 0, lastCourse: 90 };
  const still = reading({ sogKnots: 0.2, cog: 270 });
  assert.equal(shouldRecord(state, still, OPTS, 5_000), false, 'COG swing at anchor is noise');
  assert.equal(shouldRecord(state, still, OPTS, 59 * 60_000), false);
  assert.equal(shouldRecord(state, still, OPTS, 60 * 60_000), true);
});

// --- On mode: upload outcomes ---------------------------------------------------

test('first tick claims the session, records and uploads', async () => {
  const { sync, client, storage, app } = makeSync();
  await sync.tick();

  assert.equal(client.called('start').length, 1);
  assert.equal(client.called('uploadPositions').length, 1);
  assert.deepEqual(client.called('uploadPositions')[0].arg, [
    { t: '2026-11-30T12:00:00.000Z', lat: 10, lon: 20, sog: 3, cog: 90 }
  ], 'wire points carry no internal id or sogKnots');
  assert.equal(storage.countPending(), 0);
  assert.match(app.statuses.at(-1), /^Tracking · Live · last sent /);
});

test('the session is claimed once, not on every upload', async () => {
  const { sync, client, clock } = makeSync();
  await sync.tick();
  clock.now += 60_000;
  await sync.tick();
  assert.equal(client.called('start').length, 1);
  assert.equal(client.called('uploadPositions').length, 2);
});

test('network failure keeps points queued and shows Offline', async () => {
  const { sync, storage, app } = makeSync({ script: { uploadPositions: [err(0, 'network')] } });
  await sync.tick();
  assert.equal(storage.countPending(), 1);
  assert.match(app.statuses.at(-1), /^Offline · 1 point\(s\) pending/);
});

test('after a failure, uploads wait for the retry delay', async () => {
  const { sync, client, clock } = makeSync({ script: { uploadPositions: [err(0, 'network'), ok({ accepted: 1 })] } });
  await sync.tick();
  clock.now += 5_000;
  await sync.tick();
  assert.equal(client.called('uploadPositions').length, 1, 'no retry 5s later');
  clock.now += 60_000;
  await sync.tick();
  assert.equal(client.called('uploadPositions').length, 2);
});

test('offline storage disabled drops points that fail to send', async () => {
  const { sync, storage } = makeSync({
    options: { offlineBuffer: false },
    script: { uploadPositions: [err(0, 'network')] }
  });
  await sync.tick();
  assert.equal(storage.countPending(), 0);
});

test('not_tracking reclaims the session and retries the batch once', async () => {
  const { sync, client, storage } = makeSync({
    script: { uploadPositions: [err(409, 'not_tracking'), ok({ accepted: 1 })] }
  });
  await sync.tick();
  assert.equal(client.called('start').length, 2);
  assert.equal(client.called('uploadPositions').length, 2);
  assert.equal(storage.countPending(), 0);
});

test('invalid_body drops the batch so the queue is not blocked', async () => {
  const { sync, storage, app } = makeSync({ script: { uploadPositions: [err(400, 'invalid_body')] } });
  await sync.tick();
  assert.equal(storage.countPending(), 0);
  assert.ok(app.logs.some(m => /rejected 1 point/.test(m)));
});

test('another device holding the session keeps points and says so', async () => {
  const { sync, storage, app } = makeSync({ script: { start: [err(409, 'tracking_on_other_device')] } });
  await sync.tick();
  assert.equal(storage.countPending(), 1);
  assert.match(app.statuses.at(-1), /^Session held by another device · retrying/);
});

test('an invalid key is shown as a plugin error and points are kept', async () => {
  const { sync, storage, app } = makeSync({ script: { start: [err(401, 'invalid_api_key')] } });
  await sync.tick();
  assert.equal(storage.countPending(), 1);
  assert.match(app.errors.at(-1), /API key/);
});

test('a large backlog is sent one batch per upload, paced', async () => {
  const { sync, storage, client, clock } = makeSync({ options: { batchLimit: 2 } });
  for (let i = 0; i < 4; i++) storage.addPoint(reading({ t: `2026-11-30T11:00:0${i}.000Z` }));
  await sync.tick(); // records 1 more -> 5 queued, sends 2
  assert.equal(client.called('uploadPositions').length, 1);
  assert.equal(storage.countPending(), 3);
  clock.now += 100; // 2 points at 1200/min = 100ms
  await sync.tick();
  assert.equal(storage.countPending(), 1);
});

test('status updates are only pushed when the text changes', async () => {
  const { sync, app, clock } = makeSync({ read: reading({ sogKnots: 0 }) });
  await sync.tick();
  const n = app.statuses.length;
  clock.now += 5_000;
  await sync.tick();
  assert.equal(app.statuses.length, n);
});

test('no position: waiting status, nothing recorded', async () => {
  const { sync, storage, app, client } = makeSync({ read: null });
  await sync.tick();
  assert.equal(storage.countPending(), 0);
  assert.equal(client.calls.length, 0);
  assert.equal(app.statuses.at(-1), 'Waiting for GPS position…');
});

test('no position for 5 minutes raises a plugin error', async () => {
  const { sync, app, clock } = makeSync({ read: null });
  await sync.tick();
  clock.now += 5 * 60_000;
  await sync.tick();
  assert.match(app.errors.at(-1), /No GPS position/);
});

// --- Off mode -------------------------------------------------------------------

test('Off: flushes the queue, then saves the trip with the configured visibility', async () => {
  const { sync, storage, client, app } = makeSync({ options: { trackingMode: 'off', saveTrip: true, tripVisibility: 'following' } });
  storage.addPoint(reading());
  await sync.runOff();

  assert.equal(client.called('uploadPositions').length, 1);
  assert.equal(storage.countPending(), 0);
  assert.deepEqual(client.called('stop')[0].arg, { save: true, visibility: 'following' });
  assert.equal(app.statuses.at(-1), 'Off · trip saved (following)');
});

test('Off with saveTrip unchecked discards', async () => {
  const { sync, client, app } = makeSync({ options: { trackingMode: 'off', saveTrip: false } });
  await sync.runOff();
  assert.equal(client.called('stop')[0].arg.save, false);
  assert.equal(app.statuses.at(-1), 'Off · track discarded');
});

test('Off when idle does not call stop', async () => {
  const { sync, client, app } = makeSync({
    options: { trackingMode: 'off' },
    script: { status: [ok({ status: 'idle', heldByThisKey: false, visibility: 'live' })] }
  });
  await sync.runOff();
  assert.equal(client.called('stop').length, 0);
  assert.equal(app.statuses.at(-1), 'Off · no active session');
});

test('Off never ends a session held by another device', async () => {
  const { sync, client } = makeSync({
    options: { trackingMode: 'off' },
    script: { status: [ok({ status: 'tracking', heldByThisKey: false, visibility: 'live' })] }
  });
  await sync.runOff();
  assert.equal(client.called('stop').length, 0);
});

test('Off: a trip too short to save is discarded to free the session', async () => {
  const { sync, client, app } = makeSync({
    options: { trackingMode: 'off' },
    script: { stop: [err(409, 'not_enough_points'), ok({ status: 'idle' })] }
  });
  await sync.runOff();
  assert.deepEqual(client.called('stop').map(c => c.arg.save), [true, false]);
  assert.equal(app.statuses.at(-1), 'Off · trip too short to save — discarded');
});

test('Off: unreachable SeaPeople retries later and does not mark done', async () => {
  const { sync, app } = makeSync({ options: { trackingMode: 'off' }, script: { status: [err(0, 'network')] } });
  await sync.runOff();
  assert.equal(sync.offDone, false);
  assert.match(app.statuses.at(-1), /retrying/);
});
