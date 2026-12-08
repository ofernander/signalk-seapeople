/**
 * Sync tests — the local trip log, Auto, sampling and the sync worker.
 *
 * Storage is the real SQLite store in a throwaway temp dir, so the trip log
 * itself is under test. The SeaPeople client is scripted, the collector
 * returns whatever reading the test sets, and the clock is injected. tick()
 * and commands are awaited directly — no timers run.
 */
const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Sync = require('../plugin/lib/sync');
const Storage = require('../plugin/lib/storage');
const { defaults } = require('../plugin/lib/settings');
const { shouldRecord, isMoving, endMotion, STATE_MAX_AGE_MS } = Sync;

// --- Fakes -------------------------------------------------------------------

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function realStorage() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seapeople-sync-'));
  dirs.push(dir);
  const storage = new Storage({ debug: () => {}, error: () => {}, getDataDirPath: () => dir });
  assert.ok(storage.init());
  return storage;
}

function fakeApp() {
  const app = { statuses: [], errors: [], logs: [] };
  app.debug = () => {};
  app.error = (m) => app.logs.push(m);
  app.setPluginStatus = (m) => app.statuses.push(m);
  app.setPluginError = (m) => app.errors.push(m);
  return app;
}

const ok = (data) => ({ ok: true, status: 200, data });
const err = (status, error) => ({ ok: false, status, error, message: `HTTP ${status}` });

const IDLE = ok({ status: 'idle', trackingSince: null, pointCount: 0, lastPositionAt: null, heldByThisKey: false, visibility: 'live' });
const HELD = ok({ status: 'tracking', trackingSince: '2026-11-30T08:00:00.000Z', pointCount: 40, lastPositionAt: null, heldByThisKey: true, visibility: 'live' });
const OTHER = ok({ status: 'tracking', trackingSince: '2026-11-30T08:00:00.000Z', pointCount: 40, lastPositionAt: null, heldByThisKey: false, visibility: 'live' });
const OFFLINE = err(0, 'network');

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
    called: (m) => calls.filter((c) => c.method === m),
    /** Make every call answer `result` from now on (e.g. go offline). */
    setAll(result) { for (const k of ['status', 'start', 'uploadPositions', 'stop']) queues[k] = [result]; },
    /** Back online with default answers. */
    online() {
      queues.status = [IDLE];
      queues.start = [ok({ status: 'tracking', trackingSince: null })];
      queues.uploadPositions = [ok({ accepted: 1 })];
      queues.stop = [ok({ status: 'idle' })];
    },
    status: answer('status'),
    start: answer('start'),
    uploadPositions: answer('uploadPositions'),
    stop: answer('stop'),
    retryAfterSeconds: () => 0
  };
}

const MOVING = { t: '2026-11-30T12:00:00.000Z', lat: 10, lon: 20, sog: 3, cog: 90, sogKnots: 5.8 };
const STILL = { ...MOVING, sog: 0.05, sogKnots: 0.1 };

function makeSync({ settings = {}, script, read = MOVING, options = {}, nav = null, trackfill, storage } = {}) {
  const app = fakeApp();
  storage = storage || realStorage();
  const client = fakeClient(script);
  const clock = { now: 1_000_000 };
  const s = { ...defaults(), ...settings };
  // Each reading carries the clock's time, like the real collector.
  const collector = {
    current: read,
    nav,
    collect() { return this.current && { ...this.current, t: new Date(clock.now).toISOString() }; },
    readNavState() { return this.nav; }
  };
  const settingsStore = { values: s, get() { return { ...this.values }; } };
  const sync = new Sync(app, { storage, client, collector, trackfill, settings: settingsStore, now: () => clock.now }, { batchLimit: 500, ...options });
  const advance = async (ms, reading) => {
    if (reading !== undefined) collector.current = reading;
    clock.now += ms;
    await sync.tick();
  };
  return { sync, app, storage, client, clock, collector, s, advance };
}

/** Points uploaded per call, as arrays of timestamps. */
const uploads = (client) => client.called('uploadPositions').map((c) => c.arg.map((p) => p.t));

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
  const st = { lastRecordAt: 0, lastCourse: 90 };
  assert.equal(shouldRecord(st, MOVING, S, 59_000), false);
  assert.equal(shouldRecord(st, MOVING, S, 60_000), true);
  assert.equal(shouldRecord(st, STILL, S, 60_000), true);
});

test('a turn past the threshold records early, only while moving', () => {
  const st = { lastRecordAt: 0, lastCourse: 90 };
  assert.equal(shouldRecord(st, { ...MOVING, cog: 105 }, S, 5_000), false);
  assert.equal(shouldRecord(st, { ...MOVING, cog: 110 }, S, 5_000), true);
  assert.equal(shouldRecord(st, { ...STILL, cog: 270 }, S, 5_000), false, 'COG swing when stopped is noise');
  assert.equal(shouldRecord(st, { ...MOVING, cog: 270 }, { ...S, turnBoost: false }, 5_000), false);
});

// --- endMotion -------------------------------------------------------------------

const NOW = 10_000_000;
const state = (value, age = 0) => ({ value, timestamp: NOW - age });

