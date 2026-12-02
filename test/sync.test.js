/**
 * Sync tests — the trip state machine, sampling and upload.
 *
 * Collaborators are fakes: an in-memory queue with the Storage interface, a
 * scripted client that answers with Client-shaped results, a settings object,
 * and a collector that returns whatever reading the test sets. The clock is
 * injected, and tick() / commands are awaited directly — no timers run.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Sync = require('../plugin/lib/sync');
const { defaults } = require('../plugin/lib/settings');
const { shouldRecord, isMoving, endMotion, STATE_MAX_AGE_MS } = Sync;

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
  const totals = { pointsSent: 0, tripsSaved: 0, tripsDiscarded: 0 };
  const held = [];
  return {
    rows,
    addPoint(p) { const id = nextId++; rows.push({ id, ...p }); return id; },
    getPending(limit) {
      const sorted = [...rows].sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : a.id - b.id));
      return sorted.slice(0, limit).map(({ id, t, lat, lon, sog, cog }) => {
        const p = { id, t, lat, lon };
        if (sog !== null && sog !== undefined) p.sog = sog;
        if (cog !== null && cog !== undefined) p.cog = cog;
        return p;
      });
    },
    deleteIds(ids) { for (const id of ids) { const i = rows.findIndex((r) => r.id === id); if (i >= 0) rows.splice(i, 1); } },
    newestPendingMs() { return rows.length ? Math.max(...rows.map((r) => Date.parse(r.t))) : null; },
    countPending() { return rows.length; },
    clear() { rows.length = 0; },
    addTotal(key, n = 1) { totals[key] = (totals[key] || 0) + n; },
    getTotals() { return { ...totals }; },
    held,
    review: null,
    holdAll() { const n = rows.length; held.push(...rows.splice(0)); return n; },
    unholdAll() { rows.push(...held.splice(0)); },
    getHeld(limit) { return [...held].sort((a, b) => (a.t < b.t ? -1 : 1)).slice(0, limit); },
    deleteHeldIds(ids) { for (const id of ids) { const i = held.findIndex((r) => r.id === id); if (i >= 0) held.splice(i, 1); } },
    countHeld() { return held.length; },
    clearHeld() { held.length = 0; },
    getReview() { return this.review; },
    setReview(r) { this.review = r; }
  };
}

const ok = (data) => ({ ok: true, status: 200, data });
const err = (status, error) => ({ ok: false, status, error, message: `HTTP ${status}` });

const IDLE = ok({ status: 'idle', trackingSince: null, pointCount: 0, lastPositionAt: null, heldByThisKey: false, visibility: 'live' });
const HELD = ok({ status: 'tracking', trackingSince: '2026-11-30T08:00:00.000Z', pointCount: 40, lastPositionAt: null, heldByThisKey: true, visibility: 'live' });
const OTHER = ok({ status: 'tracking', trackingSince: '2026-11-30T08:00:00.000Z', pointCount: 40, lastPositionAt: null, heldByThisKey: false, visibility: 'live' });

/**
 * Scripted client. script[method] is an array of results consumed in order;
 * the last one repeats. Calls are recorded.
 */
function fakeClient(script = {}) {
  const calls = [];
  const queues = {
    status: [IDLE],
    start: [ok({ status: 'tracking', trackingSince: null })],
    uploadPositions: [ok({ accepted: 1 })],
    stop: [ok({ status: 'idle' })],
    ...script
  };
  const answer = (method) => async (arg) => {
    calls.push({ method, arg });
    const q = queues[method];
    return q.length > 1 ? q.shift() : q[0];
  };
  return {
    calls,
    queues,
    called: (m) => calls.filter(c => c.method === m),
    status: answer('status'),
    start: answer('start'),
    uploadPositions: answer('uploadPositions'),
    stop: answer('stop'),
    retryAfterSeconds: () => 0
  };
}

const MOVING = { t: '2026-11-30T12:00:00.000Z', lat: 10, lon: 20, sog: 3, cog: 90, sogKnots: 5.8 };
const STILL = { ...MOVING, sog: 0.05, sogKnots: 0.1 };

function makeSync({ settings = {}, script, read = MOVING, options = {}, nav = null, trackfill } = {}) {
  const app = fakeApp();
  const storage = fakeStorage();
  const client = fakeClient(script);
  const clock = { now: 1_000_000 };
  const s = { ...defaults(), ...settings };
  const collector = {
    current: read,
    nav,
    collect() { return this.current; },
    readNavState() { return this.nav; }
  };
  const sync = new Sync(app, {
    storage, client, collector, trackfill,
    settings: { values: s, get() { return { ...this.values }; } },
    now: () => clock.now
  }, { batchLimit: 500, ...options });
  const advance = async (ms, reading) => {
    if (reading !== undefined) collector.current = reading;
    clock.now += ms;
    await sync.tick();
  };
  return { sync, app, storage, client, clock, collector, s, advance };
}

const MIN = 60_000;
const S = defaults();

// --- isMoving / shouldRecord -------------------------------------------------

test('moving at or above minSpeed, stationary below; unknown SOG counts as moving', () => {
  assert.equal(isMoving({ sogKnots: 1 }, S), true);
  assert.equal(isMoving({ sogKnots: 0.9 }, S), false);
  assert.equal(isMoving({ sogKnots: null }, S), true);
});

