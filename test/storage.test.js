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

test('deleteUpTo removes a sent batch and leaves later points queued', () => {
  const { storage, dir } = freshStorage();
  for (let i = 0; i < 5; i++) storage.addPoint(point(i));
  const batch = storage.getPending(3);
  storage.deleteUpTo(batch[batch.length - 1].id);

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
