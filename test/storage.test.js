/**
 * Storage tests — the SQLite send queue, against a real database in a
 * throwaway temp dir.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Storage = require('../plugin/lib/storage');

function freshStorage() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seapeople-test-'));
  const storage = new Storage({ debug: () => {}, error: () => {}, getDataDirPath: () => dir });
  assert.ok(storage.init(), 'storage should initialise');
  return { storage, dir };
}

function cleanup(storage, dir) {
  storage.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

function point(i, extra = {}) {
  return { t: `2026-11-30T12:00:${String(i).padStart(2, '0')}.000Z`, lat: i, lon: -i, sog: 1, cog: 90, ...extra };
}

test('empty queue has no pending points', () => {
  const { storage, dir } = freshStorage();
  assert.equal(storage.countPending(), 0);
  assert.deepEqual(storage.getPending(10), []);
  cleanup(storage, dir);
});

test('points come back oldest first in API wire shape, with id', () => {
  const { storage, dir } = freshStorage();
  const id1 = storage.addPoint(point(1));
  storage.addPoint(point(2));

  const pending = storage.getPending(10);
  assert.equal(pending.length, 2);
  assert.deepEqual(pending[0], { id: id1, t: '2026-11-30T12:00:01.000Z', lat: 1, lon: -1, sog: 1, cog: 90 });
  assert.equal(pending[1].lat, 2);
  cleanup(storage, dir);
});

test('null sog/cog are omitted from the wire shape, not sent as null', () => {
  const { storage, dir } = freshStorage();
  storage.addPoint(point(1, { sog: null, cog: null }));
  const [p] = storage.getPending(1);
  assert.equal('sog' in p, false);
  assert.equal('cog' in p, false);
  cleanup(storage, dir);
});

test('zero sog/cog are kept (zero is a value, not missing)', () => {
  const { storage, dir } = freshStorage();
  storage.addPoint(point(1, { sog: 0, cog: 0 }));
  const [p] = storage.getPending(1);
  assert.equal(p.sog, 0);
  assert.equal(p.cog, 0);
  cleanup(storage, dir);
});

test('getPending respects the limit', () => {
  const { storage, dir } = freshStorage();
  for (let i = 0; i < 5; i++) storage.addPoint(point(i));
  assert.equal(storage.getPending(3).length, 3);
  assert.equal(storage.countPending(), 5);
  cleanup(storage, dir);
});

test('deleteIds removes a sent batch and leaves later points queued', () => {
  const { storage, dir } = freshStorage();
  for (let i = 0; i < 5; i++) storage.addPoint(point(i));
  const batch = storage.getPending(3);
  storage.deleteIds(batch.map((p) => p.id));

  assert.equal(storage.countPending(), 2);
  assert.equal(storage.getPending(10)[0].lat, 3);
  cleanup(storage, dir);
});

test('queue survives close and reopen (restart keeps the backlog)', () => {
  const { storage, dir } = freshStorage();
  storage.addPoint(point(1));
  storage.close();

  const reopened = new Storage({ debug: () => {}, error: () => {}, getDataDirPath: () => dir });
  assert.ok(reopened.init());
  assert.equal(reopened.countPending(), 1);
  cleanup(reopened, dir);
});

test('clear() empties the queue', () => {
  const { storage, dir } = freshStorage();
  for (let i = 0; i < 3; i++) storage.addPoint(point(i));
  storage.clear();
  assert.equal(storage.countPending(), 0);
  cleanup(storage, dir);
});

test('totals start at zero and accumulate across reopen', () => {
  const { storage, dir } = freshStorage();
  assert.deepEqual(storage.getTotals(), { pointsSent: 0, tripsSaved: 0, tripsDiscarded: 0 });
  storage.addTotal('pointsSent', 5);
  storage.addTotal('pointsSent', 3);
  storage.addTotal('tripsSaved');
  storage.close();

  const reopened = new Storage({ debug: () => {}, error: () => {}, getDataDirPath: () => dir });
  assert.ok(reopened.init());
  assert.deepEqual(reopened.getTotals(), { pointsSent: 8, tripsSaved: 1, tripsDiscarded: 0 });
  cleanup(reopened, dir);
});

test('pending points come out oldest timestamp first, not insert order', () => {
  const { storage, dir } = freshStorage();
  storage.addPoint(point(30));          // live point queued first
  storage.addPoint(point(10));          // backfilled, older
  storage.addPoint(point(20));
  assert.deepEqual(storage.getPending(10).map((p) => p.lat), [10, 20, 30]);
  cleanup(storage, dir);
});

test('deleteIds removes exactly the batch it was given', () => {
  const { storage, dir } = freshStorage();
  storage.addPoint(point(30));
  storage.addPoint(point(10));
  const [oldest] = storage.getPending(1);
  storage.deleteIds([oldest.id]);
  assert.deepEqual(storage.getPending(10).map((p) => p.lat), [30]);
  storage.deleteIds([]);
  assert.equal(storage.countPending(), 1);
  cleanup(storage, dir);
});

test('newestPendingMs is the latest queued timestamp, or null', () => {
  const { storage, dir } = freshStorage();
  assert.equal(storage.newestPendingMs(), null);
  storage.addPoint(point(10));
  storage.addPoint(point(40));
  storage.addPoint(point(20));
  assert.equal(storage.newestPendingMs(), Date.parse('2026-11-30T12:00:40.000Z'));
  cleanup(storage, dir);
});

test('holdAll moves the queue to held points; unholdAll moves them back', () => {
  const { storage, dir } = freshStorage();
  storage.addPoint(point(2));
  storage.addPoint(point(1));
  assert.equal(storage.holdAll(), 2);
  assert.equal(storage.countPending(), 0);
  assert.deepEqual(storage.getHeld(10).map((p) => p.lat), [1, 2]);
  storage.addPoint(point(5));             // a new trip's live point
  storage.clear();                        // new trip clears the live queue...
  assert.equal(storage.countHeld(), 2);   // ...but never held points
  storage.unholdAll();
  assert.equal(storage.countHeld(), 0);
  assert.deepEqual(storage.getPending(10).map((p) => p.lat), [1, 2]);
  cleanup(storage, dir);
});

test('held points and the review record survive close and reopen', () => {
  const { storage, dir } = freshStorage();
  storage.addPoint(point(1));
  storage.holdAll();
  storage.setReview({ reason: 'other_device', at: 'x' });
  storage.close();
  const reopened = new Storage({ debug: () => {}, error: () => {}, getDataDirPath: () => dir });
  assert.ok(reopened.init());
  assert.equal(reopened.countHeld(), 1);
  assert.deepEqual(reopened.getReview(), { reason: 'other_device', at: 'x' });
  reopened.setReview(null);
  assert.equal(reopened.getReview(), null);
  reopened.deleteHeldIds(reopened.getHeld(10).map((p) => p.id));
  assert.equal(reopened.countHeld(), 0);
  cleanup(reopened, dir);
});

// --- Trips -----------------------------------------------------------------------

test('trips: open, update, stop, oldest first, and delete with their points', () => {
  const { storage, dir } = freshStorage();
  const a = storage.createTrip({ since: 1000, source: 'manual' });
  assert.deepEqual(storage.getOpenTrip().id, a);
  storage.addPoint(point(1), a);
  storage.updateTrip(a, { endedAt: 2000, save: true, visibility: 'everyone', manual: true, distanceM: 1852, pointsSent: 3 });
  assert.equal(storage.getOpenTrip(), null);
  const b = storage.createTrip({ since: 3000, source: 'auto' });
  storage.addPoint(point(2), b);

  const t = storage.getTrip(a);
  assert.equal(t.save, true);
  assert.equal(t.manual, true);
  assert.equal(t.visibility, 'everyone');
  assert.equal(t.sync, 'pending');
  assert.equal(storage.getOldestTrip().id, a);
  assert.equal(storage.countWaitingTrips(), 1);
  assert.equal(storage.countPending(a), 1);
  assert.equal(storage.getPending(10, b)[0].lat, 2, 'per-trip pending');

  storage.deleteTrip(a);
  assert.equal(storage.getTrip(a), null);
  assert.equal(storage.countPending(a), 0, 'its points went with it');
  assert.equal(storage.countPending(b), 1, 'other trips untouched');
  cleanup(storage, dir);
});

test('trips: holdPoints holds one trip, unholdAll moves held points into a trip', () => {
  const { storage, dir } = freshStorage();
  const a = storage.createTrip({ since: 1, source: 'manual' });
  const b = storage.createTrip({ since: 2, source: 'manual' });
  storage.addPoint(point(1), a);
  storage.addPoint(point(2), b);
  assert.equal(storage.holdPoints(a), 1);
  assert.equal(storage.countPending(), 1);
  storage.unholdAll(b);
  assert.equal(storage.countPending(b), 2);
  cleanup(storage, dir);
});

test('a 0.2.0 database gets a trip_id column; its points are orphans until assigned', () => {
  const { storage, dir } = freshStorage();
  // Recreate the 0.2.0 points table (no trip_id) and reopen.
  storage.db.exec('DROP TABLE points');
  storage.db.exec('CREATE TABLE points (id INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, sog REAL, cog REAL)');
  storage.db.prepare('INSERT INTO points (t, lat, lon) VALUES (?, ?, ?)').run('2026-11-30T12:00:00.000Z', 1, 2);
  storage.close();
  const reopened = new Storage({ debug: () => {}, error: () => {}, getDataDirPath: () => dir });
  assert.ok(reopened.init());
  assert.equal(reopened.countOrphans(), 1);
  const id = reopened.createTrip({ since: 1, source: 'resumed' });
  reopened.assignOrphans(id);
  assert.equal(reopened.countOrphans(), 0);
  assert.equal(reopened.countPending(id), 1);
  cleanup(reopened, dir);
});