test('first reading of a trip is recorded', () => {
  assert.equal(shouldRecord({ lastRecordAt: null, lastCourse: null }, MOVING, S, 0), true);
});

test('records every interval, moving or briefly stopped', () => {
  const state = { lastRecordAt: 0, lastCourse: 90 };
  assert.equal(shouldRecord(state, MOVING, S, 59_000), false);
  assert.equal(shouldRecord(state, MOVING, S, 60_000), true);
  assert.equal(shouldRecord(state, STILL, S, 60_000), true);
});

test('a turn past the threshold records early, only while moving', () => {
  const state = { lastRecordAt: 0, lastCourse: 90 };
  assert.equal(shouldRecord(state, { ...MOVING, cog: 105 }, S, 5_000), false);
  assert.equal(shouldRecord(state, { ...MOVING, cog: 110 }, S, 5_000), true);
  assert.equal(shouldRecord(state, { ...STILL, cog: 270 }, S, 5_000), false, 'COG swing when stopped is noise');
  assert.equal(shouldRecord(state, { ...MOVING, cog: 270 }, { ...S, turnBoost: false }, 5_000), false);
});

// --- Startup -----------------------------------------------------------------

test('startup with no trip: idle, nothing recorded or started', async () => {
  const { sync, client, storage, app } = makeSync();
  await sync.tick();
  assert.equal(sync.phase, 'idle');
  assert.equal(client.called('start').length, 0);
  assert.equal(storage.countPending(), 0);
  assert.equal(app.statuses.at(-1), 'Idle · Auto off');
});

test('startup mid-trip resumes the same trip without calling start', async () => {
  const { sync, client } = makeSync({ script: { status: [HELD] } });
  await sync.tick();
  assert.equal(sync.phase, 'in_trip');
  assert.equal(client.called('start').length, 0);
  assert.equal(client.called('uploadPositions').length, 1);
  assert.equal(sync.getState().trip.source, 'resumed');
  assert.equal(sync.getState().trip.since, '2026-11-30T08:00:00.000Z');
});

test('startup while another device tracks: stand down, re-check later', async () => {
  const { sync, client, storage, advance } = makeSync({ script: { status: [OTHER, IDLE] } });
  await sync.tick();
  assert.equal(sync.phase, 'other_device');
  assert.equal(storage.countPending(), 0);

  await advance(5_000);
  assert.equal(client.called('status').length, 1, 'no re-check before the retry delay');
  await advance(MIN);
  assert.equal(sync.phase, 'idle');
});

test('startup offline: stays unknown, retries, and records provisionally', async () => {
  const { sync, app, storage } = makeSync({ script: { status: [err(0, 'network'), IDLE] } });
  await sync.tick();
  assert.equal(sync.phase, 'unknown');
  assert.equal(storage.countPending(), 1);
  assert.equal(app.statuses.at(-1), 'Offline · cannot reach SeaPeople · 1 point(s) pending');
});

// --- Manual start / stop -------------------------------------------------------

test('startTrip starts a SeaPeople trip; ticks record and upload', async () => {
  const { sync, client, storage } = makeSync();
  await sync.tick();
  const r = await sync.startTrip();
  assert.deepEqual(r, { ok: true, phase: 'in_trip' });
  assert.equal(client.called('start').length, 1);

  await sync.tick();
  assert.equal(client.called('uploadPositions').length, 1);
  assert.equal(storage.countPending(), 0);
  assert.equal(sync.getState().trip.pointsSent, 1);
  assert.equal(sync.getState().totals.pointsSent, 1);
});

test('two concurrent startTrip calls start only one trip', async () => {
  const { sync, client } = makeSync();
  await sync.tick();
  await Promise.all([sync.startTrip(), sync.startTrip()]);
  assert.equal(client.called('start').length, 1);
});

test('startTrip while another device tracks reports it and records nothing', async () => {
  const { sync, storage } = makeSync({ script: { start: [err(409, 'tracking_on_other_device')] } });
  await sync.tick();
  const r = await sync.startTrip();
  assert.deepEqual(r, { ok: false, phase: 'other_device', error: 'tracking_on_other_device' });
  await sync.tick();
  assert.equal(storage.countPending(), 0);
  assert.equal(sync.getState().review, null, 'nothing unsent, nothing to review');
});

test('stopTrip flushes the queue, then saves with the chosen visibility', async () => {
  const { sync, client, storage } = makeSync({ script: { uploadPositions: [err(0, 'network'), ok({ accepted: 1 })] } });
  await sync.tick();
  await sync.startTrip();
  await sync.tick(); // upload fails -> 1 queued
  assert.equal(storage.countPending(), 1);

  const r = await sync.stopTrip({ save: true, visibility: 'following' });
  assert.deepEqual(r, { ok: true, phase: 'idle' });
  assert.equal(storage.countPending(), 0);
  assert.deepEqual(client.called('stop')[0].arg, { save: true, visibility: 'following' });
  assert.equal(sync.getState().lastTrip.outcome, 'saved');
  assert.equal(sync.getState().lastTrip.visibility, 'following');
  assert.equal(sync.getState().totals.tripsSaved, 1);
});