test('endMotion: a fresh, clear navigation.state decides', () => {
  assert.deepEqual(endMotion(STILL, state('sailing'), S, NOW), { motion: 'underway', source: 'state' });
  assert.deepEqual(endMotion(MOVING, state('anchored'), S, NOW), { motion: 'stopped', source: 'state' });
});

test('endMotion: an unclear or stale state falls back to speed', () => {
  assert.deepEqual(endMotion(MOVING, state('not under command'), S, NOW), { motion: 'underway', source: 'speed' });
  assert.deepEqual(endMotion(MOVING, state('moored', STATE_MAX_AGE_MS + 1), S, NOW), { motion: 'underway', source: 'speed' });
  assert.deepEqual(endMotion(MOVING, state('moored', STATE_MAX_AGE_MS), S, NOW), { motion: 'stopped', source: 'state' });
});

test('endMotion: no timestamp counts as fresh; no state uses speed; nothing at all is null', () => {
  assert.equal(endMotion(MOVING, { value: 'moored', timestamp: null }, S, NOW).motion, 'stopped');
  assert.deepEqual(endMotion(STILL, null, S, NOW), { motion: 'stopped', source: 'speed' });
  assert.deepEqual(endMotion(null, null, S, NOW), { motion: null, source: null });
});

// --- Startup -----------------------------------------------------------------------

test('startup with no trip: idle, nothing recorded or started', async () => {
  const { sync, client, storage, app } = makeSync();
  await sync.tick();
  assert.equal(sync.phase, 'idle');
  assert.equal(client.called('start').length, 0);
  assert.equal(storage.countPending(), 0);
  assert.equal(app.statuses.at(-1), 'Idle · Auto off');
});

test('startup while another device tracks: stand down, re-check later', async () => {
  const { sync, client, advance } = makeSync({ script: { status: [OTHER, IDLE] } });
  await sync.tick();
  assert.equal(sync.phase, 'other_device');
  await advance(5_000);
  assert.equal(client.called('status').length, 1, 'no re-check before the retry delay');
  await advance(MIN);
  assert.equal(sync.phase, 'idle');
});

test('startup offline with no trip open: unknown, nothing recorded', async () => {
  const { sync, storage, app } = makeSync({ script: { status: [OFFLINE] } });
  await sync.tick();
  assert.equal(sync.phase, 'unknown');
  assert.equal(storage.countPending(), 0);
  assert.equal(app.statuses.at(-1), 'Offline · cannot reach SeaPeople');
});

test('this key holds a session but there is no local trip (0.2.0 upgrade): adopt it', async () => {
  const { sync, client } = makeSync({ script: { status: [HELD] } });
  await sync.tick();
  assert.equal(sync.phase, 'in_trip');
  assert.equal(client.called('start').length, 0);
  assert.equal(sync.getState().trip.source, 'resumed');
  assert.equal(sync.getState().trip.onSeaPeople, true);
  assert.equal(client.called('uploadPositions').length, 1);
});

// --- Manual start / stop (online) --------------------------------------------------

test('startTrip starts a SeaPeople session; ticks record and upload', async () => {
  const { sync, client, storage } = makeSync();
  await sync.tick();
  const r = await sync.startTrip();
  assert.deepEqual(r, { ok: true, phase: 'in_trip' });
  assert.equal(client.called('start').length, 1);
  await sync.tick();
  assert.equal(client.called('uploadPositions').length, 1);
  assert.equal(storage.countPending(), 0);
  assert.equal(sync.getState().trip.pointsSent, 1);
  assert.equal(sync.getState().trip.onSeaPeople, true);
  assert.equal(sync.getState().totals.pointsSent, 1);
});

test('two concurrent startTrip calls start only one trip', async () => {
  const { sync, client } = makeSync();
  await sync.tick();
  await Promise.all([sync.startTrip(), sync.startTrip()]);
  assert.equal(client.called('start').length, 1);
});

test('startTrip while another device tracks: refused, nothing recorded', async () => {
  const { sync, storage } = makeSync({ script: { start: [err(409, 'tracking_on_other_device')] } });
  await sync.tick();
  const r = await sync.startTrip();
  assert.deepEqual(r, { ok: false, phase: 'other_device', error: 'tracking_on_other_device' });
  await sync.tick();
  assert.equal(storage.countPending(), 0);
  assert.equal(storage.getOpenTrip(), null);
  assert.equal(sync.getState().review, null, 'nothing unsent, nothing to review');
});