test('stopTrip with discard', async () => {
  const { sync, client } = makeSync();
  await sync.tick();
  await sync.startTrip();
  await sync.stopTrip({ save: false });
  assert.equal(client.called('stop')[0].arg.save, false);
  assert.equal(sync.getState().lastTrip.outcome, 'discarded');
  assert.equal(sync.getState().totals.tripsDiscarded, 1);
});

test('stopTrip when idle does nothing', async () => {
  const { sync, client } = makeSync();
  await sync.tick();
  assert.deepEqual(await sync.stopTrip({ save: true }), { ok: true, phase: 'idle' });
  assert.equal(client.called('stop').length, 0);
});

test('stopTrip offline keeps retrying until SeaPeople answers', async () => {
  const { sync, client, advance } = makeSync({ script: { stop: [err(0, 'network'), ok({ status: 'idle' })] } });
  await sync.tick();
  await sync.startTrip();
  const r = await sync.stopTrip({ save: true, visibility: 'private' });
  assert.equal(r.phase, 'ending');

  await advance(5_000);
  assert.equal(client.called('stop').length, 1, 'waits for the retry delay');
  await advance(MIN);
  assert.equal(sync.phase, 'idle');
  assert.equal(sync.getState().lastTrip.outcome, 'saved');
});

test('manual save of a too-short trip keeps the trip running and says why', async () => {
  const { sync, client } = makeSync({ settings: { auto: true }, script: { stop: [err(409, 'not_enough_points')] } });
  await sync.tick();
  await sync.startTrip();
  const r = await sync.stopTrip({ save: true });

  assert.deepEqual(r, { ok: false, phase: 'in_trip', error: 'not_enough_points' });
  assert.equal(client.called('stop').length, 1, 'no automatic discard');
  assert.equal(sync.phase, 'in_trip');
  assert.equal(sync.autoArmed, true, 'Auto arming restored — the trip did not end');
  assert.equal(sync.getState().notice.code, 'not_enough_points');
  assert.equal(sync.getState().lastTrip, null);
});

test('after a too-short save, Discard ends the trip', async () => {
  const { sync, client } = makeSync({ script: { stop: [err(409, 'not_enough_points'), ok({ status: 'idle' })] } });
  await sync.tick();
  await sync.startTrip();
  await sync.stopTrip({ save: true });
  const r = await sync.stopTrip({ save: false });
  assert.deepEqual(r, { ok: true, phase: 'idle' });
  assert.deepEqual(client.called('stop').map(c => c.arg.save), [true, false]);
  assert.equal(sync.getState().lastTrip.outcome, 'discarded');
  assert.equal(sync.getState().notice, null);
});

test('Auto ending a too-short trip discards it to free the session', async () => {
  const { sync, client, advance } = makeSync({
    settings: { auto: true },
    script: { stop: [err(409, 'not_enough_points'), ok({ status: 'idle' })] }
  });
  await sync.tick();
  await sync.startTrip();
  await advance(MIN, STILL);
  await advance(30 * MIN);
  assert.deepEqual(client.called('stop').map(c => c.arg.save), [true, false]);
  assert.equal(sync.getState().lastTrip.outcome, 'too_short');
});

test('stored point count follows SeaPeople: status, then accepted per upload', async () => {
  const at = (n) => ok({ status: 'tracking', trackingSince: null, pointCount: n, lastPositionAt: null, heldByThisKey: true, visibility: 'live' });
  const { sync, advance } = makeSync({ script: { status: [IDLE, at(0)], uploadPositions: [ok({ accepted: 0 }), ok({ accepted: 1 })] } });
  await sync.tick();
  await sync.startTrip();
  await sync.tick();                 // status -> 0, upload accepted 0 (e.g. slow fix)
  assert.equal(sync.getState().seapeople.pointCount, 0);
  await advance(MIN);                // accepted 1
  assert.equal(sync.getState().seapeople.pointCount, 1);
});

test('the too-short notice clears once SeaPeople has two points', async () => {
  const at = (n) => ok({ status: 'tracking', trackingSince: null, pointCount: n, lastPositionAt: null, heldByThisKey: true, visibility: 'live' });
  const { sync, advance } = makeSync({
    script: { status: [IDLE, at(0)], stop: [err(409, 'not_enough_points')], uploadPositions: [ok({ accepted: 1 })] }
  });
  await sync.tick();
  await sync.startTrip();
  await sync.tick();                 // status 0 + 1 accepted = 1 stored
  await sync.stopTrip({ save: true });
  assert.equal(sync.getState().notice.code, 'not_enough_points');
  await advance(MIN);                // 1 more accepted = 2 stored
  assert.equal(sync.getState().seapeople.pointCount, 2);
  assert.equal(sync.getState().notice, null);
});

test('a new trip does not show the previous trip\'s stored count', async () => {
  const { sync } = makeSync({ script: { status: [IDLE, HELD] } });
  await sync.tick();
  await sync.startTrip();
  await sync.tick();
  assert.equal(sync.getState().seapeople.pointCount, 41);
  await sync.stopTrip({ save: true });
  assert.equal(sync.getState().seapeople.pointCount, null);
});

test('stopping a trip SeaPeople never confirmed calls no stop and drops its points', async () => {
  const { sync, client, storage } = makeSync({ script: { start: [err(0, 'network')] } });
  await sync.tick();
  await sync.startTrip();
  await sync.tick();
  assert.equal(sync.phase, 'starting');
  assert.equal(storage.countPending(), 1, 'points queue while start is retried');

  await sync.stopTrip({ save: true });
  assert.equal(client.called('stop').length, 0);
  assert.equal(storage.countPending(), 0);
  assert.equal(sync.getState().lastTrip.outcome, 'cancelled');
});

// --- Offline start -------------------------------------------------------------

test('offline at trip start: points queue, then upload once start succeeds', async () => {
  const { sync, storage, client, advance } = makeSync({
    script: { start: [err(0, 'network'), ok({ status: 'tracking', trackingSince: null })] }
  });
  await sync.tick();
  await sync.startTrip();
  assert.equal(sync.phase, 'starting');
  await advance(MIN);       // records, start retried -> ok
  assert.equal(sync.phase, 'in_trip');
  await advance(5_000);     // uploads the queue
  assert.equal(storage.countPending(), 0);
  assert.equal(client.called('uploadPositions')[0].arg.length, 1);
});

// --- Auto ------------------------------------------------------------------------

test('Auto starts a trip after moving for tripStartDelay', async () => {
  const { sync, client, advance } = makeSync({ settings: { auto: true } });
  await sync.tick();                    // idle, moving since now
  await advance(MIN);
  assert.equal(client.called('start').length, 0, 'not before the delay');
  await advance(MIN);
  assert.equal(client.called('start').length, 1);
  assert.equal(sync.getState().trip.source, 'auto');
});

test('Auto off never starts a trip', async () => {
  const { sync, client, advance } = makeSync();
  await sync.tick();
  await advance(10 * MIN);
  assert.equal(client.called('start').length, 0);
});

test('a brief burst of speed does not start a trip', async () => {
  const { sync, client, advance } = makeSync({ settings: { auto: true }, read: MOVING });
  await sync.tick();
  await advance(MIN, STILL);
  await advance(MIN, MOVING);
  await advance(MIN);
  assert.equal(client.called('start').length, 0, 'movement clock reset by the stop');
});

test('Auto ends a trip after stationary for tripEndDelay, with default save settings', async () => {
  const { sync, client, advance } = makeSync({ settings: { auto: true, saveTrip: true, tripVisibility: 'everyone' } });
  await sync.tick();
  await sync.startTrip();
  await advance(MIN, STILL);
  await advance(29 * MIN);
  assert.equal(client.called('stop').length, 0);
  await advance(MIN);
  assert.deepEqual(client.called('stop')[0].arg, { save: true, visibility: 'everyone' });
  assert.equal(sync.phase, 'idle');
});

test('Auto does not end a trip when Auto is off', async () => {
  const { sync, client, advance } = makeSync();
  await sync.tick();
  await sync.startTrip();
  await advance(MIN, STILL);
  await advance(120 * MIN);
  assert.equal(client.called('stop').length, 0);
  assert.equal(sync.phase, 'in_trip');
});

test('manual stop disarms Auto until the boat has been stationary', async () => {
  const { sync, client, advance } = makeSync({ settings: { auto: true } });
  await sync.tick();
  await sync.startTrip();
  await sync.stopTrip({ save: true });
  await advance(10 * MIN);
  await advance(5_000);
  assert.equal(client.called('start').length, 1, 'still under way — no new trip');

  await advance(MIN, STILL);
  await advance(2 * MIN);               // stationary for tripStartDelay -> re-armed
  assert.equal(sync.autoArmed, true);
  await advance(MIN, MOVING);
  await advance(2 * MIN);
  assert.equal(client.called('start').length, 2);
});

// --- Upload outcomes -------------------------------------------------------------

test('trip ended in the SeaPeople app: go idle, hold unsent points, disarm Auto', async () => {
  const { sync, storage } = makeSync({ settings: { auto: true }, script: { uploadPositions: [err(409, 'not_tracking')] } });
  await sync.tick();
  await sync.startTrip();
  await sync.tick();
  assert.equal(sync.phase, 'idle');
  assert.equal(storage.countPending(), 0);
  assert.equal(storage.countHeld(), 1, 'held, not dropped');
  assert.equal(sync.autoArmed, false);
  assert.equal(sync.getState().lastTrip.outcome, 'ended_elsewhere');
  assert.equal(sync.getState().review.reason, 'ended_elsewhere');
  assert.equal(sync.getState().review.held, 1);
});

test('another device taking the session mid-trip: stand down, hold unsent points', async () => {
  const { sync, storage } = makeSync({ script: { uploadPositions: [err(409, 'tracking_on_other_device')] } });
  await sync.tick();
  await sync.startTrip();
  await sync.tick();
  assert.equal(sync.phase, 'other_device');
  assert.equal(storage.countPending(), 0);
  assert.equal(storage.countHeld(), 1);
  assert.equal(sync.getState().review.reason, 'other_device');
  assert.equal(sync.getState().trip, null);
});

test('invalid_body drops the batch so the queue is not blocked', async () => {
  const { sync, storage, app } = makeSync({ script: { uploadPositions: [err(400, 'invalid_body')] } });
  await sync.tick();
  await sync.startTrip();
  await sync.tick();
  assert.equal(storage.countPending(), 0);
  assert.ok(app.logs.some(m => /rejected 1 point/.test(m)));
});