test('stopTrip uploads what is left, then saves with the chosen visibility', async () => {
  const { sync, client, storage } = makeSync({ script: { uploadPositions: [OFFLINE, ok({ accepted: 1 })] } });
  await sync.tick();
  await sync.startTrip();
  await sync.tick();                                       // upload fails -> 1 queued
  assert.equal(storage.countPending(), 1);
  const r = await sync.stopTrip({ save: true, visibility: 'following' });
  assert.deepEqual(r, { ok: true, phase: 'idle', queued: false });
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

test('stopTrip with no trip open does nothing', async () => {
  const { sync, client } = makeSync();
  await sync.tick();
  assert.deepEqual(await sync.stopTrip({ save: true }), { ok: true, phase: 'idle' });
  assert.equal(client.called('stop').length, 0);
});

test('manual save of a too-short trip keeps it running and says why', async () => {
  const { sync, client, storage } = makeSync({ settings: { auto: true }, script: { stop: [err(409, 'not_enough_points')] } });
  await sync.tick();
  await sync.startTrip();
  const r = await sync.stopTrip({ save: true });
  assert.deepEqual(r, { ok: false, phase: 'in_trip', error: 'not_enough_points' });
  assert.equal(client.called('stop').length, 1, 'no automatic discard');
  assert.notEqual(storage.getOpenTrip(), null, 'trip reopened');
  assert.equal(sync.autoArmed, true, 'Auto arming restored — the trip did not end');
  assert.equal(sync.getState().notice.code, 'not_enough_points');
});

test('after a too-short save, Discard ends the trip', async () => {
  const { sync, client } = makeSync({ script: { stop: [err(409, 'not_enough_points'), ok({ status: 'idle' })] } });
  await sync.tick();
  await sync.startTrip();
  await sync.stopTrip({ save: true });
  const r = await sync.stopTrip({ save: false });
  assert.equal(r.ok, true);
  assert.deepEqual(client.called('stop').map((c) => c.arg.save), [true, false]);
  assert.equal(sync.getState().lastTrip.outcome, 'discarded');
  assert.equal(sync.getState().notice, null);
});

// --- No internet: trips recorded on board, uploaded in order later -----------------

test('a trip started and stopped with no internet is kept, then uploaded and saved', async () => {
  const { sync, client, storage, advance } = makeSync({ script: { status: [OFFLINE] } });
  await sync.tick();                                   // offline from the start
  const r1 = await sync.startTrip();
  assert.deepEqual(r1, { ok: true, phase: 'in_trip' });
  await advance(MIN);
  await advance(MIN);
  const r2 = await sync.stopTrip({ save: true, visibility: 'everyone' });
  assert.equal(r2.ok, true);
  assert.equal(r2.queued, true, 'kept on board, not cancelled');
  assert.equal(storage.countWaitingTrips(), 1);
  assert.equal(storage.countPending(), 2, 'a point per tick after Start');
  assert.equal(client.called('stop').length, 0);

  client.online();
  await advance(MIN, STILL);
  assert.equal(client.called('start').length, 1);
  assert.deepEqual(client.called('stop')[0].arg, { save: true, visibility: 'everyone' });
  assert.equal(storage.countWaitingTrips(), 0);
  assert.equal(sync.getState().lastTrip.outcome, 'saved');
  assert.equal(uploads(client).flat().length, 2);
});

test('several trips made offline are uploaded one session each, oldest first, never mixed', async () => {
  const { sync, client, storage, advance } = makeSync({ script: { status: [OFFLINE] } });
  await sync.tick();
  await sync.startTrip();                              // trip A: 1 point
  await advance(MIN);
  await sync.stopTrip({ save: true, visibility: 'private' });
  await advance(10 * MIN);
  await sync.startTrip();                              // trip B: 2 points
  await advance(MIN);
  await advance(MIN);
  await sync.stopTrip({ save: true, visibility: 'everyone' });
  assert.equal(storage.countWaitingTrips(), 2);

  client.online();
  await advance(MIN, STILL);                           // trip A
  await advance(5_000);                                // trip B
  const order = client.calls.filter((c) => ['start', 'uploadPositions', 'stop'].includes(c.method)).map((c) => c.method);
  assert.deepEqual(order, ['start', 'uploadPositions', 'stop', 'start', 'uploadPositions', 'stop']);
  const [a, b] = uploads(client);
  assert.equal(a.length, 1);
  assert.equal(b.length, 2);
  assert.ok(a.at(-1) < b[0], 'trip A entirely before trip B');
  assert.deepEqual(client.called('stop').map((c) => c.arg.visibility), ['private', 'everyone']);
  assert.equal(storage.countWaitingTrips(), 0);
});

test('Auto keeps starting and ending trips offline; each waits its turn', async () => {
  const { sync, storage, advance } = makeSync({ settings: { auto: true }, script: { status: [OFFLINE] } });
  await sync.tick();
  await advance(2 * MIN);                              // Auto start 1
  await advance(MIN, STILL);
  await advance(30 * MIN);                             // Auto end 1
  await advance(MIN, MOVING);
  await advance(2 * MIN);                              // Auto start 2
  assert.equal(storage.countWaitingTrips(), 1);
  assert.notEqual(storage.getOpenTrip(), null);
  assert.equal(sync.phase, 'in_trip');
  assert.equal(sync.getState().trip.onSeaPeople, false);
});

test('a trip ended while offline does not stop the next one being recorded', async () => {
  const { sync, client, storage, advance } = makeSync({ settings: { auto: true } });
  await sync.tick();
  await sync.startTrip();
  await advance(MIN);
  client.setAll(OFFLINE);
  await advance(MIN, STILL);
  await advance(30 * MIN);                             // Auto ends trip 1, can't save
  assert.equal(storage.countWaitingTrips(), 1);
  await advance(MIN, MOVING);
  await advance(2 * MIN);                              // trip 2 starts and records
  await advance(MIN);
  const open = storage.getOpenTrip();
  assert.notEqual(open, null);
  assert.ok(storage.countPending(open.id) >= 2);
});

test('the open trip goes live once earlier waiting trips are saved', async () => {
  const { sync, client, storage, advance } = makeSync({ script: { status: [OFFLINE] } });
  await sync.tick();
  await sync.startTrip();
  await sync.stopTrip({ save: true, visibility: 'private' });   // waiting trip
  await sync.startTrip();                                        // open trip behind it
  client.online();
  await advance(MIN);                                  // saves the waiting trip
  assert.equal(storage.countWaitingTrips(), 0);
  await advance(5_000);                                // open trip gets its session
  assert.equal(client.called('start').length, 2);
  assert.equal(sync.getState().trip.onSeaPeople, true);
});

test('a trip stopped offline that SeaPeople later finds too short is discarded, not reopened', async () => {
  const { sync, client, storage, advance } = makeSync({ script: { status: [OFFLINE] } });
  await sync.tick();
  await sync.startTrip();
  await sync.stopTrip({ save: true, visibility: 'private' });
  client.online();
  client.queues.uploadPositions = [ok({ accepted: 0 })];
  client.queues.stop = [err(409, 'not_enough_points'), ok({ status: 'idle' })];
  await advance(MIN, STILL);
  assert.deepEqual(client.called('stop').map((c) => c.arg.save), [true, false]);
  assert.equal(sync.getState().lastTrip.outcome, 'too_short');
  assert.equal(storage.getOpenTrip(), null);
});

test('offline Stop says the trip is kept on board (queued)', async () => {
  const { sync } = makeSync({ script: { status: [OFFLINE] } });
  await sync.tick();
  await sync.startTrip();
  const r = await sync.stopTrip({ save: true });
  assert.equal(r.queued, true);
  assert.equal(sync.getState().waiting.trips, 1);
});

// --- Restart -------------------------------------------------------------------------

test('restart mid-trip offline: recording carries on into the open trip', async () => {
  const first = makeSync({ script: { status: [OFFLINE] } });
  await first.sync.tick();
  await first.sync.startTrip();
  await first.advance(MIN);
  const tripId = first.storage.getOpenTrip().id;
  first.sync.stop();

  const second = makeSync({ storage: first.storage, script: { status: [OFFLINE] } });
  second.clock.now = first.clock.now + 5 * MIN;
  await second.sync.tick();
  assert.equal(second.sync.phase, 'in_trip');
  assert.equal(second.storage.getOpenTrip().id, tripId);
  assert.equal(second.storage.countPending(tripId), 2, 'one before, one after the restart');
});

test('restart: trips waiting on board are still uploaded afterwards', async () => {
  const first = makeSync({ script: { status: [OFFLINE] } });
  await first.sync.tick();
  await first.sync.startTrip();
  await first.sync.stopTrip({ save: true, visibility: 'following' });
  first.sync.stop();
  const second = makeSync({ storage: first.storage });   // online
  await second.sync.tick();
  assert.deepEqual(second.client.called('stop')[0].arg, { save: true, visibility: 'following' });
  assert.equal(second.storage.countWaitingTrips(), 0);
});

test('restart: our session was ended in the app meanwhile -> unsent points to review', async () => {
  const first = makeSync({ script: { uploadPositions: [OFFLINE] } });
  await first.sync.tick();
  await first.sync.startTrip();                      // session active
  await first.advance(MIN);                          // points queued, upload failing
  first.sync.stop();
  const second = makeSync({ storage: first.storage, script: { status: [IDLE] } });
  await second.sync.tick();
  assert.equal(second.sync.phase, 'idle');
  assert.ok(second.storage.countHeld() >= 1);
  assert.equal(second.sync.getState().review.reason, 'ended_elsewhere');
  assert.equal(second.sync.getState().lastTrip.outcome, 'ended_elsewhere');
});

test('0.2.0 leftovers: points with no trip are adopted into a held session', async () => {
  const storage = realStorage();
  storage.addPoint({ ...MOVING, t: '2026-11-30T11:00:00.000Z' }, null);
  const { sync, client } = makeSync({ storage, script: { status: [HELD] } });
  await sync.tick();
  assert.equal(storage.countOrphans(), 0);
  assert.ok(uploads(client).flat().includes('2026-11-30T11:00:00.000Z'));
});

test('0.2.0 leftovers with no session to send them in go to review', async () => {
  const storage = realStorage();
  storage.addPoint({ ...MOVING, t: '2026-11-30T11:00:00.000Z' }, null);
  const { sync } = makeSync({ storage });
  await sync.tick();
  assert.equal(storage.countOrphans(), 0);
  assert.equal(storage.countHeld(), 1);
  assert.equal(sync.getState().review.reason, 'ended_elsewhere');
});

// --- Auto --------------------------------------------------------------------------

test('Auto starts a trip after moving for tripStartDelay', async () => {
  const { sync, client, advance } = makeSync({ settings: { auto: true } });
  await sync.tick();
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
  const { sync, client, advance } = makeSync({ settings: { auto: true } });
  await sync.tick();
  await advance(MIN, STILL);
  await advance(MIN, MOVING);
  await advance(MIN);
  assert.equal(client.called('start').length, 0);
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

test('Auto ending a too-short trip discards it to free the session', async () => {
  const { sync, client, advance } = makeSync({ settings: { auto: true }, script: { stop: [err(409, 'not_enough_points'), ok({ status: 'idle' })] } });
  await sync.tick();
  await sync.startTrip();
  await advance(MIN, STILL);
  await advance(30 * MIN);
  assert.deepEqual(client.called('stop').map((c) => c.arg.save), [true, false]);
  assert.equal(sync.getState().lastTrip.outcome, 'too_short');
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
  await advance(2 * MIN);
  assert.equal(sync.autoArmed, true);
  await advance(MIN, MOVING);
  await advance(2 * MIN);
  assert.equal(client.called('start').length, 2);
});

// --- navigation.state (ending only) ----------------------------------------------------

test('navigation.state never starts a trip: sailing below minSpeed does nothing', async () => {
  const { sync, client, advance, clock, collector } = makeSync({ settings: { auto: true }, read: STILL });
  collector.nav = { value: 'sailing', timestamp: clock.now };
  await sync.tick();
  collector.nav.timestamp = clock.now + 5 * MIN;
  await advance(5 * MIN);
  assert.equal(client.called('start').length, 0);
  assert.equal(sync.getState().detection.navState, 'sailing');
});

test('a fresh moored state does not delay a departure: speed starts the trip', async () => {
  const { sync, client, advance, clock, collector } = makeSync({ settings: { auto: true } });
  collector.nav = { value: 'moored', timestamp: clock.now };
  await sync.tick();
  collector.nav.timestamp = clock.now + 2 * MIN;
  await advance(2 * MIN);
  assert.equal(client.called('start').length, 1);
});

test('Auto ends a trip on navigation.state anchored even with current over minSpeed', async () => {
  const { sync, client, advance, clock, collector } = makeSync({ settings: { auto: true } });
  await sync.tick();
  await sync.startTrip();
  collector.nav = { value: 'anchored', timestamp: clock.now };
  await advance(MIN);
  collector.nav.timestamp = clock.now + 30 * MIN;
  await advance(30 * MIN);
  assert.equal(client.called('stop').length, 1);
  assert.equal(sync.phase, 'idle');
});

test('sailing state while drifting keeps the trip open despite low speed', async () => {
  const { sync, client, advance, clock, collector } = makeSync({ settings: { auto: true }, read: STILL });
  await sync.tick();
  await sync.startTrip();
  collector.nav = { value: 'sailing', timestamp: clock.now };
  await advance(MIN);
  collector.nav.timestamp = clock.now + 60 * MIN;
  await advance(60 * MIN);
  assert.equal(client.called('stop').length, 0);
  assert.equal(sync.getState().detection.source, 'state');
});

test('when the navigation.state source goes silent, speed takes over', async () => {
  const { sync, client, advance, clock, collector } = makeSync({ settings: { auto: true }, read: STILL });
  collector.nav = { value: 'sailing', timestamp: clock.now };
  await sync.tick();
  await sync.startTrip();
  collector.nav = null;
  await advance(MIN);
  await advance(30 * MIN);
  assert.equal(client.called('stop').length, 1, 'ended by speed');
});

// --- Upload outcomes --------------------------------------------------------------------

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

test('another device tracking when we come back online: offline open trip held, stopped trips wait', async () => {
  const { sync, client, storage, advance } = makeSync({ script: { status: [OFFLINE] } });
  await sync.tick();
  await sync.startTrip();
  await sync.stopTrip({ save: true });           // waiting trip
  await sync.startTrip();                         // open trip, offline
  await advance(MIN);
  client.queues.status = [OTHER];
  await advance(MIN);
  assert.equal(sync.phase, 'other_device');
  assert.equal(storage.getOpenTrip(), null, 'open trip held for review');
  assert.equal(storage.countWaitingTrips(), 1, 'stopped trip still waiting');
  assert.equal(sync.getState().review.reason, 'other_device');
});

test('invalid_body drops the batch so the queue is not blocked', async () => {
  const { sync, storage, app } = makeSync({ script: { uploadPositions: [err(400, 'invalid_body')] } });
  await sync.tick();
  await sync.startTrip();
  await sync.tick();
  assert.equal(storage.countPending(), 0);
  assert.ok(app.logs.some((m) => /rejected 1 point/.test(m)));
});

test('network failure keeps points and shows Offline', async () => {
  const { sync, storage, app } = makeSync({ script: { uploadPositions: [OFFLINE] } });
  await sync.tick();
  await sync.startTrip();
  await sync.tick();
  assert.equal(storage.countPending(), 1);
  assert.match(app.statuses.at(-1), /^In trip · Offline · 1 point\(s\) pending/);
});

test('offline storage disabled drops points that fail to send', async () => {
  const { sync, storage } = makeSync({ settings: { offlineBuffer: false }, script: { uploadPositions: [OFFLINE] } });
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

test('a live trip backlog is sent one paced batch per upload', async () => {
  const { sync, storage, client, advance } = makeSync({ options: { batchLimit: 2 } });
  await sync.tick();
  await sync.startTrip();
  const id = storage.getOpenTrip().id;
  for (let i = 0; i < 4; i++) storage.addPoint({ ...MOVING, t: `2026-11-30T11:00:0${i}.000Z` }, id);
  await sync.tick();                 // records 1 -> 5 queued, sends 2
  assert.equal(client.called('uploadPositions').length, 1);
  assert.equal(storage.countPending(), 3);
  await advance(100);                // 2 points at 1200/min = 100ms
  assert.equal(storage.countPending(), 1);
});

// --- State / status ----------------------------------------------------------------------

test('getState reports trip, position, SeaPeople and upload details', async () => {
  const { sync, advance } = makeSync({ script: { status: [IDLE, HELD] } });
  await sync.tick();
  await sync.startTrip();
  await advance(MIN, { ...MOVING, lat: 10 + 1 / 60 });
  const st = sync.getState();
  assert.equal(st.phase, 'in_trip');
  assert.equal(st.trip.source, 'manual');
  assert.equal(st.trip.durationS, 60);
  assert.equal(st.trip.onSeaPeople, true);
  assert.equal(st.position.lat, 10 + 1 / 60);
  assert.equal(st.seapeople.online, true);
  assert.equal(st.seapeople.visibility, 'live');
  assert.equal(st.waiting.trips, 0);
  assert.equal(st.upload.pending, 0);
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

test('stored point count follows SeaPeople: status, then accepted per upload', async () => {
  const at = (n) => ok({ status: 'tracking', trackingSince: null, pointCount: n, lastPositionAt: null, heldByThisKey: true, visibility: 'live' });
  const { sync, advance } = makeSync({ script: { status: [IDLE, at(0)], uploadPositions: [ok({ accepted: 0 }), ok({ accepted: 1 })] } });
  await sync.tick();
  await sync.startTrip();
  await sync.tick();
  assert.equal(sync.getState().seapeople.pointCount, 0);
  await advance(MIN);
  assert.equal(sync.getState().seapeople.pointCount, 1);
});

test('status line in a trip shows visibility and last sent', async () => {
  const { sync, app } = makeSync();
  await sync.tick();
  await sync.startTrip();
  await sync.tick();
  assert.match(app.statuses.at(-1), /^In trip · Live · last sent /);
});

test('status line for an offline trip counts waiting trips', async () => {
  const { sync, app } = makeSync({ script: { status: [OFFLINE] } });
  await sync.tick();
  await sync.startTrip();
  await sync.stopTrip({ save: true });
  await sync.startTrip();
  await sync.tick();
  assert.match(app.statuses.at(-1), /^In trip · Offline .*1 trip\(s\) waiting to upload/);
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

// --- Track API gap fill ------------------------------------------------------------------

/** Fake TrackFill: records windows asked for, answers with points every 30s inside. */
function fakeFill({ ok: good = true, reason = 'no_track_provider' } = {}) {
  const calls = [];
  return {
    calls,
    async fetch(from, to) {
      calls.push({ from, to });
      if (!good) return { ok: false, reason };
      const points = [];
      for (let t = from + 30_000; t < to; t += 30_000) points.push({ t: new Date(t).toISOString(), lat: 9, lon: 19, sog: null, cog: null });
      return { ok: true, points };
    }
  };
}

test('Auto start fills the departure from when the boat got under way', async () => {
  const trackfill = fakeFill();
  const { sync, clock, advance } = makeSync({ settings: { auto: true }, trackfill });
  const underwayAt = clock.now;
  await sync.tick();
  await advance(2 * MIN);
  assert.deepEqual(trackfill.calls, [{ from: underwayAt, to: clock.now }]);
  assert.equal(sync.getState().trip.backfilled, 3);
});

test('filled points are uploaded before the newer live point', async () => {
  const trackfill = fakeFill();
  const { sync, client, advance } = makeSync({ settings: { auto: true }, trackfill });
  await sync.tick();
  await advance(2 * MIN);
  await advance(5_000);
  const sent = uploads(client).flat();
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

test('restart mid-trip fills the time the plugin was down', async () => {
  const trackfill = fakeFill();
  const first = makeSync({ script: { status: [OFFLINE] } });
  await first.sync.tick();
  await first.sync.startTrip();
  await first.sync.tick();                      // last point at clock 1_000_000
  first.sync.stop();
  const second = makeSync({ storage: first.storage, trackfill, script: { status: [OFFLINE] } });
  second.clock.now = 1_000_000 + 5 * MIN;
  await second.sync.tick();
  assert.deepEqual(trackfill.calls, [{ from: 1_000_000, to: 1_000_000 + 5 * MIN }]);
  assert.equal(second.sync.getState().trip.backfilled, 9);
});

test('adopting a 0.2.0 session fills from SeaPeople lastPositionAt', async () => {
  const trackfill = fakeFill();
  const last = new Date(1_000_000 - 5 * MIN).toISOString();
  const held = ok({ status: 'tracking', trackingSince: new Date(1_000_000 - 60 * MIN).toISOString(), pointCount: 40, lastPositionAt: last, heldByThisKey: true, visibility: 'live' });
  const { sync } = makeSync({ trackfill, script: { status: [held] } });
  await sync.tick();
  assert.deepEqual(trackfill.calls, [{ from: Date.parse(last), to: 1_000_000 }]);
});

test('no tracks provider: trip works as before and the webapp is told', async () => {
  const trackfill = fakeFill({ ok: false });
  const { sync, client, advance } = makeSync({ settings: { auto: true }, trackfill });
  await sync.tick();
  await advance(2 * MIN);
  assert.equal(client.called('start').length, 1);
  assert.equal(sync.getState().trip.backfilled, 0);
  assert.equal(sync.getState().tracksAvailable, false);
});

// --- Review: held points ----------------------------------------------------------------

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
  assert.equal(r.ok, true);
  assert.equal(r.queued, false);
  assert.equal(client.called('start').length, 2);
  assert.deepEqual(client.called('stop')[0].arg, { save: true, visibility: 'following' });
  assert.equal(storage.countHeld(), 0);
  assert.equal(sync.getState().review, null);
  assert.equal(sync.getState().lastTrip.outcome, 'saved');
});

test('saveHeld is refused while a trip is open', async () => {
  const { sync, storage } = await withHeld();
  await sync.startTrip();
  const r = await sync.saveHeld({ visibility: 'private' });
  assert.equal(r.error, 'trip_active');
  assert.equal(storage.countHeld(), 1);
});

test('saveHeld offline queues the trip on board', async () => {
  const ctx = await withHeld();
  ctx.client.setAll(OFFLINE);
  const r = await ctx.sync.saveHeld({ visibility: 'private' });
  assert.equal(r.ok, true);
  assert.equal(r.queued, true);
  assert.equal(ctx.storage.countHeld(), 0);
  assert.equal(ctx.storage.countWaitingTrips(), 1);
});

test('saveHeld with too few points SeaPeople kept discards it', async () => {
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
  assert.equal(client.called('stop').length, 0);
});

test('Auto keeps working while a review is open, without touching held points', async () => {
  const { sync, storage, client, advance } = await withHeld({}, { auto: true });
  await advance(MIN, STILL);
  await advance(2 * MIN);
  await advance(MIN, MOVING);
  await advance(2 * MIN);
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

test('GPS feed stops mid-trip: trip stays open, nothing recorded, resumes on a fresh fix', async () => {
  const { sync, storage, advance } = makeSync({ settings: { auto: true }, script: { status: [OFFLINE] } });
  await sync.tick();
  await sync.startTrip();
  await advance(MIN);
  const open = storage.getOpenTrip();
  const before = storage.countPending(open.id);
  assert.ok(before >= 1);
  await advance(MIN, null);                            // collector reports no fresh position
  for (let i = 0; i < 40; i++) await advance(MIN);     // longer than tripEndDelay (30 min)
  assert.equal(storage.getOpenTrip().id, open.id, 'Auto did not end the trip');
  assert.equal(storage.countPending(open.id), before, 'nothing recorded during the outage');
  await advance(5000, MOVING);
  assert.equal(storage.countPending(open.id), before + 1, 'first fresh fix recorded straight away');
});

// --- GPX import ------------------------------------------------------------------

const { prepareImport } = require('../plugin/lib/gpximport');

/** A checked import of n points one minute apart, heading east, sailed in June. */
function imported(n = 3) {
  const t0 = Date.parse('2026-06-01T10:00:00.000Z');
  const raw = Array.from({ length: n }, (_, i) => ({ t: new Date(t0 + i * MIN).toISOString(), lat: 0, lon: i / 60 }));
  const r = prepareImport(raw, Date.parse('2026-12-07T12:00:00.000Z'));
  assert.ok(r.ok);
  return r;
}

test('import stores a closed trip that is uploaded and saved with the chosen visibility', async () => {
  const { sync, client, storage } = makeSync({ read: null });
  await sync.tick();
  const imp = imported(3);
  const r = await sync.importTrip({ ...imp, visibility: 'following' });
  assert.equal(r.ok, true);
  assert.equal(r.phase, 'idle');
  assert.equal(r.queued, false);
  assert.equal(r.points, 3);
  assert.equal(typeof r.tripId, 'number');
  assert.equal(storage.getTrip(r.tripId), null, 'saved and removed from the local log');

  const order = client.calls.filter((c) => ['start', 'uploadPositions', 'stop'].includes(c.method)).map((c) => c.method);
  assert.deepEqual(order, ['start', 'uploadPositions', 'stop']);
  const sent = client.called('uploadPositions')[0].arg;
  assert.deepEqual(sent.map((p) => p.t), imp.points.map((p) => p.t), "the file's own times");
  assert.ok(sent.every((p) => !('id' in p) && p.sog > 3 && Math.abs(p.cog - 90) < 1e-6), 'derived sog/cog sent');
  assert.deepEqual(client.called('stop')[0].arg, { save: true, visibility: 'following' });

  const lt = sync.getState().lastTrip;
  assert.equal(lt.outcome, 'saved');
  assert.equal(lt.visibility, 'following');
  assert.equal(lt.endedAt, imp.points.at(-1).t, 'dated by its last point');
  assert.equal(lt.pointsSent, 3);
  assert.equal(lt.distanceNm, Math.round(imp.distanceM / 1852 * 10) / 10);
  assert.equal(sync.getState().totals.tripsSaved, 1);
});

test('an import is stored with its fields before anything is sent', async () => {
  const { sync, storage, client } = makeSync({ read: null, script: { status: [OFFLINE] } });
  await sync.tick();
  const imp = imported(4);
  const r = await sync.importTrip({ ...imp, visibility: 'private' });
  assert.equal(r.queued, true);
  const trip = storage.getTrip(r.tripId);
  assert.equal(trip.source, 'import');
  assert.equal(trip.since, imp.firstMs);
  assert.equal(trip.endedAt, imp.lastMs);
  assert.equal(trip.lastPointAt, imp.lastMs);
  assert.equal(trip.save, true);
  assert.equal(trip.manual, true);
  assert.equal(trip.visibility, 'private');
  assert.equal(trip.distanceM, imp.distanceM);
  assert.equal(storage.countPending(r.tripId), 4);
  assert.equal(client.called('start').length, 0);
  assert.equal(sync.getState().waiting.trips, 1);
  assert.equal(sync.getState().trip, null, 'an import is never the open trip');
});

test('an import made during a trip waits until that trip has been saved', async () => {
  const { sync, client, storage, advance } = makeSync();
  await sync.tick();
  await sync.startTrip();
  await advance(MIN);
  const imp = imported(3);
  const r = await sync.importTrip({ ...imp, visibility: 'everyone' });
  assert.equal(r.queued, true);
  assert.equal(r.phase, 'in_trip');
  assert.equal(client.called('stop').length, 0);
  const importTimes = new Set(imp.points.map((p) => p.t));
  assert.ok(uploads(client).flat().every((t) => !importTimes.has(t)), 'nothing of the import sent during the live trip');
  assert.equal(storage.countPending(r.tripId), 3);

  await sync.stopTrip({ save: true, visibility: 'private' });   // live trip saved
  await advance(5_000);                                          // then the import
  assert.deepEqual(client.called('stop').map((c) => c.arg.visibility), ['private', 'everyone']);
  assert.deepEqual(uploads(client).at(-1), imp.points.map((p) => p.t));
  assert.equal(storage.getTrip(r.tripId), null);
  assert.equal(sync.getState().lastTrip.outcome, 'saved');
});

test('an import while another device tracks waits, then is saved once it is free', async () => {
  const { sync, client, storage, advance } = makeSync({ read: null, script: { status: [OTHER] } });
  await sync.tick();
  assert.equal(sync.phase, 'other_device');
  const r = await sync.importTrip({ ...imported(3), visibility: 'following' });
  assert.equal(r.ok, true);
  assert.equal(r.queued, true);
  assert.equal(r.phase, 'other_device');
  assert.equal(client.called('start').length, 0);
  assert.equal(storage.countPending(r.tripId), 3, 'kept with its points');
  assert.equal(storage.countHeld(), 0, 'a stopped trip is not sent to review');

  client.queues.status = [IDLE];
  await advance(MIN);
  assert.equal(sync.phase, 'idle');
  assert.deepEqual(client.called('stop')[0].arg, { save: true, visibility: 'following' });
  assert.equal(storage.getTrip(r.tripId), null);
});

test('a large import is sent in batches within one session', async () => {
  const { sync, client } = makeSync({ read: null, options: { batchLimit: 500 } });
  await sync.tick();
  const r = await sync.importTrip({ ...imported(1200), visibility: 'private' });
  assert.equal(r.queued, false);
  assert.deepEqual(uploads(client).map((b) => b.length), [500, 500, 200]);
  assert.equal(client.called('start').length, 1);
  assert.equal(client.called('stop').length, 1);
});

test('with offline storage off, an import that cannot start is kept, then saved once back online', async () => {
  const { sync, client, storage, advance } = makeSync({ read: null, settings: { offlineBuffer: false } });
  await sync.tick();                                   // SeaPeople answered once
  client.setAll(OFFLINE);                              // then unreachable (status 0)
  const r = await sync.importTrip({ ...imported(3), visibility: 'private' });
  assert.equal(r.queued, true);
  assert.equal(sync.getState().seapeople.online, false);
  assert.equal(client.called('start').length, 1, 'the drop path was reached');
  assert.equal(storage.countPending(r.tripId), 3, 'points kept');
  assert.ok(storage.getTrip(r.tripId), 'trip still queued');

  client.online();
  await advance(MIN);
  assert.deepEqual(client.called('stop')[0].arg, { save: true, visibility: 'private' });
  assert.equal(uploads(client).flat().length, 3);
  assert.equal(storage.getTrip(r.tripId), null);
});

test('with offline storage off, an import whose upload fails is kept', async () => {
  const { sync, client, storage } = makeSync({ read: null, settings: { offlineBuffer: false }, script: { uploadPositions: [OFFLINE] } });
  await sync.tick();
  const r = await sync.importTrip({ ...imported(3), visibility: 'private' });
  assert.equal(client.called('uploadPositions').length, 1, 'the drop path was reached');
  assert.equal(sync.getState().seapeople.online, false);
  assert.equal(storage.countPending(r.tripId), 3);
  assert.equal(r.queued, true);
});