test('network failure keeps points and shows Offline', async () => {
  const { sync, storage, app } = makeSync({ script: { uploadPositions: [err(0, 'network')] } });
  await sync.tick();
  await sync.startTrip();
  await sync.tick();
  assert.equal(storage.countPending(), 1);
  assert.match(app.statuses.at(-1), /^In trip · Offline · 1 point\(s\) pending/);
});

test('offline storage disabled drops points that fail to send', async () => {
  const { sync, storage } = makeSync({ settings: { offlineBuffer: false }, script: { uploadPositions: [err(0, 'network')] } });
  await sync.tick();
  await sync.startTrip();
  await sync.tick();
  assert.equal(storage.countPending(), 0);
});

test('an invalid key is shown as a plugin error', async () => {
  const { sync, app } = makeSync({ script: { status: [err(401, 'invalid_api_key')] } });
  await sync.tick();
  assert.match(app.errors.at(-1), /API key/);
  assert.equal(sync.getState().seapeople.authError, app.errors.at(-1));
});

test('a backlog is sent one paced batch per upload', async () => {
  const { sync, storage, client, advance } = makeSync({ options: { batchLimit: 2 } });
  await sync.tick();
  await sync.startTrip();
  for (let i = 0; i < 4; i++) storage.addPoint({ ...MOVING, t: `2026-11-30T11:00:0${i}.000Z` });
  await sync.tick();        // records 1 -> 5 queued, sends 2
  assert.equal(client.called('uploadPositions').length, 1);
  assert.equal(storage.countPending(), 3);
  await advance(100);       // 2 points at 1200/min = 100ms
  assert.equal(storage.countPending(), 1);
});

test('starting a trip discards points left from an earlier one', async () => {
  const { sync, storage } = makeSync();
  await sync.tick();
  storage.addPoint(MOVING);
  await sync.startTrip();
  assert.equal(storage.countPending(), 0);
});

// --- State / status ------------------------------------------------------------

test('getState reports trip, position, SeaPeople and upload details', async () => {
  const { sync, advance } = makeSync({ script: { status: [IDLE, HELD] } });
  await sync.tick();
  await sync.startTrip();
  await advance(MIN, { ...MOVING, lat: 10 + 1 / 60 });

  const st = sync.getState();
  assert.equal(st.phase, 'in_trip');
  assert.equal(st.auto, false);
  assert.equal(st.trip.source, 'manual');
  assert.equal(st.trip.durationS, 60);
  assert.equal(st.trip.pointsSent, 1);
  assert.deepEqual(st.position, { hasFix: true, lat: 10 + 1 / 60, lon: 20, sogKnots: 5.8, cog: 90, moving: true });
  assert.equal(st.seapeople.online, true);
  assert.equal(st.seapeople.visibility, 'live');
  assert.equal(st.seapeople.pointCount, 41, '40 from GET /tracking + 1 accepted');
  assert.equal(st.upload.pending, 0);
  assert.equal(typeof st.upload.lastSentAt, 'string');
});

test('trip distance counts only movement between recorded points', async () => {
  const { sync, advance } = makeSync();
  await sync.tick();
  await sync.startTrip();
  await sync.tick();                                         // first point at lat 10
  await advance(MIN, { ...MOVING, lat: 10 + 1 / 60 });        // +1 nm moving
  await advance(MIN, { ...STILL, lat: 10 + 2 / 60 });         // GPS jump while stopped: not counted
  assert.equal(sync.getState().trip.distanceNm, 1);
});

test('status line in a trip shows visibility and last sent', async () => {
  const { sync, app } = makeSync();
  await sync.tick();
  await sync.startTrip();
  await sync.tick();
  assert.match(app.statuses.at(-1), /^In trip · Live · last sent /);
});

test('no position yet: idle shows waiting for GPS; error after 5 minutes', async () => {
  const { sync, app, advance } = makeSync({ read: null });
  await sync.tick();
  assert.equal(app.statuses.at(-1), 'Waiting for GPS position… · Auto off');
  await advance(5 * MIN);
  assert.match(app.errors.at(-1), /No GPS position/);
});

test('status updates are only pushed when the text changes', async () => {
  const { sync, app, advance } = makeSync();
  await sync.tick();
  const n = app.statuses.length;
  await advance(5_000);
  assert.equal(app.statuses.length, n);
});

// --- navigation.state trip detection ---------------------------------------------

const NOW = 10_000_000;
const state = (value, age = 0) => ({ value, timestamp: NOW - age });

test('endMotion: a fresh, clear navigation.state decides', () => {
  assert.deepEqual(endMotion(STILL, state('sailing'), S, NOW), { motion: 'underway', source: 'state' });
  assert.deepEqual(endMotion(MOVING, state('anchored'), S, NOW), { motion: 'stopped', source: 'state' });
});

test('endMotion: an unclear state (not under command) falls back to speed', () => {
  assert.deepEqual(endMotion(MOVING, state('not under command'), S, NOW), { motion: 'underway', source: 'speed' });
  assert.deepEqual(endMotion(STILL, state('ais-sart'), S, NOW), { motion: 'stopped', source: 'speed' });
});

test('endMotion: a stale navigation.state falls back to speed', () => {
  assert.deepEqual(endMotion(MOVING, state('moored', STATE_MAX_AGE_MS + 1), S, NOW), { motion: 'underway', source: 'speed' });
  assert.deepEqual(endMotion(MOVING, state('moored', STATE_MAX_AGE_MS), S, NOW), { motion: 'stopped', source: 'state' });
});

test('endMotion: a state without a timestamp counts as fresh', () => {
  assert.equal(endMotion(MOVING, { value: 'moored', timestamp: null }, S, NOW).motion, 'stopped');
});

test('endMotion: no navigation.state uses speed', () => {
  assert.deepEqual(endMotion(MOVING, null, S, NOW), { motion: 'underway', source: 'speed' });
  assert.deepEqual(endMotion(STILL, null, S, NOW), { motion: 'stopped', source: 'speed' });
  assert.deepEqual(endMotion(null, null, S, NOW), { motion: null, source: null });
});

test('endMotion: no setting can switch navigation.state off', () => {
  assert.deepEqual(endMotion(STILL, state('sailing'), { ...S, tripDetection: 'speed' }, NOW), { motion: 'underway', source: 'state' });
});

test('Auto starts by speed when a stale navigation.state is left over', async () => {
  const { sync, client, advance, clock } = makeSync({ settings: { auto: true }, read: MOVING });
  sync.collector.nav = { value: 'moored', timestamp: clock.now - 2 * STATE_MAX_AGE_MS };
  await sync.tick();
  await advance(2 * MIN);
  assert.equal(client.called('start').length, 1);
  assert.equal(sync.getState().detection.source, 'speed');
});

test('navigation.state never starts a trip: sailing below minSpeed does nothing', async () => {
  const { sync, client, advance, clock } = makeSync({ settings: { auto: true }, read: STILL });
  sync.collector.nav = { value: 'sailing', timestamp: clock.now };
  await sync.tick();
  sync.collector.nav.timestamp = clock.now + 5 * MIN;
  await advance(5 * MIN);
  assert.equal(client.called('start').length, 0);
  assert.equal(sync.getState().detection.navState, 'sailing');
});

test('a fresh moored state does not delay a departure: speed starts the trip', async () => {
  // e.g. autostate still says "moored" until its next 10-minute check
  const { sync, client, advance, clock } = makeSync({ settings: { auto: true }, read: MOVING });
  sync.collector.nav = { value: 'moored', timestamp: clock.now };
  await sync.tick();
  sync.collector.nav.timestamp = clock.now + 2 * MIN;
  await advance(2 * MIN);
  assert.equal(client.called('start').length, 1);
});

test('sailing state while drifting (e.g. on watch) keeps the trip open despite low speed', async () => {
  const { sync, client, advance, clock } = makeSync({ settings: { auto: true }, read: STILL });
  await sync.tick();
  await sync.startTrip();
  sync.collector.nav = { value: 'sailing', timestamp: clock.now };
  await advance(MIN);
  sync.collector.nav.timestamp = clock.now + 60 * MIN;
  await advance(60 * MIN);
  assert.equal(client.called('stop').length, 0);
  assert.equal(sync.getState().detection.source, 'state');
});

test('Auto ends a trip on navigation.state anchored even with current over minSpeed', async () => {
  const { sync, client, advance, clock } = makeSync({ settings: { auto: true }, read: MOVING });
  await sync.tick();
  await sync.startTrip();
  sync.collector.nav = { value: 'anchored', timestamp: clock.now };
  await advance(MIN);
  sync.collector.nav.timestamp = clock.now + 30 * MIN;
  await advance(30 * MIN);
  assert.equal(client.called('stop').length, 1);
  assert.equal(sync.phase, 'idle');
});

test('when the navigation.state source goes silent, speed takes over', async () => {
  const { sync, client, advance, clock } = makeSync({ settings: { auto: true }, read: STILL });
  sync.collector.nav = { value: 'sailing', timestamp: clock.now };
  await sync.tick();
  await sync.startTrip();
  sync.collector.nav = null;               // state source stops publishing
  await advance(MIN);
  await advance(30 * MIN);                 // boat is slow (STILL) the whole time
  assert.equal(client.called('stop').length, 1, 'ended by speed');
});

// --- Track API gap fill ------------------------------------------------------------

/** Fake TrackFill: records windows asked for, answers with points every 30s inside. */
function fakeFill({ ok = true, reason = 'no_track_provider' } = {}) {
  const calls = [];
  return {
    calls,
    async fetch(from, to) {
      calls.push({ from, to });
      if (!ok) return { ok: false, reason };
      const points = [];
      for (let t = from + 30_000; t < to; t += 30_000) points.push({ t: new Date(t).toISOString(), lat: 9, lon: 19, sog: null, cog: null });
      return { ok: true, points };
    }
  };
}

test('Auto start fills the departure from when the boat got under way', async () => {
  const trackfill = fakeFill();
  const { sync, client, clock, advance } = makeSync({ settings: { auto: true }, trackfill });
  const underwayAt = clock.now;
  await sync.tick();
  await advance(2 * MIN);                       // auto start: 2 min under way
  assert.deepEqual(trackfill.calls, [{ from: underwayAt, to: clock.now }]);
  assert.equal(sync.getState().trip.backfilled, 3);   // 30s, 60s, 90s
});

test('filled points are uploaded before the newer live point', async () => {
  const trackfill = fakeFill();
  const { sync, client, advance } = makeSync({ settings: { auto: true }, trackfill });
  await sync.tick();
  await advance(2 * MIN);                       // start + fill + live point queued
  await advance(5_000);                         // upload
  const sent = client.called('uploadPositions').flatMap((c) => c.arg.map((p) => p.t));
  assert.deepEqual(sent, [...sent].sort(), 'sent oldest first');
  assert.equal(sent.length, 4);
});

test('a manual start does not fill', async () => {
  const trackfill = fakeFill();
  const { sync } = makeSync({ trackfill });
  await sync.tick();
  await sync.startTrip();
  await sync.tick();
  assert.equal(trackfill.calls.length, 0);
});

test('resume after restart fills from SeaPeople lastPositionAt', async () => {
  const trackfill = fakeFill();
  const clockStart = 1_000_000;
  const last = new Date(clockStart - 5 * MIN).toISOString();
  const held = ok({ status: 'tracking', trackingSince: new Date(clockStart - 60 * MIN).toISOString(), pointCount: 40, lastPositionAt: last, heldByThisKey: true, visibility: 'live' });
  const { sync } = makeSync({ trackfill, script: { status: [held] } });
  await sync.tick();
  assert.deepEqual(trackfill.calls, [{ from: Date.parse(last), to: clockStart }]);
  assert.equal(sync.getState().trip.backfilled, 9);   // 5 min gap at 30s
});

test('resume fills from the newest queued point when that is later', async () => {
  const trackfill = fakeFill();
  const held = ok({ status: 'tracking', trackingSince: null, pointCount: 0, lastPositionAt: new Date(1_000_000 - 10 * MIN).toISOString(), heldByThisKey: true, visibility: 'live' });
  const { sync, storage } = makeSync({ trackfill, script: { status: [held] } });
  storage.addPoint({ ...MOVING, t: new Date(1_000_000 - 2 * MIN).toISOString() });
  await sync.tick();
  assert.equal(trackfill.calls[0].from, 1_000_000 - 2 * MIN);
});

test('no tracks provider: trip works as before and the webapp is told', async () => {
  const trackfill = fakeFill({ ok: false });
  const { sync, client, advance } = makeSync({ settings: { auto: true }, trackfill });
  await sync.tick();
  await advance(2 * MIN);
  await advance(5_000);
  assert.equal(client.called('start').length, 1);
  assert.equal(sync.getState().trip.backfilled, 0);
  assert.equal(sync.getState().tracksAvailable, false);
});

test('without a TrackFill at all nothing is attempted', async () => {
  const { sync, advance } = makeSync({ settings: { auto: true } });
  await sync.tick();
  await advance(2 * MIN);
  assert.equal(sync.getState().tracksAvailable, null);
});

// --- Review: held points ------------------------------------------------------------

/** A sync that just had a trip ended in the SeaPeople app, leaving 1 point held. */
async function withHeld(extraScript = {}, settings = {}) {
  const ctx = makeSync({ settings, script: { uploadPositions: [err(409, 'not_tracking'), ok({ accepted: 1 })], ...extraScript } });
  await ctx.sync.tick();
  await ctx.sync.startTrip();
  await ctx.sync.tick();
  assert.equal(ctx.storage.countHeld(), 1);
  return ctx;
}

test('saveHeld sends held points as a new trip and saves it', async () => {
  const { sync, client, storage } = await withHeld();
  const r = await sync.saveHeld({ visibility: 'following' });
  assert.deepEqual(r, { ok: true, phase: 'idle' });
  assert.equal(client.called('start').length, 2);
  assert.equal(client.called('uploadPositions').length, 2);
  assert.deepEqual(client.called('stop')[0].arg, { save: true, visibility: 'following' });
  assert.equal(storage.countHeld(), 0);
  assert.equal(sync.getState().review, null);
  assert.equal(sync.getState().lastTrip.outcome, 'saved');
});

test('saveHeld is refused while a trip is running', async () => {
  const { sync, storage } = await withHeld();
  await sync.startTrip();
  const r = await sync.saveHeld({ visibility: 'private' });
  assert.equal(r.error, 'trip_active');
  assert.equal(storage.countHeld(), 1);
});

test('saveHeld when another device holds the session keeps the review', async () => {
  const ctx = await withHeld();
  ctx.client.queues.start.splice(0, ctx.client.queues.start.length, err(409, 'tracking_on_other_device'));
  const r = await ctx.sync.saveHeld({ visibility: 'private' });
  assert.equal(r.error, 'tracking_on_other_device');
  assert.equal(ctx.storage.countHeld(), 1);
  assert.notEqual(ctx.sync.getState().review, null);
});

test('saveHeld while SeaPeople is unreachable at stop retries like a normal trip end', async () => {
  const { sync, client, advance } = await withHeld({ stop: [err(0, 'network'), ok({ status: 'idle' })] });
  const r = await sync.saveHeld({ visibility: 'private' });
  assert.deepEqual(r, { ok: true, phase: 'ending' });
  await advance(MIN);
  assert.equal(sync.phase, 'idle');
  assert.equal(client.called('stop').length, 2);
});

test('saveHeld with too few points SeaPeople kept discards, nothing left open', async () => {
  const { sync, client } = await withHeld({ stop: [err(409, 'not_enough_points'), ok({ status: 'idle' })] });
  await sync.saveHeld({ visibility: 'private' });
  assert.deepEqual(client.called('stop').map((c) => c.arg.save), [true, false]);
  assert.equal(sync.getState().lastTrip.outcome, 'too_short');
});

test('discardHeld drops held points and closes the review', async () => {
  const { sync, storage, client } = await withHeld();
  await sync.discardHeld();
  assert.equal(storage.countHeld(), 0);
  assert.equal(sync.getState().review, null);
  assert.equal(client.called('stop').length, 0, 'nothing sent to SeaPeople');
});

test('Auto keeps working while a review is open, without touching held points', async () => {
  const { sync, storage, client, advance } = await withHeld({}, { auto: true });
  await advance(MIN, STILL);
  await advance(2 * MIN);                        // re-armed after stopping
  await advance(MIN, MOVING);
  await advance(2 * MIN);                        // auto starts a new trip
  assert.equal(client.called('start').length, 2);
  assert.equal(storage.countHeld(), 1);
  assert.notEqual(sync.getState().review, null);
});

test('an open review survives a restart (read from storage)', async () => {
  const { storage } = await withHeld();
  const app = { debug() {}, error() {}, setPluginStatus() {}, setPluginError() {} };
  const again = new Sync(app, { storage, client: fakeClient(), collector: { collect: () => null }, settings: { get: () => defaults() } }, {});
  assert.equal(again.getState().review.reason, 'ended_elsewhere');
});

test('status line says needs review', async () => {
  const { app } = await withHeld();
  assert.match(app.statuses.at(-1), /needs review$/);
});

// --- Restart while offline: provisional recording -------------------------------------

const OFFLINE = err(0, 'network');
const heldAt = (lastPositionAt) => ok({ status: 'tracking', trackingSince: new Date(0).toISOString(), pointCount: 10, lastPositionAt, heldByThisKey: true, visibility: 'live' });

test('restart offline mid-trip: provisional points are kept and sent once this key holds the trip', async () => {
  const { sync, storage, client, advance } = makeSync({ script: { status: [OFFLINE, OFFLINE, heldAt(null)] } });
  await sync.tick();                 // offline: provisional point 1
  await advance(MIN);                // still offline: provisional point 2
  assert.equal(storage.countPending(), 2);
  await advance(MIN);                // SeaPeople answers: our trip
  assert.equal(sync.phase, 'in_trip');
  assert.equal(sync.getState().trip.source, 'resumed');
  await advance(5_000);
  const sent = client.called('uploadPositions').reduce((n, c) => n + c.arg.length, 0);
  assert.ok(sent >= 2, `provisional points uploaded (sent ${sent})`);
});

test('restart offline, then no trip running: provisional points are dropped', async () => {
  const { sync, storage, advance } = makeSync({ script: { status: [OFFLINE, IDLE] } });
  await sync.tick();
  assert.equal(storage.countPending(), 1);
  await advance(MIN);
  assert.equal(sync.phase, 'idle');
  assert.equal(storage.countPending(), 0);
  assert.equal(storage.countHeld(), 0);
  assert.equal(sync.getState().review, null);
});

test('points queued before the restart for a trip that ended meanwhile go to review', async () => {
  const { sync, storage, advance } = makeSync({ script: { status: [OFFLINE, IDLE] } });
  storage.addPoint({ ...MOVING, t: '2026-11-30T11:00:00.000Z' });   // left over from before the restart
  await sync.tick();                                                // + 1 provisional
  await advance(MIN);
  assert.equal(storage.countPending(), 0);
  assert.equal(storage.countHeld(), 1, 'only the pre-restart point is held');
  assert.equal(sync.getState().review.reason, 'ended_elsewhere');
});

test('restart offline, then another device is tracking: provisional dropped, leftovers held', async () => {
  const { sync, storage, advance } = makeSync({ script: { status: [OFFLINE, OTHER] } });
  storage.addPoint({ ...MOVING, t: '2026-11-30T11:00:00.000Z' });
  await sync.tick();
  await advance(MIN);
  assert.equal(sync.phase, 'other_device');
  assert.equal(storage.countPending(), 0);
  assert.equal(storage.countHeld(), 1);
  assert.equal(sync.getState().review.reason, 'other_device');
});

test('online at startup: nothing is recorded provisionally', async () => {
  const { sync, storage } = makeSync();          // first status is IDLE
  await sync.tick();
  assert.equal(sync.phase, 'idle');
  assert.equal(storage.countPending(), 0);
});

test('resume after an offline restart fills only the time the plugin was down', async () => {
  const trackfill = fakeFill();
  const lastAt = new Date(1_000_000 - 10 * MIN).toISOString();
  const { sync, advance } = makeSync({ trackfill, script: { status: [OFFLINE, heldAt(lastAt)] } });
  await sync.tick();                 // provisional recording starts at clock 1_000_000
  await advance(MIN);                // resume
  assert.deepEqual(trackfill.calls, [{ from: Date.parse(lastAt), to: 1_000_000 }]);
});
